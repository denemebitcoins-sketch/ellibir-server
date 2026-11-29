import { sendView, wantsCompressedViews } from '../viewWire';
import { busyHumanFromEntryError, BUSY_ELSEWHERE_REASON, maintenanceBlock } from '../gameMaintenance';
import { Room, Client } from '@colyseus/core';
import { ReadyGate, READY_START_MS } from '../readyGate';
import { populationMatchExtras } from '../populationExtras';
import { reconnectWindowSec } from '../reconnectWindow';
import { TABLE_BETS } from '../tableBets';
import { SeatPresenceLeases, hasOpenTransport, pendingReconnection } from '../seatPresenceLease';
import {
  createTavlaGame, startNextGame, applyTavlaMove, autoTavlaMove, bestTavlaStep,
  shouldOfferDouble, shouldTakeDouble, shouldAcceptResign, DEFAULT_TAVLA_RULES,
} from '../../../packages/engine/src/tavla';
import type { TavlaGameState, TavlaRuleConfig } from '../../../packages/engine/src/tavla';
import { tavlaViewFor } from '../tavlaView';
import { requireVerifiedUser, settleMatch, isGameBanned, isChatBanned, filterChatText, keepSeatPresence, deductDiamonds, canakBurst, fetchCanak, deductEntry, normalizeRoomBet, normalizeRoomOption, authUserIdFromClient, resolveClientProfileMeta, entryHouseAmount, displayProfileRole } from '../supabase';
import { onCanakNews } from '../canakBus';
import type { MatchProgressionAward } from '../supabase';
import { payloadWithinLimit, RoomMessageGuard } from '../roomMessageGuard';
import { GIFT_DIAMONDS, GIFT_HOURS, GIFT_NAMES, normalizeGiftRequest, giftRecipientsAllowed } from '../gifts';
import { ExistingUserSeat, findExistingUserSeat, onlineHumanSeats, seatsWithoutLivePlayer, selectJoinSeat, selectSitSeat } from '../seatSelection';
import { tavlaCanakChance } from '../canakPolicy';
import { TavlaPresentationGate } from '../tavlaPresentation';
import { canUseReaction } from '../cosmetics';
import { allHumanStartingRoster } from '../matchRewardEligibility';
import { PopulationRoomSession } from '../botPopulation/roomSession';
import { AfkGuard } from '../afkGuard';
import { PopulationStorage } from '../botPopulation/storage';
import { attachPopulationBinding, populationBetOption, requirePopulationClient, PopulationClientSupport, populationAdoptionPlan, handsInfo } from '../botPopulation/roomBinding';

/**
 * TAVLA masası (2 kişilik) — OkeyRoom/EllibirRoom ile AYNI sosyal/reconnect altyapısı
 * (chat/hediye/olaylar, onDrop→allowReconnection(180)→onReconnect, izleyici, sit),
 * motor olarak tavla engine. Bot turu ADIM ADIM oynar (client animasyonuna yer).
 * Online masada iki koltuk da gercek oyuncu bekler. Yerel antrenman botlari bu oda
 * sinifina girmez; baslamis macta dusen koltuk icin devralma botu korunur.
 */
export class TavlaRoom extends Room {
  /** 'viewz' (sıkıştırılmış view) destekleyen oturumlar (reconnect aynı sessionId ile gelir). */
  private readonly zvSessions = new Set<string>();
  maxClients = 8;

  private game: TavlaGameState | null = null;
  private seats = new Map<string, number>();
  private spectators = new Set<string>();
  private spectatorNames = new Map<string, string>();
  private spectatorMeta = new Map<string, { gender: string; role: string; adminBadgeHidden: boolean }>();
  private seatMeta = new Map<number, { gender: string; role: string; adminBadgeHidden: boolean; nameStyle?: string }>();
  private humanSeats: number[] = [];
  private seatUsers = new Map<number, string>();
  private seatNames = new Map<number, string>();
  private adminBots = new Map<number, string>(); // YONETICININ ekledigi botlar: koltuk -> ad (test masalari)
  private abandoned = new Set<number>();       // kopan insan koltukları (bot devralır)
  private startTimer: NodeJS.Timeout | null = null;
  private startTick: NodeJS.Timeout | null = null;
  private botTimer: NodeJS.Timeout | null = null;
  private humanTimer: NodeJS.Timeout | null = null;
  private gameTimer: NodeJS.Timeout | null = null;
  private presentationTimer: NodeJS.Timeout | null = null;
  private readonly presentation = new TavlaPresentationGate();
  private startAt = 0;
  private turnDeadlineAt = 0;
  private timerContext = '';
  private readonly START_MS = 7000;
  private startDelay = 7000;                    // bu geri sayımın toplam süresi (hazır sisteminde 3 sn)
  private readonly readyGate = new ReadyGate(() => this.onReadyTimeout());
  private readonly STEP_MS = 900;              // bot adım temposu (zar → hamle → hamle)
  private readonly GAME_END_MS = 3500;         // el sonu gosterimi -> yeni oyun
  // 21.11 AFK: 3 sıra üst üste süresinde oynamayan / uzaklaşan oyuncu 3 dk içinde dönmezse masadan çıkar.
  private afk = new AfkGuard({
    takeOver: (seat, msLeft) => {
      if (!this.game) return;
      if (!this.abandoned.has(seat)) this.logEvent(`${this.nameOfSeat(seat)} üst üste 3 sıra oynamadı — bot devraldı (${Math.ceil(msLeft / 60000)} dk içinde dönmezse masadan çıkarılır)`);
      this.abandoned.add(seat);
      this.sendToSeat(seat, 'afk', { msLeft });
      this.afterChange();
    },
    remove: (seat) => this.removeAfkSeat(seat),
  });
  private readonly TURN_GRACE_MS = 2000; // 19.11: gizli tolerans 6→2 sn; ekrandaki sayaç toleranssız (101 ile aynı)
  private bet = 0;
  private settled = false;
  private entryCanakCharged = false;
  private matchRewardsEligible = false;
  private settlePromise: Promise<void> | null = null;
  private matchStartedAt = '';                 // 18.11: maç başlangıcı (Kahve Saati penceresi buna göre)
  private matchProgressionKey = '';            // XP idempotency key (per authoritative match)
  private cfg: any = null;
  private rematchVotes = new Set<number>(); // maç sonu TEKRAR OYNA oyları (koltuk)
  private rematchStarting = false;
  private lastReconnectAt = new Map<string, number>();
  private takeoverPending = new Set<string>(); // TAKEOVER: zombiyi bilerek dusurduk, onDrop kalkanlari atlansin // STALE-DROP kalkani (wifi->mobil gecisi)
  private readonly messageGuard = new RoomMessageGuard();
  private readonly giftBusy = new Set<string>();
  private closingBotOnly = false;
  private population: PopulationRoomSession | null = null;
  private populationHeartbeat: NodeJS.Timeout | null = null;
  private populationAccepting = true;
  private entryStarting = false;
  private disposed = false;
  private readonly populationClients = new PopulationClientSupport();

  // Trusted server capability only, never supplied by client options/messages.
  bindPopulation(storage: PopulationStorage, owner: string, roomKey: string): PopulationRoomSession {
    if (!this.cfg || this.game || this.entryStarting || this.population || this.adminBots.size) throw new Error('population_bind_unavailable');
    const names = new Set<number>();
    let wasPlayable = true;
    const population = new PopulationRoomSession(storage, owner, roomKey, 'tavla', this.bet, {
      canReserve: seat => this.populationAccepting && !this.disposed && !this.game && !this.entryStarting
        && ![...this.seats.values()].includes(seat) && !this.adminBots.has(seat),
      canRemove: () => !this.disposed && !this.game && !this.entryStarting && this.seats.size === 0,
      status: () => ({ phase: !this.game ? 'waiting' : this.game.matchEnded ? 'ended' : 'playing',
        humanSeats: [...this.seats.values()], occupiedSeats: [...this.occupiedSeats()], starting: this.entryStarting, disposed: this.disposed }),
      accepting: value => { this.populationAccepting = value; },
      chat: payload => this.broadcast('chat',payload),
      detached: seats => {
        for (const seat of seats) if (![...this.seats.values()].includes(seat)) this.seatNames.delete(seat);
        if (this.populationHeartbeat) { clearInterval(this.populationHeartbeat); this.populationHeartbeat = null; }
        this.population = null;
        this.populationAccepting = true;
        this.autoDispose = true;
        this.pushViews();
      },
      changed: () => {
        if (this.disposed) return;
        for (const seat of names) if (!population.has(seat)) {
          if (![...this.seats.values()].includes(seat) && !this.adminBots.has(seat)) this.seatNames.delete(seat);
          names.delete(seat);
        }
        for (const seat of population.seats()) { names.add(seat); this.seatNames.set(seat, population.name(seat)!); }
        const playable = this.populationCanPlay();
        const resumed = playable && !wasPlayable;
        wasPlayable = playable;
        if (!playable) this.pausePopulationTimers();
        if (!this.game) this.startGameIfReady();
        else if (resumed) this.afterChange();
        else if (playable && this.game.matchEnded) this.settleOnce();
        this.pushViews();
      },
    });
    this.population = population;
    this.autoDispose = false;
    this.populationHeartbeat = setInterval(() => {
      void population.renew(false).catch((e: any) => console.warn('[population] lease renewal:', e?.message));
    }, 10000);
    this.populationHeartbeat.unref?.();
    return population;
  }

  private populationCanPlay(): boolean { return !this.disposed && (!this.population?.size || this.population.canPlay); }
  /** Server-only invite lookup. Never trust a requested room, seat or user ID from a client payload. */
  populationInviteSeat(uid: string): number {
    if (!uid || !this.population || !this.populationAccepting || !this.populationCanPlay() || this.game || this.entryStarting) return -1;
    if (!this.clients.some(c => authUserIdFromClient(c) === uid && this.seats.has(c.sessionId))) return -1;
    const occupied = this.occupiedSeats();
    return this.humanSeats.find(s => !occupied.has(s)) ?? -1;
  }
  populationAdoption(uid: string) {
    if (!uid || !this.cfg || this.population || this.disposed || this.game || this.entryStarting || this.startTimer
      || this.adminBots.size || !this.populationClients.ready(this.clients)) return null;
    if (!this.clients.some(c => authUserIdFromClient(c) === uid && this.seats.has(c.sessionId))
      || [...this.seats.values()].some(s => !this.seatUsers.get(s)) || this.occupiedSeats().size >= this.humanSeats.length) return null;
    return populationAdoptionPlan('tavla', false, Number((this.metadata as any)?.table), this.bet, handsInfo(this.cfg.rules?.targetScore, 'puan'));
  }
  private occupiedSeats(): Set<number> {
    return new Set([...this.seats.values(), ...this.adminBots.keys(), ...(this.population?.blockedSeats() ?? [])]);
  }
  private pausePopulationTimers() {
    if (this.presentationTimer) { clearTimeout(this.presentationTimer); this.presentationTimer = null; }
    this.clearTurnTimers();
    this.turnDeadlineAt = 0;
    if (this.gameTimer) { clearTimeout(this.gameTimer); this.gameTimer = null; }
  }
  private preLog: string[] = [];               // oyun kurulmadan önceki olaylar

  /** 19.11 masa sohbeti flood koruması: kişi başı 2,5 sn'de 1, dakikada en fazla 8 mesaj. */
  private chatRateOk(sessionId: string): boolean {
    return this.messageGuard.allow(sessionId, 'chat', 1, 2500) && this.messageGuard.allow(sessionId, 'chatMin', 8, 60_000);
  }

  /* 21.11 ÇANAK HABERİ: herhangi bir masada çanak patlayınca O AN masada olan herkese ('canakNews').
     Patlatanın kendi masasına sameTable=true gider (istemci üst şerit gösterir; patlatan tam ekran kutlamayı zaten görür). */
  private offCanakNews: (() => void) | null = null;
  private listenCanakNews() {
    this.offCanakNews = onCanakNews((n) => {
      if (this.clients.length === 0) return;
      const sameTable = [...this.seatUsers.values()].includes(n.uid);
      this.broadcast('canakNews', { ...n, sameTable });
    });
  }

  onCreate(options: any) {
    this.listenCanakNews(); // 21.11 çanak haberi
    // ÇEKİRDEK-SEVİYE STALE-CLOSE KALKANI: reconnect sonrası ESKİ socket kapanışı çekirdekte
    // CANLI client'a eşlenip clients listesinden düşürüyor, oda boşalınca DISPOSE oluyordu
    // (hook'ta yutmak yetmiyor — silme hook'tan ÖNCE). KESİN AYRAÇ: mevcut transport (client.ref)
    // hâlâ AÇIKSA (readyState===1) kapanış eski sokete aittir → çekirdek akışı tamamen atlanır.
    {
      const origOnLeave = (this as any)._onLeave.bind(this);
      (this as any)._onLeave = async (client: any, code?: number) => {
        try {
          const rs = client?.ref?.readyState;
          // OPEN(1) VEYA CONNECTING(0): reconnect el sıkışması sürerken gelen kapanış da eski sokete ait
          // (07:51:53 vakası: yeni ref daha açılmadan stale close geldi, oda dispose oldu).
          if (code !== 4000 && code !== 4444 && (rs === 0 || rs === 1)) { // 4444 = TAKEOVER (bilinçli zombi kapatma)
            console.log(`[TavlaRoom._onLeave] CORE-STALE close (canlı ref açık, code=${code}) -> yok sayıldı sid=${client.sessionId}`);
            return;
          }
        } catch { /* emniyet */ }
        return origOnLeave(client, code);
      };
    }
    // SESSION TAKEOVER (AAA reconnect): ayni oturum icin YENI baglanti gelirse (wifi<->mobil
    // flapping'inde eski baglanti zombi kalip ping'lere cevap verebiliyor) zombi ANINDA
    // kapatilir (4444) -> onDrop -> allowReconnection -> yeni gelen <1sn'de koltuga oturur.
    // (Cekirdek aksi halde zombinin olmesini 15sn bekliyor ya da MAY_TRY_RECONNECT donduruyor.)
    {
      const origOnJoin = (this as any)._onJoin.bind(this);
      (this as any)._onJoin = async (client: any, ...rest: any[]) => {
        try {
          const connOpts = rest[rest.length - 1];
          const token = connOpts?.reconnectionToken;
          if (token) {
            const zombie: any = (this.clients as any).getById?.(client.sessionId);
            if (zombie && zombie !== client && zombie.reconnectionToken === token) {
              console.log(`[TavlaRoom.takeover] ayni oturum icin YENI baglanti -> zombi kapatiliyor sid=${client.sessionId}`);
              this.takeoverPending.add(client.sessionId);
              try { zombie.leave(4444); } catch { /* yoksay */ }
              // 19.11: zombi soketin karşı ucu yok (wifi kapandı) → kibar kapanış el sıkışması hiç tamamlanmaz,
              // ws ~5 sn bekleyip öyle kapatıyordu (oyuncu bu sürede "zayıf bağlantı"da bekliyordu). Anında kes:
              // 'close' 1006 ile gelir → onDrop → allowReconnection → yeni bağlantı hemen koltuğa oturur.
              try { zombie.ref?.terminate?.(); } catch { /* yoksay */ }
            }
          }
        } catch { /* emniyet */ }
        return origOnJoin(client, ...rest);
      };
    }
    const seed = options?.seed ?? Math.floor(Math.random() * 1_000_000_000);
    const names = options?.names ?? ['Oyuncu 1', 'Oyuncu 2'];
    const mode = options?.mode === 'duo' ? 'duo' : 'solo';
    const tableNo = Number(options?.table) || 1;
    this.humanSeats = onlineHumanSeats('tavla');
    const botSeats: number[] = [];

    let parsed: any = null;
    try { parsed = typeof options?.rules === 'string' ? JSON.parse(options.rules) : options?.rules; }
    catch { parsed = null; }
    const rules: TavlaRuleConfig = {
      ...DEFAULT_TAVLA_RULES,
      ...(parsed && typeof parsed === 'object' ? parsed : {}),
    };
    rules.targetScore = normalizeRoomOption(rules.targetScore, [1, 3, 5, 7], DEFAULT_TAVLA_RULES.targetScore, 'tavla_target');
    rules.turnTimerSeconds = normalizeRoomOption(rules.turnTimerSeconds, [30, 45, 60], DEFAULT_TAVLA_RULES.turnTimerSeconds, 'tavla_turn');

    this.bet = populationBetOption(options) ?? normalizeRoomBet(options?.bet, TABLE_BETS, 'tavla');
    this.cfg = { seed, names, botSeats, rules };
    attachPopulationBinding(options, this);
    this.refreshCanak(); // 🏺 çanak göstergesi (BÖLÜM 33)
    this.setMetadata({ game: 'tavla', mode, table: tableNo, humans: this.humanSeats.length });

    // Oyun komutları: {t:'roll'} | {t:'move', from, die}  (from: 0-23, -1 = kırık)
    this.onMessage('cmd', (client, raw) => {
      if (!this.populationCanPlay()) { client.send('moveError', { code: 'population_paused', message: 'Masa baglantisi yenileniyor.' }); return; }
      const seat = this.seats.get(client.sessionId);
      if (seat == null || !this.game) return;
      if (!payloadWithinLimit(raw, 16 * 1024) || !this.messageGuard.allow(client.sessionId, 'cmd', 12, 1000)) {
        client.send('moveError', { code: 'rate_limited', message: 'Çok hızlı hamle gönderildi.' });
        return;
      }
      let cmd: any;
      try { cmd = typeof raw === 'string' ? JSON.parse(raw) : raw; }
      catch { client.send('moveError', { code: 'bad_json' }); return; }
      if (this.presentation.remaining(Date.now()) > 0) {
        client.send('moveError', { code: 'presentation_pending', message: 'Zarlar toplaniyor.' }); return;
      }
      const myTurn = this.game.turn === seat && this.game.pendingDouble < 0 && this.game.pendingResign < 0
        && !this.game.gameEnded && !this.abandoned.has(seat);
      if (myTurn) this.afk.beforeCommand(seat, this.turnDeadlineAt > 0 ? this.turnDeadlineAt - this.TURN_GRACE_MS : 0);
      const r = applyTavlaMove(this.game, seat, cmd);
      if (!r.ok) { client.send('moveError', { code: 'rule', message: r.error ?? '' }); return; }
      if (myTurn) this.afk.afterCommand(seat, !!this.game && !this.game.gameEnded && !this.game.matchEnded && this.game.turn === seat);
      this.afterChange();
    });

    const ready = (client: Client) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null || !this.game || !this.game.matchEnded) return;
      if (!this.messageGuard.allow(client.sessionId, 'ready', 2, 5000)) return;
      void this.handleReady(seat);
    };
    this.onMessage('ready', ready);
    this.onMessage('rematch', ready); // eski istemciler

    // ── SOSYAL KATMAN: 51/OKEY ile birebir ──
    this.onMessage('chat', (client, raw) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null) {
        // 21.11: YÖNETİM izleyici masa sohbetine yazabilir (rol DB'den doğrulanmış; herkes "Yönetim" etiketiyle görür).
        const meta = this.spectatorMeta.get(client.sessionId);
        if (!meta || meta.role !== 'admin' || !this.spectators.has(client.sessionId)) return;
        if (!payloadWithinLimit(raw, 1024) || !this.chatRateOk(client.sessionId)) {
          client.send('chatBlocked', { reason: 'Çok hızlı yazıyorsun, birkaç saniye bekle.' });
          return;
        }
        const atext = String(typeof raw === 'string' ? raw : (raw?.text ?? '')).slice(0, 200).trim();
        if (!atext) return;
        const aname = this.spectatorNames.get(client.sessionId) ?? 'Yönetim';
        filterChatText(atext)
          .then((filtered) => this.broadcast('chat', { seat: -1, name: aname, text: filtered, admin: true }))
          .catch(() => client.send('chatBlocked', { reason: 'Mesaj doğrulanamadı; tekrar dene.' }));
        return;
      }
      if (!payloadWithinLimit(raw, 1024) || !this.chatRateOk(client.sessionId)) {
        client.send('chatBlocked', { reason: 'Çok hızlı yazıyorsun, birkaç saniye bekle.' });
        return;
      }
      let text = typeof raw === 'string' ? raw : (raw?.text ?? '');
      text = String(text).slice(0, 200).trim();
      if (!text) return;
      const name = this.seatNames.get(seat) ?? `Oyuncu ${seat + 1}`;
      const uid = this.seatUsers.get(seat);
      if (uid) {
        isChatBanned(uid).then(async (banned) => {
          if (banned) { client.send('chatBlocked', { reason: 'Konuşman yasaklı.' }); return; }
          const filtered = await filterChatText(text);
          this.broadcast('chat', { seat, name, text: filtered });
        }).catch(() => client.send('chatBlocked', { reason: 'Mesaj doğrulanamadı; tekrar dene.' }));
        return;
      }
      filterChatText(text)
        .then((filtered) => this.broadcast('chat', { seat, name, text: filtered }))
        .catch(() => client.send('chatBlocked', { reason: 'Mesaj doğrulanamadı; tekrar dene.' }));
    });

    // MASA REAKSİYONU: {kind} — masadaki TÜM insanlara (+ gönderene echo) broadcast.
    // State yok, kalıcılık yok: balon client'ta ~2.5sn yaşar. Türler client TableReactions ile birebir.
    this.onMessage('reaction', async (client, raw) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (!payloadWithinLimit(raw, 128) || !this.messageGuard.allow(client.sessionId, 'reaction', 1, 5000)) return;
      let kind = typeof raw === 'string' ? raw : (raw?.kind ?? '');
      kind = String(kind).slice(0, 16).trim();
      if (!['clap', 'smile', 'wow', 'angry', 'giggle', 'angry_shout', 'tease_smirk', 'sad_shy'].includes(kind)) return;
      if (!await canUseReaction(this.seatUsers.get(seat), kind)) return;
      for (const c of this.clients) {
        if (this.seats.get(c.sessionId) != null) c.send('reaction', { seat, kind });
      }
    });

    this.onMessage('gift', async (client, raw) => {
      const fromSeat = this.seats.get(client.sessionId);
      if (fromSeat == null) return;
      if (!payloadWithinLimit(raw, 1024) || !this.messageGuard.allow(client.sessionId, 'gift', 1, 1000) || this.giftBusy.has(client.sessionId)) {
        client.send('giftFailed', { reason: 'Hediye işlemi sürüyor; biraz bekle.' });
        return;
      }
      this.giftBusy.add(client.sessionId);
      try {
        const gift = normalizeGiftRequest(raw, 1);
        if (!gift) { client.send('giftFailed', { reason: 'Hediye veya hedef geçersiz.' }); return; }
        const { giftId: giftType, targets } = gift;
        const recipientIds = targets.map(seat => this.seatUsers.get(seat));
        if (!await giftRecipientsAllowed(recipientIds) || targets.some((seat, i) => this.seatUsers.get(seat) !== recipientIds[i])) {
          client.send('giftFailed', { reason: 'Alıcı hediye kabul etmiyor veya tercih doğrulanamadı.' }); return;
        }
        const fromUid = this.seatUsers.get(fromSeat);
        if (fromUid) {
          const cost = (GIFT_DIAMONDS[giftType] ?? 999) * targets.length;
          const ok = await deductDiamonds(fromUid, cost);
          if (!ok) { client.send('giftFailed', { reason: 'Yetersiz elmas' }); return; }
        }
        const fromName = this.seatNames.get(fromSeat) ?? `Oyuncu ${fromSeat + 1}`;
        const hours = GIFT_HOURS[giftType] ?? 2;
        const expiresAt = new Date(Date.now() + hours * 3600_000).toISOString();
        // HEDİYE O MASAYA ÖZEL (kullanıcı kararı 2026-07-05): Supabase kalıcılığı KALDIRILDI — yalnız broadcast.
        for (const toSeat of targets) {
          this.broadcast('giftSent', {
            from_seat: fromSeat, to_seat: toSeat, gift_id: giftType, from_name: fromName, expires_at: expiresAt,
          });
          this.logEvent(`${fromName}, ${this.nameOfSeat(toSeat)} için ${GIFT_NAMES[giftType] ?? 'hediye'} ısmarladı`);
        }
        this.pushViews();
      } finally { this.giftBusy.delete(client.sessionId); }
    });

    // Client arka plana düştü / koltuğu koruyarak menüye döndü: bağlantı fiziksel olarak
    // açık kalsa bile masa donmasın; reconnect/geri dönüşte kontrol tekrar insana geçer.
    this.onMessage('away', (client, raw) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (!payloadWithinLimit(raw, 256) || !this.messageGuard.allow(client.sessionId, 'away', 6, 3000)) return;
      const away = raw?.away !== false;
      void keepSeatPresence(this.seatUsers.get(seat), Number((this.metadata as any)?.table) || 1, this.presenceMode(), !away, !!this.game);
      if (away) {
        if (!this.abandoned.has(seat)) this.logEvent(`${this.nameOfSeat(seat)} masadan uzaklaştı — bot devraldı`);
        this.abandoned.add(seat);
      } else if (this.abandoned.delete(seat)) {
        this.logEvent(`${this.nameOfSeat(seat)} masaya geri döndü`);
      }
      if (this.game && !this.game.matchEnded) this.afk.away(seat, away);
      this.afterChange();
    });

    // YONETICI bot yerlestirme (kullanici istegi): admin beklerken bos koltuga bot atar.
    this.onMessage('adminAddBot', (client, raw) => {
      if (this.population || this.entryStarting) return;
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (this.seatMeta.get(seat)?.role !== 'admin') { client.send('sitError', { reason: 'yetki yok' }); return; }
      if (this.game) { client.send('sitError', { reason: 'oyun başladı' }); return; }
      const target = Number(raw?.seat);
      if (!Number.isInteger(target) || !this.humanSeats.includes(target)) { client.send('sitError', { reason: 'geçersiz koltuk' }); return; }
      if ([...this.seats.values()].includes(target) || this.adminBots.has(target)) { client.send('sitError', { reason: 'koltuk dolu' }); return; }
      this.adminBots.set(target, 'Bot ' + (target + 1));
      this.seatNames.set(target, this.adminBots.get(target)!);
      this.logEvent(`Yönetici koltuk ${target + 1} için bot ekledi`);
      this.startGameIfReady();
      this.pushViews();
    });
    this.onMessage('adminRemoveBot', (client, raw) => {
      if (this.population || this.entryStarting) return;
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (this.seatMeta.get(seat)?.role !== 'admin') { client.send('sitError', { reason: 'yetki yok' }); return; }
      if (this.game) { client.send('sitError', { reason: 'oyun başladı' }); return; }
      const target = Number(raw?.seat);
      if (this.adminBots.delete(target)) {
        this.seatNames.delete(target);
        this.logEvent(`Yönetici koltuk ${target + 1} botunu kaldırdı`);
        this.cancelShortStartCountdown();
        this.pushViews();
      }
    });
    // 6.9 HAZIR sistemi: maç öncesi hazır + masa sahibinin atması
    this.onMessage('preReady', (client) => { if (this.messageGuard.allow(client.sessionId, 'preReady', 3, 5000)) this.handlePreReady(client); });
    this.onMessage('kick', (client, raw) => { if (payloadWithinLimit(raw, 256) && this.messageGuard.allow(client.sessionId, 'kick', 3, 5000)) this.handleKick(client, raw); });
    this.onMessage('sit', (client, raw) => {
      if (!payloadWithinLimit(raw, 2048) || !this.messageGuard.allow(client.sessionId, 'sit', 4, 5000)) return;
      let msg: any = raw;
      if (typeof raw === 'string') { try { msg = JSON.parse(raw); } catch { msg = {}; } }
      void this.trySit(client, msg?.seat, msg ?? {});
    });

    console.log(`[TavlaRoom] oluştu seed=${seed} mode=${mode} humans=${this.humanSeats}`);
  }

  async onAuth(_client: Client, options: any): Promise<any> {
    const uid = await requireVerifiedUser(options?.token);
    if (uid && (await isGameBanned(uid))) throw new Error('banned');
    return uid ?? true;
  }

  async onJoin(client: Client, options: any) {
    // 19.11 BAKIM MODU: oyun başlamamış masaya yeni oturuş reddedilir (koltuğuna dönen + yönetici hariç).
    if (!this.game) {
      const mUid = authUserIdFromClient(client);
      if (!findExistingUserSeat(this.seats, this.seatUsers, mUid)) {
        const why = await maintenanceBlock('tavla', mUid);
        if (why) throw new Error('maintenance:' + why);
      }
    }
    this.readyGate.observe(client.sessionId, options);
    if (wantsCompressedViews(options)) this.zvSessions.add(client.sessionId); // sıkıştırılmış view isteyen istemci
    requirePopulationClient(this.population, options);
    this.populationClients.observe(client, options, this.clients, this.seats.keys());
    const uid = authUserIdFromClient(client);
    const existing = findExistingUserSeat(this.seats, this.seatUsers, uid);
    if (existing && this.reclaimDroppedSeat(client, existing, options)) return;
    if (existing) {
      this.spectators.add(client.sessionId);
      const meta = await resolveClientProfileMeta(uid, options, 'İzleyici');
      this.spectatorNames.set(client.sessionId, meta.name);
      this.spectatorMeta.set(client.sessionId, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden });
      client.send('seat', { seat: -1 });
      client.send('sitError', { reason: 'Bu hesap zaten masada; devam eden oyuna geri dön.' });
      console.warn(`[TavlaRoom.onJoin] ayni uid ikinci koltuga alinmadi uid=${uid} existingSeat=${existing.seat} newSid=${client.sessionId}`);
      this.pushViews();
      return;
    }
    const taken = this.occupiedSeats();
    const spectate = this.entryStarting || !!(this.population && (this.game || !uid))
      || options?.spectate === true || options?.spectate === 'true';
    const joinBan = this.kickBanReason(uid);
    const decision = selectJoinSeat(this.humanSeats, taken, spectate || !!joinBan, options?.requestedSeat);
    const seat = decision.seat;
    if (seat == null) {
      this.spectators.add(client.sessionId);
      const meta = await resolveClientProfileMeta(authUserIdFromClient(client), options, 'İzleyici');
      this.spectatorNames.set(client.sessionId, meta.name);
      this.spectatorMeta.set(client.sessionId, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden });
      this.logEvent(`${meta.name} izleyici olarak masaya katıldı`);
      client.send('seat', { seat: -1 });
      if (joinBan) client.send('sitError', { reason: joinBan });
      if (decision.error) {
        client.send('sitError', {
          reason: decision.error === 'seat_unavailable' ? 'seçilen koltuk dolu' : 'geçersiz koltuk',
        });
      }
      this.pushViews();
      return;
    }
    this.seats.set(client.sessionId, seat);
    this.readyGate.noteSeated(seat);
    if (uid) this.seatUsers.set(seat, uid);
    else console.warn('[join] koltuk UIDSIZ — token dogrulanamadi; bahis/elmas/hediye kaliciligi bu koltukta devre disi. seat=', seat);
    const meta = await resolveClientProfileMeta(uid, options, `Oyuncu ${seat + 1}`);
    this.seatNames.set(seat, meta.name);
    this.seatMeta.set(seat, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden, nameStyle: meta.nameStyle ?? '' });
    client.send('seat', { seat });
    console.log(`[TavlaRoom.onJoin] koltuk=${seat}, dolu=`, [...this.seats.values()]);
    this.startGameIfReady();
    this.pushViews();
  }

  private async trySit(client: Client, rawSeat: any, options: any) {
    { const why = this.game ? null : await maintenanceBlock('tavla', authUserIdFromClient(client)); if (why) { client.send('sitError', { reason: why }); return; } } // 19.11 bakım
    if (this.entryStarting || (this.population && !authUserIdFromClient(client))) {
      client.send('sitError', { reason: 'Masa su anda katilima uygun degil.' }); return;
    }
    if (this.seats.has(client.sessionId)) return;
    if (this.game != null) { client.send('sitError', { reason: 'oyun başladı' }); return; }
    { const ban = this.kickBanReason(authUserIdFromClient(client)); if (ban) { client.send('sitError', { reason: ban }); return; } }
    const uid = authUserIdFromClient(client);
    const existing = findExistingUserSeat(this.seats, this.seatUsers, uid);
    if (existing) {
      client.send('sitError', { reason: 'Bu hesap zaten masada; devam eden oyuna geri dön.' });
      this.pushViews();
      return;
    }
    const taken = this.occupiedSeats();
    const free = this.humanSeats.filter((s) => !taken.has(s));
    if (free.length === 0) { client.send('sitError', { reason: 'boş koltuk yok' }); return; }
    const decision = selectSitSeat(this.humanSeats, taken, rawSeat);
    if (decision.seat == null) {
      client.send('sitError', { reason: decision.error === 'seat_unavailable' ? 'Secilen koltuk dolu.' : 'Koltuk sec.' }); return;
    }
    const seat = decision.seat;

    this.spectators.delete(client.sessionId);
    this.spectatorNames.delete(client.sessionId);
    this.spectatorMeta.delete(client.sessionId);
    this.seats.set(client.sessionId, seat);
    this.readyGate.noteSeated(seat);
    if (uid) this.seatUsers.set(seat, uid);
    else console.warn('[join] koltuk UIDSIZ — token dogrulanamadi; bahis/elmas/hediye kaliciligi bu koltukta devre disi. seat=', seat);
    const meta = await resolveClientProfileMeta(uid, options, `Oyuncu ${seat + 1}`);
    this.seatNames.set(seat, meta.name);
    this.seatMeta.set(seat, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden, nameStyle: meta.nameStyle ?? '' });
    client.send('seat', { seat });
    this.startGameIfReady();
    this.pushViews();
  }

  private startGameIfReady() {
    if (!this.populationAccepting || this.disposed || this.entryStarting || !this.populationCanPlay() || this.game || this.startTimer
      || this.seats.size + this.adminBots.size + (this.population?.size ?? 0) < this.humanSeats.length) return;
    if (!this.readyGateOpen()) { this.pushViews(); return; }
    this.startDelay = this.readyGateActive() ? READY_START_MS : this.START_MS;
    this.startAt = Date.now();
    this.pushViews();
    if (this.startTick) clearInterval(this.startTick);
    this.startTick = setInterval(() => { if (!this.game) this.pushViews(); }, 1000);
    this.startTimer = setTimeout(async () => {
      if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
      this.startTimer = null;
      if (!this.populationAccepting || this.disposed || this.entryStarting || !this.populationCanPlay() || this.game
        || this.seats.size + this.adminBots.size + (this.population?.size ?? 0) < this.humanSeats.length) { this.pushViews(); return; }
      this.entryStarting = true;
      this.readyGate.reset(); // oyun kuruluyor: hazır fazı biter
      try {
      const entryUsers = new Map(this.seatUsers);
      const rewardsEligible = allHumanStartingRoster(2, entryUsers, [...this.adminBots.keys(), ...(this.population?.seats() ?? [])]);
      const entryHouse = entryHouseAmount({ bet: this.bet, totalSeats: 2, teamMode: false, realSeats: entryUsers.size });
      const entry = this.population?.size ? await this.beginPopulationEntry(entryUsers)
        : await deductEntry(entryUsers, this.bet, rewardsEligible ? 'tavla' : undefined, entryHouse);
      if (!entry.ok) { this.abortEntryStart(entry.failedSeats); return; }
      this.matchRewardsEligible = rewardsEligible;
      this.entryCanakCharged = true;
      this.refreshCanak();
      this.cfg.botSeats = [...this.adminBots.keys(), ...(this.population?.seats() ?? [])];
      this.afk.reset();
      this.game = createTavlaGame(this.cfg);
      this.matchStartedAt = new Date().toISOString(); // 18.11 Kahve Saati: maçın BAŞLADIĞI an belirler
      this.matchProgressionKey = `tavla:${this.roomId}:${Date.now()}:${this.cfg?.seed ?? ''}`;
      for (const [seat, name] of this.seatNames) {
        const p = this.game.players[seat];
        if (p && name) p.name = name;
      }
      if (this.preLog.length) { this.game.matchLog.unshift(...this.preLog); this.preLog = []; }
      this.abandonUnattendedSeatsAtStart();
      this.settled = false;
      this.settlePromise = null;
      this.rematchVotes.clear();
      this.canakGame = -1;
      console.log('[TavlaRoom] oyun başladı');
      this.afterChange();
      } catch (e: any) {
        console.error('[TavlaRoom] entry failed:', e?.message);
        // 19.11: oyuncunun önceki maçı başka masada sürüyor → onu izleyiciye al (aksi halde HAZIR→geri sayım→bekleme döngüsü)
        { const busy = busyHumanFromEntryError(e?.message);
          if (busy) for (const [sid, st] of [...this.seats.entries()]) if (this.seatUsers.get(st) === busy) this.standToSpectator(sid, st, 'readyTimeout', BUSY_ELSEWHERE_REASON); }
        if (!this.game && this.population?.activeMatch) {
          try { await this.population.finish(null); } catch (refundError: any) { console.error('[population] refund pending:', refundError?.message); }
        }
        if (!this.disposed) this.abortEntryStart([]);
      } finally { this.entryStarting = false; }
    }, this.startDelay);
  }

  private async beginPopulationEntry(humans: Map<number, string>): Promise<{ ok: boolean; failedSeats: number[] }> {
    if (!this.population || this.adminBots.size) throw new Error('population_roster_invalid');
    await this.population.begin(humans, false);
    const unchanged = !this.disposed && humans.size === this.seatUsers.size
      && [...humans].every(([seat, uid]) => this.seatUsers.get(seat) === uid);
    if (!unchanged) { await this.population.finish(null); return { ok: false, failedSeats: [] }; }
    return { ok: true, failedSeats: [] };
  }

  private abortEntryStart(failedSeats: number[]) {
    this.startAt = 0;
    const reason = failedSeats.length
      ? `Giriş ücreti alınamadı (koltuk ${failedSeats.map((s) => s + 1).join(', ')})`
      : 'Giriş ücreti alınamadı';
    this.logEvent(reason);
    this.broadcast('sitError', { reason });
    this.pushViews();
  }

  /* ── RECONNECT LIFECYCLE — 51/OKEY ile birebir (0.17: onDrop/onReconnect/onLeave) ── */

  private presenceLeases = new SeatPresenceLeases();
  private presenceMode(): string { return 'tavla-' + ((this.metadata as any)?.mode ?? 'solo'); }


  /* 19.11 KISA KOPMA TOLERANSI: düşen oyuncunun yerini bot HEMEN almaz. 12 sn içinde dönerse kimse fark etmez
     (masaya "koptu/döndü" yazılmaz, bot hamle yapmaz; sırası gelirse normal süre sayacı işler). 12 sn'yi geçerse
     eskisi gibi bot devralır. Oyun başlamadıysa (bekleme) davranış değişmez. */
  private dropGrace = new Map<number, ReturnType<typeof setTimeout>>();
  private static readonly DROP_GRACE_MS = 12_000;
  private startDropGrace(seat: number, sessionId: string, apply: () => void) {
    this.cancelDropGrace(seat);
    const t = setTimeout(() => {
      this.dropGrace.delete(seat);
      if (this.seats.get(sessionId) !== seat) return; // bu arada koltuk el değiştirdi / çıktı
      apply();
    }, TavlaRoom.DROP_GRACE_MS);
    (t as any).unref?.();
    this.dropGrace.set(seat, t);
  }
  /** true → bot henüz devralmamıştı (sessiz dönüş). */
  private cancelDropGrace(seat: number): boolean {
    const t = this.dropGrace.get(seat);
    if (!t) return false;
    clearTimeout(t);
    this.dropGrace.delete(seat);
    return true;
  }

  async onDrop(client: Client) {
    const isTakeover = this.takeoverPending.delete(client.sessionId); // takeover dususu KALKAN-1'i atlar
    // KALKAN: wifi->mobil geciste SDK yeni baglantiyla COKTAN donduktan sonra eski
    // socketin gecikmis kapanisi ikinci bir onDrop tetikliyor; allowReconnection aninda
    // patlayip KOLTUGU SILIYORDU (log: onReconnect/onDrop ayni saniye -> EXPIRED -> 4002).
    if (!isTakeover && this.clients.some(c => c !== client && c.sessionId === client.sessionId && hasOpenTransport(c))) {
      console.log(`[TavlaRoom.onDrop] STALE drop (yeni baglanti canli) -> yok sayildi sid=${client.sessionId}`);
      return;
    }

    console.log(`[TavlaRoom.onDrop] sessionId=${client.sessionId} seat=${this.seats.get(client.sessionId)}`);
    const seat = this.seats.get(client.sessionId);
    if (seat == null) {
      if (this.spectators.delete(client.sessionId)) this.pushViews();
      this.spectatorNames.delete(client.sessionId);
      this.spectatorMeta.delete(client.sessionId);
      this.messageGuard.forget(client.sessionId);
      this.giftBusy.delete(client.sessionId);
      this.lastReconnectAt.delete(client.sessionId);
      this.takeoverPending.delete(client.sessionId);
      return;
    }
    const dropSid = client.sessionId;
    const takeOver = () => {
      this.abandoned.add(seat);
      this.logEvent(`${this.nameOfSeat(seat)} bağlantısı koptu — bot devraldı (3 dk içinde dönebilir)`);
      this.afterChange();
    };
    if (this.game) this.startDropGrace(seat, dropSid, takeOver); else takeOver();
    const uid = this.seatUsers.get(seat);
    const mode = (this.metadata as any)?.mode ?? 'solo';
    const tableNo = Number((this.metadata as any)?.table) || 1;
    const reservation = this.presenceLeases.reserve(client.sessionId, uid, tableNo, this.presenceMode(), !!this.game);
    try {
      const back = await this.allowReconnection(client, reconnectWindowSec());
      console.log(`[TavlaRoom.onDrop-SUCCESS] seat=${seat} geri döndü`);
      if (!this.presenceLeases.owns(client.sessionId, reservation)) return;
      this.presenceLeases.restore(client.sessionId, uid, tableNo, this.presenceMode(), !!this.game);
      const quietBack = this.cancelDropGrace(seat);
      this.abandoned.delete(seat);
      try { back.send('seat', { seat }); } catch { /* yoksay */ }
      if (!quietBack) this.logEvent(`${this.nameOfSeat(seat)} masaya geri döndü`);
      this.afterChange();
    } catch (e: any) {
      console.log(`[TavlaRoom.onDrop-EXPIRED] seat=${seat}: ${e?.message ?? e}`);
      if (!this.presenceLeases.owns(client.sessionId, reservation)) return;
      if (this.cancelDropGrace(seat)) takeOver();
      this.presenceLeases.stop(client.sessionId);
      // KALKAN-2: pencere doldu dese de bu sessionId hala BAGLIYSA (yaris) koltuga dokunma.
      const live = this.clients.find(c => c.sessionId === client.sessionId && hasOpenTransport(c));
      if (live) {
        this.onReconnect(live);
        console.log(`[TavlaRoom.onDrop-EXPIRED] client CANLI -> koltuk korunuyor (stale)`);
        return;
      }
      this.cleanupSeat(client.sessionId, seat); // oyun başladıysa kalıcı bot; beklemede koltuk boşalır
      if (!this.game) this.abandoned.delete(seat);
      this.pushViews();
    }
  }

  onReconnect(client: Client) {
    const wasReserved = this.seats.has(client.sessionId);
    if (wasReserved) {
      const returningSeat = this.seats.get(client.sessionId)!;
      this.presenceLeases.restore(client.sessionId, this.seatUsers.get(returningSeat), Number((this.metadata as any)?.table) || 1, this.presenceMode(), !!this.game);
      const quiet = this.cancelDropGrace(returningSeat);
      if (!quiet) this.logEvent(`${this.nameOfSeat(returningSeat)} masaya geri dondu - kontrol oyuncuya gecti`);
    }
    this.lastReconnectAt.set(client.sessionId, Date.now());
    const seat = this.seats.get(client.sessionId);
    console.log(`[TavlaRoom.onReconnect] seat=${seat}`);
    if (seat == null) return;
    this.abandoned.delete(seat);
    try { client.send('seat', { seat }); } catch { /* yoksay */ }
    this.afterChange();
  }

  onLeave(client: Client, _code?: number) {
    // KALKAN-3: reconnect'ten hemen sonra ESKI socket kapanisi onLeave (4002 vb.) olarak da
    // dusebiliyor — kalkan-1 onDrop'u kesince ayni hayalet buradan sizip koltugu siliyordu.
    // KASITLI cikis (4000 consented) etkilenmez.
    if (_code !== 4000 && this.clients.some(c => c !== client && c.sessionId === client.sessionId && hasOpenTransport(c))) {
      console.log(`[TavlaRoom.onLeave] STALE leave (reconnect taze, code=${_code}) -> yok sayildi sid=${client.sessionId}`);
      return;
    }

    console.log(`[TavlaRoom.onLeave] sessionId=${client.sessionId} code=${_code}`);
    const seat = this.seats.get(client.sessionId);
    if (seat != null) this.cancelDropGrace(seat);
    if (seat == null) {
      if (this.spectators.delete(client.sessionId)) this.pushViews();
      this.spectatorNames.delete(client.sessionId);
      this.spectatorMeta.delete(client.sessionId);
      this.messageGuard.forget(client.sessionId);
      this.giftBusy.delete(client.sessionId);
      this.lastReconnectAt.delete(client.sessionId);
      this.takeoverPending.delete(client.sessionId);
      return;
    }
    if (!this.game) {
      this.abandoned.delete(seat);
      this.cleanupSeat(client.sessionId, seat);
      this.pushViews();
      return;
    }
    this.abandoned.add(seat); // kalıcı
    this.logEvent(`${this.nameOfSeat(seat)} oyundan çıktı — yerini bot aldı`);
    this.cleanupSeat(client.sessionId, seat);
    this.afterChange();
  }

  private cleanupSeat(sessionId: string, seat: number) {
    // 19.11: oyun sürerken koltuk KALICI bota geçiyor (çıkış / dönüş süresi doldu) → oyuncunun salon-botu maç
    // kimliğini serbest bırak; yoksa bu maç bitene kadar başka masada (başka oyunda) oyun başlatamıyordu. Hesaplaşma aynı.
    { const leaver = this.seatUsers.get(seat); if (this.game && leaver) void this.population?.releaseHuman(leaver).catch((e: any) => console.warn('[population] releaseHuman:', e?.message)); }
    if (this.seats.get(sessionId) !== seat) return;
    this.presenceLeases.stop(sessionId);
    const uid = this.seatUsers.get(seat);
    if (uid) this.presenceLeases.release(sessionId, uid, Number((this.metadata as any)?.table) || 1, this.presenceMode());
    this.messageGuard.forget(sessionId);
    this.giftBusy.delete(sessionId);
    this.lastReconnectAt.delete(sessionId);
    this.takeoverPending.delete(sessionId);
    this.seats.delete(sessionId);
    this.seatUsers.delete(seat);
    this.seatNames.delete(seat);
    this.seatMeta.delete(seat);
    this.spectatorMeta.delete(sessionId);
    this.rematchVotes.delete(seat);
    this.readyGate.noteLeft(seat);
    if (!this.game) this.readyGate.reset();
    if (this.seats.size === 0) this.readyGate.clearBans(); // masa boşaldı → atma yasakları düşer
    this.cancelShortStartCountdown();
    if (this.game?.matchEnded) {
      this.abandoned.delete(seat);
      void this.maybeStartRematch();
    }
    this.scheduleBotOnlyClose();
  }

  /** Aynı doğrulanmış hesap, koltuğu 180 sn reconnect beklemesindeyken reconnect token'ı OLMADAN
   *  (yeni oturum: join retry'si yarıda kaldı, uygulama verisi silindi, başka cihaz) aynı masaya
   *  dönerse İZLEYİCİYE DÜŞÜRME: eski bekleme iptal edilir, koltuk yeni oturuma devredilir.
   *  Eski oturum hâlâ bağlı görünse bile (ağ değişimi / ölü soket) koltuk yeni oturuma geçer, eski 4001 ile kapanır.
   *  Yalnız İZLE ile gelindiyse izleyici olunur. */
  private reclaimDroppedSeat(client: Client, existing: ExistingUserSeat, options: any): boolean {
    if (options?.spectate === true || options?.spectate === 'true') return false;
    const oldSessionId = existing.sessionId;
    if (oldSessionId === client.sessionId) return false;
    // AĞ DEĞİŞİMİ / UYGULAMA YENİDEN AÇILIŞI: eski bağlantı sunucuda hâlâ açık görünebilir (ölü soket ~15 sn'de
    // sezilir). Aynı doğrulanmış hesap yeni oturumla geldiyse "son giren kazanır": koltuk yeni oturuma geçer,
    // eski bağlantı 4001 ile kapatılır. (Eskiden yeni giriş İZLEYİCİ oluyor, koltuk bota kalıyordu.)
    const live = this.clients.find(c => c.sessionId === oldSessionId);
    const hold = live ? null : pendingReconnection(this, oldSessionId);
    if (!live && !hold) return false;
    const seat = existing.seat;
    // Lease'i önce durdur: eski onDrop'un await'i reddedilince owns()=false görür ve koltuğa dokunmaz.
    this.presenceLeases.stop(oldSessionId);
    this.seats.delete(oldSessionId);
    this.seats.set(client.sessionId, seat);
    this.messageGuard.forget(oldSessionId);
    this.giftBusy.delete(oldSessionId);
    this.lastReconnectAt.delete(oldSessionId);
    this.takeoverPending.delete(oldSessionId);
    this.abandoned.delete(seat);
    if (hold) hold.reject(new Error('seat_reclaimed_by_new_session'));
    if (live) {
      console.log(`[TavlaRoom.onJoin] ayni uid yeni oturumla geldi, eski baglanti canli -> devralma old=${oldSessionId}`);
      try { live.leave(4001, 'Bu hesap baska bir baglantidan masaya girdi.'); } catch { /* yoksay */ }
    }
    this.presenceLeases.restore(client.sessionId, this.seatUsers.get(seat), Number((this.metadata as any)?.table) || 1, this.presenceMode(), !!this.game);
    console.log(`[TavlaRoom.onJoin] ayni uid yeni oturumla dondu -> koltuk ${seat} devredildi old=${oldSessionId} new=${client.sessionId}`);
    this.logEvent(`${this.nameOfSeat(seat)} masaya geri döndü — kontrol oyuncuya geçti`);
    client.send('seat', { seat });
    this.afterChange();
    return true;
  }

  /** Oyun kurulurken koltukta OYNAYABİLECEK bağlı insan yoksa (giriş ücreti alınırken kalktı ya da
   *  bekleme/rövanş sırasında düştü) koltuk HEMEN bota geçer; dönen oyuncuya onReconnect kontrolü verir. */
  private abandonUnattendedSeatsAtStart() {
    if (!this.game) return;
    const connected = new Set(this.clients.map((c) => c.sessionId));
    const bots = [...this.adminBots.keys(), ...(this.population?.seats() ?? [])];
    for (const seat of seatsWithoutLivePlayer(this.humanSeats, this.seats, connected, bots)) {
      this.cancelDropGrace(seat); // 19.11: tolerans sürüyorsa burada hemen bot devralır (çift kayıt yok)
      if (!this.abandoned.has(seat)) this.logEvent(`${this.nameOfSeat(seat)} masada değil — bot devraldı`);
      this.abandoned.add(seat);
    }
  }

  /* ── 6.9 HAZIR SİSTEMİ + MASADAN ATMA (readyGate.ts) ── */
  /** 18.11: maç bittiğinde masada oturan gerçek oyuncular (yarıda çıkan haftalık puan / Kahve Saati almaz). */
  private presentUserIds(): string[] {
    const out: string[] = [];
    for (const seat of this.seats.values()) { const uid = this.seatUsers.get(seat); if (uid) out.push(uid); }
    return out;
  }
  private readyGateActive(): boolean { return this.readyGate.active(this.seats.keys()); }
  private seatedHumanSeats(): number[] { return [...new Set(this.seats.values())]; }
  private tableIsFull(): boolean { return this.seats.size + this.adminBots.size + (this.population?.size ?? 0) >= this.humanSeats.length; }

  /** Geri sayım başlayabilir mi? Eski istemci varsa her zaman evet (otomatik başlangıç). */
  private readyGateOpen(): boolean {
    if (!this.readyGateActive()) { if (this.readyGate.inPhase) this.readyGate.reset(); return true; }
    const allReady = this.readyGate.allReady(this.seatedHumanSeats());
    const botSeats = [...(this.population?.seats() ?? []), ...this.adminBots.keys()];
    if (this.readyGate.enter()) {
      if (!allReady) {
        this.broadcast('tableFull', { timeoutMs: this.readyGate.msLeft() });
        this.logEvent('Masa doldu — oyun için herkes HAZIR demeli');
      }
      // Canlı botlar insan gibi birkaç saniyede HAZIR der (ekranda gri kalmasınlar).
      this.readyGate.scheduleBots(botSeats, () => this.pushViews());
    }
    if (allReady) for (const s of botSeats) this.readyGate.ready.add(s); // insanlar hazırsa botlar beklemez
    return allReady;
  }

  private handlePreReady(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (seat == null || this.game || this.entryStarting || this.startTimer) return;
    if (!this.readyGateActive() || !this.tableIsFull() || !this.readyGate.inPhase) {
      client.send('sitError', { reason: 'Masa dolmadan HAZIR denemez.' }); return;
    }
    if (this.readyGate.ready.has(seat)) return;
    this.readyGate.ready.add(seat);
    this.startGameIfReady();
    this.pushViews();
  }

  /** 20 sn doldu: HAZIR demeyenler izleyiciye düşer, hazırlar sıfırlanır. */
  private onReadyTimeout() {
    if (this.game || this.entryStarting || this.startTimer || this.disposed) return;
    if (!this.readyGateActive() || !this.tableIsFull()) { this.readyGate.reset(); this.pushViews(); return; }
    const lazy = [...this.seats.entries()].filter(([, s]) => !this.readyGate.ready.has(s));
    for (const [sid, s] of lazy) this.standToSpectator(sid, s, 'readyTimeout', 'Süresinde HAZIR demediğin için masadan kaldırıldın.');
    this.readyGate.reset();
    this.pushViews();
  }

  private standToSpectator(sessionId: string, seat: number, kind: string, reason: string) {
    const client = this.clients.find((c) => c.sessionId === sessionId);
    const name = this.seatNames.get(seat) ?? `Oyuncu ${seat + 1}`;
    const meta = this.seatMeta.get(seat);
    this.logEvent(`${name} masadan kaldırıldı`);
    this.cleanupSeat(sessionId, seat);
    if (!client) return;
    this.spectators.add(sessionId);
    this.spectatorNames.set(sessionId, name);
    if (meta) this.spectatorMeta.set(sessionId, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden });
    client.send('seat', { seat: -1 });
    client.send(kind, { reason });
  }

  /** Masa sahibi, oyun başlamadan (bekleme/hazır fazı) bir oyuncuyu atar; atılan 10 dk oturamaz. */
  private handleKick(client: Client, raw: any) {
    const seat = this.seats.get(client.sessionId);
    if (seat == null) return;
    if (this.game || this.entryStarting || this.startTimer) { client.send('sitError', { reason: 'Oyun başlarken masadan çıkarılamaz.' }); return; }
    if (!this.readyGateActive()) return;
    if (this.readyGate.ownerSeat(this.seats.values()) !== seat) { client.send('sitError', { reason: 'Yalnız masa sahibi oyuncu çıkarabilir.' }); return; }
    let msg: any = raw;
    if (typeof raw === 'string') { try { msg = JSON.parse(raw); } catch { msg = {}; } }
    const target = Number(msg?.seat);
    if (!Number.isInteger(target) || target === seat) return;
    const entry = [...this.seats.entries()].find(([, s]) => s === target);
    if (!entry) return;
    const uid = this.seatUsers.get(target);
    if (uid) this.readyGate.ban(uid);
    this.standToSpectator(entry[0], target, 'kicked', 'Masa sahibi seni masadan çıkardı. 1 dakika bu masaya oturamazsın.');
    this.readyGate.reset();
    this.pushViews();
  }

  private kickBanReason(uid: string | null | undefined): string | null {
    const ms = this.readyGate.banLeftMs(uid);
    return ms > 0 ? `Bu masadan çıkarıldın; ${Math.ceil(ms / 1000)} sn sonra tekrar oturabilirsin.` : null;
  }

  /** Geri sayım sürerken koltuk boşalırsa sayacı iptal et: sonra oturan oyuncu tam geri sayımla başlasın. */
  private cancelShortStartCountdown() {
    if (this.game || this.entryStarting || !this.startTimer) return;
    if (this.seats.size + this.adminBots.size + (this.population?.size ?? 0) >= this.humanSeats.length) return;
    clearTimeout(this.startTimer); this.startTimer = null;
    if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
    this.startAt = 0;
  }

  /** Gerçek oyuncu kalmadığında botların kendi kendine oynadığı zombi masayı lobby'den kaldır. */
  private scheduleBotOnlyClose() {
    if (this.population?.size && !this.population.isDisposed) return;
    if (this.closingBotOnly || this.seats.size > 0) return;
    this.closingBotOnly = true;
    setTimeout(() => {
      if (this.seats.size > 0) { this.closingBotOnly = false; return; }
      console.log('[TavlaRoom] gerçek oyuncu kalmadı -> oda kapatılıyor');
      void this.disconnect().catch((e: any) => console.warn('[TavlaRoom] bot-only close:', e?.message ?? e));
    }, 0);
  }

  private sessionOfSeat(seat: number): string | null {
    for (const [sid, st] of this.seats) if (st === seat) return sid;
    return null;
  }
  private sendToSeat(seat: number, type: string, msg: any) {
    const sid = this.sessionOfSeat(seat);
    const c = sid ? this.clients.find(x => x.sessionId === sid) : null;
    try { c?.send(type, msg); } catch { /* yoksay */ }
  }
  /** 21.11 AFK süresi doldu: masadan çıkar (kalıcı bot; katılım ödülleri verilmez). */
  private removeAfkSeat(seat: number) {
    if (!this.game || this.game.matchEnded) return;
    const sid = this.sessionOfSeat(seat);
    this.logEvent(`${this.nameOfSeat(seat)} 3 dk içinde masaya dönmedi — masadan çıkarıldı`);
    this.abandoned.add(seat);
    if (!sid) { this.afterChange(); return; }
    const c = this.clients.find(x => x.sessionId === sid);
    if (c) {
      try { c.send('afkRemoved', { reason: 'afk' }); } catch { /* yoksay */ }
      try { c.leave(4000); return; } catch { /* düşerse aşağıda temizle */ }
    }
    this.cleanupSeat(sid, seat);
    this.afterChange();
  }

  private nameOfSeat(seat: number): string {
    return this.game?.players?.[seat]?.name ?? this.seatNames.get(seat) ?? 'Oyuncu';
  }

  private logEvent(msg: string) {
    if (this.game) this.game.matchLog.push(msg);
    else this.preLog.push(msg);
  }

  /* ── ÇANAK: MARS yapan insan ortak politika sansiyla çanağı patlatır.
     Modal GARANTİSİ: patlama bilgisi SEQ'li olarak view'a da yazılır — broadcast kaçsa bile
     (yarış/yeniden bağlanma) client sonraki push'ta sequence artışını görüp modalı açar. ── */
  private canakGame = -1;        // oyun başına TEK kontrol
  private canakAmount = 0;       // gösterge (bellek kopyası; view'a gider)
  private canakSeq = 0;          // patlama sayacı (view garantisi)
  private canakWin: { seat: number; name: string; amount: number } | null = null;

  private refreshCanak() { fetchCanak('tavla').then((v) => { this.canakAmount = v; this.pushViews(); }).catch(() => {}); }

  private maybeCanak() {
    if (!this.matchRewardsEligible) return;
    if (!this.game || this.canakGame === this.game.gameNumber) return;
    this.canakGame = this.game.gameNumber;
    // Ücretsiz/antrenman masası (bahis 0) çanağı PATLATAMAZ — sürpriz ekonomi sızıntısı olmaz.
    if (this.bet <= 0) { this.refreshCanak(); return; }
    const w = this.game.gameWinner;
    const uid = w >= 0 ? this.seatUsers.get(w) : undefined;
    const p = tavlaCanakChance(this.game.mars);
    if (!uid || p <= 0 || Math.random() >= p) { this.refreshCanak(); return; }
    canakBurst('tavla', uid, this.seatNames.get(w) ?? '').then((amt) => {
      if (amt <= 0 || !this.game) { this.refreshCanak(); return; }
      this.canakAmount = 0;
      const name = this.seatNames.get(w) ?? `Oyuncu ${w + 1}`;
      this.canakSeq += 1;
      this.canakWin = { seat: w, name, amount: amt };
      this.game.matchLog.push(`🏺 ÇANAK PATLADI! ${name} ${amt} çip kazandı!`);
      this.broadcast('canak', { seat: w, name, amount: amt, seq: this.canakSeq });
      this.pushViews();
    }).catch(() => {});
  }

  /* ── OYUN AKIŞI: her değişimden sonra tek yerden zamanla ── */

  private afterChange() {
    if (!this.populationCanPlay()) { this.pausePopulationTimers(); this.pushViews(); return; }
    // SIRA ÖNEMLİ: önce zamanlayıcı (turnDeadlineAt) KURULUR, sonra push — aksi halde view
    // eski deadline ile gider (sayaç insan sırasında çıkmaz / yanlış koltukta görünür).
    if (!this.game) { this.pushViews(); return; }
    if (this.game.gameEnded || this.game.matchEnded) this.maybeCanak();
    if (this.game.matchEnded) {
      this.afk.reset();
      this.settleOnce(); this.clearTurnTimers(); this.turnDeadlineAt = 0;
      this.pushViews(); return;
    }
    if (this.game.gameEnded) {
      this.clearTurnTimers(); this.turnDeadlineAt = 0;
      if (!this.gameTimer) {
        this.gameTimer = setTimeout(() => {
          this.gameTimer = null;
          if (!this.game || this.game.matchEnded || !this.populationCanPlay()) return;
          startNextGame(this.game);
          this.afterChange();
        }, this.GAME_END_MS);
      }
      this.pushViews(); return;
    }
    const presentationMs = this.presentation.observe(this.game, Date.now());
    if (presentationMs > 0) {
      this.clearTurnTimers(); this.turnDeadlineAt = 0;
      if (!this.presentationTimer) this.presentationTimer = setTimeout(() => {
        this.presentationTimer = null;
        this.afterChange();
      }, presentationMs);
      this.pushViews(); return;
    }
    this.scheduleTurn();
    this.pushViews();
  }

  private clearTurnTimers() {
    if (this.botTimer) { clearTimeout(this.botTimer); this.botTimer = null; }
    if (this.humanTimer) { clearTimeout(this.humanTimer); this.humanTimer = null; }
    this.timerContext = '';
  }

  private scheduleTurn() {
    if (!this.populationCanPlay()) return;
    if (!this.game || this.game.gameEnded || this.game.matchEnded) return;
    const responder = this.game.pendingResign >= 0 ? 1 - this.game.pendingResign
      : this.game.pendingDouble >= 0 ? 1 - this.game.pendingDouble : this.game.turn;
    const bot = this.game.players[responder]!.isBot || this.abandoned.has(responder);
    const context = `${this.game.gameNumber}:${this.game.turn}:${this.game.pendingResign}:${this.game.pendingDouble}:${bot}`;
    // A human gets one deadline per turn, not a fresh budget per checker/undo/roll.
    // Response windows and bot takeover have their own context; bot steps still reschedule.
    if (this.humanTimer && this.timerContext === context) return;
    this.clearTurnTimers();
    this.timerContext = context;

    // ── TESLİM CEVABI BEKLENİYOR: rakip kabul ederse oyun olsun, reddederse oyun sürer ──
    if (this.game.pendingResign >= 0) {
      const responder = 1 - this.game.pendingResign;
      const rp = this.game.players[responder]!;
      const rBot = rp.isBot || this.abandoned.has(responder);
      if (rBot) {
        this.turnDeadlineAt = 0;
        this.botTimer = setTimeout(() => {
          this.botTimer = null;
          if (!this.populationCanPlay()) return;
          if (!this.game || this.game.pendingResign < 0) { this.afterChange(); return; }
          const accept = shouldAcceptResign(this.game, responder);
          applyTavlaMove(this.game, responder, { t: accept ? 'acceptResign' : 'declineResign' });
          this.afterChange();
        }, 1400);
      } else {
        const ms = 20000 + this.TURN_GRACE_MS;
        this.turnDeadlineAt = Date.now() + ms;
        this.humanTimer = setTimeout(() => {
          this.humanTimer = null;
          if (!this.populationCanPlay()) return;
          if (!this.game || this.game.pendingResign < 0) { this.afterChange(); return; }
          applyTavlaMove(this.game, responder, { t: 'acceptResign' }); // süre doldu → oyun olsun
          this.logEvent(`${this.nameOfSeat(responder)} süresi doldu — teslim kabul sayıldı`);
          this.afterChange();
        }, ms);
      }
      return;
    }

    // ── KATLAMA CEVABI BEKLENİYOR: cevap verecek olan rakip (teklif eden DEĞİL) ──
    if (this.game.pendingDouble >= 0) {
      const responder = 1 - this.game.pendingDouble;
      const rp = this.game.players[responder]!;
      const rBot = rp.isBot || this.abandoned.has(responder);
      if (rBot) {
        this.turnDeadlineAt = 0;
        this.botTimer = setTimeout(() => {
          this.botTimer = null;
          if (!this.populationCanPlay()) return;
          if (!this.game || this.game.pendingDouble < 0) { this.afterChange(); return; }
          const take = shouldTakeDouble(this.game, responder);
          applyTavlaMove(this.game, responder, { t: take ? 'takeDouble' : 'dropDouble' });
          this.afterChange();
        }, 1400);
      } else {
        const ms = 10000 + this.TURN_GRACE_MS; // insan cevap penceresi: 10 sn (kullanıcı kuralı)
        this.turnDeadlineAt = Date.now() + ms;
        this.humanTimer = setTimeout(() => {
          this.humanTimer = null;
          if (!this.populationCanPlay()) return;
          if (!this.game || this.game.pendingDouble < 0) { this.afterChange(); return; }
          applyTavlaMove(this.game, responder, { t: 'dropDouble' }); // süre doldu → RED
          this.logEvent(`${this.nameOfSeat(responder)} süresi doldu — katlama RED sayıldı`);
          this.afterChange();
        }, ms);
      }
      return;
    }

    const turn = this.game.turn;
    const p = this.game.players[turn]!;
    const botLike = p.isBot || this.abandoned.has(turn);
    if (botLike) {
      this.turnDeadlineAt = 0;
      // Bot ADIM ADIM: önce (yerinde görürse) KATLAMA, sonra zar (görünür), sonra tek tek hamleler.
      this.botTimer = setTimeout(() => {
        this.botTimer = null;
        if (!this.populationCanPlay()) return;
        if (!this.game || this.game.gameEnded || this.game.turn !== turn) { this.afterChange(); return; }
        if (this.game.phase === 'roll') {
          if (shouldOfferDouble(this.game, turn)) applyTavlaMove(this.game, turn, { t: 'double' });
          else applyTavlaMove(this.game, turn, { t: 'roll' });
        } else {
          const s = bestTavlaStep(this.game, turn);
          if (s) applyTavlaMove(this.game, turn, { t: 'move', from: s.from, die: s.die });
          else autoTavlaMove(this.game, turn); // güvenlik (motor sıra geçirir)
        }
        this.afterChange();
      }, this.STEP_MS);
    } else {
      const ms = Math.max(8000, this.game.rules.turnTimerSeconds * 1000) + this.TURN_GRACE_MS;
      this.turnDeadlineAt = Date.now() + ms;
      this.humanTimer = setTimeout(() => {
        this.humanTimer = null;
        if (!this.populationCanPlay()) return;
        if (!this.game || this.game.gameEnded || this.game.turn !== turn) { this.afterChange(); return; }
        autoTavlaMove(this.game, turn);
        this.logEvent(`${this.nameOfSeat(turn)} süresi doldu — otomatik oynandı`);
        this.afk.timedOut(turn);
        this.afterChange();
      }, ms);
    }
  }

  private settleOnce() {
    if (this.settled || !this.game) return;
    this.settled = true;
    const winnerSeat = this.game.matchScore[0]! >= this.game.rules.targetScore ? 0 : 1;
    this.rematchVotes.clear();
    if (this.population?.hasMatch) {
      this.settlePromise = this.population.finish(winnerSeat)
        .then(() => {
          this.pushViews();
          // 6.9: canlı botlu masada da gerçek oyuncu haftalık puan + Kahve Saati alır (botlar hariç)
          const pHands = Number(this.game?.rules?.targetScore) || 1;
          void populationMatchExtras(this.population?.lastMatch ?? null, pHands, undefined, this.presentUserIds(), this.matchStartedAt || undefined)
            .then((extras) => { if (extras.length) this.broadcast('matchExtras', { extras }); })
            .catch((e: any) => console.warn('[population] extras:', e?.message));
        })
        .catch((e: any) => { this.settled = false; console.error('[population] settlement pending:', e?.message); });
      return;
    }
    this.settlePromise = settleMatch({
      seatUsers: this.seatUsers,
      winnerSeat,
      bet: this.bet,
      teamMode: false,
      totalSeats: 2, // tavla 1v1 — pot = 2×bet (bot bahsi sanal; ECONOMY §4)
      game: 'tavla', // çanak hedefi
      entryHousePaid: this.entryCanakCharged,
      matchRewardsEligible: this.matchRewardsEligible,
      progressionKey: this.matchProgressionKey,
      presentUserIds: this.presentUserIds(),
      startedAt: this.matchStartedAt || undefined,
      hands: this.game.rules.targetScore,
      onExtras: (extras) => this.broadcast('matchExtras', { extras }),
    }).then((awards) => { this.broadcastProgression(awards); return this.refreshCanak(); }) // maç sonu sonrası masa içi çanak göstergesi tazelensin
      .catch((e) => console.error('[TavlaRoom.settle] hata:', e?.message));
  }

  private broadcastProgression(awards: MatchProgressionAward[] | void) {
    if (!Array.isArray(awards) || awards.length === 0) return;
    for (const a of awards) {
      if (!a || !a.userId || a.xp <= 0) continue;
      this.broadcast('progression', {
        seat: a.seat,
        user_id: a.userId,
        xp: a.xp,
        won: a.won,
        level_before: a.levelBefore,
        level_after: a.levelAfter,
      });
    }
  }

  private async handleReady(seat: number) {
    if (!this.game?.matchEnded || this.rematchStarting) return;
    if (!this.settled) this.settleOnce();
    this.rematchVotes.add(seat);
    this.pushViews();
    await this.maybeStartRematch();
  }

  private async maybeStartRematch() {
    if (!this.game?.matchEnded || this.rematchStarting) return;
    const occupied = new Set(this.seats.values());
    const required = this.humanSeats.filter((seat) => occupied.has(seat));
    if (required.length === 0 || !required.every((seat) => this.rematchVotes.has(seat))) return;

    this.rematchStarting = true;
    try {
      if (this.settlePromise) await this.settlePromise;
      await this.newMatch();
    } catch (e: any) {
      console.error('[TavlaRoom] hazır/yeni maç hata:', e?.message);
      this.pushViews();
    } finally {
      this.rematchStarting = false;
    }
  }

  private prepareRematchCountdown() {
    this.readyGate.seed(this.rematchVotes); // 6.9: maç sonu HAZIR oyu yeni maçın hazırıdır
    this.population?.resetMatch();
    this.rematchVotes.clear();
    this.clearTurnTimers();
    if (this.startTimer) { clearTimeout(this.startTimer); this.startTimer = null; }
    if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
    this.startAt = 0;
    this.preLog = ['Tüm hazır oyuncular onay verdi — yeni maç hazırlanıyor'];
    this.game = null;
    this.settled = false;
    this.settlePromise = null;
    this.entryCanakCharged = false;
    this.matchRewardsEligible = false;
    this.canakGame = -1;
    this.abandoned.clear();
    this.cfg.seed = Date.now() % 2147483647;
    this.startGameIfReady();
    if (!this.startTimer && !this.game) this.pushViews();
  }

  private async newMatch() {
    this.prepareRematchCountdown();
  }

  /* ── GÖRÜNÜM ── */

  private pushViews() {
    const waiting = !this.game;
    // 18.11: 'starting' yalnız geri sayım GERÇEKTEN sürerken (Hazır fazında masa dolu ama sayaç yok → istemci HAZIR panelini çizer)
    const starting = waiting && this.seats.size + this.adminBots.size + (this.population?.size ?? 0) >= this.humanSeats.length && !!this.startTimer;
    const filled = new Set(this.seats.values());
    const seated = [0, 1].map((s) => ({
      seat: s,
      human: this.humanSeats.includes(s),
      filled: this.humanSeats.includes(s) ? (filled.has(s) || this.adminBots.has(s) || (this.population?.has(s) ?? false)) : true,
      name: this.humanSeats.includes(s) ? (this.seatNames.get(s) ?? null) : 'Bot',
      bot: this.adminBots.has(s) || undefined,
    }));
    for (const row of seated) this.population?.decorate(row);
    const specClients = this.clients.filter((c) => this.seats.get(c.sessionId) == null);
    const specList = specClients.map((c) => this.spectatorNames.get(c.sessionId) ?? 'İzleyici');
    const specRoles = specClients.map((c) => {
      const m = this.spectatorMeta.get(c.sessionId);
      return displayProfileRole(m?.role ?? 'normal', m?.adminBadgeHidden === true);
    });
    const specGenders = specClients.map((c) => this.spectatorMeta.get(c.sessionId)?.gender ?? '');
    const decorate = (v: any) => {
      if (Array.isArray(v.players))
        for (const s of v.players) {
          const m = this.seatMeta.get(s.seat);
          if (m) { s.role = m.role; s.gender = m.gender; s.admin_badge_hidden = m.adminBadgeHidden === true; s.name_style = m.nameStyle ?? ''; }
          s.uid = this.seatUsers.get(s.seat) ?? ''; // profil tıklaması (public kimlik)
          s.abandoned = this.abandoned.has(s.seat);
          if (s.abandoned) s.isBot = true;
          this.population?.decorate(s);
        }
      v.spectators = specList;
      v.spectatorRoles = specRoles;
      v.spectatorGenders = specGenders;
      v.waitingForPlayers = waiting;
      v.bet = this.bet; // masanın GERÇEK bahsi
      if (waiting && this.cfg?.rules) {
        const r: any = this.cfg.rules;
        v.targetScore = r.targetScore ?? v.targetScore;
        v.turnTimerSeconds = r.turnTimerSeconds ?? v.turnTimerSeconds;
      }
      v.starting = starting;
      v.seated = seated;
      v.startMs = starting ? Math.max(0, this.startDelay - (Date.now() - this.startAt)) : 0;
      v.turnMs = this.turnDeadlineAt > 0 ? Math.max(0, this.turnDeadlineAt - Date.now() - this.TURN_GRACE_MS) : 0; // görünen sayaç: tolerans hariç
      v.preLog = waiting ? this.preLog.slice(-30) : [];
      v.rematchVotes = [...this.rematchVotes]; // maç sonu TEKRAR OYNA oy listesi
      v.readyGate = this.readyGateActive();
      v.readySeats = [...this.readyGate.ready];
      v.readyMs = this.readyGate.msLeft();
      v.ownerSeat = this.readyGate.ownerSeat(this.seats.values());
      v.startTotalMs = this.startDelay;
      v.canak = this.canakAmount;              // 🏺 çanak göstergesi
      // Patlama GARANTİSİ: seq artışını gören client modalı açar (broadcast kaçsa bile).
      v.canakSeq = this.canakSeq;
      v.canakWinSeat = this.canakWin?.seat ?? -1;
      v.canakWinName = this.canakWin?.name ?? '';
      v.canakWinAmount = this.canakWin?.amount ?? 0;
    };
    this.clients.forEach((c) => {
      const seat = this.seats.get(c.sessionId);
      const v: any = tavlaViewFor(this.game, seat == null ? -1 : seat);
      decorate(v);
      sendView(c, JSON.stringify(v), this.zvSessions.has(c.sessionId));
    });
  }

  onDispose() {
    this.offCanakNews?.(); this.offCanakNews = null; // 21.11
    this.afk.reset();
    this.readyGate.dispose();
    this.disposed = true;
    if (this.populationHeartbeat) { clearInterval(this.populationHeartbeat); this.populationHeartbeat = null; }
    this.pausePopulationTimers();
    this.presenceLeases.dispose();
    this.messageGuard.clear();
    this.giftBusy.clear();
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
    if (this.gameTimer) clearTimeout(this.gameTimer);
    this.clearTurnTimers();
    console.log('[TavlaRoom] dispose');
    return this.population?.dispose();
  }
}

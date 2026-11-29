import { sendView, wantsCompressedViews } from '../viewWire';
import { busyHumanFromEntryError, BUSY_ELSEWHERE_REASON, maintenanceBlock } from '../gameMaintenance';
import { Room, Client } from '@colyseus/core';
import { ReadyGate, READY_START_MS } from '../readyGate';
import { populationMatchExtras } from '../populationExtras';
import { reconnectWindowSec } from '../reconnectWindow';
import { TABLE_BETS } from '../tableBets';
import { SeatPresenceLeases, hasOpenTransport, pendingReconnection } from '../seatPresenceLease';
import { applySorguTimeout } from '../../../packages/engine/src/game';
import { DEFAULT_RULES } from '../../../packages/engine/src/rules';
import { clearHandOrder, reconcileHandOrder } from '../clientView';
import { CmdError } from '../gameCommands';
import { requireVerifiedUser, settleMatch, isGameBanned, isChatBanned, filterChatText, keepSeatPresence, deductDiamonds, canakBurst, fetchCanak, deductEntry, refundEntryOnce, normalizeRoomBet, normalizeRoomOption, authUserIdFromClient, resolveClientProfileMeta, entryHouseAmount, displayProfileRole } from '../supabase';
import { onCanakNews } from '../canakBus';
import type { MatchProgressionAward } from '../supabase';
import { payloadWithinLimit, RoomMessageGuard } from '../roomMessageGuard';
import { GIFT_DIAMONDS, GIFT_HOURS, GIFT_NAMES, normalizeGiftRequest, giftRecipientsAllowed } from '../gifts';
import { ExistingUserSeat, findExistingUserSeat, onlineHumanSeats, seatsWithoutLivePlayer, selectJoinSeat, selectSitSeat } from '../seatSelection';
import { ellibirCanakChance } from '../canakPolicy';
import { isOneRoundNoContest, shouldDeferEntryHouse } from '../noContest';
import { canUseReaction } from '../cosmetics';
import { ellibirRuntime } from '../cardRoomRuntime';
import { allHumanStartingRoster } from '../matchRewardEligibility';
import { PopulationRoomSession } from '../botPopulation/roomSession';
import { AfkGuard } from '../afkGuard';
import { PopulationStorage } from '../botPopulation/storage';
import { attachPopulationBinding, populationBetOption, requirePopulationClient, PopulationClientSupport, populationAdoptionPlan, handsInfo } from '../botPopulation/roomBinding';

/**
 * Bir MASA = bir oda. Engine state odada bellekte. Client protokolü (openSelected,
 * play, isle, continue, move...) gameCommands ile engine Move'a çevrilir.
 * Bot/sorgu adımları TEK TEK, her biri GECİKMELİ ayrı "view" olarak push edilir →
 * botların çekip atması istemcide animasyonlu görünür (Edge "frames" modelinin karşılığı).
 */
export class EllibirRoom extends Room {
  /** 'viewz' (sıkıştırılmış view) destekleyen oturumlar (reconnect aynı sessionId ile gelir). */
  private readonly zvSessions = new Set<string>();
  protected gameKey = '51';
  protected runtime = ellibirRuntime;
  private ihaleDeadline = 0;
  private ihaleDeadlineRevision = -1;
  private ihaleTimeoutStreak = new Map<number, number>();
  private ihaleAutoPilot = new Set<number>();
  private ihalePilotClients = new Set<string>();
  maxClients = 1;

  private game: any;
  private seats = new Map<string, number>();   // sessionId → koltuk
  private spectators = new Set<string>();      // sessionId → izleyici (koltuksuz, seat=-1)
  private spectatorNames = new Map<string, string>(); // sessionId → izleyici görünen ad (yazboz paneli için)
  private spectatorMeta = new Map<string, { gender: string; role: string; adminBadgeHidden: boolean }>(); // izleyici cinsiyet/rol (isim rengi/rozet için)
  private seatMeta = new Map<number, { gender: string; role: string; adminBadgeHidden: boolean; nameStyle?: string }>();        // koltuk → cinsiyet/rol (yazboz sol panel zengin gösterim)
  private humanSeats: number[] = [];
  private handEndTimer: NodeJS.Timeout | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  private startTick: NodeJS.Timeout | null = null;
  private sorguTimer: NodeJS.Timeout | null = null;   // insan sorgu kararı zaman aşımı (→ VER)
  private sorguDeadlineAt = 0;                         // sorgu sayacının biteceği an (client geri sayımı)
  private readonly SORGU_MS = 15000;                  // RULES.md 1.11: SORGU_SURESI = 15 sn
  private turnTimer: NodeJS.Timeout | null = null;    // ANA TUR zaman aşımı (insan sırası → otomatik bot hamlesi)
  private forceBotSeat: number | null = null;         // bu koltuk için TEK adım bot zorla (süre aşımı/takılma)
  // İnsan tur süresi (turnTimerSeconds) + GRACE: client kendi autopilot'ını süre dolunca oynatır;
  // server bu kadar EKSTRA bekleyip (client bağlıysa o oynasın) sonra zorla bot oynatır. Böylece
  // bağlı-ama-AFK insanda client autopilot devreye girer; KOPMUŞ insanda server kurtarır (oyun donmaz).
  // 21.11 AFK: 3 sıra üst üste süresinde oynamayan / uzaklaşan oyuncu 3 dk içinde dönmezse masadan çıkar.
  private afk = new AfkGuard({
    takeOver: (seat, msLeft) => {
      if (!this.game) return;
      const ab: number[] = Array.isArray(this.game.abandoned) ? this.game.abandoned : [];
      if (!ab.includes(seat)) this.logEvent(`${this.nameOfSeat(seat)} üst üste 3 sıra oynamadı — ${this.ihaleAutoPilot.has(seat) ? 'otomatik pilot' : 'bot devraldı'} (${Math.ceil(msLeft / 60000)} dk içinde dönmezse masadan çıkarılır)`);
      // İhale yeni istemci: otomatik pilot zaten oynuyor (GERİ AL ile döner) → koltuğu ayrıca bota vermeye gerek yok.
      if (!this.ihaleAutoPilot.has(seat)) this.setAbandoned(seat, true);
      this.sendToSeat(seat, 'afk', { msLeft });
      this.runEngine(); this.pushViews();
    },
    remove: (seat) => this.removeAfkSeat(seat),
  });
  private readonly TURN_GRACE_MS = 6000;
  // 19.11: sıra başına TEK süre (istemci de sayacı yalnız sıra el değiştirince sıfırlar).
  // Taş çekmek (draw→action) süreyi yeniden BAŞLATMAZ; sorgu bitince istemci gibi yeniden başlar.
  private turnArmedSeat = -1;
  private turnArmedHand = '';
  private turnDeadlineAt = 0;
  private readonly TURN_MIN_MS = 8000;                // rules süresi >0 ama çok küçükse taban
  private readonly TURN_NOLIMIT_SAFETY_MS = 90000;    // tur süresi KAPALI (0) iken yalnız anti-freeze tabanı
  private startAt = 0;                          // başlangıç geri sayımının başladığı an
  private readonly START_MS = 7000;            // masa dolunca → oyun başlangıç geri sayımı
  private startDelay = 7000;                    // bu geri sayımın toplam süresi (hazır sisteminde 3 sn)
  private readonly readyGate = new ReadyGate(() => this.onReadyTimeout());
  private busy = false;                        // runEngine yeniden-giriş kilidi
  private readonly STEP_MS = 850;              // bot adımları arası gecikme (animasyon)
  private cfg: any = null;                     // createGame opts (oyun tüm insanlar gelince kurulur)
  private seatUsers = new Map<number, string>(); // koltuk → Supabase userId (yalnız gerçek oyuncular)
  private seatNames = new Map<number, string>(); // koltuk → görünen ad (her oyuncu kendi adını yollar)
  private adminBots = new Map<number, string>(); // YÖNETİCİNİN eklediği botlar: koltuk → ad (test masaları)
  private bet = 0;                             // masa bahsi (maç sonu settle için)
  private settled = false;                     // çift settle koruması
  private entryCanakCharged = false;           // komisyon/çanak payı maç başında işlendi
  private matchRewardsEligible = false;
  private settlePromise: Promise<void> | null = null;
  private matchStartedAt = '';                 // 18.11: maç başlangıcı (Kahve Saati penceresi buna göre)
  private matchProgressionKey = '';            // XP idempotency key (per authoritative match)
  private rematchVotes = new Set<number>();    // maç sonu TEKRAR OYNA diyen insan koltukları
  private lastRematchVoters: number[] = [];     // 6.9: maç sonu HAZIR oyları → yeni maçın hazırı
  private rematchStarting = false;             // çift ücret/yeni-maç başlangıcı koruması
  private preStartAway = new Set<number>();    // oyun kurulmadan 'away' diyen koltuklar (oyun başlayınca bot devralır)

  private lastReconnectAt = new Map<string, number>();
  private takeoverPending = new Set<string>(); // TAKEOVER: zombiyi bilerek dusurduk, onDrop kalkanlari atlansin // STALE-DROP kalkanı (wifi→mobil geçişi)
  private readonly messageGuard = new RoomMessageGuard();
  private readonly giftBusy = new Set<string>();
  private closingBotOnly = false;
  private population: PopulationRoomSession | null = null;
  private populationHeartbeat: NodeJS.Timeout | null = null;
  private populationAccepting = true;
  private entryStarting = false;
  private disposed = false;
  private readonly populationClients = new PopulationClientSupport();

  // Process-only capability. Never read storage/owner/character options from client messages.
  bindPopulation(storage: PopulationStorage, owner: string, roomKey: string): PopulationRoomSession {
    if (!this.cfg || this.game || this.entryStarting || this.population || this.adminBots.size) throw new Error('population_bind_unavailable');
    const populationNames = new Set<number>();
    let wasPlayable = true;
    const population = new PopulationRoomSession(storage, owner, roomKey, this.gameKey === 'ihale' ? 'ihale' : '51', this.bet, {
      canReserve: seat => this.populationAccepting && !this.disposed && !this.game && !this.entryStarting
        && ![...this.seats.values()].includes(seat) && !this.adminBots.has(seat),
      canRemove: () => !this.disposed && !this.game && !this.entryStarting && this.seats.size === 0,
      status: () => ({ phase: !this.game ? 'waiting' : this.game.phase === 'matchEnded' ? 'ended' : 'playing',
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
        for (const seat of populationNames) if (!population.has(seat)) {
          if (![...this.seats.values()].includes(seat) && !this.adminBots.has(seat)) this.seatNames.delete(seat);
          populationNames.delete(seat);
        }
        for (const seat of population.seats()) { populationNames.add(seat); this.seatNames.set(seat, population.name(seat)!); }
        const playable = this.populationCanPlay();
        const resumed = playable && !wasPlayable;
        wasPlayable = playable;
        if (!playable) {
          this.clearTurnTimer();
          this.clearSorguTimer();
        }
        if (!this.game) this.startGameIfReady();
        // Routine heartbeats must not restart a human's turn/sorgu countdown.
        else if (resumed) {
          if (this.gameKey === 'ihale') this.ihaleDeadlineRevision = -1;
          this.pushViews();
          void this.runEngine();
        } else if (playable && this.game.phase === 'matchEnded') this.checkHandEnd();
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
    return populationAdoptionPlan(this.gameKey === 'ihale' ? 'ihale' : '51', !!this.cfg.rules?.teamMode,
      Number((this.metadata as any)?.table), this.bet, handsInfo(this.cfg.rules?.totalHands, 'el'));
  }
  private occupiedSeats(): Set<number> {
    return new Set([...this.seats.values(), ...this.adminBots.keys(), ...(this.population?.blockedSeats() ?? [])]);
  }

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
            console.log(`[EllibirRoom._onLeave] CORE-STALE close (canlı ref açık, code=${code}) -> yok sayıldı sid=${client.sessionId}`);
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
              console.log(`[EllibirRoom.takeover] ayni oturum icin YENI baglanti -> zombi kapatiliyor sid=${client.sessionId}`);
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
    const names = options?.names ?? ['Oyuncu 1', 'Oyuncu 2', 'Oyuncu 3', 'Oyuncu 4'];
    const mode = options?.mode === 'duo' ? 'duo' : options?.mode === 'duo3' ? 'duo3' : 'solo';
    const tableNo = Number(options?.table) || 1;

    // Online masalar gercek oyuncularla baslar. Bot yalniz lokal antrenmanda veya
    // baslamis oyunda baglantisi kopan koltugu devralmak icin kullanilir.
    this.humanSeats = onlineHumanSeats('ellibir');
    // İnsan koltukları + izleyici kapasitesi (toplam 8: ör. 4 koltuk + birkaç izleyici).
    // humanSeats sayımına DOKUNMAZ — startGameIfReady yalnız gerçek koltukları sayar.
    this.maxClients = 8;
    const botSeats: number[] = [];

    // Client'tan gelen kural seti (RuleConfig JSON) — eksik/bozuk alanlar olabilir →
    // DEFAULT_RULES ile MERGE et ki state asla bozulmasın (yoksa emptyView dönerdi). duo → teamMode garanti.
    let parsed: any = null;
    try { parsed = typeof options?.rules === 'string' ? JSON.parse(options.rules) : options?.rules; }
    catch { parsed = null; }
    const rules: any = { ...DEFAULT_RULES, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    rules.teamMode = mode === 'duo' || mode === 'duo3'; // takım: 0&2 / 1&3
    rules.totalHands = normalizeRoomOption(rules.totalHands, [1, 3, 5, 7, 9, 11], DEFAULT_RULES.totalHands, 'elliBir_hands');
    rules.turnTimerSeconds = normalizeRoomOption(rules.turnTimerSeconds, [15, 20, 25, 35, 40, 45], DEFAULT_RULES.turnTimerSeconds, 'elliBir_turn');
    rules.openingMinPoints = normalizeRoomOption(rules.openingMinPoints, [51, 81], DEFAULT_RULES.openingMinPoints, 'elliBir_opening');

    this.bet = populationBetOption(options) ?? normalizeRoomBet(options?.bet, TABLE_BETS, 'elliBir');
    this.refreshCanak(); // 🏺 çanak göstergesi (BÖLÜM 33)
    // Oyunu HEMEN kurma — tüm insan koltukları dolunca başlat (yoksa bekleyen oyuncu
    // bot'larla oynanmış bir el görür). Şimdilik sadece config sakla.
    this.cfg = { seed, playerNames: names, botSeats, rules };
    attachPopulationBinding(options, this);
    this.game = null;
    this.setMetadata({ mode, table: tableNo, humans: this.humanSeats.length });

    // YÖNETİCİ BOT YERLEŞTİRME (kullanıcı isteği): admin, masada beklerken istediği boş
    // koltuğa bot atar → masa dolunca oyun normal akışında (online) başlar. Böylece eşli/tekli
    // sonuç ekranları gerçek sunucu akışıyla test edilebilir.
    this.onMessage('adminAddBot', (client, raw) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (this.seatMeta.get(seat)?.role !== 'admin') { client.send('sitError', { reason: 'yetki yok' }); return; }
      if (this.population || this.entryStarting) { client.send('sitError', { reason: 'Masa su anda sistem tarafindan yonetiliyor.' }); return; }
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
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (this.seatMeta.get(seat)?.role !== 'admin') { client.send('sitError', { reason: 'yetki yok' }); return; }
      if (this.population || this.entryStarting) { client.send('sitError', { reason: 'Masa su anda sistem tarafindan yonetiliyor.' }); return; }
      if (this.game) { client.send('sitError', { reason: 'oyun başladı' }); return; }
      const target = Number(raw?.seat);
      if (this.adminBots.delete(target)) {
        this.seatNames.delete(target);
        this.logEvent(`Yönetici koltuk ${target + 1} botunu kaldırdı`);
        this.cancelShortStartCountdown();
        this.pushViews();
      }
    });

    // Tek mesaj kanalı: client'ın tüm komutları "cmd" (JSON string) olarak gelir.
    this.onMessage('cmd', (client, raw) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null || !this.game) return;   // oyun henüz başlamadı (rakip bekleniyor)
      if (!this.populationCanPlay()) { client.send('moveError', { code: 'population_paused', message: 'Masa baglantisi yenileniyor.' }); return; }
      if (!payloadWithinLimit(raw, 16 * 1024) || !this.messageGuard.allow(client.sessionId, 'cmd', 12, 1000)) {
        client.send('moveError', { code: 'rate_limited', message: 'Çok hızlı hamle gönderildi.' });
        return;
      }
      let cmd: any;
      try { cmd = typeof raw === 'string' ? JSON.parse(raw) : raw; }
      catch { client.send('moveError', { code: 'bad_json' }); return; }
      if (cmd?.t === 'ready' || cmd?.t === 'rematch') {
        void this.handleRematch(seat);
        return;
      }
      if (this.gameKey === 'ihale' && cmd?.t === 'continue') return;
      if (this.handleIhaleControl(client, cmd, seat)) return;
      try {
        if (cmd?.t === 'continue' && this.handEndTimer) {
          clearTimeout(this.handEndTimer);
          this.handEndTimer = null;
        }
        const ph0 = this.game.phase;
        const myTurn = !this.game.sorgu && (ph0 === 'draw' || ph0 === 'action') && this.runtime.controller(this.game) === seat && this.isHumanTurn(seat);
        if (myTurn) this.afk.beforeCommand(seat, this.gameKey === 'ihale' ? this.ihaleDeadline : (this.turnDeadlineAt > 0 ? this.turnDeadlineAt - this.TURN_GRACE_MS : 0));
        const r = this.runtime.apply(this.game, cmd, seat);
        this.game = r.state;
        if (myTurn) {
          const ph1 = this.game?.phase;
          this.afk.afterCommand(seat, !!this.game && (ph1 === 'draw' || ph1 === 'action') && this.runtime.controller(this.game) === seat);
        }
        if (this.gameKey === 'ihale') this.ihaleTimeoutStreak.delete(seat);
        this.pushViews();                       // insan hamlesi anında yansır
        if (!r.skipBots) this.runEngine();      // botlar gecikmeli oynar
        else this.checkHandEnd();
      } catch (e: any) {
        // CmdError (protokol) veya MoveError (motor kuralı) → kod+mesaj client'a; gerçek hata → log.
        if (e instanceof CmdError || e?.name === 'MoveError') {
          client.send('moveError', { code: e?.code ?? 'err', message: e?.message ?? '' });
        } else {
          console.error('[cmd] hata:', e?.message, e?.stack);
          client.send('moveError', { code: 'internal', message: e?.message ?? '' });
        }
      }
    });

    // Oyun içi sohbet: koltuktaki insan mesaj yollar → masadaki herkese yayınla.
    // Konuşma-banlı (chat_banned_until > now) oyuncu engellenir (sunucu otoritesi).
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
      // Auth'lı oyuncu için chat-ban kontrolü (async; banlıysa yayınlama, gönderene bilgi ver).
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

    // Oyun-içi HEDİYE: {to_seats, gift_id}. Tek istek, tek atomik bakiye kesintisi.
    this.onMessage('gift', async (client, raw) => {
      const fromSeat = this.seats.get(client.sessionId);
      if (fromSeat == null) return;
      if (!payloadWithinLimit(raw, 1024) || !this.messageGuard.allow(client.sessionId, 'gift', 1, 1000) || this.giftBusy.has(client.sessionId)) {
        client.send('giftFailed', { reason: 'Hediye işlemi sürüyor; biraz bekle.' });
        return;
      }
      this.giftBusy.add(client.sessionId);
      try {
        const gift = normalizeGiftRequest(raw, 3);
        if (!gift) { client.send('giftFailed', { reason: 'Hediye veya hedef geçersiz.' }); return; }
        const { giftId: giftType, targets } = gift;
        const recipientIds = targets.map(seat => this.seatUsers.get(seat));
        if (!await giftRecipientsAllowed(recipientIds) || targets.some((seat, i) => this.seatUsers.get(seat) !== recipientIds[i])) {
          client.send('giftFailed', { reason: 'Alıcı hediye kabul etmiyor veya tercih doğrulanamadı.' }); return;
        }
        const fromUid = this.seatUsers.get(fromSeat);
        // SERVER-SIDE ELMAS: gönderenden düş (hile önleme). Yetersizse hediye İPTAL + gönderene bilgi.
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
      if (!this.game) { if (away) this.preStartAway.add(seat); else this.preStartAway.delete(seat); }
      const ab: number[] = Array.isArray(this.game?.abandoned) ? this.game.abandoned : [];
      if (away) {
        if (!ab.includes(seat)) this.logEvent(`${this.nameOfSeat(seat)} masadan uzaklaştı — bot devraldı`);
        this.setAbandoned(seat, true);
      } else if (ab.includes(seat)) {
        this.setAbandoned(seat, false);
        this.logEvent(`${this.nameOfSeat(seat)} masaya geri döndü`);
      }
      if (this.game && this.game.phase !== 'matchEnded') this.afk.away(seat, away);
      this.runEngine();
      this.pushViews();
    });

    // ORTAK quick-chat (yalnız eşli): {text}. Sadece ORTAĞA (+ gönderene echo) — masaya DEĞİL.
    this.onMessage('quickChat', (client, raw) => {
      const seat = this.seats.get(client.sessionId);
      if (seat == null) return;
      if (!payloadWithinLimit(raw, 512) || !this.messageGuard.allow(client.sessionId, 'quickChat', 4, 4000)) return;
      let text = typeof raw === 'string' ? raw : (raw?.text ?? '');
      text = String(text).slice(0, 120).trim();
      if (!text) return;
      if (!this.game?.rules?.teamMode) return;
      // Ortak = takım arkadaşı (seat+2)%4 → duo (0↔2, 1↔3) ve duo3 için de doğru.
      // Bot ortak olsa bile mesajı ilet; eğer ortak insan değilse sadece gönderene echo gider.
      const partner = (seat + 2) % 4;
      for (const [sid, s] of this.seats) {
        if (s === partner || s === seat) {
          const c = this.clients.find((cl) => cl.sessionId === sid);
          if (c) c.send('quickChat', { seat, text });
        }
      }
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

    // İzleyici/koltuksuz oyuncu boş koltuğa oturur. raw: { seat?, playerName? }.
    // 6.9 HAZIR sistemi: maç öncesi hazır + masa sahibinin atması
    this.onMessage('preReady', (client) => { if (this.messageGuard.allow(client.sessionId, 'preReady', 3, 5000)) this.handlePreReady(client); });
    this.onMessage('kick', (client, raw) => { if (payloadWithinLimit(raw, 256) && this.messageGuard.allow(client.sessionId, 'kick', 3, 5000)) this.handleKick(client, raw); });
    this.onMessage('sit', (client, raw) => {
      if (!payloadWithinLimit(raw, 2048) || !this.messageGuard.allow(client.sessionId, 'sit', 4, 5000)) return;
      let msg: any = raw;
      if (typeof raw === 'string') { try { msg = JSON.parse(raw); } catch { msg = {}; } }
      void this.trySit(client, msg?.seat, msg ?? {});
    });

    console.log(`[EllibirRoom] oluştu seed=${seed} humans=${this.humanSeats}`);
  }

  // Supabase kimliği: token geçerliyse userId döner; denemede token yoksa anon (true) izin.
  async onAuth(_client: Client, options: any): Promise<any> {
    const uid = await requireVerifiedUser(options?.token);
    // Oyundan-banlı kullanıcı → girişi reddet (client onError ile "askıya alındı" gösterir).
    if (uid && (await isGameBanned(uid))) {
      throw new Error('banned');
    }
    return uid ?? true;
  }

  async onJoin(client: Client, options: any) {
    // 19.11 BAKIM MODU: oyun başlamamış masaya yeni oturuş reddedilir (koltuğuna dönen + yönetici hariç).
    if (!this.game) {
      const mUid = authUserIdFromClient(client);
      if (!findExistingUserSeat(this.seats, this.seatUsers, mUid)) {
        const why = await maintenanceBlock(this.gameKey === 'ihale' ? 'ihale' : '51', mUid);
        if (why) throw new Error('maintenance:' + why);
      }
    }
    this.readyGate.observe(client.sessionId, options);
    if (wantsCompressedViews(options)) this.zvSessions.add(client.sessionId); // sıkıştırılmış view isteyen istemci
    requirePopulationClient(this.population, options);
    this.populationClients.observe(client, options, this.clients, this.seats.keys());
    if (options?.ihalePilotVersion === 1) this.ihalePilotClients.add(client.sessionId);
    const uid = authUserIdFromClient(client);
    const existing = findExistingUserSeat(this.seats, this.seatUsers, uid);
    if (existing && this.reclaimDroppedSeat(client, existing, options)) return;
    if (existing) {
      this.spectators.add(client.sessionId);
      const meta = await resolveClientProfileMeta(uid, options, 'İzleyici');
      this.spectatorNames.set(client.sessionId, meta.name);
      this.spectatorMeta.set(client.sessionId, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden });
      this.logEvent(`${meta.name} izleyici olarak masaya katıldı`);
      client.send('seat', { seat: -1 });
      client.send('sitError', { reason: 'Bu hesap zaten masada; devam eden oyuna geri dön.' });
      console.warn(`[EllibirRoom.onJoin] ayni uid ikinci koltuga alinmadi uid=${uid} existingSeat=${existing.seat} newSid=${client.sessionId}`);
      this.pushViews();
      return;
    }
    const taken = this.occupiedSeats();
    // İZLE ile gelen (spectate:true) → koltuk boş OLSA BİLE oturtma; izleyici kalır.
    // Oturmak için sonradan 'sit' mesajı gönderilir. (HEMEN OYNA/davet-kabul spectate yollamaz → otomatik oturur.)
    const spectate = options?.spectate === true || options?.spectate === 'true' || this.entryStarting || !!(this.population && (this.game || !uid));
    const joinBan = this.kickBanReason(uid);
    const decision = selectJoinSeat(this.humanSeats, taken, spectate || !!joinBan, options?.requestedSeat);
    const seat = decision.seat;
    if (seat == null) {
      // Boş insan koltuğu yok (veya izleyici) → İZLEYİCİ olarak kabul (koltuksuz, seats Map'e konmaz).
      this.spectators.add(client.sessionId);
      const meta = await resolveClientProfileMeta(authUserIdFromClient(client), options, 'İzleyici');
      this.spectatorNames.set(client.sessionId, meta.name);
      this.spectatorMeta.set(client.sessionId, { gender: meta.gender, role: meta.role, adminBadgeHidden: meta.adminBadgeHidden });
      this.logEvent(`${meta.name} izleyici olarak masaya katıldı`); // client farklı renk verir
      client.send('seat', { seat: -1 });
      if (joinBan) client.send('sitError', { reason: joinBan });
      if (decision.error) {
        client.send('sitError', {
          reason: decision.error === 'seat_unavailable' ? 'seçilen koltuk dolu' : 'geçersiz koltuk',
        });
      }
      console.log(`[onJoin] izleyici, izleyici sayısı=${this.spectators.size}`);
      if (this.population && !uid) client.send('sitError', { reason: 'Oturmak icin baglantiniz dogrulanmali.' });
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
    console.log(`[onJoin] koltuk=${seat}, dolu=`, [...this.seats.values()]);
    this.startGameIfReady();   // tüm insanlar geldiyse oyunu BAŞLAT (kartları şimdi dağıt)
    this.pushViews();
  }

  /** İzleyiciyi/koltuksuzu boş bir koltuğa oturt ('sit' mesajı). Oyun başlamadan (game==null) izinli. */
  private async trySit(client: Client, rawSeat: any, options: any) {
    { const why = this.game ? null : await maintenanceBlock(this.gameKey === 'ihale' ? 'ihale' : '51', authUserIdFromClient(client)); if (why) { client.send('sitError', { reason: why }); return; } } // 19.11 bakım
    if (this.seats.has(client.sessionId)) return; // zaten oturuyor
    if (this.entryStarting) { client.send('sitError', { reason: 'Oyun hazirlaniyor.' }); return; }
    if (this.game != null) { client.send('sitError', { reason: 'oyun başladı' }); return; }
    { const ban = this.kickBanReason(authUserIdFromClient(client)); if (ban) { client.send('sitError', { reason: ban }); return; } }
    const uid = authUserIdFromClient(client);
    if (this.population && !uid) { client.send('sitError', { reason: 'Oturmak icin baglantiniz dogrulanmali.' }); return; }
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
    console.log(`[sit] koltuk=${seat}, dolu=`, [...this.seats.values()]);
    this.startGameIfReady();
    this.pushViews();
  }

  /// Tüm insan koltukları (gerçek + yönetici botları) dolunca 7sn geri sayım → oyunu kur. Geri sayımda biri çıkarsa iptal.
  private startGameIfReady() {
    if (!this.populationAccepting || this.disposed || this.entryStarting || !this.populationCanPlay() || this.game || this.startTimer
      || this.seats.size + this.adminBots.size + (this.population?.size ?? 0) < this.humanSeats.length) return;
    if (!this.readyGateOpen()) { this.pushViews(); return; }
    this.startDelay = this.readyGateActive() ? READY_START_MS : this.START_MS;
    this.startAt = Date.now();
    this.pushViews(); // "oyun başlıyor" overlay (dolu ama henüz başlamadı)
    if (this.startTick) clearInterval(this.startTick);
    this.startTick = setInterval(() => { if (!this.game) this.pushViews(); }, 1000); // canlı geri sayım
    this.startTimer = setTimeout(async () => {
      if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
      this.startTimer = null;
      if (!this.populationAccepting || this.disposed || this.entryStarting || !this.populationCanPlay() || this.game || this.seats.size + this.adminBots.size + (this.population?.size ?? 0) < this.humanSeats.length) { this.pushViews(); return; }
      this.entryStarting = true;
      this.readyGate.reset(); // oyun kuruluyor: hazır fazı biter
      try {
        const entryUsers = new Map(this.seatUsers);
        const rewardsEligible = allHumanStartingRoster(4, entryUsers, [...this.adminBots.keys(), ...(this.population?.seats() ?? [])]);
        const rules: any = this.cfg?.rules ?? {};
        const entryHouse = entryHouseAmount({ bet: this.bet, totalSeats: 4, teamMode: !!rules.teamMode, realSeats: entryUsers.size });
        const oneHandEntry = shouldDeferEntryHouse(rules.totalHands);
        const entry = this.population?.size
          ? await this.beginPopulationEntry(entryUsers, !!rules.teamMode)
          : await deductEntry(entryUsers, this.bet, oneHandEntry || !rewardsEligible ? undefined : this.gameKey, entryHouse);
        if (!entry.ok) { this.abortEntryStart(entry.failedSeats); return; }
        this.matchRewardsEligible = rewardsEligible;
        this.entryCanakCharged = !oneHandEntry;
        if (!oneHandEntry) this.refreshCanak();
        this.cfg.botSeats = [...this.adminBots.keys(), ...(this.population?.seats() ?? [])];
        this.afk.reset();
        this.game = this.runtime.create(this.cfg);
        this.matchStartedAt = new Date().toISOString(); // 18.11 Kahve Saati: maçın BAŞLADIĞI an belirler
        this.matchProgressionKey = `${this.gameKey}:${this.roomId}:${Date.now()}:${this.cfg?.seed ?? ''}`;
        for (const [seat, name] of this.seatNames) {
          const p = this.game.players.find((pl: any) => pl.seat === seat);
          if (p && name) p.name = name;
        }
        this.abandonUnattendedSeatsAtStart();
        this.resetHandOrder();
        console.log(`[EllibirRoom] oyun başladı, players=${this.game?.players?.length}`);
        this.settled = false;
        this.pushViews();
        this.runEngine();
      } catch (e: any) {
        console.error('[EllibirRoom] entry failed:', e?.message);
        // 19.11: oyuncunun önceki maçı başka masada sürüyor → onu izleyiciye al (aksi halde HAZIR→geri sayım→bekleme döngüsü)
        { const busy = busyHumanFromEntryError(e?.message);
          if (busy) for (const [sid, st] of [...this.seats.entries()]) if (this.seatUsers.get(st) === busy) this.standToSpectator(sid, st, 'readyTimeout', BUSY_ELSEWHERE_REASON); }
        if (this.population?.activeMatch && !this.game) await this.population.finish(null).catch((error: any) => console.error('[population] refund pending:', error?.message));
        this.abortEntryStart([]);
      } finally { this.entryStarting = false; }
    }, this.startDelay);
  }

  private async beginPopulationEntry(users: Map<number, string>, team: boolean): Promise<{ ok: boolean; failedSeats: number[] }> {
    const population = this.population!;
    if (this.adminBots.size) throw new Error('mixed_virtual_population_bots');
    await population.begin(users, team);
    const unchanged = users.size === this.seatUsers.size && [...users].every(([seat, uid]) => this.seatUsers.get(seat) === uid);
    if (this.disposed || !unchanged) {
      await population.finish(null);
      return { ok: false, failedSeats: [] };
    }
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

  // ⚠ COLYSEUS 0.17 KOPMA LIFECYCLE (eski onLeave(consented) DEĞİL):
  //   • ANORMAL kopma (ağ/uygulama kapanması) → onDrop() — burada allowReconnection ile koltuğu tut.
  //   • Zamanında dönüş → onReconnect().
  //   • Reconnect olmazsa VEYA KASITLI çıkış (.leave()) → onLeave(client, code).
  //   (Eski kod onLeave(consented:boolean) idi → 0.17'de anormal kopma onDrop'a gidiyordu, onDrop
  //    tanımlı olmadığı için HİÇBİR ŞEY tetiklenmiyordu: bot devralmıyor, room zombie oynuyor,
  //    reconnect çakışıp 524 veriyordu. GERÇEK KÖK BUYDU.)

  /** ANORMAL kopma (0.17 onDrop): koltuğu HEMEN bota devret + 180s rezerve tut. */
  private presenceLeases = new SeatPresenceLeases();
  private presenceMode(): string { return (this.gameKey === 'ihale' ? 'ihale-' : '') + ((this.metadata as any)?.mode ?? (this.humanSeats.length === 2 ? 'duo' : 'solo')); }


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
    }, EllibirRoom.DROP_GRACE_MS);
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
    // KALKAN: wifi→mobil geçişinde SDK yeni bağlantıyla ÇOKTAN döndükten sonra eski
    // socket'in gecikmiş kapanışı ikinci bir onDrop tetikliyor; allowReconnection anında
    // patlayıp KOLTUĞU SİLİYORDU (log: onReconnect ↔ onDrop aynı saniye → EXPIRED → 4002).
    if (!isTakeover && this.clients.some(c => c !== client && c.sessionId === client.sessionId && hasOpenTransport(c))) {
      console.log(`[EllibirRoom.onDrop] STALE drop (yeni bağlantı canlı) → yok sayıldı sid=${client.sessionId}`);
      return;
    }

    console.log(`[onDrop] TETİKLENDİ sessionId=${client.sessionId} seat=${this.seats.get(client.sessionId)}`);
    const seat = this.seats.get(client.sessionId);
    if (seat == null) {
      if (this.spectators.delete(client.sessionId)) { this.pushViews(); }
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
      this.setAbandoned(seat, true);   // bot devralır (oyun DURMAZ)
      this.logEvent(`${this.nameOfSeat(seat)} bağlantısı koptu — bot devraldı (3 dk içinde dönebilir)`);
      this.runEngine();
      this.pushViews();
    };
    if (this.game) this.startDropGrace(seat, dropSid, takeOver); else takeOver();
    // P2 SALON GÖRÜNÜRLÜĞÜ: koltuk REZERVE iken (180s) düşen oyuncunun presence satırını TAZE tut.
    const uid = this.seatUsers.get(seat);
    const mode = (this.metadata as any)?.mode ?? (this.humanSeats.length === 2 ? 'duo' : 'solo');
    const tableNo = Number((this.metadata as any)?.table) || 1;
    const reservation = this.presenceLeases.reserve(client.sessionId, uid, tableNo, this.presenceMode(), !!this.game);
    try {
      console.log(`[onDrop] allowReconnection(180) BEKLENİYOR seat=${seat}`);
      const back = await this.allowReconnection(client, reconnectWindowSec());  // 3 dk pencere (uygulama kapansa/ağ değişse bile)
      console.log(`[onDrop-SUCCESS] seat=${seat} oyuncu GERİ DÖNDÜ (allowReconnection çözüldü)`);
      if (!this.presenceLeases.owns(client.sessionId, reservation)) return;
      this.presenceLeases.restore(client.sessionId, uid, tableNo, this.presenceMode(), !!this.game);
      const quietBack = this.cancelDropGrace(seat);
      this.setAbandoned(seat, false);   // KONTROL İADESİ → sıra/karar tekrar insana
      if (this.forceBotSeat === seat) this.forceBotSeat = null;
      try { back.send('seat', { seat }); } catch { /* yoksay */ }
      if (!quietBack) this.logEvent(`${this.nameOfSeat(seat)} masaya geri döndü — kontrol oyuncuya geçti`);
      this.runEngine();
      this.pushViews();
    } catch (e: any) {
      console.log(`[onDrop-EXPIRED] seat=${seat} reconnect penceresi DOLDU/iptal: ${e?.message ?? e}`);
      if (!this.presenceLeases.owns(client.sessionId, reservation)) return;
      if (this.cancelDropGrace(seat)) takeOver();
      this.presenceLeases.stop(client.sessionId);
      // KALKAN-2: pencere 'doldu' dese de bu sessionId hâlâ BAĞLIYSA (yarış) koltuğa dokunma.
      const live = this.clients.find(c => c.sessionId === client.sessionId && hasOpenTransport(c));
      if (live) {
        this.onReconnect(live);
        console.log(`[EllibirRoom.onDrop-EXPIRED] client CANLI → koltuk korunuyor (stale)`);
        return;
      }
      this.cleanupSeat(client.sessionId, seat);   // 3 dk geçti → bot KALICI devralır
    }
  }

  /** Zamanında reconnect (0.17 onReconnect): kontrolü insana geri ver (onDrop await'e ek garanti). */
  onReconnect(client: Client) {
    const wasReserved = this.seats.has(client.sessionId);
    if (wasReserved) {
      const returningSeat = this.seats.get(client.sessionId)!;
      this.presenceLeases.restore(client.sessionId, this.seatUsers.get(returningSeat), Number((this.metadata as any)?.table) || 1, this.presenceMode(), !!this.game);
      const quiet = this.cancelDropGrace(returningSeat);
      if (!quiet) this.logEvent(`${this.nameOfSeat(returningSeat)} masaya geri dondu - kontrol oyuncuya gecti`);
    }
    this.lastReconnectAt.set(client.sessionId, Date.now());
    console.log(`[onReconnect] TETİKLENDİ sessionId=${client.sessionId} seat=${this.seats.get(client.sessionId)}`);
    const seat = this.seats.get(client.sessionId);
    if (seat == null) return;
    this.preStartAway.delete(seat);
    this.setAbandoned(seat, false);            // bot diskalifiye
    if (this.forceBotSeat === seat) this.forceBotSeat = null;
    try { client.send('seat', { seat }); } catch { /* yoksay */ }
    this.runEngine();
    this.pushViews();
  }

  /** KASITLI çıkış (.leave()) ya da reconnect başarısız (0.17 onLeave(code)): koltuk KALICI bot. */
  onLeave(client: Client, _code?: number) {
    // KALKAN-3: reconnect'ten hemen sonra ESKI socket kapanisi onLeave (4002 vb.) olarak da
    // dusebiliyor — kalkan-1 onDrop'u kesince ayni hayalet buradan sizip koltugu siliyordu.
    // KASITLI cikis (4000 consented) etkilenmez.
    if (_code !== 4000 && this.clients.some(c => c !== client && c.sessionId === client.sessionId && hasOpenTransport(c))) {
      console.log(`[EllibirRoom.onLeave] STALE leave (reconnect taze, code=${_code}) -> yok sayildi sid=${client.sessionId}`);
      return;
    }

    console.log(`[onLeave] TETİKLENDİ sessionId=${client.sessionId} code=${_code} seat=${this.seats.get(client.sessionId)}`);
    this.ihalePilotClients.delete(client.sessionId);
    const seat = this.seats.get(client.sessionId);
    if (seat != null) this.cancelDropGrace(seat);
    if (seat == null) {
      if (this.spectators.delete(client.sessionId)) { this.pushViews(); }
      this.spectatorNames.delete(client.sessionId);
      this.spectatorMeta.delete(client.sessionId);
      this.messageGuard.forget(client.sessionId);
      this.giftBusy.delete(client.sessionId);
      this.lastReconnectAt.delete(client.sessionId);
      this.takeoverPending.delete(client.sessionId);
      return;
    }
    // ÇIK butonu (.leave()) → GERİ DÖNÜŞ YOK: koltuk kalıcı bot, sessionId temizlenir.
    this.setAbandoned(seat, true);
    this.logEvent(`${this.nameOfSeat(seat)} oyundan çıktı — yerini bot aldı`);
    this.cleanupSeat(client.sessionId, seat);
    this.runEngine();
    this.pushViews();
  }

  // El başı: tüm koltukların handOrder'ını temizle, sonra her insan koltuğunu o anki
  // el id'leriyle init et (reconcile boş sıradan → elin doğal sırası). El sonunda ayrı
  // temizlemeye gerek yok; sonraki el başında baştan kurulur.
  private resetHandOrder() {
    if (!this.game) return;
    if (this.gameKey === 'ihale') return;
    clearHandOrder(this.game);
    // KÜLT KURAL: her el KARIŞIK başlar, çekilen kart hep EN SAĞA gelir, kendiliğinden per OLMAZ.
    // dizMode önceki elden taşınıyordu (immutable state spread'leri koruyor) → yeni el otomatik dizili
    // geliyordu. El başında sıfırla; oyuncu el içinde SERİ/ÇİFT DİZ'e basarsa sticky dizilim yine çalışır.
    (this.game as any).dizModes = {};
    for (const seat of this.humanSeats) {
      try { reconcileHandOrder(this.game, seat); } catch { /* yoksay */ }
    }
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
    if (!this.game || this.game.phase === 'matchEnded') return;
    const sid = this.sessionOfSeat(seat);
    this.logEvent(`${this.nameOfSeat(seat)} 3 dk içinde masaya dönmedi — masadan çıkarıldı`);
    this.setAbandoned(seat, true);
    if (sid) {
      const c = this.clients.find(x => x.sessionId === sid);
      if (c) {
        try { c.send('afkRemoved', { reason: 'afk' }); } catch { /* yoksay */ }
        try { c.leave(4000); return; } catch { /* düşerse aşağıda temizle */ }
      }
      this.cleanupSeat(sid, seat);
    }
    this.runEngine(); this.pushViews();
  }

  private nameOfSeat(seat: number): string {
    return this.game?.players?.find((p: any) => p.seat === seat)?.name ?? this.seatNames.get(seat) ?? 'Oyuncu';
  }

  private logEvent(msg: string) {
    if (this.game) this.game.matchLog = [...(this.game.matchLog ?? []), msg];
  }

  private cleanupSeat(sessionId: string, seat: number) {
    // 19.11: oyun sürerken koltuk KALICI bota geçiyor (çıkış / dönüş süresi doldu) → oyuncunun salon-botu maç
    // kimliğini serbest bırak; yoksa bu maç bitene kadar başka masada (başka oyunda) oyun başlatamıyordu. Hesaplaşma aynı.
    { const leaver = this.seatUsers.get(seat); if (this.game && leaver) void this.population?.releaseHuman(leaver).catch((e: any) => console.warn('[population] releaseHuman:', e?.message)); }
    if (this.seats.get(sessionId) !== seat) return;
    this.ihalePilotClients.delete(sessionId);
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
    this.preStartAway.delete(seat);
    this.cancelShortStartCountdown();
    // Mac sonucunda bekleyen bir oyuncu hazirken digeri cikarsa, kalan oyu yeniden
    // degerlendir. Eksik gercek oyunculu masa newMatch icinde lobby beklemesine doner.
    if (this.game?.phase === 'matchEnded') void this.maybeStartRematch();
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
    this.preStartAway.delete(seat);
    this.setAbandoned(seat, false);
    if (this.forceBotSeat === seat) this.forceBotSeat = null;
    this.ihalePilotClients.delete(oldSessionId);
    if (hold) hold.reject(new Error('seat_reclaimed_by_new_session'));
    if (live) {
      console.log(`[EllibirRoom.onJoin] ayni uid yeni oturumla geldi, eski baglanti canli -> devralma old=${oldSessionId}`);
      try { live.leave(4001, 'Bu hesap baska bir baglantidan masaya girdi.'); } catch { /* yoksay */ }
    }
    this.presenceLeases.restore(client.sessionId, this.seatUsers.get(seat), Number((this.metadata as any)?.table) || 1, this.presenceMode(), !!this.game);
    console.log(`[EllibirRoom.onJoin] ayni uid yeni oturumla dondu -> koltuk ${seat} devredildi old=${oldSessionId} new=${client.sessionId}`);
    this.logEvent(`${this.nameOfSeat(seat)} masaya geri döndü — kontrol oyuncuya geçti`);
    client.send('seat', { seat });
    this.runEngine();
    this.pushViews();
    return true;
  }

  /** Oyun kurulurken koltukta OYNAYABİLECEK bağlı insan yoksa (giriş ücreti alınırken kalktı,
   *  bekleme/geri sayımda düştü ya da arka plana geçti) koltuk HEMEN bota geçer; aksi halde her
   *  turda tam tur süresi + grace beklenir. Oyuncu dönünce onReconnect/away=false kontrolü geri verir. */
  private abandonUnattendedSeatsAtStart() {
    if (!this.game) return;
    const connected = new Set(this.clients.map((c) => c.sessionId));
    const bots = [...this.adminBots.keys(), ...(this.population?.seats() ?? [])];
    const occupied = new Set(this.seats.values());
    const unattended = new Set(seatsWithoutLivePlayer(this.humanSeats, this.seats, connected, bots));
    for (const seat of this.preStartAway) if (occupied.has(seat)) unattended.add(seat);
    this.preStartAway.clear();
    for (const seat of unattended) {
      this.cancelDropGrace(seat); // 19.11: tolerans sürüyorsa burada hemen bot devralır
      this.setAbandoned(seat, true);
      this.logEvent(`${this.nameOfSeat(seat)} masada değil — bot devraldı`);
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

  /** Geri sayım sürerken koltuk boşalırsa sayacı iptal et: sonra oturan oyuncu kalan birkaç
   *  saniyeyle değil, tam geri sayımla başlasın (eski sayaç ücreti habersiz kesiyordu). */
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
      console.log('[EllibirRoom] gerçek oyuncu kalmadı -> oda kapatılıyor');
      void this.disconnect().catch((e: any) => console.warn('[EllibirRoom] bot-only close:', e?.message ?? e));
    }, 0);
  }

  // Bir koltuğu terk(abandoned) olarak işaretle/kaldır (state'e yansır → bot devralır/bırakır).
  private setAbandoned(seat: number, on: boolean) {
    if (!this.game) return;
    const arr = new Set<number>(Array.isArray(this.game.abandoned) ? this.game.abandoned : []);
    if (on) arr.add(seat); else arr.delete(seat);
    this.game.abandoned = [...arr];
  }

  // O koltukta KARAR verecek bağlı insan var mı? Terk edilmiş koltuk → bot oynar.
  private isHumanTurn(seat: number): boolean {
    if (!this.humanSeats.includes(seat)) return false;
    if (this.population?.has(seat)) return false;
    if (this.adminBots.has(seat)) return false; // YÖNETİCİ botu: motor oynatır (insan değil)
    if (this.gameKey === 'ihale' && this.ihaleAutoPilot.has(seat)) return false;
    // SÜRE AŞIMI ZORLAMASI: bu koltuk için TEK adım bot oynanacaksa "insan değil" say (stepOnce
    // bot hamlesi üretir). forceBotSeat süre aşımı timer'ında set edilir, adım sonrası temizlenir.
    if (this.forceBotSeat === seat) return false;
    const ab: number[] = Array.isArray(this.game?.abandoned) ? this.game.abandoned : [];
    return !ab.includes(seat);
  }

  private handleIhaleControl(client: Client, cmd: any, seat: number): boolean {
    if (this.gameKey !== 'ihale') return false;
    if (cmd?.t === 'ihaleResume') {
      if (this.ihaleAutoPilot.delete(seat)) {
        this.ihaleTimeoutStreak.delete(seat);
        if (this.forceBotSeat === seat) this.forceBotSeat = null;
        if (this.game && this.runtime.controller(this.game) === seat)
          this.ihaleDeadline = Date.now() + Math.max(15, Number(this.game.rules.turnTimerSeconds) || 40) * 1000;
        this.logEvent(`${this.nameOfSeat(seat)} otomatik pilottan kontrolü geri aldı`);
        this.afk.away(seat, false); // AFK süresi durur; süresinde oynanan ilk sıra tamamen temizler
        this.runEngine();
      }
      this.pushViews();
      return true;
    }
    if (!this.ihaleAutoPilot.has(seat)) return false;
    client.send('moveError', { code: 'autopilot_active', message: 'Kontrolü almak için GERİ AL düğmesine bas.' });
    return true;
  }

  // Bot/sorgu adımlarını TEK TEK, aralarında gecikmeyle oynat ve her adımı push et.
  private async runEngine() {
    if (this.busy || !this.populationCanPlay()) return;
    this.busy = true;
    this.clearTurnTimer(); // motor çalışırken tur timer'ı fire etmesin (loop sonunda yeniden kurulur)
    try {
      while (true) {
        if (!this.game) break;   // matchEnded/reset sonrası game NULL → motor durur (null crash önle)
        // ÖNCE bekle: bir önceki hamlenin (insanın ıskartası dahil) uçuş animasyonu bitsin,
        // sonra bot oynasın. Aksi halde sen atarken sıradaki bot kartın havadayken çekiyor.
        await new Promise((res) => setTimeout(res, this.game?.ihale?.phase === 'trickEnd' ? 650 : this.STEP_MS));
        if (!this.game || !this.populationCanPlay()) break;
        const r = this.runtime.step(this.game, (s) => this.isHumanTurn(s));
        if (!r.moved) {
          console.log(`[runEngine] DUR phase=${this.game.phase} currentSeat=${this.game.currentSeat} sorgu=${!!this.game.sorgu} humans=${this.humanSeats}`);
          break;
        }
        this.game = r.state;
        // SÜRE-AŞIMI ZORLAMASI: forceBotSeat'in turu (draw+action) bitip sıra BAŞKA koltuğa geçince
        // zorlamayı kaldır → o insan koltuğu sonraki turunda yine kontrolü alır (kalıcı bot DEĞİL).
        if (this.forceBotSeat != null && (this.gameKey === 'ihale' || this.runtime.controller(this.game) !== this.forceBotSeat)) this.forceBotSeat = null;
        this.pushViews();
      }
    } catch (e: any) {
      console.error('[runEngine] HATA:', e?.message, e?.stack);
    } finally {
      this.busy = false;
      this.forceBotSeat = null; // güvenlik: her runEngine sonunda zorlama temizlenir (sonsuz zorla yok)
    }
    if (!this.populationCanPlay()) return;
    this.checkHandEnd();
    // SORGU ZAMAN AŞIMI (RULES.md 1.11): karar bir İNSANDA bekliyorsa 15 sn sonra
    // otomatik VER (applySorguTimeout). AFK ile bedava "verme" istismarı kapanır,
    // "sorgu 0'da takılma" çözülür. Karar bot'taysa stepOnce zaten ilerletti.
    this.armSorguTimeoutIfNeeded();
    // ANA TUR ZAMAN AŞIMI: sıra bir İNSANDA (sorgu DIŞI) bekliyorsa, turnTimerSeconds+grace sonra
    // otomatik bot hamlesi oynat → oyun ASLA donmaz (kopmuş/AFK insanda da sıra ilerler).
    this.armTurnTimeoutIfNeeded();
    // TAKILMA GÜVENLİĞİ: oyun bitmediyse VE sıra hâlâ bot'taysa (insan sırası değil)
    // döngü beklenmedik şekilde durmuş demektir → non-blocking yeniden tetikle.
    // busy=false olduğundan tek adım daha çalışır; insan/handEnd'de kendiliğinden durur (sonsuz döngü yok).
    if (this.game) {
      const phase = this.game.phase;
      const playable = phase === 'draw' || phase === 'action';
      const botTurn = this.game.sorgu
        ? false // sorgu adımı stepOnce içinde zaten ele alınır; insan ise zaten DUR
        : playable && !this.isHumanTurn(this.runtime.controller(this.game));
      if (botTurn) setImmediate(() => this.runEngine());
    }
  }

  /* ── ÇANAK: eli bitiren insan yalniz ozel bitiste ortak politika sansiyla patlatir. ── */
  private canakHand = -1;
  private canakAmount = 0;
  private canakSeq = 0;          // patlama sayacı (view garantisi — broadcast kaçsa da modal açılır)
  private canakWin: { seat: number; name: string; amount: number } | null = null;

  private refreshCanak() { fetchCanak(this.gameKey).then((v) => { this.canakAmount = v; this.pushViews(); }).catch(() => {}); }

  private maybeCanak() {
    if (!this.matchRewardsEligible) return;
    if (this.gameKey === 'ihale') return; // Ihale has no meld/okey finish jackpot trigger.
    const hr: any = this.game?.lastHandResult;
    if (!this.game || !hr) return;
    const handNo = Number(this.game.handNumber ?? 0);
    if (this.canakHand === handNo) return;
    this.canakHand = handNo;
    // Ücretsiz/antrenman masası (bahis 0) çanağı PATLATAMAZ — sürpriz ekonomi sızıntısı olmaz.
    if (this.bet <= 0) { this.refreshCanak(); return; }
    const w = hr.winnerSeat;
    const uid = w != null && w >= 0 ? this.seatUsers.get(w) : undefined;
    const p = ellibirCanakChance(Boolean(hr.okeyFinish), Boolean(hr.pairFinish));
    if (!uid || p <= 0 || Math.random() >= p) { this.refreshCanak(); return; }
    canakBurst('51', uid, this.seatNames.get(w) ?? '', this.gameKey === 'ihale' ? 'İhale' : '51').then((amt) => {
      if (amt <= 0 || !this.game) { this.refreshCanak(); return; }
      this.canakAmount = 0;
      const name = this.seatNames.get(w) ?? `Oyuncu ${w + 1}`;
      this.canakSeq += 1;
      this.canakWin = { seat: w, name, amount: amt };
      this.logEvent(`🏺 ÇANAK PATLADI! ${name} ${amt} çip kazandı!`);
      this.broadcast('canak', { seat: w, name, amount: amt, seq: this.canakSeq });
      this.pushViews();
    }).catch(() => {});
  }

  private checkHandEnd() {
    if (!this.game) return;   // game null (reset/matchEnded sonrası) → okuma yok (crash önle)
    if (this.game.phase === 'handEnded') {
      console.log('[el bitti] 3sn sonra yeni el');
      this.maybeCanak();
      if (this.handEndTimer) clearTimeout(this.handEndTimer);
      this.handEndTimer = setTimeout(() => this.continueHand(), 3500);
    }
    if (this.game.phase === 'matchEnded' && !this.settled) {
      this.settled = true;
      this.afk.reset();
      this.rematchVotes.clear();
      const r: any = this.game.rules ?? {};
      const scoreValues = this.game.players.map((p: any) => Number(p.totalScore));
      if (this.population?.hasMatch) {
        const noContest = this.gameKey !== 'ihale' && isOneRoundNoContest({ totalRounds: r.totalHands,
          handWinnerSeat: this.game.lastHandResult?.winnerSeat, scores: scoreValues });
        this.settlePromise = this.population.finish(noContest ? null : Number(this.game.matchWinnerSeat))
          .then(() => {
            this.pushViews();
            // 6.9: canlı botlu masada da gerçek oyuncu haftalık puan + Kahve Saati alır (botlar hariç)
            const pHands = Number((this.game?.rules as any)?.totalHands) || 1;
            void populationMatchExtras(this.population?.lastMatch ?? null, pHands, undefined, this.presentUserIds(), this.matchStartedAt || undefined)
              .then((extras) => { if (extras.length) this.broadcast('matchExtras', { extras }); })
              .catch((e: any) => console.warn('[population] extras:', e?.message));
          })
          .catch((e: any) => { this.settled = false; console.error('[population] settlement pending:', e?.message); });
        return;
      }
      if (this.gameKey !== 'ihale' && isOneRoundNoContest({
        totalRounds: r.totalHands,
        handWinnerSeat: this.game.lastHandResult?.winnerSeat,
        scores: scoreValues,
      })) {
        const key = `51:no-contest:${this.matchProgressionKey || this.roomId}`;
        this.logEvent('1 ellik maç sonuçsuz bitti — giriş ücretleri iade edildi');
        this.settlePromise = refundEntryOnce(this.seatUsers, this.bet, key, 'one_hand_no_contest')
          .then(() => this.refreshCanak())
          .catch((e) => console.error('[settle-no-contest] hata:', e?.message));
        return;
      }
      this.maybeCanak(); // son el matchEnded'e atlar — çanak kontrolü kaçmasın
      this.settlePromise = settleMatch({
        seatUsers: this.seatUsers,
        winnerSeat: Number(this.game.matchWinnerSeat),
        bet: this.bet,
        teamMode: !!r.teamMode,
        scores: new Map(this.game.players.map((p: any) => [p.seat, p.totalScore])), // kademeli sıralama için
        game: this.gameKey,
        entryHousePaid: this.entryCanakCharged,
        matchRewardsEligible: this.matchRewardsEligible,
        progressionKey: this.matchProgressionKey,
        presentUserIds: this.presentUserIds(),
        startedAt: this.matchStartedAt || undefined,
        hands: r.totalHands,
        onExtras: (extras) => this.broadcast('matchExtras', { extras }),
      }).then((awards) => { this.broadcastProgression(awards); return this.refreshCanak(); }) // maç sonu sonrası masa içi çanak göstergesi tazelensin
        .catch((e) => console.error('[settle] hata:', e?.message));
    }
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

  /** Maç sonu yalnız açık onayla yeniden başlar. Botlar hazır sayılır; gerçek masada
   *  oturan tüm insanlar TEKRAR OYNA demeden yeni giriş ücreti kesilmez. */
  private async handleRematch(seat: number) {
    if (!this.game || this.game.phase !== 'matchEnded' || this.rematchStarting) return;
    // Son hamlenin view'ı istemciye settle kurulmadan hemen önce ulaşabilir. İlk oy
    // bu dar aralıkta gelirse sonuçlandırmayı burada senkron biçimde başlat.
    if (!this.settled) this.checkHandEnd();
    this.rematchVotes.add(seat);
    this.pushViews();

    await this.maybeStartRematch();
  }

  private async maybeStartRematch() {
    if (!this.game || this.game.phase !== 'matchEnded' || this.rematchStarting) return;

    const occupied = new Set(this.seats.values());
    const required = this.humanSeats.filter((s) => occupied.has(s));
    if (required.length === 0 || !required.every((s) => this.rematchVotes.has(s))) return;

    this.rematchStarting = true;
    try {
      if (this.settlePromise) await this.settlePromise;
      this.lastRematchVoters = [...this.rematchVotes];
      this.rematchVotes.clear();
      await this.newMatch();
    } catch (e: any) {
      console.error('[EllibirRoom] rematch hata:', e?.message);
      this.pushViews();
    } finally {
      this.rematchStarting = false;
    }
  }

  private prepareRematchCountdown(carried: number[] = this.lastRematchVoters) {
    this.readyGate.seed(carried);
    this.population?.resetMatch();
    this.ihaleTimeoutStreak.clear();
    this.ihaleAutoPilot.clear();
    this.rematchVotes.clear();
    this.clearSorguTimer();
    this.clearTurnTimer();
    if (this.handEndTimer) { clearTimeout(this.handEndTimer); this.handEndTimer = null; }
    if (this.startTimer) { clearTimeout(this.startTimer); this.startTimer = null; }
    if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
    this.startAt = 0;
    this.game = null;
    this.settled = false;
    this.settlePromise = null;
    this.entryCanakCharged = false;
    this.matchRewardsEligible = false;
    this.canakHand = -1;
    this.forceBotSeat = null;
    this.cfg.seed = Math.floor(Math.random() * 1_000_000_000);
    this.startGameIfReady();
    if (!this.startTimer && !this.game) this.pushViews();
  }

  /** Aktif sorgu varsa kararın hangi koltukta olduğunu döndür (stepOnce ile aynı mantık). */
  private sorguDeciderSeat(): number | null {
    const sg = this.game?.sorgu;
    if (!sg) return null;
    if (sg.asama === 'ortakGorus') return sg.partnerSeat;
    if (sg.asama === 'cevap') return sg.sorulanSeat;
    return sg.askerSeat;
  }

  private clearSorguTimer() {
    if (this.sorguTimer) { clearTimeout(this.sorguTimer); this.sorguTimer = null; }
    this.sorguDeadlineAt = 0;
  }

  /**
   * SORGU ZAMAN AŞIMI: karar bir İNSAN koltuğunda bekliyorsa 15 sn sayaç kur;
   * dolunca applySorguTimeout (→ VER) uygula, yansıt, motoru ilerlet. Karar
   * bot'ta/terk'te ise stepOnce zaten otomatik yanıtladı → sayaç gereksiz.
   */
  private armSorguTimeoutIfNeeded() {
    this.clearSorguTimer();
    if (!this.populationCanPlay()) return;
    const decider = this.sorguDeciderSeat();
    if (decider == null || !this.game?.sorgu) return;
    const ab: number[] = Array.isArray(this.game?.abandoned) ? this.game.abandoned : [];
    if (!this.isHumanTurn(decider) || ab.includes(decider)) return; // bot/terk → stepOnce hallediyor
    this.sorguDeadlineAt = Date.now() + this.SORGU_MS;
    this.sorguTimer = setTimeout(() => {
      this.sorguTimer = null;
      if (!this.game?.sorgu || !this.populationCanPlay()) return;
      try {
        this.game = applySorguTimeout(this.game); // RULES.md 1.11: varsayılan VER
        this.pushViews();
      } catch (e: any) {
        console.error('[sorguTimeout] hata:', e?.message);
        return;
      }
      this.runEngine();                          // VER sonrası akış (zorunlu alım vb.) ilerlesin
    }, this.SORGU_MS);
  }

  private clearTurnTimer() {
    if (this.turnTimer) { clearTimeout(this.turnTimer); this.turnTimer = null; }
  }

  /**
   * Server tur zaman aşımı süresi (ms):
   *  - turnTimerSeconds > 0 → kullanıcı süresi + grace (client autopilot önce oynar), taban TURN_MIN_MS.
   *  - turnTimerSeconds == 0 (süre KAPALI) → oyunu süresizleştirme ama DONMAYI önle: uzun anti-freeze
   *    tabanı (90s). Bağlı oyuncu rahat düşünür; kopmuş/donmuş turda 90s sonra bot ilerletir.
   */
  private turnMs(): number {
    const sec = Number(this.game?.rules?.turnTimerSeconds);
    if (!Number.isFinite(sec) || sec <= 0) return this.TURN_NOLIMIT_SAFETY_MS;
    return Math.max(this.TURN_MIN_MS, sec * 1000 + this.TURN_GRACE_MS);
  }

  /**
   * ANA TUR ZAMAN AŞIMI: sıra BAĞLI bir insanda (sorgu DIŞI, oynanabilir faz) ise süre+grace
   * sonra TEK bot hamlesi zorla (forceBotSeat) → sıra ilerler, oyun donmaz. Sıra zaten bot/terk
   * ise (runEngine onları oynatır) timer GEREKSİZ. Sorgu varsa armSorguTimeoutIfNeeded ilgilenir.
   * Süre dolunca insan KOPMUŞSA bot devralır; AFK ama BAĞLIYSA client autopilot çoğu zaman daha
   * erken oynamış olur (grace bunun için) — ikisi de güvenli: kötü-niyetli "donma" mümkün değil.
   */
  private armTurnTimeoutIfNeeded() {
    this.clearTurnTimer();
    if (!this.populationCanPlay()) return;
    if (!this.game || this.game.sorgu) { this.turnArmedSeat = -1; return; } // sorgu → ayrı timer
    const phase = this.game.phase;
    if (phase !== 'draw' && phase !== 'action') { this.turnArmedSeat = -1; return; } // yalnız oynanabilir fazlar
    const seat = this.runtime.controller(this.game);
    if (!this.isHumanTurn(seat)) { this.turnArmedSeat = -1; return; } // bot/terk → runEngine zaten oynatır
    const now = Date.now();
    let delay: number;
    if (this.gameKey === 'ihale') delay = Math.max(1, this.ihaleDeadline - now);
    else {
      const hand = `${this.game.handNumber ?? 0}`;
      if (this.turnArmedSeat !== seat || this.turnArmedHand !== hand || this.turnDeadlineAt <= now) {
        this.turnArmedSeat = seat; this.turnArmedHand = hand;
        this.turnDeadlineAt = now + this.turnMs();
      }
      delay = Math.max(1, this.turnDeadlineAt - now);
    }
    this.turnTimer = setTimeout(() => {
      this.turnTimer = null;
      this.turnArmedSeat = -1;
      // Bu arada insan oynadıysa / faz değiştiyse / sorgu açıldıysa boşver.
      if (!this.game || this.game.sorgu || !this.populationCanPlay()) return;
      const ph = this.game.phase;
      if ((ph !== 'draw' && ph !== 'action') || this.runtime.controller(this.game) !== seat) return;
      if (!this.isHumanTurn(seat)) return;                      // bu arada abandoned oldu → runEngine halleder
      console.log(`[turnTimeout] seat=${seat} süre doldu → bot hamlesi zorlanıyor`);
      if (this.gameKey === 'ihale') {
        const missed = (this.ihaleTimeoutStreak.get(seat) ?? 0) + 1;
        this.ihaleTimeoutStreak.set(seat, missed);
        // Older clients cannot render GERİ AL; keep their one-move timeout fallback.
        const canResume = [...this.seats].some(([sid, assigned]) => assigned === seat && this.ihalePilotClients.has(sid));
        if (missed >= 3 && canResume) {
          this.ihaleAutoPilot.add(seat);
          this.logEvent(`${this.nameOfSeat(seat)} üç kez süreyi kaçırdı - otomatik pilot devrede`);
        }
        this.pushViews();
      }
      this.afk.timedOut(seat);
      this.forceBotSeat = seat;                                 // TEK tur bot (isHumanTurn false döner)
      // runEngine bot hamle(ler)ini oynatır ve bittiğinde forceBotSeat'i temizler (finally).
      this.runEngine();
    }, delay);
  }

  /// Aynı masada yeni maç: önce bekleme/geri sayım durumuna döner. Giriş ücreti,
  /// çanak payı ve oyun kurulumu ilk masa açılışındaki startGameIfReady yolundan geçer.
  private async newMatch() {
    this.prepareRematchCountdown();
  }

  private continueHand() {
    if (!this.populationCanPlay()) return;
    if (this.handEndTimer) {
      clearTimeout(this.handEndTimer);
      this.handEndTimer = null;
    }
    if (this.game.phase !== 'handEnded') return;
    try { this.game = this.runtime.next(this.game); }
    catch (e: any) { console.error('[continueHand] hata:', e?.message); return; }
    this.resetHandOrder();
    this.pushViews();
    this.runEngine();
  }

  private pushViews() {
    if (this.gameKey === 'ihale' && this.game && this.game.revision !== this.ihaleDeadlineRevision) {
      this.ihaleDeadlineRevision = this.game.revision;
      this.ihaleDeadline = Date.now() + Math.max(15, Number(this.game.rules.turnTimerSeconds) || 40) * 1000;
    }
    // Oyun henüz başlamadıysa overlay + boş masa (emptyView).
    const waiting = !this.game;
    // 18.11: 'starting' yalnız geri sayım GERÇEKTEN sürerken (Hazır fazında masa dolu ama sayaç yok → istemci HAZIR panelini çizer)
    const starting = waiting && this.seats.size + this.adminBots.size + (this.population?.size ?? 0) >= this.humanSeats.length && !!this.startTimer;
    const filled = new Set(this.seats.values());
    // Beklerken masada oturanları göster: insan koltukları (dolu=oturdu, boş=bekleniyor) + botlar.
    const seated = [0, 1, 2, 3].map((s) => ({
      seat: s,
      human: this.humanSeats.includes(s),
      filled: this.humanSeats.includes(s) ? (filled.has(s) || this.adminBots.has(s) || (this.population?.has(s) ?? false)) : true,
      name: this.humanSeats.includes(s) ? (this.seatNames.get(s) ?? null) : 'Bot',
      bot: this.adminBots.has(s) || undefined, // YÖNETİCİ botu: client "BOT" rozeti + kaldır butonu gösterir
    }));
    for (const row of seated) this.population?.decorate(row);
    // AKTİF izleyiciler: koltuksuz (seat yok) bağlı client'lar → adları (çıkan izleyici otomatik düşer).
    const specClients = this.clients.filter((c) => this.seats.get(c.sessionId) == null);
    const specList = specClients.map((c) => this.spectatorNames.get(c.sessionId) ?? 'İzleyici');
    const specRoles = specClients.map((c) => {
      const m = this.spectatorMeta.get(c.sessionId);
      return displayProfileRole(m?.role ?? 'normal', m?.adminBadgeHidden === true);
    });
    const specGenders = specClients.map((c) => this.spectatorMeta.get(c.sessionId)?.gender ?? '');
    // Koltuk listesine cinsiyet/rol + UID enjekte et (isim rengi/rozet + masa-içi MiniProfile:
    // profil kartından MESAJ/ARKADAŞ akışı uid ister — okey/tavla ile parite).
    const decorate = (arr: any) => { if (Array.isArray(arr)) for (const s of arr) { const m = this.seatMeta.get(s.seat); if (m) { s.role = m.role; s.gender = m.gender; s.admin_badge_hidden = m.adminBadgeHidden === true; s.name_style = m.nameStyle ?? ''; } s.uid = this.seatUsers.get(s.seat) ?? ''; this.population?.decorate(s); } };
    this.clients.forEach((c) => {
      const seat = this.seats.get(c.sessionId);
      if (seat == null) {
        // İzleyici: gizli el YOK, yalnız masadaki açık bilgi (sıra/skor/açık perler).
        const sv: any = this.runtime.view(this.game, -1);
        this.applyWaitingRules(sv);
        if (sv.ihale) sv.ihale.turnMs = Math.max(0, this.ihaleDeadline - Date.now());
        decorate(sv.seats);
        sv.spectators = specList;
        sv.spectatorRoles = specRoles;
        sv.spectatorGenders = specGenders;
        sv.waitingForPlayers = waiting;
        sv.bet = this.bet; // masanın GERÇEK bahsi
        sv.starting = starting;
        sv.seated = seated;
        sv.startMs = starting ? Math.max(0, this.startDelay - (Date.now() - this.startAt)) : 0;
        sv.sorguMs = this.sorguDeadlineAt ? Math.max(0, this.sorguDeadlineAt - Date.now()) : 0;
        sv.canak = this.canakAmount; // 🏺 çanak göstergesi
        sv.canakSeq = this.canakSeq;
        sv.canakWinSeat = this.canakWin?.seat ?? -1;
        sv.canakWinName = this.canakWin?.name ?? '';
        sv.canakWinAmount = this.canakWin?.amount ?? 0;
        sv.rematchVotes = [...this.rematchVotes];
        sv.readyGate = this.readyGateActive();
        sv.readySeats = [...this.readyGate.ready];
        sv.readyMs = this.readyGate.msLeft();
        sv.ownerSeat = this.readyGate.ownerSeat(this.seats.values());
        sv.startTotalMs = this.startDelay;
        sendView(c, JSON.stringify(sv), this.zvSessions.has(c.sessionId));
        return;
      }
      const view: any = this.runtime.view(this.game, seat);
      this.applyWaitingRules(view);
      if (view.ihale) {
        view.ihale.turnMs = Math.max(0, this.ihaleDeadline - Date.now());
        view.ihale.autoPilot = this.ihaleAutoPilot.has(seat);
        view.ihale.timeoutStreak = this.ihaleTimeoutStreak.get(seat) ?? 0;
        if (view.ihale.autoPilot) view.yourTurn = false;
      }
      decorate(view.seats);
      view.spectators = specList;
      view.spectatorRoles = specRoles;
      view.spectatorGenders = specGenders;
      view.waitingForPlayers = waiting;
      view.bet = this.bet; // masanın GERÇEK bahsi
      view.starting = starting;
      view.seated = seated;   // bekleme ekranında masadaki oyuncular
      view.startMs = starting ? Math.max(0, this.startDelay - (Date.now() - this.startAt)) : 0; // geri sayım
      view.sorguMs = this.sorguDeadlineAt ? Math.max(0, this.sorguDeadlineAt - Date.now()) : 0; // sorgu geri sayımı
      view.canak = this.canakAmount; // 🏺 çanak göstergesi
      view.canakSeq = this.canakSeq;
      view.canakWinSeat = this.canakWin?.seat ?? -1;
      view.canakWinName = this.canakWin?.name ?? '';
      view.canakWinAmount = this.canakWin?.amount ?? 0;
      view.rematchVotes = [...this.rematchVotes];
      // 18.11: Hazır alanları oturan oyuncuya da (önceden yalnız izleyiciye gidiyordu → 51'de panel çıkmıyordu)
      view.readyGate = this.readyGateActive();
      view.readySeats = [...this.readyGate.ready];
      view.readyMs = this.readyGate.msLeft();
      view.ownerSeat = this.readyGate.ownerSeat(this.seats.values());
      view.startTotalMs = this.startDelay;
      sendView(c, JSON.stringify(view), this.zvSessions.has(c.sessionId));
    });
  }

  onDispose() {
    this.offCanakNews?.(); this.offCanakNews = null; // 21.11
    this.afk.reset();
    this.readyGate.dispose();
    this.disposed = true;
    if (this.populationHeartbeat) clearInterval(this.populationHeartbeat);
    this.presenceLeases.dispose();
    this.messageGuard.clear();
    this.giftBusy.clear();
    if (this.handEndTimer) clearTimeout(this.handEndTimer);
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.startTick) { clearInterval(this.startTick); this.startTick = null; }
    this.clearSorguTimer();
    this.clearTurnTimer();
    return this.population?.dispose();
  }

  /** Oyun kurulmadan (masa beklerken) giden boş görünüm varsayılanları (Tekli/5 el) taşıyordu;
   *  masanın GERÇEK ayarlarını yaz → bekleme ekranı "Eşli" masada "Tekli" göstermesin. */
  private applyWaitingRules(v: any): void {
    if (this.game || !this.cfg?.rules) return;
    const r: any = this.cfg.rules;
    v.teamMode = !!r.teamMode;
    if (typeof r.totalHands === 'number') { v.totalHands = r.totalHands; v.baseHands = r.totalHands; }
    if (typeof r.openingMinPoints === 'number') v.openingMin = r.openingMinPoints;
    if (typeof r.turnTimerSeconds === 'number') v.turnTimerSeconds = r.turnTimerSeconds;
  }
}

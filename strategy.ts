// Pump.fun paper-trading bot — strategy core.
//
// Two-sleeve design, written from scratch for the Six-Hour Pump.fun Paper
// Trading Sprint (u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05):
//
//   CORE sleeve   — at most 3 slots. Buys into coins whose recent tape is
//                   buy-heavy and whose curve already holds real SOL, then
//                   pyramids a little while the tape keeps pushing up, and
//                   holds to the end of the window unless a hard stop or a
//                   trailing stop fires. No take-profit: in a 6-hour sprint
//                   the winners are allowed to run.
//   FILLER sleeve — the remaining slots. Tiny 0.012 SOL buys into CALM
//                   coins only (small price move over the last 10 slots, tape
//                   not net selling), exited quickly on time / +25% / -15%.
//                   Its job is breadth: at least 24 distinct coins with a
//                   round trip of >= 0.01 SOL, so the guardrail is met even
//                   if the core sleeve finds nothing.
//
// Everything here is a pure function of the batch stream: slot numbers,
// reserves and fills the harness delivers. No clock, no environment, no
// Math.random — the same stream always yields the same orders, so the two
// grading runs produce byte-identical action logs.
//
// How a batch flows through this file: onBatch() first folds the batch's
// fills into position bookkeeping, then checks exits for every held coin,
// then looks for pyramid adds on core coins, then scans the coins that
// traded in this batch for fresh core / filler entries. The hello batch
// carries the caps and the seed; the orders decided on one slot fill two
// slots later, so every sizing decision already reserves the tx fee and the
// pending buy amounts against free cash.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

/** SOL, as lamports. */
const SOL = LAMPORTS_PER_SOL;

/** Max core positions held at once. */
const CORE_SLOTS = 3;
/** First core buy. */
const CORE_FIRST_LAMPORTS = (SOL * 5n) / 100n; // 0.05 SOL
/** Each pyramid add on a rising core coin. */
const CORE_ADD_LAMPORTS = (SOL * 4n) / 100n; // 0.04 SOL
/** Max total stake in one core coin. */
const CORE_MAX_STAKE_LAMPORTS = (SOL * 15n) / 100n; // 0.15 SOL
/** A core candidate's curve must already hold this much real SOL. */
const CORE_MIN_REAL_LAMPORTS = (SOL * 12n) / 10n; // 1.2 SOL
/** Buys among the last 4 trades needed for a core entry. */
const CORE_MIN_RECENT_BUYS = 2;
/** Pyramid only while the last 6 trades are net buying. */
const CORE_PYRAMID_MIN_TRADES = 6;

/** One filler buy. */
const FILLER_STAKE_LAMPORTS = (SOL * 12n) / 1000n; // 0.012 SOL
/** Stop buying filler once this many distinct coins are held/bought. */
const FILLER_TARGET_COINS = 24;
/** A filler coin's |price move| over the last 10 slots must stay under this. */
const FILLER_MAX_MOVE_BPS = 300; // 3%
/** Relaxed bound once the window is old and breadth is still short. */
const FILLER_RELAXED_MOVE_BPS = 1000; // 10%
/** Slot offset (from the first batch seen) after which the relaxed bound applies. */
const FILLER_RELAX_SLOT_OFFSET = 15_000;

/** Filler exits after this many slots held, whatever the price did. */
const FILLER_MAX_HOLD_SLOTS = 100;
/** Filler take-profit. */
const FILLER_TAKE_PROFIT_BPS = 2500; // +25%
/** Hard stop, both sleeves. */
const STOP_LOSS_BPS = 1500; // -15%
/** Core trailing stop: arms at +30%, sells after giving back 20% from the peak. */
const TRAIL_ARM_BPS = 3000; // +30%
const TRAIL_GIVEBACK_BPS = 2000; // 20%

/** No re-entry into a mint this soon after an exit. */
const COOLDOWN_SLOTS = 300;
/** Give up on a mint after this many rejected buys. */
const MAX_BUY_REJECTS = 2;
/** A buy must be at least this big to count as a round trip. */
const MIN_ROUND_TRIP_LAMPORTS = SOL / 100n; // 0.01 SOL

const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10_000;

/** Price is virtual_quote * PRICE_SCALE / virtual_token (bigint, no floats). */
const PRICE_SCALE = 1_000_000_000n;

// ---------------------------------------------------------------- tape

/** One recent trade, kept for the momentum / calm checks. */
interface TradeTick {
  isBuy: boolean;
  /** SOL moved (lamports, unsigned). */
  sol: bigint;
}

/** One price sample, for the 10-slot move check. */
interface PriceSample {
  slot: number;
  /** Scaled price, see PRICE_SCALE. */
  price: bigint;
}

/**
 * Everything remembered about one mint. Trades and price samples arrive only
 * through batch events, so the tape is a deterministic function of the stream.
 */
interface Tape {
  mint: Pubkey;
  createdSlot: number;
  /** Insertion order, for stable tie-breaking. */
  seq: number;
  lastTradeSlot: number;
  trades: number;
  /** Last 6 trades, oldest first. */
  recent: TradeTick[];
  /** Price samples, oldest first, pruned to the last ~30 slots. */
  samples: PriceSample[];
  /** Entry already decided for this mint (bought, or skipped for good). */
  decided: boolean;
  /** How many of our buys on this mint were rejected. */
  buyRejects: number;
  /** Slot of our last exit from this mint (cooldown), or -1. */
  lastExitSlot: number;
}

/** A position we hold, with the bookkeeping exits need. */
interface Held {
  mint: Pubkey;
  sleeve: 'core' | 'filler';
  /** Slot the first buy filled. */
  buySlot: number;
  /** Price (scaled) at the first buy fill. */
  entryPrice: bigint;
  /** Highest scaled price seen since entry. */
  peakPrice: bigint;
}

/** Signed net SOL of a tape's recent trades: buys add, sells subtract. */
function netSolRecent(tape: Tape): bigint {
  let net = 0n;
  for (const t of tape.recent) net += t.isBuy ? t.sol : -t.sol;
  return net;
}

/** Buys among the last `n` trades on the tape. */
function recentBuys(tape: Tape, n: number): number {
  let buys = 0;
  const ticks = tape.recent.slice(-n);
  for (const t of ticks) if (t.isBuy) buys++;
  return buys;
}

/** Scaled price of a curve from its virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * PRICE_SCALE) / virtualToken;
}

/**
 * Price move in bps between the newest sample at least 10 slots old and the
 * latest sample. Returns null when the tape has no sample that old yet.
 */
function moveBps10(tape: Tape, nowSlot: number): number | null {
  const samples = tape.samples;
  if (samples.length < 2) return null;
  const latest = samples[samples.length - 1];
  let old: PriceSample | null = null;
  for (let i = samples.length - 2; i >= 0; i--) {
    if (nowSlot - samples[i].slot >= 10) {
      old = samples[i];
      break;
    }
  }
  if (old === null || old.price <= 0n) return null;
  const diff = latest.price - old.price;
  return Number((diff * 10_000n) / old.price);
}

// ---------------------------------------------------------------- strategy

export class Strategy {
  /** Tapes by mint, in first-seen order. */
  private tapes = new Map<Pubkey, Tape>();
  /** Positions we hold, with exit bookkeeping. */
  private held = new Map<Pubkey, Held>();
  /** Distinct mints ever bought (core + filler). */
  private boughtCoins = new Set<Pubkey>();
  /** Mints with a buy currently in flight. */
  private buyPending = new Set<Pubkey>();
  /** Mints with a sell currently in flight. */
  private sellPending = new Set<Pubkey>();
  /** Sleeve chosen for a buy that is in flight, keyed by mint. */
  private pendingSleeve = new Map<Pubkey, 'core' | 'filler'>();
  /** Slot of the first batch seen; anchors the filler relaxation. */
  private firstSlot = -1;
  /** Insertion counter for tapes. */
  private nextSeq = 0;

  /** Fold one batch's events into the tapes. Called before any decision. */
  private updateTapes(batch: Batch): void {
    if (this.firstSlot < 0) this.firstSlot = batch.slot;
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.tapes.has(e.mint)) {
          this.tapes.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            seq: this.nextSeq++,
            lastTradeSlot: e.slot,
            trades: 0,
            recent: [],
            samples: [],
            decided: false,
            buyRejects: 0,
            lastExitSlot: -1,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') {
        // CompleteEvent: nothing to track on the tape itself.
        continue;
      }
      let tape = this.tapes.get(e.mint);
      if (tape === undefined) {
        tape = {
          mint: e.mint,
          createdSlot: e.slot,
          seq: this.nextSeq++,
          lastTradeSlot: e.slot,
          trades: 0,
          recent: [],
          samples: [],
          decided: false,
          buyRejects: 0,
          lastExitSlot: -1,
        };
        this.tapes.set(e.mint, tape);
      }
      tape.trades += 1;
      tape.lastTradeSlot = e.slot;
      tape.recent.push({ isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
      if (tape.recent.length > 6) tape.recent.shift();
      const price = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (price > 0n) {
        tape.samples.push({ slot: e.slot, price });
        // Keep only samples from the last ~30 slots; older ones can never
        // serve the 10-slot move check again.
        while (tape.samples.length > 1 && e.slot - tape.samples[0].slot > 30) tape.samples.shift();
      }
    }
  }

  /** Fold one batch's fills into position bookkeeping. */
  private updateFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // A harness close (complete / flatten / writeoff): the position is
        // gone, so drop our bookkeeping for it without a cooldown.
        if (f.side === 'sell') {
          this.held.delete(f.mint);
          this.sellPending.delete(f.mint);
        }
        continue;
      }
      if (f.side === 'buy') {
        this.buyPending.delete(f.mint);
        if (f.status === 'filled') {
          const tokens = BigInt(f.token_amount);
          const paid = BigInt(f.quote_lamports);
          const price = tokens > 0n ? (paid * PRICE_SCALE) / tokens : 0n;
          const prev = this.held.get(f.mint);
          if (prev === undefined) {
            // First fill on this mint: the sleeve was stored at buy time.
            const sleeve = this.pendingSleeve.get(f.mint) ?? 'filler';
            this.pendingSleeve.delete(f.mint);
            this.held.set(f.mint, {
              mint: f.mint,
              sleeve,
              buySlot: f.slot,
              entryPrice: price,
              peakPrice: price,
            });
            this.boughtCoins.add(f.mint);
          } else if (price > 0n) {
            // Pyramid add: re-anchor the entry price at the add's price and
            // keep the original buy slot and the running peak.
            prev.entryPrice = price;
            if (price > prev.peakPrice) prev.peakPrice = price;
          }
        } else if (f.status === 'rejected') {
          const tape = this.tapes.get(f.mint);
          if (tape !== undefined) tape.buyRejects += 1;
        }
        // A failed buy (tx failed, fees paid) is neither: the mint stays
        // undecided and may be tried again; rejects are not counted.
      } else {
        this.sellPending.delete(f.mint);
        if (f.status === 'filled') {
          const tape = this.tapes.get(f.mint);
          if (tape !== undefined) tape.lastExitSlot = f.slot;
          this.held.delete(f.mint);
        }
      }
    }
    // Positions the harness closed without a fill we saw must not linger.
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint) && !this.buyPending.has(mint)) {
        this.held.delete(mint);
      }
    }
  }

  /** PnL of a held position in bps vs its entry price, from live reserves. */
  private pnlBps(state: BotState, held: Held): number | null {
    const curve = state.curves.get(held.mint);
    if (curve === undefined || curve.complete) return null;
    const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0n || held.entryPrice <= 0n) return null;
    if (price > held.peakPrice) held.peakPrice = price;
    return Number(((price - held.entryPrice) * 10_000n) / held.entryPrice);
  }

  /**
   * Decide sells for every held position. Returns the sell orders (at most
   * one per mint; a mint with a sell already in flight is skipped).
   */
  private decideExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    for (const held of [...this.held.values()]) {
      if (this.sellPending.has(held.mint)) continue;
      const pos = state.positions.get(held.mint);
      if (pos === undefined || pos.token_amount <= 0n) continue;
      const curve = state.curves.get(held.mint);
      if (curve === undefined || curve.complete) continue;
      const pnl = this.pnlBps(state, held);
      if (pnl === null) continue;
      let sell = false;
      if (pnl <= -STOP_LOSS_BPS) {
        sell = true; // hard stop, both sleeves
      } else if (held.sleeve === 'core') {
        // Trailing stop: armed once the peak is +30%; sells after a 20%
        // giveback from the peak. No take-profit — winners run.
        const peakPnl = Number(((held.peakPrice - held.entryPrice) * 10_000n) / held.entryPrice);
        if (peakPnl >= TRAIL_ARM_BPS) {
          const now = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const giveback = Number(((held.peakPrice - now) * 10_000n) / held.peakPrice);
          if (giveback >= TRAIL_GIVEBACK_BPS) sell = true;
        }
      } else {
        // Filler: quick exits — time, take-profit, or the same hard stop.
        if (batch.slot - held.buySlot >= FILLER_MAX_HOLD_SLOTS) sell = true;
        else if (pnl >= FILLER_TAKE_PROFIT_BPS) sell = true;
      }
      if (!sell) continue;
      orders.push({
        side: 'sell',
        mint: held.mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      this.sellPending.add(held.mint);
    }
  }

  /** Core positions currently held or being bought. */
  private coreCount(): number {
    let n = 0;
    for (const held of this.held.values()) if (held.sleeve === 'core') n++;
    for (const mint of this.buyPending) {
      if (this.pendingSleeve.get(mint) === 'core' && !this.held.has(mint)) n++;
    }
    return n;
  }

  /**
   * Is this tape a core candidate right now? Buy-heavy recent tape, enough
   * real SOL on the curve, never decided, not cooling down, not rejected
   * too often.
   */
  private isCoreCandidate(state: BotState, tape: Tape, slot: number): boolean {
    if (tape.decided || tape.trades < 4) return false;
    if (tape.buyRejects >= MAX_BUY_REJECTS) return false;
    if (tape.lastExitSlot >= 0 && slot - tape.lastExitSlot < COOLDOWN_SLOTS) return false;
    if (recentBuys(tape, 4) < CORE_MIN_RECENT_BUYS) return false;
    const curve = state.curves.get(tape.mint);
    if (curve === undefined || curve.complete) return false;
    if (curve.real_quote_reserves < CORE_MIN_REAL_LAMPORTS) return false;
    return true;
  }

  /**
   * Pyramid adds on rising core coins: while the last 6 trades are net
   * buying and the stake is under the cap, add a little more.
   */
  private decidePyramids(
    state: BotState,
    orders: OrderInput[],
    free: { value: bigint },
  ): void {
    const tx = state.txFeeLamports();
    for (const held of [...this.held.values()]) {
      if (held.sleeve !== 'core') continue;
      if (this.buyPending.has(held.mint) || this.sellPending.has(held.mint)) continue;
      const pos = state.positions.get(held.mint);
      if (pos === undefined) continue;
      if (pos.cost_lamports >= CORE_MAX_STAKE_LAMPORTS) continue;
      const tape = this.tapes.get(held.mint);
      if (tape === undefined || tape.trades < CORE_PYRAMID_MIN_TRADES) continue;
      if (netSolRecent(tape) <= 0n) continue;
      const room = CORE_MAX_STAKE_LAMPORTS - pos.cost_lamports;
      let amount = room < CORE_ADD_LAMPORTS ? room : CORE_ADD_LAMPORTS;
      const cap = state.maxBuyLamports(held.mint);
      if (cap < amount) amount = cap;
      if (amount < MIN_ROUND_TRIP_LAMPORTS) continue;
      if (free.value < amount + tx) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return;
      orders.push({
        side: 'buy',
        mint: held.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.buyPending.add(held.mint);
      free.value -= amount + tx;
    }
  }

  /**
   * Is this tape a filler candidate? CALM only: the price moved little over
   * the last 10 slots and the recent tape is not net selling. The move bound
   * relaxes once the window is old and breadth is still short of target.
   */
  private isFillerCandidate(state: BotState, tape: Tape, slot: number): boolean {
    if (tape.decided || tape.trades < 2) return false;
    if (tape.buyRejects >= MAX_BUY_REJECTS) return false;
    if (tape.lastExitSlot >= 0 && slot - tape.lastExitSlot < COOLDOWN_SLOTS) return false;
    if (netSolRecent(tape) < 0n) return false;
    const curve = state.curves.get(tape.mint);
    if (curve === undefined || curve.complete) return false;
    const move = moveBps10(tape, slot);
    if (move === null) return false;
    const relaxed =
      this.firstSlot >= 0 &&
      slot - this.firstSlot >= FILLER_RELAX_SLOT_OFFSET &&
      this.boughtCoins.size < 20;
    const bound = relaxed ? FILLER_RELAXED_MOVE_BPS : FILLER_MAX_MOVE_BPS;
    if (move < -bound || move > bound) return false;
    return true;
  }

  /**
   * Scan the coins that traded in this batch for fresh entries, freshest
   * first. Core first (it takes the scarce slots), then filler until the
   * breadth target is met. Only coins that traded in this batch can have a
   * changed tape, so scanning the batch — not the whole universe — is both
   * complete and fast.
   */
  private decideEntries(state: BotState, batch: Batch, orders: OrderInput[], free: { value: bigint }): void {
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    // Freshest first: last trade slot desc, first-seen seq asc (stable).
    const touched: Tape[] = [];
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const tape = this.tapes.get(e.mint);
      if (tape === undefined || seen.has(e.mint)) continue;
      seen.add(e.mint);
      touched.push(tape);
    }
    touched.sort((a, b) => b.lastTradeSlot - a.lastTradeSlot || a.seq - b.seq);

    for (const tape of touched) {
      if (orders.length >= caps.max_orders_per_batch) return;
      if (state.committedPositionCount() >= caps.max_open_positions) return;
      if (tape.decided) continue;

      const wantCore = this.coreCount() < CORE_SLOTS && this.isCoreCandidate(state, tape, batch.slot);
      const wantFiller =
        !wantCore &&
        this.boughtCoins.size < FILLER_TARGET_COINS &&
        this.isFillerCandidate(state, tape, batch.slot);
      if (!wantCore && !wantFiller) continue;

      const stake = wantCore ? CORE_FIRST_LAMPORTS : FILLER_STAKE_LAMPORTS;
      const cap = state.maxBuyLamports(tape.mint);
      if (cap < MIN_ROUND_TRIP_LAMPORTS) continue;
      let amount = stake < cap ? stake : cap;
      if (amount < MIN_ROUND_TRIP_LAMPORTS) continue;
      if (free.value < amount + tx) continue;

      tape.decided = true;
      orders.push({
        side: 'buy',
        mint: tape.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      this.buyPending.add(tape.mint);
      this.pendingSleeve.set(tape.mint, wantCore ? 'core' : 'filler');
      free.value -= amount + tx;
    }
  }

  /**
   * One batch, one reply. The order of work inside a batch matters: fills
   * first (so exits see the true positions), then exits, then pyramid adds,
   * then fresh entries — and the entry scan is skipped entirely when no
   * order could possibly be placed (all 5 slots committed and the filler
   * target already met), which keeps the hot path cheap on quiet batches.
   */
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.updateTapes(batch);
    this.updateFills(state, batch);
    const orders: OrderInput[] = [];
    this.decideExits(state, batch, orders);
    const free = { value: state.freeCashLamports() };
    // Sells in this reply free their slots only after they fill, so the
    // entry scan below still respects the committed count as it stands.
    this.decidePyramids(state, orders, free);
    const slotsFree = state.committedPositionCount() < state.hello.caps.max_open_positions;
    const breadthOpen = this.boughtCoins.size < FILLER_TARGET_COINS;
    const coreOpen = this.coreCount() < CORE_SLOTS;
    if (slotsFree && (breadthOpen || coreOpen)) {
      this.decideEntries(state, batch, orders, free);
    }
    return orders;
  }
}

// Hot-momentum + guardrail-pace strategy for the pump.fun paper-trading replay.
//
// Determinism: the only inputs are the hello caps and the batch (events, marks,
// fills, account). No clock, no randomness, no network; block_time from events
// is the only time-like signal, and it is used solely for the pace target.
//
// Per batch, in order:
//   1) fold events into per-mint tapes, track block time, record qualified fills
//   2) reconcile the held book with the account and pending orders
//   3) exits first (sorted mints), respecting the order cap
//   4) hot-momentum entries over mints that traded this batch, in event order
//   5) guardrail pace probes to keep positions in flight over the run

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- constants

const LAMPORTS = 1e9;
const TICK_CAP = 3000; // per-mint tape history
const FLOW_WINDOW = 50; // slots in the momentum window

// Curve math: 125 bps fee, capped at the real quote reserve.
const CURVE_FEE_BPS = 125n;
const BPS_DENOM = 10_000n;

// A buy of at least this size marks a mint as "qualified" for pace accounting.
const QUALIFIED_MIN_LAMPORTS = 10_000_000n;

// Momentum entries.
const ENTRY_MAX_PER_MINT = 3;
const ENTRY_COOL_SLOTS = 300; // no re-entry for this long after an exit
const ENTRY_MIN_AGE = 30;
const ENTRY_MAX_AGE = 3000;
const ENTRY_MAX_RUNUP = 50; // price / startPrice - 1
const ENTRY_MIN_BUYERS = 10;
const ENTRY_MIN_RQ = 10; // real SOL reserve, in SOL
const ENTRY_MAX_RQ = 300;
const ENTRY_MAX_DRAWDOWN = 0.35; // 1 - price / maxPrice
const ENTRY_MIN_FLOW_NET = 20; // SOL
const ENTRY_MIN_FLOW_BUYERS = 42;
const ENTRY_BIG_FLOW_NET = 35; // SOL
const STAKE_BIG = 0.45; // SOL
const STAKE_SMALL = 0.25; // SOL
const RESERVE_SHARE = 0.0095; // never take more than this share of real SOL reserves
const MIN_ORDER_SOL = 0.011;
const CASH_BUFFER_SOL = 0.001;
const ENTRY_SLIPPAGE_BPS = 800;

// Exits.
const PROBE_MAX_HOLD = 18; // slots
const PROBE_TAKE_PROFIT = 1.035; // value / cost
const PROBE_STOP_LOSS = 0.965;
const TAKE_PROFIT = 1.8;
const STOP_LOSS = 0.84;
const TRAIL_ARM = 1.5; // peak / cost before the trailing stop can fire
const TRAIL_GIVEBACK = 0.7; // value / peak
const MAX_HOLD = 225; // slots
const EXIT_FLOW_NET = -5; // SOL
const EXIT_SLIPPAGE_BPS = 10_000;

// Guardrail pace probes.
const PACE_TARGET = 30; // desired qualified + held positions
const PACE_WINDOW_SLOTS = 16_200; // block-time seconds to reach the target
const PACE_MIN_FREE_SLOTS = 3;
const PACE_MIN_GAP = 20; // slots between probes
const PROBE_MIN_RQ = 5; // SOL
const PROBE_MAX_RQ = 100;
const PROBE_MIN_FLOW_BUYERS = 8;
const PROBE_MIN_DELTA = -0.05; // price / priceOld - 1
const PROBE_MAX_DELTA = 0.25;
const PROBE_SOL = 0.015;
const PROBE_SLIPPAGE_BPS = 300;
const PROBE_SCORE_NET_WEIGHT = 2; // score = buyers + 2*net + 0.1*rq
const PROBE_SCORE_RQ_WEIGHT = 0.1;

/** Slot sentinel meaning "never" for cooldowns and the last-probe marker. */
const NEVER = -1_000_000_000;

// ---------------------------------------------------------------- tape types

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number; // -1 when first seen through a trade
  creator: string;
  startPrice: number;
  buyers: Set<string>; // non-creator buyers
  ticks: Tick[];
  maxPrice: number;
  lastTradeSlot: number;
  entries: number;
  coolUntil: number;
  complete: boolean;
  devSold: boolean; // creator sold at some observed point
}

interface Held {
  openedSlot: number;
  peakValueSol: number;
  probe: boolean;
}

interface Flow {
  net: number; // SOL, buys minus sells
  buyers: number; // distinct non-creator buyers
  priceOld: number; // last price at or before slot - window
}

interface CurveView {
  virtual_quote_reserves: bigint;
  virtual_token_reserves: bigint;
  real_quote_reserves: bigint;
}

// ---------------------------------------------------------------- helpers

function priceOf(quote: bigint | string, tokens: bigint | string): number {
  const q = Number(BigInt(quote));
  const t = Number(BigInt(tokens));
  if (!(t > 0)) return 0;
  return q / t;
}

function lastPrice(tape: Tape): number {
  const tick = tape.ticks[tape.ticks.length - 1];
  return tick === undefined ? 0 : tick.price;
}

/** Net SOL flow and distinct non-creator buyers over ticks strictly newer than slot - window. */
function flow(tape: Tape, slot: number, window = FLOW_WINDOW): Flow {
  const cutoff = slot - window;
  let net = 0;
  const buyers = new Set<string>();
  let priceOld = tape.ticks.length > 0 ? tape.ticks[0].price : 0;
  for (const tick of tape.ticks) {
    if (tick.slot <= cutoff) {
      priceOld = tick.price;
      continue;
    }
    net += tick.buy ? tick.sol : -tick.sol;
    if (tick.buy && tick.user !== tape.creator) buyers.add(tick.user);
  }
  return { net, buyers: buyers.size, priceOld };
}

/** SOL a full sell would return: q = tokens*vq/(vt+tokens), capped at rq, minus the 125 bps fee. */
function sellValueSol(tokens: bigint, curve: CurveView): number {
  if (tokens <= 0n) return 0;
  const denom = curve.virtual_token_reserves + tokens;
  if (denom <= 0n) return 0;
  let q = (tokens * curve.virtual_quote_reserves) / denom;
  if (q > curve.real_quote_reserves) q = curve.real_quote_reserves;
  const fee = (q * CURVE_FEE_BPS + (BPS_DENOM - 1n)) / BPS_DENOM;
  return Number(q - fee) / LAMPORTS;
}

// ---------------------------------------------------------------- strategy

export class Strategy {
  tapes = new Map<Pubkey, Tape>();
  held = new Map<Pubkey, Held>();
  qualified = new Set<Pubkey>();
  firstBlockTime: number | null = null;
  nowBlockTime: number | null = null;
  lastProbeSlot = NEVER;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    // 1) Fold this slot's events into per-mint tapes and block-time tracking.
    const tradedThisBatch: Pubkey[] = [];
    const seenTraded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (typeof e.block_time === 'number') {
        if (this.firstBlockTime === null) this.firstBlockTime = e.block_time;
        this.nowBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        if (!this.tapes.has(e.mint)) {
          this.createTape(e.mint, e.slot, e.creator, priceOf(e.virtual_quote_reserves, e.virtual_token_reserves));
        }
      } else if (e.event === 'TradeEvent') {
        let tape = this.tapes.get(e.mint);
        if (tape === undefined) {
          // First sighting through a trade: no create slot, price starts here.
          tape = this.createTape(e.mint, -1, e.creator, priceOf(e.virtual_quote_reserves, e.virtual_token_reserves));
        }
        const price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        tape.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
          user: e.user,
          price,
        });
        if (tape.ticks.length > TICK_CAP) tape.ticks.splice(0, tape.ticks.length - TICK_CAP);
        if (price > tape.maxPrice) tape.maxPrice = price;
        tape.lastTradeSlot = e.slot;
        if (e.is_buy) {
          if (e.user !== tape.creator) tape.buyers.add(e.user);
        } else if (e.user === tape.creator) {
          tape.devSold = true;
        }
        if (!seenTraded.has(e.mint)) {
          seenTraded.add(e.mint);
          tradedThisBatch.push(e.mint);
        }
      } else if (e.event === 'CompleteEvent') {
        let tape = this.tapes.get(e.mint);
        if (tape === undefined) tape = this.createTape(e.mint, -1, '', 0);
        tape.complete = true;
      }
    }

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= QUALIFIED_MIN_LAMPORTS) {
        this.qualified.add(f.mint);
      }
    }

    // Pending orders, indexed once for the rest of the batch.
    const pendingMints = new Set<Pubkey>();
    const pendingSells = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSells.add(p.order.mint);
    }

    // 2) Keep the held book aligned with the account.
    for (const mint of state.positions.keys()) {
      if (!this.held.has(mint)) this.held.set(mint, { openedSlot: now, peakValueSol: 0, probe: false });
    }
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) this.held.delete(mint);
    }

    // 3) Exits first, mints in sorted order.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
    const sortedMints = [...state.positions.keys()].sort();
    for (const mint of sortedMints) {
      if (orders.length >= cap) break;
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const position = state.positions.get(mint);
      if (position === undefined) continue;
      const tape = this.ensureTape(mint, curve);
      const value = sellValueSol(position.token_amount, curve) - txFeeSol;
      const cost = Number(position.cost_lamports) / LAMPORTS;
      const held = this.held.get(mint);
      if (held === undefined) continue;
      if (value > held.peakValueSol) held.peakValueSol = value;
      const heldSlots = now - held.openedSlot;
      let exit = false;
      if (held.probe) {
        exit = heldSlots >= PROBE_MAX_HOLD || value >= cost * PROBE_TAKE_PROFIT || value <= cost * PROBE_STOP_LOSS;
      } else {
        const f = flow(tape, now);
        exit =
          value >= cost * TAKE_PROFIT ||
          value <= cost * STOP_LOSS ||
          (held.peakValueSol >= cost * TRAIL_ARM && value <= held.peakValueSol * TRAIL_GIVEBACK) ||
          heldSlots >= MAX_HOLD ||
          f.net < EXIT_FLOW_NET;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
      tape.coolUntil = now + ENTRY_COOL_SLOTS;
    }

    // 4) Hot-momentum entries over mints that traded this batch, in event order.
    let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
    for (const mint of tradedThisBatch) {
      if (orders.length >= cap || slots <= 0) break;
      if (pendingMints.has(mint)) continue;
      const tape = this.tapes.get(mint);
      if (tape === undefined || tape.complete) continue;
      if (tape.entries >= ENTRY_MAX_PER_MINT) continue;
      if (now < tape.coolUntil) continue;
      if (state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = lastPrice(tape);
      if (tape.createdSlot >= 0) {
        const age = now - tape.createdSlot;
        if (age < ENTRY_MIN_AGE || age > ENTRY_MAX_AGE) continue;
        if (!(tape.startPrice > 0)) continue;
        const runup = price / tape.startPrice - 1;
        if (runup < 0 || runup > ENTRY_MAX_RUNUP) continue;
      }
      if (tape.buyers.size < ENTRY_MIN_BUYERS) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rq < ENTRY_MIN_RQ || rq > ENTRY_MAX_RQ) continue;
      if (!(tape.maxPrice > 0)) continue;
      if (1 - price / tape.maxPrice > ENTRY_MAX_DRAWDOWN) continue;
      const f = flow(tape, now);
      if (f.net < ENTRY_MIN_FLOW_NET || f.buyers < ENTRY_MIN_FLOW_BUYERS) continue;
      const stake = f.net >= ENTRY_BIG_FLOW_NET ? STAKE_BIG : STAKE_SMALL;
      const amount = Math.min(stake, RESERVE_SHARE * rq);
      if (amount < MIN_ORDER_SOL) continue;
      if (freeCashSol < amount + CASH_BUFFER_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.round(amount * LAMPORTS)),
        max_slippage_bps: ENTRY_SLIPPAGE_BPS,
      });
      tape.entries += 1;
      slots -= 1;
      this.held.set(mint, { openedSlot: now, peakValueSol: 0, probe: false });
      freeCashSol -= amount;
    }

    // 5) Guardrail pace probes: keep enough positions in flight over time.
    if (orders.length < cap && slots >= PACE_MIN_FREE_SLOTS) {
      const nowBt = this.nowBlockTime ?? 0;
      const firstBt = this.firstBlockTime ?? nowBt;
      const elapsed = Math.max(0, nowBt - firstBt);
      const paceDue = Math.min(PACE_TARGET, Math.floor((PACE_TARGET * elapsed) / PACE_WINDOW_SLOTS));
      const behind = paceDue - (this.qualified.size + this.held.size);
      if (behind > 0 && now - this.lastProbeSlot >= PACE_MIN_GAP) {
        let bestMint: Pubkey | null = null;
        let bestAmount = 0;
        let bestScore = -Infinity;
        for (const mint of tradedThisBatch) {
          if (this.held.has(mint) || state.positions.has(mint)) continue;
          if (pendingMints.has(mint)) continue;
          if (this.qualified.has(mint)) continue;
          const tape = this.tapes.get(mint);
          if (tape === undefined || tape.complete) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < PROBE_MIN_RQ || rq > PROBE_MAX_RQ) continue;
          const f = flow(tape, now);
          if (f.net < 0 || f.buyers < PROBE_MIN_FLOW_BUYERS) continue;
          if (!(f.priceOld > 0)) continue;
          const delta = lastPrice(tape) / f.priceOld - 1;
          if (delta < PROBE_MIN_DELTA || delta > PROBE_MAX_DELTA) continue;
          const amount = Math.min(PROBE_SOL, RESERVE_SHARE * rq);
          if (amount < MIN_ORDER_SOL) continue;
          const score = f.buyers + PROBE_SCORE_NET_WEIGHT * f.net + PROBE_SCORE_RQ_WEIGHT * rq;
          if (score > bestScore) {
            bestScore = score;
            bestMint = mint;
            bestAmount = amount;
          }
        }
        if (bestMint !== null) {
          orders.push({
            side: 'buy',
            mint: bestMint,
            quote_lamports: BigInt(Math.round(bestAmount * LAMPORTS)),
            max_slippage_bps: PROBE_SLIPPAGE_BPS,
          });
          this.held.set(bestMint, { openedSlot: now, peakValueSol: 0, probe: true });
          this.lastProbeSlot = now;
        }
      }
    }

    return orders;
  }

  private createTape(mint: Pubkey, createdSlot: number, creator: string, startPrice: number): Tape {
    const tape: Tape = {
      createdSlot,
      creator,
      startPrice,
      buyers: new Set(),
      ticks: [],
      maxPrice: startPrice,
      lastTradeSlot: -1,
      entries: 0,
      coolUntil: NEVER,
      complete: false,
      devSold: false,
    };
    this.tapes.set(mint, tape);
    return tape;
  }

  private ensureTape(mint: Pubkey, curve: CurveView): Tape {
    const existing = this.tapes.get(mint);
    if (existing !== undefined) return existing;
    return this.createTape(mint, -1, '', priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves));
  }
}

export function createStrategy(): Strategy {
  return new Strategy();
}

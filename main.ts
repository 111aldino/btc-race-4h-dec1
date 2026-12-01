// btc-race-4h-20261201-1000 entry: slow trend-hold on 1-minute CBBTC bars.
//
// Idea, from the published dev window: a 1-minute bar moves ~7 bps (stdev) while a
// full-size round trip pays ~26 bps in fees, slippage and impact, so churning on
// fast signals bleeds out. This bot instead rides the slow trend: it goes long
// (full size) only while the fast EMA sits above the slow EMA and price holds
// above the slow EMA, then stays in until price breaks under the slow EMA by a
// buffer, a trailing stop from the peak close since entry trips, or the position
// is 3% under water. Entries and exits are sent as three slices in one reply
// (each at least the 100 USDC minimum), and a pace quota tops up the trade count
// with small 150 USDC trades whenever fills fall behind one per ten bars, so the
// race guardrail of 20 trades in 240 bars is met without forcing the main
// position to churn. Everything is a deterministic function of the bars seen:
// no clock, no network, no randomness.
//
// Protocol: agent-fun/bars-replay/v1 via vendor/makefun-bars.ts. Orders decided
// on a batch fill at the next bar's open; hello carries the caps and fees.

import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 30;
const SLOW_SPAN = 120;
const MIN_BARS_BEFORE_ENTRY = 120;
const PACE_MIN_BARS = 30;
const PACE_TARGET_CAP = 24; // the race guardrail needs 20 trades in 240 bars; never force more
const EXIT_BUFFER = 0.005; // exit when close < slow EMA * (1 - 0.5%)
const TRAIL_STOP = 0.02; // exit when close < peak close since entry * (1 - 2%)
const HARD_STOP = 0.97; // exit when position value < 97% of its cost
const MAX_SLIPPAGE_BPS = 200;
const SLICES = 3;
const PACE_NOTIONAL = 150_000_000n; // 150 USDC in quote units (6 decimals)
const PACE_HOLD_BARS = 15;
const PACE_TP = 0.003; // +0.3% on a pace trade
const PACE_SL = 0.003; // -0.3% on a pace trade
const PARTIAL_MIN_HOLD = 15;

let barsSeen = 0;
let fastEma: number | null = null;
let slowEma: number | null = null;
let prevClose: number | null = null;
let peakCloseSinceEntry = 0;
let entryBar = -1;
let paceMode = false;
let filledOrders = 0;

function stepEma(prev: number | null, span: number, close: number): number {
  if (prev === null) return close;
  return prev + (2 / (span + 1)) * (close - prev);
}

/** Split a buy total into up to SLICES orders, each at least the minimum notional. */
function buySlices(state: BarsState, total: bigint): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (total < minNotional) return [];
  let n = SLICES;
  while (n > 1 && total / BigInt(n) < minNotional) n -= 1;
  const each = total / BigInt(n);
  const orders: OrderInput[] = [];
  for (let i = 0; i < n; i += 1) {
    const amount = i === n - 1 ? total - each * BigInt(n - 1) : each;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Split a sell of qty into up to SLICES orders, each worth at least the minimum at the latest close. */
function sellSlices(state: BarsState, qty: bigint): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const value = state.value(SYMBOL, qty);
  let n = SLICES;
  while (n > 1 && value / BigInt(n) < minNotional) n -= 1;
  const each = qty / BigInt(n);
  const orders: OrderInput[] = [];
  for (let i = 0; i < n; i += 1) {
    const amount = i === n - 1 ? qty - each * BigInt(n - 1) : each;
    if (amount > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledOrders += 1;
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    barsSeen += 1;
    fastEma = stepEma(fastEma, FAST_SPAN, close);
    slowEma = stepEma(slowEma, SLOW_SPAN, close);
    const uptick = prevClose !== null && close >= prevClose;
    prevClose = close;
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const paceTarget = Math.min(PACE_TARGET_CAP, Math.floor(state.seq / 10));
    const paceBehind = paceTarget - filledOrders;

    if (held !== undefined && held.qty > 0n) {
      if (entryBar < 0) {
        entryBar = state.seq;
        peakCloseSinceEntry = close;
      }
      if (close > peakCloseSinceEntry) peakCloseSinceEntry = close;
      const value = state.value(SYMBOL, held.qty);
      const heldBars = state.seq - entryBar;

      if (paceMode) {
        const gain = held.cost > 0n ? Number(value) / Number(held.cost) - 1 : 0;
        if (heldBars >= PACE_HOLD_BARS || gain >= PACE_TP || gain <= -PACE_SL) {
          paceMode = false;
          entryBar = -1;
          return sellSlices(state, held.qty);
        }
        return [];
      }

      const trendBroken = slowEma !== null && close < slowEma * (1 - EXIT_BUFFER);
      const trailed = peakCloseSinceEntry > 0 && close < peakCloseSinceEntry * (1 - TRAIL_STOP);
      const stopped = held.cost > 0n && value * 100n < held.cost * 97n;
      if (trendBroken || trailed || stopped) {
        entryBar = -1;
        return sellSlices(state, held.qty);
      }
      // Pace top-up: bank one partial slice when fills lag badly and we have held a while.
      if (paceBehind >= 3 && heldBars >= PARTIAL_MIN_HOLD) {
        const sliceQty = held.qty / 4n;
        const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
        if (sliceQty > 0n && state.value(SYMBOL, sliceQty) >= minNotional) {
          return [{ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    // Flat.
    entryBar = -1;
    paceMode = false;
    if (fastEma === null || slowEma === null) return [];
    if (barsSeen >= MIN_BARS_BEFORE_ENTRY && fastEma > slowEma && close > slowEma) {
      const room = state.weightRoom(SYMBOL);
      const total = state.cash < room ? state.cash : room;
      return buySlices(state, total);
    }
    const paceTrendOk = close > slowEma * 0.999 || (state.seq > 180 && paceBehind >= 2);
    if (barsSeen >= PACE_MIN_BARS && paceBehind >= 3 && uptick && paceTrendOk && state.cash >= PACE_NOTIONAL) {
      paceMode = true;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: PACE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});

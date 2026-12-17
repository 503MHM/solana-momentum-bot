// Free Solana Hourly Bars Sprint — a mean-reversion bot.
//
// Idea: dev-window grading showed momentum chasing loses here —
// hourly Solana assets overshoot and snap back. So this bot buys
// the three weakest 24-hour performers (only while they are down,
// otherwise it sits in cash), rotates daily, and cuts any position
// that falls 12% from its highest close since entry.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from "./vendor/makefun-bars.ts";

const LOOKBACK = 24; // bars of momentum history (dev grading: 12 churned and bled fees)
const REBALANCE_EVERY = 24; // bars between rotations
const HOLD_AT_MOST = 3; // concentrated, but not all-in on one coin
const TRAILING_STOP_BPS = 1200n; // exit after a 12% fall from the peak
const SLIPPAGE_BPS = 10_000; // fills matter more than a perfect price

/** Latest close per symbol per batch, null before its first bar. */
const closes = new Map<string, (bigint | null)[]>();
/** Highest close seen for each held symbol since it was bought. */
const peak = new Map<string, bigint>();
let nextRotation = LOOKBACK;
let queuedBuys: string[] | null = null;

const slots = (s: BarsState) =>
  Math.min(HOLD_AT_MOST, s.hello.caps.max_open_positions, s.hello.caps.max_orders_per_bar);

/** Symbols ranked by 24-bar return, weakest first, down moves only. */
function laggards(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol) ?? [];
    const now = series[seq];
    const then = series[seq - LOOKBACK];
    if (now != null && then != null && now < then) ranked.push({ symbol, now, then });
  }
  ranked.sort((a, b) => {
    const left = a.now * b.then;
    const right = b.now * a.then;
    return left < right ? -1 : left < right ? 1 : 0;
  });
  return ranked.slice(0, slots(state)).map((r) => r.symbol);
}

function buyOrders(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const fresh = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (fresh.length === 0) return [];
  const evenSplit = state.cash / BigInt(fresh.length);
  const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = evenSplit < weightCap ? evenSplit : weightCap;
  if (slice < BigInt(fees.min_notional_quote_units)) return [];
  return fresh.map((symbol) => ({ side: "buy", symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE_BPS }));
}

await runBars({
  onHello(state) {
    nextRotation = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series.push(state.close(symbol));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    // Trailing stop first: protect gains before thinking about rotation.
    const stopped: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const close = state.close(symbol);
      if (close === null) continue;
      const high = peak.get(symbol);
      if (high === undefined || close > high) peak.set(symbol, close);
      else if (close * BPS < high * (BPS - TRAILING_STOP_BPS)) {
        stopped.push({ side: "sell", symbol, qty: position.qty, max_slippage_bps: SLIPPAGE_BPS });
        peak.delete(symbol);
      }
    }
    if (stopped.length > 0) return stopped;

    // Buys queued by a rotation whose sells filled on the last bar.
    if (queuedBuys !== null) {
      const orders = buyOrders(state, queuedBuys);
      queuedBuys = null;
      return orders;
    }

    if (batch.seq < nextRotation) return [];
    nextRotation = batch.seq + REBALANCE_EVERY;
    const want = laggards(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: "sell", symbol, qty: p.qty, max_slippage_bps: SLIPPAGE_BPS }));
    for (const { symbol } of sells) peak.delete(symbol);
    if (sells.length === 0) return buyOrders(state, want);
    queuedBuys = want; // proceeds land next bar; buy then
    return sells;
  },
});

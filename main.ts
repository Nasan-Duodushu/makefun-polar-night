// Polar Night: aurora breakouts out of a dark, quiet tape.
//
// Three UTC days of hourly bars, seven Solana names, a 25% weight cap,
// and a prize only for beating buy-and-hold. In a window that short the
// expensive mistakes are (a) sitting in cash while the whole board
// lifts, because the baseline never blinks, and (b) paying fees to chase
// noise that was never a move. This bot is built around telling those
// two tapes apart.
//
// The signal is compression, then release. Each name's recent hourly
// ranges are compared with its own longer history: when the last eight
// bars have been unusually quiet for that asset, the tape is "dark".
// A close through the top of the prior eighteen bars out of that quiet
// is the aurora — the first bar that actually wants to go somewhere.
// Candidates are then ranked not by raw return but by strength against
// SOL itself over the same stretch, so a name merely floating up with
// the market does not outrank one genuinely leading it; SOL, having no
// relative strength against itself, is judged on its own trend.
//
// Exposure follows breadth. If most of the board sits above its slow
// average, the bot stays close to fully invested in its best four
// names, because that is the tape where cash loses to the baseline.
// If breadth is poor it holds roughly half in cash, which is the only
// reliable edge in a falling window. When no breakout qualifies but
// breadth is strong, it still holds the leading names at reduced
// weight rather than concede the rally outright.
//
// Defence is volatility-scaled, checked every bar: a stop at two and a
// half average ranges under the best close since entry, a hard floor
// under cost, and an exit when relative strength versus SOL decays
// through zero. Positions that have gone nowhere for a full day are
// closed to free the slot — in a three-day window, a dead position is
// a decision too. Rebalances run every four bars, sells first, buys
// the following bar, since a sell's proceeds cannot fund a same-reply
// buy. Everything is deterministic: closes already seen are the only
// input, ties break by symbol name, no clock, no randomness.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Order = BuyInput | SellInput;

interface BarRec {
  close: number;
  high: number;
  low: number;
}

const HISTORY = 20; // bars before the first decision
const REBALANCE_EVERY = 4;
const MAX_NAMES = 4;
const CAP = 0.24;
const SLIPPAGE = 180;
const STALE_BARS = 26;

const bars = new Map<string, BarRec[]>();
const entryTick = new Map<string, number>();
const bestClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let tick = -1;
let pendingBuys: Map<string, number> | null = null;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function sma(series: BarRec[], span: number): number {
  const tail = series.slice(-span);
  return mean(tail.map((b) => b.close));
}

/** Average true-range-like span, as a fraction of price. */
function rangeFrac(series: BarRec[], span: number): number {
  const tail = series.slice(-span);
  if (!tail.length) return 0.01;
  return Math.max(mean(tail.map((b) => (b.high - b.low) / b.close)), 0.0015);
}

/** Return over the last `span` bars, close to close. */
function retOver(series: BarRec[], span: number): number {
  if (series.length <= span) return 0;
  return series[series.length - 1].close / series[series.length - 1 - span].close - 1;
}

/**
 * How quiet the last eight bars are versus this asset's own norm.
 * Below 0.75 the tape counts as compressed; above 1.3 it is already
 * moving and a "breakout" is probably just continuation noise.
 */
function compression(series: BarRec[]): number {
  const recent = rangeFrac(series, 8);
  const norm = rangeFrac(series.slice(0, -8).length >= 8 ? series.slice(0, -8) : series, 24);
  return recent / norm;
}

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
  breakout: boolean;
}

function evaluate(symbol: string): Candidate | null {
  const series = bars.get(symbol);
  if (!series || series.length < HISTORY) return null;
  const price = series[series.length - 1].close;
  if (price <= sma(series, 24)) return null; // no longs under the slow average
  const prior = series.slice(-19, -1);
  const ceiling = Math.max(...prior.map((b) => b.high));
  const breakout = price > ceiling;
  const quiet = compression(series);
  const sol = bars.get('SOL');
  const relStrength =
    symbol === 'SOL' || !sol ? retOver(series, 18) : retOver(series, 18) - retOver(sol, 18);
  if (relStrength <= -0.01) return null; // lagging the market badly
  const vol = rangeFrac(series, 14);
  // Breakouts out of compression are the headline act; plain leaders
  // still count, at a discount, so a strong tape is never sat out.
  const shape = breakout ? (quiet < 0.8 ? 1.6 : quiet < 1.15 ? 1.25 : 0.9) : 0.55;
  const score = ((relStrength + 0.02) / vol) * shape;
  if (score <= 0) return null;
  return { symbol, score, vol, breakout };
}

function planTargets(symbols: string[]): Map<string, number> {
  const ranked = symbols
    .filter((s) => tick >= (cooldownUntil.get(s) ?? -1))
    .map(evaluate)
    .filter((c): c is Candidate => c !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_NAMES);
  const targets = new Map<string, number>();
  if (!ranked.length) return targets;
  let above = 0;
  let counted = 0;
  for (const symbol of symbols) {
    const series = bars.get(symbol);
    if (!series || series.length < HISTORY) continue;
    counted++;
    if (series[series.length - 1].close > sma(series, 24)) above++;
  }
  const breadth = counted ? above / counted : 0;
  const anyBreakout = ranked.some((r) => r.breakout);
  let exposure = breadth >= 0.65 ? 0.96 : breadth >= 0.45 ? 0.78 : 0.5;
  if (!anyBreakout) exposure *= 0.8; // leaders only: stay in, but lighter
  const raw = ranked.map((r) => r.score / r.vol);
  const total = raw.reduce((a, b) => a + b, 0);
  ranked.forEach((r, i) => {
    targets.set(r.symbol, Math.min(CAP, (raw[i] / total) * exposure));
  });
  return targets;
}

await runBars({
  onBatch(state, batch) {
    tick++;
    const orders: Order[] = [];
    for (const bar of batch.bars) {
      const series = bars.get(bar.symbol) ?? [];
      series.push({
        close: Number(BigInt(bar.c)),
        high: Number(BigInt(bar.h)),
        low: Number(BigInt(bar.l)),
      });
      bars.set(bar.symbol, series);
      const held = state.positions.get(bar.symbol);
      if (held && held.qty > 0n) {
        const c = series[series.length - 1].close;
        bestClose.set(bar.symbol, Math.max(bestClose.get(bar.symbol) ?? c, c));
        if (!entryTick.has(bar.symbol)) entryTick.set(bar.symbol, tick);
      }
    }
    if (state.warmingUp) return orders;
    const equity = Number(state.equity);
    const symbols = [...state.symbols.keys()].sort();

    // Defence first, every bar, before any new risk is considered.
    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n) continue;
      const series = bars.get(symbol);
      if (!series?.length) continue;
      const price = series[series.length - 1].close;
      const worth = Number(state.value(symbol, position.qty));
      const best = bestClose.get(symbol) ?? price;
      const atrStop = best * (1 - 2.5 * rangeFrac(series, 14));
      const heldFor = tick - (entryTick.get(symbol) ?? tick);
      const sol = bars.get('SOL');
      const relDecay =
        symbol !== 'SOL' && sol && series.length >= HISTORY
          ? retOver(series, 12) - retOver(sol, 12) < -0.035
          : false;
      const stale =
        heldFor >= STALE_BARS && worth < Number(position.cost) * 1.01;
      if (
        price < atrStop ||
        worth < Number(position.cost) * 0.94 ||
        relDecay ||
        stale
      ) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE });
        bestClose.delete(symbol);
        entryTick.delete(symbol);
        cooldownUntil.set(symbol, tick + 6);
      }
    }
    if (orders.length) return orders;

    // Buys queued by the previous bar's rebalance, now that sell
    // proceeds from that bar have settled into cash.
    if (pendingBuys !== null) {
      // Late in a three-day window a fresh position has too few bars
      // left to earn its fees back; past bar 64 the book only defends.
      if (tick > 64) {
        pendingBuys = null;
        return orders;
      }
      let cash = Number(state.cash);
      for (const [symbol, weight] of pendingBuys) {
        const position = state.positions.get(symbol);
        const heldWorth = position ? Number(state.value(symbol, position.qty)) : 0;
        const gap = weight * equity - heldWorth;
        if (gap <= equity * 0.015) continue;
        const spend = Math.min(gap, cash * 0.98);
        if (spend <= 0) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: SLIPPAGE,
        });
        cash -= spend;
        const series = bars.get(symbol);
        if (series?.length) {
          bestClose.set(symbol, series[series.length - 1].close);
          if (!entryTick.has(symbol)) entryTick.set(symbol, tick);
        }
      }
      pendingBuys = null;
      return orders;
    }

    if (tick >= HISTORY && (tick - HISTORY) % REBALANCE_EVERY === 0) {
      const targets = planTargets(symbols);
      for (const [symbol, position] of state.positions) {
        if (position.qty <= 0n) continue;
        const weight = targets.get(symbol) ?? 0;
        const heldWorth = Number(state.value(symbol, position.qty));
        if (weight === 0) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SLIPPAGE });
          bestClose.delete(symbol);
          entryTick.delete(symbol);
        } else if (heldWorth - weight * equity > equity * 0.035) {
          const fraction = Math.min(1, (heldWorth - weight * equity) / heldWorth);
          const qty = (position.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE });
          }
        }
      }
      pendingBuys = targets;
      return orders;
    }
    return orders;
  },
});

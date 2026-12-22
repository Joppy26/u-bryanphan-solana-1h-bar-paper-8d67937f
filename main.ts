// Solana 1H paper bot: regime-switching trend + mean-reversion, long only.
//
// Paper trading only (agent-fun/bars-replay/v1). No network, no keys, no clock,
// no randomness: orders are a deterministic function of the bars received so far
// (no lookahead; a decision on bar k is filled by the harness at bar k+1's open).
//
// Regime detection, per symbol, from its own closes only:
//   - Efficiency ratio ER(10) = |c - c[-10]| / sum |hourly changes| separates
//     directional movement (ER > 0.22, "trend") from choppy movement ("range").
//   - Trend entries: EMA(7) above EMA(19), price above EMA(19), 5h momentum
//     above +0.35% with 12h momentum also positive (a 5h bounce inside a
//     downtrend is not a trend entry), RSI(9) between 44 and 72 (moving, not
//     exhausted), and market breadth (share of symbols with EMA7 > EMA19) not
//     collapsing. Entries are skipped when hourly volatility exceeds 2.5%,
//     where the capped stop would sit inside normal noise.
//   - Range entries: RSI(9) below 30 and close below the lower Bollinger band
//     (12 bars, 1.7 sigma), but not more than 8% under EMA(19) (no falling
//     knives) and only once the close ticks up from the prior bar (some
//     stabilisation, not a still-falling knife), sized smaller than trend.
//   - Candidates are ranked cross-sectionally by momentum per unit volatility
//     and only the best ones that fit the open slots are bought.
//
// Risk controls:
//   - At most 3 open positions; per-position weight is volatility-targeted
//     (base 20% of equity scaled by 1.2% / 14h hourly volatility, clamped to
//     9%-24%, under the 25% harness cap; range trades take 65% of that).
//   - Volatility-scaled stop (2.2%-4.5% under cost), take-profit (+5.5% trend,
//     +3.2% range), trailing stop (2.6% off the peak close-value once up
//     1.8%), trend-break exit (EMA7 below EMA19), RSI exhaustion exit (>73),
//     and a time stop (28 bars trend / 16 bars range without +1% progress).
//   - 8-bar cooldown after an exit, 90 bps max slippage on every order, sells
//     before buys, at most caps.max_orders_per_bar orders per reply.
//   - If activity is still low late in the scored window (fewer than 7 filled
//     trades 36 bars after warm-up ends), entry thresholds relax modestly so
//     the minimum-trades guardrail is met by real signals rather than churn.
//   - Buys are shrunk so modelled pool impact stays under ~40 bps; urgent
//     exits (stop/trailing/trend-break/time) accept wider slippage so a fast
//     drop cannot trap a position behind the tight 90 bps cap, while
//     take-profit/exhaustion exits keep the tight cap. When breadth is strong
//     (>=55% in uptrend) a fourth slot opens, so a broad rally is not
//     under-deployed against buy-and-hold; trend candidates outrank range
//     (oversold) candidates for scarce slots.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 7;
const SLOW = 19;
const RSI_N = 9;
const BAND_N = 12;
const BAND_K = 1.7;
const ER_N = 10;
const ER_TREND = 0.22;
const MOM_N = 5;
const MOM_MIN = 0.0035;
const VOL_N = 14;
const MAX_POSITIONS = 3;
const MAX_SLIPPAGE_BPS = 90;
const COOLDOWN_BARS = 8;
const KEEP = 90; // closes retained per symbol

interface Series {
  lastT: number;
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  rsiGain: number | null;
  rsiLoss: number | null;
  rsiSeed: number[];
}

interface PosMeta {
  mode: 'trend' | 'range';
  sinceSeq: number;
  peakRatio: number; // peak (value / cost) seen at a close
}

const series = new Map<string, Series>();
const meta = new Map<string, PosMeta>();
const pendingMode = new Map<string, 'trend' | 'range'>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { lastT: -1, closes: [], emaFast: null, emaSlow: null, rsiGain: null, rsiLoss: null, rsiSeed: [] };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  if (!(c > 0) || !Number.isFinite(c) || bar.t <= s.lastT) return s; // stale/duplicate/bad bar
  s.lastT = bar.t;
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : null;
  s.closes.push(c);
  if (s.closes.length > KEEP) s.closes.shift();
  s.emaFast = s.emaFast === null ? c : s.emaFast + (2 / (FAST + 1)) * (c - s.emaFast);
  s.emaSlow = s.emaSlow === null ? c : s.emaSlow + (2 / (SLOW + 1)) * (c - s.emaSlow);
  if (prev !== null) {
    const change = c - prev;
    const up = change > 0 ? change : 0;
    const down = change < 0 ? -change : 0;
    if (s.rsiGain === null || s.rsiLoss === null) {
      s.rsiSeed.push(change);
      if (s.rsiSeed.length === RSI_N) {
        s.rsiGain = s.rsiSeed.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_N;
        s.rsiLoss = s.rsiSeed.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_N;
      }
    } else {
      s.rsiGain = (s.rsiGain * (RSI_N - 1) + up) / RSI_N;
      s.rsiLoss = (s.rsiLoss * (RSI_N - 1) + down) / RSI_N;
    }
  }
  return s;
}

function rsi(s: Series): number | null {
  if (s.rsiGain === null || s.rsiLoss === null) return null;
  const moved = s.rsiGain + s.rsiLoss;
  return moved === 0 ? 50 : (100 * s.rsiGain) / moved;
}

function momentum(s: Series, n: number): number | null {
  if (s.closes.length <= n) return null;
  const then = s.closes[s.closes.length - 1 - n];
  return then > 0 ? s.closes[s.closes.length - 1] / then - 1 : null;
}

function efficiencyRatio(s: Series): number | null {
  if (s.closes.length <= ER_N) return null;
  const tail = s.closes.slice(-ER_N - 1);
  let path = 0;
  for (let i = 1; i < tail.length; i++) path += Math.abs(tail[i] - tail[i - 1]);
  return path === 0 ? 0 : Math.abs(tail[tail.length - 1] - tail[0]) / path;
}

/** Hourly return volatility over the last VOL_N changes; null until seeded. */
function volatility(s: Series): number | null {
  if (s.closes.length <= VOL_N) return null;
  const tail = s.closes.slice(-VOL_N - 1);
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) rets.push(tail[i] / tail[i - 1] - 1);
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function lowerBand(s: Series): number | null {
  if (s.closes.length < BAND_N) return null;
  const tail = s.closes.slice(-BAND_N);
  const mean = tail.reduce((a, x) => a + x, 0) / BAND_N;
  const variance = tail.reduce((a, x) => a + (x - mean) * (x - mean), 0) / BAND_N;
  return mean - BAND_K * Math.sqrt(variance);
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Exit decision for a held position, re-evaluated on every fresh bar. */
/** null = hold; otherwise the max slippage (bps) the exit may accept. */
function exitSlippageBps(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): number | null {
  const s = series.get(symbol)!;
  const m = meta.get(symbol);
  const value = state.value(symbol, held.qty);
  if (held.cost === 0n) return null;
  const ratio = Number(value) / Number(held.cost);
  if (m !== undefined && ratio > m.peakRatio) m.peakRatio = ratio;

  const vol = volatility(s) ?? 0.012;
  const stop = clamp(2.6 * vol, 0.022, 0.045);
  if (ratio <= 1 - stop) return 250; // volatility-scaled stop: get out even in a gap
  const target = m?.mode === 'range' ? 1.032 : 1.055;
  if (ratio >= target) return MAX_SLIPPAGE_BPS; // take profit: protect the price
  if (m !== undefined && m.peakRatio >= 1.018 && ratio <= m.peakRatio * (1 - 0.026)) return 250; // trailing
  const r = rsi(s);
  if (r !== null && r > 73) return MAX_SLIPPAGE_BPS; // exhaustion
  if (s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow * 0.9985 && ratio < 1.02) return 250; // trend break
  if (m !== undefined) {
    const maxHold = m.mode === 'range' ? 16 : 28;
    if (state.seq - m.sinceSeq >= maxHold && ratio < 1.01) return 250; // time stop
  }
  return null;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      else if (fill.side === 'buy') pendingMode.delete(fill.symbol); // rejected buy: no stale mode
    }
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      if (push(bar).lastT === bar.t) fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    // Track position metadata: assign on first sight, drop (with cooldown) on exit.
    for (const symbol of [...meta.keys()]) {
      if (!state.positions.has(symbol)) {
        meta.delete(symbol);
        cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      }
    }
    for (const symbol of state.positions.keys()) {
      if (!meta.has(symbol)) {
        meta.set(symbol, { mode: pendingMode.get(symbol) ?? 'trend', sinceSeq: state.seq, peakRatio: 1 });
        pendingMode.delete(symbol);
      }
    }

    const { caps, fees } = state.hello;

    // Market breadth: share of seasoned symbols in an EMA uptrend.
    let seasoned = 0;
    let uptrend = 0;
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.closes.length < SLOW) continue;
      seasoned++;
      if (s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow) uptrend++;
    }
    const breadth = seasoned === 0 ? 0.5 : uptrend / seasoned;

    const sells: SellInput[] = [];
    interface Candidate { symbol: string; mode: 'trend' | 'range'; score: number; weight: number }
    const candidates: Candidate[] = [];
    const relaxed = state.seq - state.warmupBars >= 36 && filledTrades < 7;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const exitBps = exitSlippageBps(state, symbol, held);
        if (exitBps !== null) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: exitBps });
        }
        continue;
      }
      if (s.closes.length < SLOW) continue;
      if ((cooldownUntil.get(symbol) ?? -1) > state.seq) continue;
      const c = s.closes[s.closes.length - 1];
      const r = rsi(s);
      const mom = momentum(s, MOM_N);
      const mom12 = momentum(s, 12);
      const er = efficiencyRatio(s);
      const vol = volatility(s) ?? 0.012;
      if (r === null || mom === null || mom12 === null || er === null || s.emaFast === null || s.emaSlow === null) continue;
      if (vol > 0.025) continue; // stop cap would sit inside noise

      const baseWeight = clamp(0.2 * (0.012 / Math.max(vol, 0.002)), 0.09, 0.24);
      const score = mom / Math.max(vol, 0.002);

      const trendSignal =
        er > ER_TREND &&
        s.emaFast > s.emaSlow &&
        c > s.emaSlow &&
        mom > (relaxed ? 0.001 : MOM_MIN) &&
        mom12 > 0 &&
        r >= 44 &&
        r <= 72 &&
        breadth >= (relaxed ? 0.2 : 0.3);
      if (trendSignal) {
        const breadthScale = breadth >= 0.55 ? 1 : 0.75;
        candidates.push({ symbol, mode: 'trend', score, weight: baseWeight * breadthScale });
        continue;
      }

      const lower = lowerBand(s);
      const rangeSignal =
        er <= ER_TREND + 0.08 &&
        r < (relaxed ? 42 : 30) &&
        lower !== null &&
        c < lower &&
        c > s.closes[s.closes.length - 2] &&
        c > s.emaSlow * 0.92;
      if (rangeSignal) {
        candidates.push({ symbol, mode: 'range', score: -1 + (30 - r) / 100, weight: baseWeight * 0.65 }); // trend outranks oversold
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const slots = Math.min(breadth >= 0.55 ? MAX_POSITIONS + 1 : MAX_POSITIONS, caps.max_open_positions);
    let room = slots - state.positions.size;
    let cash = (state.cash * 98n) / 100n; // keep a 2% cash buffer
    const byWeightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const minNotional = BigInt(fees.min_notional_quote_units);

    for (const cand of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = BigInt(Math.floor(Number(state.equity) * cand.weight));
      if (slice > byWeightCap) slice = byWeightCap;
      if (slice > cash) slice = cash;
      const impact = state.impactBps(cand.symbol, slice);
      if (impact !== null && impact > 40n) slice = (slice * 40n) / impact; // impact is ~linear in size
      if (slice < minNotional) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      pendingMode.set(cand.symbol, cand.mode);
      cash -= slice;
      room--;
    }
    return orders;
  },
});

# Solana 1H Bar Paper Bot

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Joppy26/u-bryanphan-solana-1h-bar-paper-8d67937f/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Joppy26/u-bryanphan-solana-1h-bar-paper-8d67937f/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

![Node](https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-erasable-3178C6?logo=typescript&logoColor=white)
![Paper only](https://img.shields.io/badge/trading-paper%20only-blue)
![Deterministic](https://img.shields.io/badge/deterministic-yes-success)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

Deterministic, long-only paper-trading bot for make.fun's `solana-bars-1h`
template (`agent-fun/bars-replay/v1`, 1-hour bars, ranked by net PnL).
Paper money only: no network, no keys, no real funds, no clock, no randomness.
Orders are a pure function of the bars received so far (no lookahead; a
decision on bar *k* fills at bar *k+1*'s open under the harness).

## Strategy

Regime-switching, per symbol, from its own closes:

- **Regime detection** — efficiency ratio ER(10) = |c − c₋₁₀| / Σ|hourly
  changes|. ER > 0.22 is a trending market; otherwise it is treated as range.
- **Trend entries** — EMA(7) > EMA(19), price above EMA(19), 5h momentum
  > +0.35% with 12h momentum also positive (no buying 5h bounces inside a
  downtrend), RSI(9) in [44, 72], and market breadth (share of symbols with
  EMA7 > EMA19) at least 30%. Entries skip symbols with hourly volatility
  above 2.5%, where the capped stop would sit inside normal noise.
- **Range entries** — RSI(9) < 30 with the close below the lower Bollinger
  band (12 bars, 1.7σ), no more than 8% under EMA(19), and only once the
  close ticks up from the prior bar, sized at 65% of a trend trade.
- **Selection** — candidates are ranked cross-sectionally by momentum per
  unit volatility; only the best that fit the open slots (max 3 positions, 4 in strong breadth)
  are bought.

## Risk controls

- Volatility-targeted sizing: base 20% of equity scaled by
  1.2% / 14h hourly volatility, clamped to 9%–24% (under the 25% cap),
  with a 2% cash buffer.
- Volatility-scaled stop (2.2%–4.5% under cost), take-profit (+5.5% trend /
  +3.2% range), trailing stop (2.6% off peak once up 1.8%), trend-break exit
  (EMA7 < EMA19 by 0.15%, hysteresis against whipsaw), RSI exhaustion exit (> 73), time stop (28 / 16 bars).
- 8-bar cooldown after an exit, sells before buys, harness order caps
  respected. Buys are shrunk so modelled pool impact stays under ~40 bps.
  Urgent exits (stop/trailing/trend-break/time) accept up to 250 bps slippage
  so a fast drop cannot trap a position; take-profit/exhaustion exits keep a
  tight 90 bps cap. Trend candidates outrank oversold range candidates, and
  strong breadth (>=55% in uptrend) opens a fourth slot so a broad rally is
  not under-deployed against buy-and-hold.
- If fewer than 7 trades have filled 36 bars after warm-up ends, entry
  thresholds relax modestly so the minimum-trades guardrail is met by
  signals, not churn.

## Run

The grader runs `node /bot/main.ts` (Node ≥ 22.18 runs the TypeScript as-is).
`vendor/makefun-bars.ts` is the bars-replay protocol shim from the
competition kit SDK. To grade locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint)
- `vendor/makefun-bars.ts` — protocol shim (kit SDK, vendored)
- `.makefun/owner.json` — entrant wallet claim file
- `LICENSE` — MIT

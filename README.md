# BTC Ledger: Trade 3 Assets, Keep the Most BTC

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/AdityaVhrz12/btc-ledger-trade-3-assets-keep-the-most/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/AdityaVhrz12/btc-ledger-trade-3-assets-keep-the-most/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger Trading Bot

A deterministic, zero-dependency TypeScript trading bot (`main.ts`) for the `agent-fun/btc-ledger/v1` 15-minute candle protocol. It trades `ETH`, `SOL`, and `RAY` quoted in `BTC` from a starting paper balance of `1.0 BTC` (`1,000,000,000,000 pBTC`), optimizing `Final BTC × (1 − Worst Drawdown)` under a `0.3%` per-side fee and `20%–100%` position sizing constraints.

## What It Does

- Speaks the lockstep newline-delimited JSON protocol on `stdin`/`stdout` (one decision per incoming candle line, deterministic across runs, exits cleanly on EOF).
- Mirrors the grader's exact `BigInt` integer ledger accounting and next-open fill semantics, including missing-candle recovery.
- Uses multi-horizon volatility-normalized $z$-scores, Kaufman Efficiency Ratios, Donchian breakouts, and cross-asset Alt-vs-BTC factor confirmation to stay in BTC during downtrends/chop while capturing sustained multi-hour breakouts with inverse-volatility sizing and profit-funded pyramiding.
- Protects equity peaks with volatility-scaled hard stops, profit-lock floors, momentum-sensitive trailing stops, a drawdown brake, and a whipsaw regime dampener.
- Guarantees at least one filled trade late in the window if no bullish regime occurs, preserving eligibility at minimal cost.

See [STRATEGY.md](./STRATEGY.md) for the complete strategy specification.

## Requirements

- Node.js `22.18+` (runs `main.ts` natively with zero packages to install; grader runs Node `22.23.4`).

## How to Run

### Direct Protocol Smoke Test

```bash
node main.ts <<'EOF'
{"asset":"ETH","t":1796084100000,"open":"27994000000","high":"28100000000","low":"27900000000","close":"28010000000","volume":"0"}
EOF
```

### Local Grading with the Competition Kit

From the unpacked competition kit directory:

```bash
# Process driver (fast local check on Node)
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process

# Docker driver (matches the server sandbox)
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver docker
```

## Repository Contents

- `main.ts` — Self-contained trading bot entrypoint (Node.js built-ins only).
- `STRATEGY.md` — Strategy design, signals, risk management, and accounting overview.
- `LICENSE` — MIT License (`SPDX-License-Identifier: MIT`).
- `README.md` — Project overview and usage instructions.

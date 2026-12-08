# Strategy: Cross-Asset Regime Breakout & Drawdown-Budget BTC Ledger Bot

## 1. Objective Alignment

The competition ranks entries by exact integer score:

$$\text{Score} = \left\lfloor F \cdot (1 - D) \right\rfloor$$

where $F$ is the final BTC balance (in pBTC) after liquidating remaining positions and $D$ is the worst peak-to-trough drawdown across the entire 288-step (72-hour) equity curve. Every buy and sell pays a 0.30% fee (0.60% round-trip), fills at the next candle open, and must size between 20% and 100% of total holdings.

Two structural consequences follow directly from this payoff and fee geometry:

1. **Asymmetric drawdown penalty**: An unrecovered loss penalizes the score roughly twice (reducing both $F$ and $1 - D$), and even a fully recovered drawdown permanently caps $1 - D$. Staying in 100% BTC is the optimal default stance during alt-vs-BTC downtrends and choppy sideways ranges.
2. **Fee hurdle vs. 15-minute microstructure noise**: On 15-minute Solana DEX pool candles (`ETH/BTC`, `SOL/BTC`, `RAY/BTC`), typical bar-to-bar volatility is ~0.31%–0.46% with negative lag-1 autocorrelation from pool sampling bounce. A 0.60% round-trip fee destroys high-frequency trading; only genuine multi-hour directional trends (3–16 hours) have sufficient signal-to-noise ratio to generate net BTC alpha.

## 2. Exact Local Ledger Mirror

`main.ts` maintains a deterministic `BigInt` mirror of the competition ledger (`10^12` pBTC scale, `9970 / 10000` fee multiplier, exact integer flooring). As each new timestamp arrives, pending orders from the previous step are resolved at each asset's candle open—or discarded cleanly if an asset has a missing candle—keeping tracked BTC balance, asset quantities, average entry prices, post-entry high-water marks, equity peak, and filled trade count synchronized with the grader. This prevents unintended `insufficient_btc` or `no_position` rejections.

## 3. Signal Architecture (Scale-Invariant & Causal)

All signals are strictly causal, dimensionless, and asset-name-agnostic:

- **Multi-horizon EMAs**: Fast (8-bar / 2h), medium (20-bar / 5h), and slow (48-bar / 12h) exponential moving averages capture short-, medium-, and macro-horizon trend alignment.
- **Realized volatility & statistical $z$-scores**: A 32-bar EWMA variance estimator computes realized per-bar volatility $\sigma_t$ (floored at 26 bps). Multi-horizon log returns $r_L$ are normalized by Brownian scaling:
  $$z_L = \frac{r_L}{\sigma_t \sqrt{L}}$$
  This automatically demands proportionally larger price moves from noisier assets before entering, eliminating random-walk false breakouts.
- **Kaufman Efficiency Ratio ($\text{ER}_L$)**: Measures directional net log-move divided by total absolute bar-to-bar path length over $L \in \{8, 12, 16, 20, 40\}$ bars, separating smooth directional trends from high-noise chop.
- **Rolling Donchian breakouts**: Checks proximity to rolling 24-, 36-, 64-, and 96-bar highs so genuine regime shifts (including V-bottom rebounds after an earlier downtrend) are detected without anchoring to the starting price.
- **Cross-asset Alt-vs-BTC Factor Confirmation**: Because ETH, SOL, and RAY are all quoted in BTC, real BTC-dominance shifts appear simultaneously across the basket. The bot computes basket-level breadth (`breakoutCount`, `posFastCount`, `posSlowCount`, `negCount`) and cross-asset average $z$-scores (`avgZ12`, `avgZ16`, `avgZ40`, `minZ12`) to filter out single-pool noise.

## 4. Entry, Pyramiding, and Sizing

New positions are opened only after warmup (≥16 bars) and with sufficient time left in the window (≥14 bars) to amortize round-trip fees, via four complementary paths:

1. **Cross-Asset Simultaneous Fresh Breakout**: At least 2 assets break out together above 36-bar highs with strong 12-bar basket momentum (`avgZ12 >= 1.40`, `avgR12 >= 1.3%`) and no lagging collapse (`minZ12 >= 0.35`).
2. **Broad Sustained Fast Trend**: Multi-asset 16-bar uptrend (`avgZ16 >= 1.45`, `avgR16 >= 1.5%`, `avgEr16 >= 0.30`) with clean asset-level efficiency (`er16 >= 0.36`).
3. **Broad Steady Multi-Hour Drift**: Persistent 40-bar (10-hour) uptrend (`emaFast > emaMed > emaSlow`, `z40 >= 1.60`, `r40 >= 2.4%`) catching gradual bull grinds.
4. **Strict Lone-Leader Breakout**: High-conviction single-asset breakout above a 64-bar high (`z20 >= 2.35`, `er20 >= 0.48`, `r20 >= 2.9%`), capped at 28% total exposure.

**Sizing & Risk Budgeting**:
- **Scale-invariant inverse-volatility weighting**: Each asset's allocation scales by $\bar{\sigma} / \sigma_i$, giving larger slices to cleaner, lower-drawdown assets and smaller slices to noisier assets.
- **Two-stage profit-funded pyramiding**: Stage-1 entries cap total alt exposure (up to 90% on 3-asset breakouts, 72% on 2-asset breakouts, 28% on lone leaders). Once an open position builds a verified `+1.8%` profit cushion (3× round-trip fee) with `emaMed > emaSlow` and ≥22 bars remaining, Stage-2 adds a confirmation tranche into the winning asset (up to 98% total deployment).
- **Drawdown brake & whipsaw dampener**: Active drawdown scales down new position sizes. If the portfolio accumulates ≥2 losing closed trades without offsetting winners, the bot enters whipsaw-protection mode and refuses re-entry inside an oscillating range unless price breaks cleanly above its 96-bar (24-hour) high.

## 5. Exit Rules & Minimum-Trade Guarantee

Open positions close (`{"action":"sell","pct":100}`) under four asymmetric protection rules:

1. **Volatility-scaled hard stop-loss**: Cuts failed breakouts at `clamp(4.8 * sigma, 1.8%, 2.7%)` below entry and activates per-asset cooldown.
2. **Profit-lock floor**: Prevents positions that reached `+2.4%` (`+4.5%`) from reversing into meaningful losses (`-0.2%` / `+1.2%` floors).
3. **Regime-aware trailing stop**: Gives healthy trends room (`7.2 * sigma`) to survive normal 1–2 bar pullbacks, then tightens immediately (`3.9–4.4 * sigma`) when short-term momentum rolls over or cross-asset breadth turns negative.
4. **Confirmed trend breakdown**: Exits when `emaFast < emaMed`, close breaks below `emaMed`, and 12-bar efficiency turns negative.

**Minimum-Trade Eligibility Guarantee**: To guarantee at least 1 filled trade even in a relentless 72-hour alt-vs-BTC bear or flat market, if zero trades have filled by step 280 of 288, the bot executes a minimal `20%` buy on the lowest-volatility asset (retrying on the next step if a candle gap occurs) and closes it on the next bar unless a strong uptrend is present, ensuring prize eligibility at ~0.12% fee cost.

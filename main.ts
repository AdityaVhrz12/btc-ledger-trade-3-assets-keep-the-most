import * as readline from "node:readline";

const SCALE = 1_000_000_000_000n;
const START_PBTC = 1_000_000_000_000n;
const FEE_KEEP = 9970n;
const FEE_DEN = 10000n;
const STEP_MS = 900_000;
const EXPECTED_WINDOW_STEPS = 288;

interface CandleMsg {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

type Decision =
  | { action: "hold" }
  | { action: "buy"; pct: number }
  | { action: "sell"; pct: number };

interface PendingOrder {
  asset: string;
  side: "buy" | "sell";
  amount: bigint;
  isQualifying: boolean;
  isPyramid: boolean;
}

interface AssetState {
  name: string;
  qty: bigint;
  lastCloseBig: bigint;
  lastT: number;
  closes: number[];
  rets: number[];
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  ewmaVar: number;
  entryPrice: number;
  peakPrice: number;
  barsHeld: number;
  cooldown: number;
  pyramidCount: number;
  consecLosses: number;
  isQualifyingPos: boolean;
}

function afterFee(x: bigint): bigint {
  return (x * FEE_KEEP) / FEE_DEN;
}

function valOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function alpha(period: number): number {
  return 2.0 / (period + 1.0);
}

class TradingBot {
  private btc: bigint = START_PBTC;
  private assets: Map<string, AssetState> = new Map();
  private prevStepPending: PendingOrder[] = [];
  private curStepPending: PendingOrder[] = [];
  private currentStepT: number = -1;
  private firstStepT: number = -1;
  private filledTrades: number = 0;
  private peakEquity: bigint = START_PBTC;
  private whipsawStrikes: number = 0;

  private getOrCreateAsset(name: string): AssetState {
    let st = this.assets.get(name);
    if (!st) {
      st = {
        name,
        qty: 0n,
        lastCloseBig: 0n,
        lastT: -1,
        closes: [],
        rets: [],
        emaFast: 0,
        emaMed: 0,
        emaSlow: 0,
        ewmaVar: 0.0036 * 0.0036,
        entryPrice: 0,
        peakPrice: 0,
        barsHeld: 0,
        cooldown: 0,
        pyramidCount: 0,
        consecLosses: 0,
        isQualifyingPos: false,
      };
      this.assets.set(name, st);
    }
    return st;
  }

  private estimateEquity(): bigint {
    let eq = this.btc;
    for (const st of this.assets.values()) {
      if (st.qty > 0n && st.lastCloseBig > 0n) {
        eq += valOf(st.qty, st.lastCloseBig);
      }
    }
    return eq;
  }

  private resolveOrderForAsset(assetName: string, openBig: bigint): void {
    const remaining: PendingOrder[] = [];
    for (const ord of this.prevStepPending) {
      if (ord.asset !== assetName) {
        remaining.push(ord);
        continue;
      }
      const st = this.getOrCreateAsset(assetName);
      const openNum = Number(openBig) / 1e12;
      if (ord.side === "buy") {
        const q = (afterFee(ord.amount) * SCALE) / openBig;
        if (q > 0n) {
          const prevVal = st.qty > 0n ? (Number(st.qty) / 1e12) * st.entryPrice : 0;
          const addVal = (Number(q) / 1e12) * openNum;
          const newQty = st.qty + q;
          st.entryPrice = newQty > 0n ? (prevVal + addVal) / (Number(newQty) / 1e12) : openNum;
          if (st.qty === 0n) {
            st.peakPrice = openNum;
            st.barsHeld = 0;
            st.pyramidCount = 0;
            st.isQualifyingPos = ord.isQualifying;
          } else {
            st.peakPrice = Math.max(st.peakPrice, openNum);
            if (ord.isPyramid) {
              st.pyramidCount += 1;
            }
          }
          this.btc -= ord.amount;
          st.qty = newQty;
          this.filledTrades += 1;
        }
      } else {
        const sellQty = ord.amount > st.qty ? st.qty : ord.amount;
        if (sellQty > 0n) {
          const gross = valOf(sellQty, openBig);
          const proceeds = afterFee(gross);
          this.btc += proceeds;
          st.qty -= sellQty;
          this.filledTrades += 1;
          if (st.qty === 0n) {
            if (st.entryPrice > 0 && !st.isQualifyingPos) {
              const netRet = (openNum * 0.994) / st.entryPrice - 1.0;
              if (netRet < -0.001) {
                st.consecLosses += 1;
                this.whipsawStrikes += 1;
              } else if (netRet > 0.012) {
                st.consecLosses = 0;
                this.whipsawStrikes = Math.max(0, this.whipsawStrikes - 2);
              }
            }
            st.entryPrice = 0;
            st.peakPrice = 0;
            st.barsHeld = 0;
            st.pyramidCount = 0;
            st.isQualifyingPos = false;
          }
        }
      }
    }
    this.prevStepPending = remaining;
  }

  private onNewStep(t: number): void {
    if (this.currentStepT !== -1) {
      const eq = this.estimateEquity();
      if (eq > this.peakEquity) {
        this.peakEquity = eq;
      }
      this.prevStepPending = this.curStepPending;
      this.curStepPending = [];
    } else {
      this.firstStepT = t;
    }
    this.currentStepT = t;
  }

  private getSigma(st: AssetState): number {
    return Math.max(0.0026, Math.sqrt(st.ewmaVar));
  }

  private getAvgSigma(): number {
    let sum = 0;
    let cnt = 0;
    for (const st of this.assets.values()) {
      if (st.closes.length >= 2) {
        sum += this.getSigma(st);
        cnt += 1;
      }
    }
    return cnt > 0 ? sum / cnt : 0.0036;
  }

  private getLogRet(st: AssetState, lookback: number): number {
    const n = st.closes.length;
    if (n <= 1) return 0;
    const idx = Math.max(0, n - 1 - lookback);
    return Math.log(st.closes[n - 1]! / st.closes[idx]!);
  }

  private getZScore(st: AssetState, lookback: number): number {
    const n = st.closes.length;
    if (n <= 2) return 0;
    const L = Math.min(lookback, n - 1);
    const ret = this.getLogRet(st, L);
    const sig = this.getSigma(st);
    return ret / (sig * Math.sqrt(L));
  }

  private getEfficiencyRatio(st: AssetState, lookback: number): number {
    const n = st.closes.length;
    if (n <= 2) return 0;
    const L = Math.min(lookback, n - 1);
    const startIdx = n - 1 - L;
    const net = Math.log(st.closes[n - 1]! / st.closes[startIdx]!);
    let path = 0;
    for (let i = startIdx + 1; i < n; i++) {
      path += Math.abs(Math.log(st.closes[i]! / st.closes[i - 1]!));
    }
    if (path <= 1e-12) return 0;
    return net / path;
  }

  private getRollingHigh(st: AssetState, lookback: number): number {
    const n = st.closes.length;
    if (n <= 1) return st.closes[0] ?? 0;
    const end = n - 1;
    const start = Math.max(0, end - lookback);
    let hi = 0;
    for (let i = start; i < end; i++) {
      if (st.closes[i]! > hi) hi = st.closes[i]!;
    }
    return hi;
  }

  private computeFactorRegime(): {
    breakoutCount: number;
    posFastCount: number;
    posSlowCount: number;
    negCount: number;
    minZ12: number;
    avgZ8: number;
    avgZ12: number;
    avgZ16: number;
    avgZ40: number;
    avgR12: number;
    avgR16: number;
    avgEr16: number;
    avgEr40: number;
  } {
    let breakoutCount = 0;
    let posFastCount = 0;
    let posSlowCount = 0;
    let negCount = 0;
    let minZ12 = Infinity;
    let sumZ8 = 0;
    let sumZ12 = 0;
    let sumZ16 = 0;
    let sumZ40 = 0;
    let sumR12 = 0;
    let sumR16 = 0;
    let sumEr16 = 0;
    let sumEr40 = 0;
    let cnt = 0;
    let cntSlow = 0;

    for (const st of this.assets.values()) {
      if (st.closes.length < 12) continue;
      cnt += 1;
      const closeNum = st.closes[st.closes.length - 1]!;
      const r12 = this.getLogRet(st, 12);
      const r16 = this.getLogRet(st, 16);
      const z8 = this.getZScore(st, 8);
      const z12 = this.getZScore(st, 12);
      const z16 = this.getZScore(st, 16);
      const er8 = this.getEfficiencyRatio(st, 8);
      const er12 = this.getEfficiencyRatio(st, 12);
      const er16 = this.getEfficiencyRatio(st, 16);
      const hi24 = this.getRollingHigh(st, 24);
      const bo24 = hi24 > 0 ? Math.log(closeNum / hi24) : 0;

      if (z12 < minZ12) minZ12 = z12;
      sumZ8 += z8;
      sumZ12 += z12;
      sumZ16 += z16;
      sumR12 += r12;
      sumR16 += r16;
      sumEr16 += er16;

      if (
        closeNum > st.emaFast &&
        st.emaFast > st.emaMed &&
        bo24 >= -0.001 &&
        z12 >= 1.35 &&
        r12 >= 0.012 &&
        (er8 >= 0.36 || er12 >= 0.32)
      ) {
        breakoutCount += 1;
      }
      if (st.emaFast > st.emaMed && z16 >= 1.05 && er16 >= 0.24) {
        posFastCount += 1;
      }
      if (st.emaFast < st.emaMed && z8 < -0.5) {
        negCount += 1;
      }
      if (st.closes.length >= 36) {
        cntSlow += 1;
        const z40 = this.getZScore(st, 40);
        const er40 = this.getEfficiencyRatio(st, 40);
        sumZ40 += z40;
        sumEr40 += er40;
        if (st.emaFast > st.emaMed && st.emaMed > st.emaSlow && z40 >= 1.15) {
          posSlowCount += 1;
        }
      }
    }

    return {
      breakoutCount,
      posFastCount,
      posSlowCount,
      negCount,
      minZ12: minZ12 === Infinity ? 0 : minZ12,
      avgZ8: cnt > 0 ? sumZ8 / cnt : 0,
      avgZ12: cnt > 0 ? sumZ12 / cnt : 0,
      avgZ16: cnt > 0 ? sumZ16 / cnt : 0,
      avgZ40: cntSlow > 0 ? sumZ40 / cntSlow : 0,
      avgR12: cnt > 0 ? sumR12 / cnt : 0,
      avgR16: cnt > 0 ? sumR16 / cnt : 0,
      avgEr16: cnt > 0 ? sumEr16 / cnt : 0,
      avgEr40: cntSlow > 0 ? sumEr40 / cntSlow : 0,
    };
  }

  private availableBtcForBuy(): bigint {
    let reserved = 0n;
    for (const p of this.prevStepPending) {
      if (p.side === "buy") reserved += p.amount;
    }
    for (const p of this.curStepPending) {
      if (p.side === "buy") reserved += p.amount;
    }
    return this.btc > reserved ? this.btc - reserved : 0n;
  }

  private hasPendingBuy(): boolean {
    return (
      this.prevStepPending.some((p) => p.side === "buy") ||
      this.curStepPending.some((p) => p.side === "buy")
    );
  }

  private assetWeight(st: AssetState, eq: bigint): number {
    if (eq <= 0n || st.qty <= 0n || st.lastCloseBig <= 0n) return 0;
    return Number(valOf(st.qty, st.lastCloseBig)) / Number(eq);
  }

  private totalAltWeight(eq: bigint): number {
    if (eq <= 0n) return 0;
    let altVal = 0n;
    for (const st of this.assets.values()) {
      if (st.qty > 0n && st.lastCloseBig > 0n) {
        altVal += valOf(st.qty, st.lastCloseBig);
      }
    }
    for (const p of this.curStepPending) {
      if (p.side === "buy") altVal += p.amount;
    }
    for (const p of this.prevStepPending) {
      if (p.side === "buy") altVal += p.amount;
    }
    return Number(altVal) / Number(eq);
  }

  private currentDrawdown(eq: bigint): number {
    if (this.peakEquity <= 0n || eq >= this.peakEquity) return 0;
    return Number(this.peakEquity - eq) / Number(this.peakEquity);
  }

  private isLowestVolAsset(name: string): boolean {
    const target = this.assets.get(name);
    if (!target) return false;
    const tSig = this.getSigma(target);
    for (const [k, st] of this.assets.entries()) {
      if (k === name) continue;
      if (this.getSigma(st) < tSig - 0.00015) {
        return false;
      }
    }
    return true;
  }

  public onCandle(msg: CandleMsg): Decision {
    if (msg.t !== this.currentStepT) {
      this.onNewStep(msg.t);
    }

    const openBig = BigInt(msg.open);
    const closeBig = BigInt(msg.close);

    // 1. Resolve pending order for this asset at this candle's open
    this.resolveOrderForAsset(msg.asset, openBig);

    // 2. Update per-asset price history and online indicators
    const st = this.getOrCreateAsset(msg.asset);
    const closeNum = Number(closeBig) / 1e12;
    const prevCloseNum = st.closes.length > 0 ? st.closes[st.closes.length - 1]! : closeNum;
    st.lastCloseBig = closeBig;
    st.lastT = msg.t;
    st.closes.push(closeNum);

    if (st.closes.length === 1) {
      st.emaFast = closeNum;
      st.emaMed = closeNum;
      st.emaSlow = closeNum;
    } else {
      const r1 = Math.log(closeNum / prevCloseNum);
      st.rets.push(r1);
      const aF = alpha(8);
      const aM = alpha(20);
      const aS = alpha(48);
      const aV = alpha(32); // True un-distorted 8-hour EWMA variance
      st.emaFast = aF * closeNum + (1 - aF) * st.emaFast;
      st.emaMed = aM * closeNum + (1 - aM) * st.emaMed;
      st.emaSlow = aS * closeNum + (1 - aS) * st.emaSlow;
      st.ewmaVar = aV * (r1 * r1) + (1 - aV) * st.ewmaVar;
    }

    if (st.cooldown > 0) {
      st.cooldown -= 1;
    }
    if (st.qty > 0n) {
      st.barsHeld += 1;
      if (closeNum > st.peakPrice) {
        st.peakPrice = closeNum;
      }
    }

    const eq = this.estimateEquity();
    const elapsedSteps = Math.round((msg.t - this.firstStepT) / STEP_MS);
    const stepsRemaining = EXPECTED_WINDOW_STEPS - 1 - elapsedSteps;

    // Last step orders never fill
    if (stepsRemaining <= 0) {
      return { action: "hold" };
    }

    const sig = this.getSigma(st);
    const avgSig = this.getAvgSigma();
    const relVolWeight = clamp(avgSig / sig, 0.58, 1.42);
    const isHighVolAsset = sig > avgSig * 1.12;

    const r1 = st.rets.length > 0 ? st.rets[st.rets.length - 1]! : 0;
    const r4 = this.getLogRet(st, 4);
    const r12 = this.getLogRet(st, 12);
    const r16 = this.getLogRet(st, 16);
    const r20 = this.getLogRet(st, 20);
    const r40 = this.getLogRet(st, 40);
    const z12 = this.getZScore(st, 12);
    const z16 = this.getZScore(st, 16);
    const z20 = this.getZScore(st, 20);
    const z40 = this.getZScore(st, 40);
    const er8 = this.getEfficiencyRatio(st, 8);
    const er12 = this.getEfficiencyRatio(st, 12);
    const er16 = this.getEfficiencyRatio(st, 16);
    const er20 = this.getEfficiencyRatio(st, 20);
    const er40 = this.getEfficiencyRatio(st, 40);
    const hi24 = this.getRollingHigh(st, 24);
    const hi36 = this.getRollingHigh(st, 36);
    const hi64 = this.getRollingHigh(st, 64);
    const hi96 = this.getRollingHigh(st, 96);
    const breakout24 = hi24 > 0 ? Math.log(closeNum / hi24) : 0;
    const breakout36 = hi36 > 0 ? Math.log(closeNum / hi36) : 0;
    const breakout64 = hi64 > 0 ? Math.log(closeNum / hi64) : 0;
    const breakout96 = hi96 > 0 ? Math.log(closeNum / hi96) : 0;
    const distSlow = st.emaSlow > 0 ? Math.log(closeNum / st.emaSlow) : 0;

    const factor = this.computeFactorRegime();
    const broadFreshBreakout =
      factor.breakoutCount >= 2 &&
      factor.avgZ12 >= 1.40 &&
      factor.avgR12 >= 0.013 &&
      factor.minZ12 >= 0.35;
    const broadFastBull =
      factor.posFastCount >= 2 &&
      factor.avgZ16 >= 1.45 &&
      factor.avgR16 >= 0.015 &&
      factor.avgEr16 >= 0.30;
    const broadSlowBull =
      st.closes.length >= 40 &&
      factor.posSlowCount >= 2 &&
      factor.avgZ40 >= 1.40 &&
      factor.avgEr40 >= 0.23;

    // 3. POSITION MANAGEMENT (EXIT or PROFIT-FUNDED PYRAMID)
    if (st.qty > 0n) {
      // Qualifying minimum-trade cleanup
      if (st.isQualifyingPos && st.barsHeld >= 1) {
        const strongUp = closeNum > st.emaFast && st.emaFast > st.emaMed && z16 >= 1.6;
        if (!strongUp) {
          return this.submitSell(st, 100, eq);
        }
      }

      const pnlFromEntry = (closeNum - st.entryPrice) / st.entryPrice;
      const peakGain = (st.peakPrice - st.entryPrice) / st.entryPrice;
      const ddFromPeak = (st.peakPrice - closeNum) / st.peakPrice;

      // (a) Initial hard stop-loss (vol-scaled so noisy assets have fair room, fast cut on failures)
      const hardStop = clamp(4.8 * sig, 0.018, 0.027);
      if (pnlFromEntry <= -hardStop) {
        st.cooldown = st.consecLosses >= 1 ? 26 : 14;
        return this.submitSell(st, 100, eq);
      }

      // (b) Profit-lock floor once position gained significantly
      if (peakGain >= 0.024 && pnlFromEntry <= -0.002) {
        st.cooldown = 10;
        return this.submitSell(st, 100, eq);
      }
      if (peakGain >= 0.045 && pnlFromEntry <= 0.012) {
        st.cooldown = 10;
        return this.submitSell(st, 100, eq);
      }

      // (c) Trend & factor-aware adaptive trailing stop
      if (peakGain >= 0.016) {
        const momentumWeak =
          (closeNum < st.emaFast && (r4 < -0.006 || st.emaFast < st.emaMed || er12 < -0.05)) ||
          (factor.negCount >= 2 && factor.avgZ8 < -0.80);
        const mult = momentumWeak ? (isHighVolAsset ? 4.4 : 3.9) : 7.2;
        const lo = momentumWeak ? 0.016 : 0.028;
        const hi = momentumWeak ? 0.028 : 0.042;
        const trail = clamp(mult * sig, lo, hi);
        if (ddFromPeak >= trail) {
          st.cooldown = 10;
          return this.submitSell(st, 100, eq);
        }
      }

      // (d) Confirmed trend breakdown exit
      const macroStillBull = st.emaMed > st.emaSlow && factor.avgZ40 > 0.85;
      if (
        st.barsHeld >= 5 &&
        st.emaFast < st.emaMed &&
        closeNum < st.emaMed * (macroStillBull ? 0.992 : 0.995) &&
        z12 < -0.35 &&
        er12 < -0.05 &&
        (!macroStillBull || factor.negCount >= 2 || z16 < -0.25)
      ) {
        st.cooldown = st.consecLosses >= 1 ? 22 : 12;
        return this.submitSell(st, 100, eq);
      }

      // (e) Stage-2 Profit-Funded Pyramiding:
      // Only pyramid when the open position has built a real profit cushion (>= +1.8%, 3x RT fee),
      // macro structure is confirmed bullish (emaMed > emaSlow), and enough runway remains (>= 22 bars).
      if (
        !st.isQualifyingPos &&
        st.pyramidCount === 0 &&
        st.barsHeld >= 4 &&
        stepsRemaining >= 22 &&
        pnlFromEntry >= 0.018 &&
        distSlow < 0.065 &&
        closeNum > st.emaFast &&
        st.emaFast > st.emaMed &&
        st.emaMed > st.emaSlow &&
        (z12 >= 1.30 || z16 >= 1.35 || z40 >= 1.45) &&
        (er12 >= 0.26 || er16 >= 0.26) &&
        r1 > -0.004 &&
        r1 < Math.max(0.028, 5.5 * sig) &&
        (broadFreshBreakout || broadFastBull || broadSlowBull)
      ) {
        const curAlt = this.totalAltWeight(eq);
        const curAssetW = this.assetWeight(st, eq);
        const maxAssetW = clamp(0.60 * relVolWeight, 0.26, 0.72);
        const maxTotalAlt =
          factor.posFastCount >= 3 || factor.breakoutCount >= 3 || factor.posSlowCount >= 3
            ? 0.98
            : 0.88;
        const roomTotal = Math.floor((maxTotalAlt - curAlt) * 100);
        const roomAsset = Math.floor((maxAssetW - curAssetW) * 100);
        const addPct = Math.min(roomTotal, roomAsset, 42);
        if (addPct >= 20) {
          return this.submitBuy(st, addPct, eq, false, true);
        }
      }

      return { action: "hold" };
    }

    // 4. MINIMUM-TRADE GUARANTEE (ensures >= 1 filled trade even in pure bear/flat windows)
    if (this.filledTrades === 0 && !this.hasPendingBuy() && elapsedSteps >= 280 && stepsRemaining >= 2) {
      const preferThis = this.isLowestVolAsset(msg.asset) || elapsedSteps >= 282;
      if (preferThis) {
        const dec = this.submitBuy(st, 20, eq, true, false);
        if (dec.action === "buy") return dec;
      }
      return { action: "hold" };
    }

    // 5. ENTRY LOGIC (Stage-1)
    if (st.closes.length < 16 || stepsRemaining < 14 || st.cooldown > 0) {
      return { action: "hold" };
    }

    // Persistent Whipsaw / Oscillating-Trap Dampener:
    // After >=2 portfolio losing exits (without offsetting big winners), refuse to re-enter
    // inside an oscillating range; require a genuine breakout above the 96-bar (24h) high!
    if (this.whipsawStrikes >= 2) {
      const needMargin = this.whipsawStrikes >= 3 ? 0.008 : 0.004;
      if (breakout96 < needMargin || z16 < 1.90) {
        return { action: "hold" };
      }
    }
    const lossPenalty = st.consecLosses * 0.35 + (this.whipsawStrikes >= 2 ? 0.25 : 0);
    const highVolPenalty = isHighVolAsset ? 0.15 : 0;

    const emaUp = closeNum > st.emaFast && st.emaFast > st.emaMed;
    const healthyBar = r1 > -0.004 && r1 < Math.max(0.032, 6.2 * sig) && r4 > 0.002;
    const notOverextended = distSlow < 0.055;

    // Path A1: Cross-Asset Simultaneous Fresh Breakout
    const macroFreshOk =
      (closeNum > st.emaSlow && st.emaMed >= st.emaSlow * 0.992) ||
      (breakout36 >= 0.0 && z12 >= 1.65 + lossPenalty && er8 >= 0.42);

    const freshBroadEntry =
      broadFreshBreakout &&
      emaUp &&
      macroFreshOk &&
      healthyBar &&
      notOverextended &&
      z12 >= 1.48 + lossPenalty + highVolPenalty &&
      r12 >= 0.014 &&
      (er8 >= 0.42 || er12 >= 0.36) &&
      breakout36 >= -0.001;

    // Path A2: Broad Sustained Fast Trend
    const macroBroadOk =
      (closeNum > st.emaSlow && st.emaMed >= st.emaSlow * 0.995) ||
      (breakout24 >= -0.001 && z16 >= 1.75 + lossPenalty && er16 >= 0.38);

    const broadFastEntry =
      !freshBroadEntry &&
      broadFastBull &&
      emaUp &&
      macroBroadOk &&
      healthyBar &&
      notOverextended &&
      z16 >= 1.58 + lossPenalty + highVolPenalty &&
      z12 >= 1.28 + lossPenalty &&
      r16 >= 0.017 &&
      er16 >= 0.36 &&
      breakout24 >= -Math.max(0.003, 0.9 * sig);

    // Path B: Broad Steady Multi-Hour Drift
    const broadSlowEntry =
      !freshBroadEntry &&
      !broadFastEntry &&
      broadSlowBull &&
      emaUp &&
      st.emaMed > st.emaSlow &&
      closeNum > st.emaSlow &&
      healthyBar &&
      notOverextended &&
      z40 >= 1.60 + lossPenalty + highVolPenalty &&
      r40 >= 0.024 &&
      er40 >= 0.24 &&
      z16 >= 0.95 &&
      breakout24 >= -Math.max(0.005, 1.2 * sig);

    // Path C: Strict Lone-Leader Breakout (requires true 64-bar high + high SNR)
    const loneEntry =
      !freshBroadEntry &&
      !broadFastEntry &&
      !broadSlowEntry &&
      emaUp &&
      healthyBar &&
      notOverextended &&
      closeNum > st.emaSlow &&
      st.emaMed >= st.emaSlow * 0.999 &&
      z20 >= 2.35 + lossPenalty + highVolPenalty &&
      z12 >= 1.65 &&
      r20 >= 0.029 &&
      er20 >= 0.48 &&
      er12 >= 0.40 &&
      breakout64 >= 0.0;

    if (freshBroadEntry || broadFastEntry || broadSlowEntry || loneEntry) {
      const curDD = this.currentDrawdown(eq);
      const ddScale = clamp(1.0 - curDD / 0.045, 0.45, 1.0);
      const whipsawScale = this.whipsawStrikes >= 2 ? 0.65 : 1.0;
      const isBroad = freshBroadEntry || broadFastEntry || broadSlowEntry;

      // Controlled Stage-1 total exposure cap (Stage-2 pyramiding expands confirmed winners up to 98%)
      const maxTotalAlt = isBroad
        ? factor.posFastCount >= 3 || factor.breakoutCount >= 3 || factor.posSlowCount >= 3
          ? 0.90
          : 0.72
        : 0.28;

      const curAlt = this.totalAltWeight(eq);
      const roomPct = Math.floor((maxTotalAlt - curAlt) * 100);
      if (roomPct < 20) {
        return { action: "hold" };
      }

      // Scale-invariant relative inverse-volatility + conviction sizing
      const convZ = broadSlowEntry ? z40 : Math.max(z12, z16);
      const convWeight = clamp(0.90 + 0.14 * (convZ - 1.5), 0.90, 1.25);
      const baseSlice = isBroad ? 34 : 24;
      const rawPct = Math.round(baseSlice * relVolWeight * convWeight * ddScale * whipsawScale);
      const maxSlice = isBroad ? Math.round(clamp(44 * relVolWeight, 22, 56)) : 28;
      const targetPct = clamp(rawPct, 20, Math.min(roomPct, maxSlice));

      return this.submitBuy(st, targetPct, eq, false, false);
    }

    return { action: "hold" };
  }

  private submitBuy(
    st: AssetState,
    desiredPct: number,
    eq: bigint,
    isQualifying: boolean,
    isPyramid: boolean
  ): Decision {
    if (eq <= 0n) return { action: "hold" };
    const avail = this.availableBtcForBuy();
    const margin = this.prevStepPending.length > 0 ? 1 : 0;
    const maxPct = Number((avail * 100n) / eq) - margin;
    const pct = Math.min(Math.floor(desiredPct), maxPct, 100);
    if (pct < 20) {
      return { action: "hold" };
    }
    const want = (eq * BigInt(pct)) / 100n;
    if (want <= 0n || want > avail) {
      return { action: "hold" };
    }
    this.curStepPending.push({
      asset: st.name,
      side: "buy",
      amount: want,
      isQualifying,
      isPyramid,
    });
    return { action: "buy", pct };
  }

  private submitSell(st: AssetState, desiredPct: number, eq: bigint): Decision {
    if (st.qty <= 0n || eq <= 0n || st.lastCloseBig <= 0n) {
      return { action: "hold" };
    }
    const pct = clamp(Math.floor(desiredPct), 20, 100);
    const want = (eq * BigInt(pct)) / 100n;
    const q = (want * SCALE) / st.lastCloseBig;
    if (q <= 0n) {
      return { action: "hold" };
    }
    const sellQty = q >= st.qty ? st.qty : q;
    this.curStepPending.push({
      asset: st.name,
      side: "sell",
      amount: sellQty,
      isQualifying: false,
      isPyramid: false,
    });
    return { action: "sell", pct };
  }
}

async function main(): Promise<void> {
  const bot = new TradingBot();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let decision: Decision = { action: "hold" };
    try {
      const msg = JSON.parse(trimmed) as CandleMsg;
      decision = bot.onCandle(msg);
    } catch {
      decision = { action: "hold" };
    }
    process.stdout.write(JSON.stringify(decision) + "\n");
  }
}

main().catch(() => {
  process.exit(1);
});

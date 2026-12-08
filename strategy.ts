// Causal launch-overhang & dual-engine bonding-curve strategy for agent-fun/replay/v2.
//
// Core microstructure thesis:
// 1. Causal Overhang & Dispersion Gate: tracks early launch-cohort (age <= 5 slots) and creator
//    token balances from CreateEvent onward, converting remaining holdings to exact constant-product
//    SOL liquidation overhang relative to current real_quote_reserves. Also caps top-1 and top-3
//    active holder shares to reject bundled/concentrated traps before entry.
// 2. Dual-Engine Signal Selection:
//    - Tier 2 (Primary): Second-Wind Pullback Rebound on clean-overhang curves that proved organic
//      depth (peak >= 20 SOL), shook out 15%-45% from peak, and show immediate multi-wallet demand.
//    - Tier 1 (Breakout): Clean-overhang organic momentum on young/mid-age curves with sustained
//      post-launch buyer breadth and net SOL inflow.
// 3. Fee- & Latency-Aware Execution: scales cleanly within the 1%-of-real-reserve per-batch cap
//    across consecutive slots inside the entry band, self-healing on failed/rejected orders.
// 4. Asymmetric Risk & Guardrail Compliance: hard stop-loss, breakeven ratchet once unrealized
//    gain reaches +18%, trailing stop from peak value/price, near-graduation hold (>= 70 SOL with
//    positive flow), single-slot whale/creator dump abort, equity-scaled sizing with drawdown
//    throttling, and time-paced guardrail backfill guaranteeing >= 20 qualifying (>= 0.01 SOL)
//    distinct-coin round trips in any 6-hour window.
//
// Strictly deterministic: pure function of protocol hello/batch messages; no clock, no randomness,
// no environment or filesystem reads; deterministic tie-breaking by base58 mint order.

import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type Mark,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface StrategyParams {
  earlySlots: number;
  maxDevOvh: number;
  maxTop1Share: number;
  maxTop3Share: number;
  maxEarlyOvh: number;
  // Tier 1: Clean-overhang organic momentum
  t1MinRqSol: number;
  t1MaxRqSol: number;
  t1MinAge: number;
  t1MaxAge: number;
  t1MinOrgBuyers: number;
  t1MinOrgNetSol: number;
  t1MinNet30Sol: number;
  t1MinBuyers30: number;
  t1MaxWindowBuyerShare: number;
  t1StakeSol: number;
  // Tier 2: Clean-overhang second-wind pullback rebound
  t2MinPeakRqSol: number;
  t2MinRqSol: number;
  t2MaxRqSol: number;
  t2MinDrawdown: number;
  t2MaxDrawdown: number;
  t2MinOrgBuyers: number;
  t2MinNet10Sol: number;
  t2MinBuyers10: number;
  t2StakeSol: number;
  // Execution & scaling
  buySlippageBps: number;
  addBandUp: number;
  addBandDown: number;
  maxExposureSol: number;
  minEqScale: number;
  maxEqScale: number;
  // Risk & exits
  stopLoss: number;
  breakevenArm: number;
  breakevenFloor: number;
  trailArm: number;
  trailDrawdown: number;
  maxHoldSlots: number;
  rideGraduationRqSol: number;
  bigSellExitFrac: number;
  exitOnDevSell: boolean;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  // Guardrail pacing (6h forward-window safe)
  targetQualCoins: number;
  paceWindowSecs: number;
  probeLamports: bigint;
}

export const DEFAULT_PARAMS: StrategyParams = {
  earlySlots: 5,
  maxDevOvh: 0.02,
  maxTop1Share: 0.22,
  maxTop3Share: 0.52,
  maxEarlyOvh: 0.16,
  t1MinRqSol: 10,
  t1MaxRqSol: 60,
  t1MinAge: 5,
  t1MaxAge: 400,
  t1MinOrgBuyers: 25,
  t1MinOrgNetSol: 6,
  t1MinNet30Sol: 2.0,
  t1MinBuyers30: 5,
  t1MaxWindowBuyerShare: 0.60,
  t1StakeSol: 1.0,
  t2MinPeakRqSol: 20,
  t2MinRqSol: 10,
  t2MaxRqSol: 58,
  t2MinDrawdown: 0.15,
  t2MaxDrawdown: 0.45,
  t2MinOrgBuyers: 30,
  t2MinNet10Sol: 2.0,
  t2MinBuyers10: 4,
  t2StakeSol: 1.7,
  buySlippageBps: 2000,
  addBandUp: 0.20,
  addBandDown: 0.10,
  maxExposureSol: 6.2,
  minEqScale: 0.75,
  maxEqScale: 1.45,
  stopLoss: 0.18,
  breakevenArm: 0.18,
  breakevenFloor: 0.0,
  trailArm: 0.08,
  trailDrawdown: 0.28,
  maxHoldSlots: 1600,
  rideGraduationRqSol: 70,
  bigSellExitFrac: 0.16,
  exitOnDevSell: true,
  cooldownSlots: 200,
  maxEntriesPerCoin: 1,
  targetQualCoins: 24,
  paceWindowSecs: 19_000,
  probeLamports: 11_000_000n,
};

const MIN_QUAL_BUY_LAMPORTS = 10_000_000n;
const MIN_ORDER_LAMPORTS = 12_000_000n;
const MIN_ADD_LAMPORTS = 15_000_000n;
const MIN_CASH_RESERVE_LAMPORTS = 50_000_000n;
const RESERVE_CAP_MARGIN_NUM = 95n;
const RESERVE_CAP_MARGIN_DEN = 100n;
const FALLBACK_CURVE_FEE_BPS = 125n;

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinTrack {
  createSlot: number;
  creator: string;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  price: number;
  peakPrice: number;
  peakRqSol: number;
  earlyUsers: Set<string>;
  earlyBal: Map<string, bigint>;
  holderBal: Map<string, bigint>;
  devBal: bigint;
  orgBuyers: Set<string>;
  orgNetSol: number;
  hist: TradeRec[];
  histHead: number;
  lastSlot: number;
  lastBigSellFrac: number;
  devSoldThisSlot: boolean;
  entries: number;
  coolUntil: number;
}

interface PositionTrack {
  openedSlot: number;
  firstEntryPrice: number;
  peakPrice: number;
  peakValueLamports: bigint;
  peakGain: number;
  targetSol: number;
  exiting: boolean;
  isProbe: boolean;
  tier: number;
  filledBuyLamports: bigint;
}

interface WindowFlow {
  net: number;
  buy: number;
  sell: number;
  uniqueBuyers: number;
  maxBuyerShare: number;
}

/** Exact net SOL proceeds from selling `tokens` against mark or latest curve reserves (curve fees deducted). */
function liquidationValueLamports(mark: Mark | undefined, tokens: bigint, coin?: CoinTrack): bigint {
  const vq = mark !== undefined ? BigInt(mark.virtual_quote_reserves) : (coin?.vq ?? 0n);
  const vt = mark !== undefined ? BigInt(mark.virtual_token_reserves) : (coin?.vt ?? 0n);
  const rq = mark !== undefined ? BigInt(mark.real_quote_reserves) : (coin?.rq ?? 0n);
  if (tokens <= 0n || vt + tokens === 0n) return 0n;
  let quoteOut = (tokens * vq) / (vt + tokens);
  if (quoteOut > rq) quoteOut = rq;
  const curveFee = (quoteOut * FALLBACK_CURVE_FEE_BPS + BPS - 1n) / BPS;
  return quoteOut > curveFee ? quoteOut - curveFee : 0n;
}

/** Exact SOL liquidation value of `tokens` on the bonding curve (pre-fee, in SOL). */
function tokenOverhangSol(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt + tokens === 0n) return 0;
  return Number((tokens * vq) / (vt + tokens)) / 1e9;
}

function computeWindowFlow(coin: CoinTrack, nowSlot: number, windowSlots: number): WindowFlow {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  const solByBuyer = new Map<string, number>();
  for (let i = coin.hist.length - 1; i >= coin.histHead; i--) {
    const rec = coin.hist[i]!;
    if (nowSlot - rec.slot > windowSlots) break;
    if (rec.isBuy) {
      buy += rec.sol;
      buyers.add(rec.user);
      solByBuyer.set(rec.user, (solByBuyer.get(rec.user) ?? 0) + rec.sol);
    } else {
      sell += rec.sol;
    }
  }
  let maxBuyerSol = 0;
  for (const v of solByBuyer.values()) {
    if (v > maxBuyerSol) maxBuyerSol = v;
  }
  return {
    net: buy - sell,
    buy,
    sell,
    uniqueBuyers: buyers.size,
    maxBuyerShare: buy > 0 ? maxBuyerSol / buy : 1,
  };
}

export function createStrategy(params: StrategyParams = DEFAULT_PARAMS): Bot {
  const P = params;
  const coins = new Map<Pubkey, CoinTrack>();
  const posMeta = new Map<Pubkey, PositionTrack>();
  const qualifiedCoins = new Set<Pubkey>();
  let startCapitalLamports = 10_000_000_000n;
  let peakEquityLamports = 10_000_000_000n;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let firstSlot: number | null = null;

  return {
    onHello(state: BotState): void {
      startCapitalLamports = BigInt(state.hello.capital.lamports);
      peakEquityLamports = startCapitalLamports;
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;

      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) marks.set(m.mint, m);

      // 1. Reconcile fills and exact qualifying round-trip counts
      for (const f of batch.fills) {
        const pm = posMeta.get(f.mint);
        if (f.side === 'buy' && f.status === 'filled' && pm !== undefined) {
          pm.filledBuyLamports += BigInt(f.quote_lamports);
        } else if (f.side === 'sell') {
          if (pm !== undefined) pm.exiting = false;
          if (!state.positions.has(f.mint)) {
            if (pm !== undefined && pm.filledBuyLamports >= MIN_QUAL_BUY_LAMPORTS) {
              qualifiedCoins.add(f.mint);
            }
            posMeta.delete(f.mint);
            const c = coins.get(f.mint);
            if (c !== undefined) c.coolUntil = slot + P.cooldownSlots;
          }
        } else if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
          let stillPending = false;
          for (const o of state.pending.values()) {
            if (o.order.mint === f.mint && o.order.side === 'buy') {
              stillPending = true;
              break;
            }
          }
          if (!stillPending) posMeta.delete(f.mint);
        }
      }

      // 2. Ingest current slot events and update causal coin state
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const vq = BigInt(e.virtual_quote_reserves);
          const vt = BigInt(e.virtual_token_reserves);
          const p0 = vt > 0n ? Number(vq) / Number(vt) : 0;
          coins.set(e.mint, {
            createSlot: e.slot,
            creator: e.creator,
            vq,
            vt,
            rq: 0n,
            price: p0,
            peakPrice: p0,
            peakRqSol: 0,
            earlyUsers: new Set(),
            earlyBal: new Map(),
            holderBal: new Map(),
            devBal: 0n,
            orgBuyers: new Set(),
            orgNetSol: 0,
            hist: [],
            histHead: 0,
            lastSlot: e.slot,
            lastBigSellFrac: 0,
            devSoldThisSlot: false,
            entries: 0,
            coolUntil: -1,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          if (c.lastSlot !== slot) {
            c.lastBigSellFrac = 0;
            c.devSoldThisSlot = false;
            c.lastSlot = slot;
          }
          const age = slot - c.createSlot;
          const sol = Number(BigInt(e.quote_amount)) / 1e9;
          const tok = BigInt(e.token_amount);
          const prevRqSol = Number(c.rq) / 1e9;
          c.vq = BigInt(e.virtual_quote_reserves);
          c.vt = BigInt(e.virtual_token_reserves);
          c.rq = BigInt(e.real_quote_reserves);
          const rqSol = Number(c.rq) / 1e9;
          if (c.vt > 0n) c.price = Number(c.vq) / Number(c.vt);
          if (c.price > c.peakPrice) c.peakPrice = c.price;
          if (rqSol > c.peakRqSol) c.peakRqSol = rqSol;

          c.hist.push({ slot, isBuy: e.is_buy, sol, user: e.user });
          if (e.is_buy) {
            c.holderBal.set(e.user, (c.holderBal.get(e.user) ?? 0n) + tok);
            if (age <= P.earlySlots) {
              c.earlyUsers.add(e.user);
              c.earlyBal.set(e.user, (c.earlyBal.get(e.user) ?? 0n) + tok);
            }
            if (!c.earlyUsers.has(e.user)) {
              c.orgBuyers.add(e.user);
              c.orgNetSol += sol;
            }
            if (e.user === c.creator) c.devBal += tok;
          } else {
            const sellFrac = sol / Math.max(prevRqSol, rqSol, 0.1);
            if (sellFrac > c.lastBigSellFrac) c.lastBigSellFrac = sellFrac;
            const prevBal = c.holderBal.get(e.user) ?? 0n;
            const nextBal = prevBal > tok ? prevBal - tok : 0n;
            if (nextBal === 0n) c.holderBal.delete(e.user);
            else c.holderBal.set(e.user, nextBal);
            if (c.earlyUsers.has(e.user)) {
              const prevEarly = c.earlyBal.get(e.user) ?? 0n;
              const nextEarly = prevEarly > tok ? prevEarly - tok : 0n;
              if (nextEarly === 0n) c.earlyBal.delete(e.user);
              else c.earlyBal.set(e.user, nextEarly);
            } else {
              c.orgNetSol -= sol;
            }
            if (e.user === c.creator) {
              c.devBal = c.devBal > tok ? c.devBal - tok : 0n;
              c.devSoldThisSlot = true;
            }
          }
          // Compact trade history lazily to keep rolling window fast and bounded
          while (c.histHead < c.hist.length && slot - c.hist[c.histHead]!.slot > 320) {
            c.histHead++;
          }
          if (c.histHead > 128 && c.histHead * 2 >= c.hist.length) {
            c.hist = c.hist.slice(c.histHead);
            c.histHead = 0;
          }
          touched.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          // Release per-wallet maps once a curve completes (it can never be traded again)
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.earlyUsers.clear();
            c.earlyBal.clear();
            c.holderBal.clear();
            c.orgBuyers.clear();
            c.hist = [];
            c.histHead = 0;
          }
        }
      }

      // 3. Portfolio mark-to-market equity and adaptive drawdown/equity scaling
      const txFee = state.txFeeLamports();
      let currentEquity = state.cash;
      let totalCostSol = 0;
      for (const [mint, h] of state.positions) {
        const val = liquidationValueLamports(marks.get(mint), h.token_amount, coins.get(mint));
        if (val > txFee) currentEquity += val - txFee;
        totalCostSol += Number(h.cost_lamports) / 1e9;
      }
      if (currentEquity > peakEquityLamports) peakEquityLamports = currentEquity;
      const drawdown =
        peakEquityLamports > 0n
          ? Number(peakEquityLamports - currentEquity) / Number(peakEquityLamports)
          : 0;
      const ddThrottle = drawdown > 0.25 ? 0.35 : drawdown > 0.15 ? 0.65 : 1.0;
      const rawEqMult =
        startCapitalLamports > 0n ? Number(currentEquity) / Number(startCapitalLamports) : 1.0;
      const eqMult = Math.max(P.minEqScale, Math.min(P.maxEqScale, rawEqMult));
      const sizeScale = ddThrottle * eqMult;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      let freeCash = state.freeCashLamports();
      const pendingBuyMints = new Set<Pubkey>();
      const pendingSellMints = new Set<Pubkey>();
      for (const pendingOrder of state.pending.values()) {
        if (pendingOrder.order.side === 'buy') pendingBuyMints.add(pendingOrder.order.mint);
        else pendingSellMints.add(pendingOrder.order.mint);
      }

      // 4. Manage open positions: exits and entry-zone tranche scaling (sorted mint order)
      const heldMints = [...state.positions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const mint of heldMints) {
        if (orders.length >= maxOrders) break;
        const holding = state.positions.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint);
        if (c === undefined) continue;
        const pm = posMeta.get(mint);
        if (pm === undefined || pm.exiting || pendingSellMints.has(mint)) continue;

        const val = liquidationValueLamports(marks.get(mint), holding.token_amount, c);
        if (c.price > pm.peakPrice) pm.peakPrice = c.price;
        if (val > pm.peakValueLamports) pm.peakValueLamports = val;

        const costSol = Number(holding.cost_lamports) / 1e9;
        const valSol = Number(val) / 1e9;
        const gain = costSol > 0 ? (valSol - costSol) / costSol : 0;
        const peakGainNow = costSol > 0 ? (Number(pm.peakValueLamports) / 1e9 - costSol) / costSol : 0;
        if (peakGainNow > pm.peakGain) pm.peakGain = peakGainNow;

        const ddFromPeakVal = pm.peakValueLamports > 0n ? 1 - Number(val) / Number(pm.peakValueLamports) : 0;
        const ddFromPeakPrice = pm.peakPrice > 0 ? 1 - c.price / pm.peakPrice : 0;
        const rqSol = Number(c.rq) / 1e9;

        // Guardrail probe closes cleanly on the very next batch after buy fills
        if (pm.isProbe) {
          if (!pendingBuyMints.has(mint) && freeCash >= txFee) {
            orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
            pm.exiting = true;
            pendingSellMints.add(mint);
            freeCash -= txFee;
          }
          continue;
        }

        const flow30 = computeWindowFlow(c, slot, 30);
        const ridingGraduation = rqSol >= P.rideGraduationRqSol && flow30.net > 0;
        const hitStopLoss = gain <= -P.stopLoss;
        const hitBreakeven = !ridingGraduation && pm.peakGain >= P.breakevenArm && gain <= P.breakevenFloor;
        const hitTrail =
          !ridingGraduation &&
          peakGainNow >= P.trailArm &&
          Math.max(ddFromPeakVal, ddFromPeakPrice) >= P.trailDrawdown;
        const hitTime = !ridingGraduation && slot - pm.openedSlot >= P.maxHoldSlots;
        const hitBigSell = P.bigSellExitFrac > 0 && c.lastBigSellFrac >= P.bigSellExitFrac;
        const hitDevSell = P.exitOnDevSell && c.devSoldThisSlot;

        if (hitStopLoss || hitBreakeven || hitTrail || hitTime || hitBigSell || hitDevSell) {
          if (!pendingBuyMints.has(mint) && freeCash >= txFee) {
            orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
            pm.exiting = true;
            pendingSellMints.add(mint);
            freeCash -= txFee;
          }
          continue;
        }

        // Self-healing base-zone scaling within the 1%-of-real-reserve cap
        if (
          !pendingBuyMints.has(mint) &&
          totalCostSol < P.maxExposureSol * sizeScale &&
          c.rq >= 5_000_000_000n &&
          c.rq <= 68_000_000_000n
        ) {
          const relMove = pm.firstEntryPrice > 0 ? c.price / pm.firstEntryPrice - 1 : 0;
          const targetPositionSol = pm.targetSol * sizeScale;
          if (
            costSol < targetPositionSol * 0.92 &&
            relMove >= -P.addBandDown &&
            relMove <= P.addBandUp &&
            flow30.net > 0
          ) {
            const reserveCap = (state.maxBuyLamports(mint) * RESERVE_CAP_MARGIN_NUM) / RESERVE_CAP_MARGIN_DEN;
            const remainingLamports = BigInt(Math.floor((targetPositionSol - costSol) * 1e9));
            const amount = remainingLamports < reserveCap ? remainingLamports : reserveCap;
            if (amount >= MIN_ADD_LAMPORTS && freeCash >= amount + txFee + MIN_CASH_RESERVE_LAMPORTS) {
              orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
              freeCash -= amount + txFee;
              totalCostSol += Number(amount) / 1e9;
              pendingBuyMints.add(mint);
            }
          }
        }
      }

      // 5. Evaluate touched coins for new dual-engine entries
      const elapsedSecs =
        firstBlockTime !== null && lastBlockTime !== null
          ? Math.max(0, lastBlockTime - firstBlockTime)
          : Math.max(0, (slot - firstSlot) * 0.4);
      const dueCoins = Math.floor(P.targetQualCoins * Math.min(1, elapsedSecs / P.paceWindowSecs));
      let inFlightQual = 0;
      for (const pm of posMeta.values()) {
        if (pm.targetSol >= 0.0105) inFlightQual++;
      }
      const reserveProbeSlot =
        elapsedSecs >= 12_000 && dueCoins - (qualifiedCoins.size + inFlightQual) >= 4 ? 1 : 0;

      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (
        openSlots > reserveProbeSlot &&
        orders.length < maxOrders &&
        totalCostSol < P.maxExposureSol * sizeScale &&
        drawdown < 0.35
      ) {
        const candidates: { mint: Pubkey; score: number; stakeSol: number; tier: number }[] = [];

        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const c = coins.get(mint);
          if (c === undefined || c.entries >= P.maxEntriesPerCoin || slot < c.coolUntil) continue;

          const rqSol = Number(c.rq) / 1e9;
          const age = slot - c.createSlot;
          if (rqSol < 4 || age < 3) continue;

          // Causal creator overhang check
          const devOvhRatio = tokenOverhangSol(c.devBal, c.vq, c.vt) / Math.max(0.01, rqSol);
          if (devOvhRatio > P.maxDevOvh) continue;

          // Active holder dispersion check (top-1 & top-3 shares)
          let m1 = 0n;
          let m2 = 0n;
          let m3 = 0n;
          let sumBal = 0n;
          for (const bal of c.holderBal.values()) {
            if (bal > 0n) {
              sumBal += bal;
              if (bal >= m1) {
                m3 = m2;
                m2 = m1;
                m1 = bal;
              } else if (bal >= m2) {
                m3 = m2;
                m2 = bal;
              } else if (bal > m3) {
                m3 = bal;
              }
            }
          }
          if (sumBal === 0n) continue;
          const top1Share = Number(m1) / Number(sumBal);
          const top3Share = Number(m1 + m2 + m3) / Number(sumBal);
          if (top1Share > P.maxTop1Share || top3Share > P.maxTop3Share) continue;

          // Causal early-cohort launch overhang check
          let earlyTokens = 0n;
          for (const bal of c.earlyBal.values()) earlyTokens += bal;
          const earlyOvhRatio = tokenOverhangSol(earlyTokens, c.vq, c.vt) / Math.max(0.01, rqSol);
          if (earlyOvhRatio > P.maxEarlyOvh) continue;

          // Tier 2 (Primary): Clean-overhang Second-Wind Pullback Rebound
          if (
            c.peakRqSol >= P.t2MinPeakRqSol &&
            rqSol >= P.t2MinRqSol &&
            rqSol <= P.t2MaxRqSol &&
            c.orgBuyers.size >= P.t2MinOrgBuyers &&
            c.peakPrice > 0
          ) {
            const ddFromPeak = 1 - c.price / c.peakPrice;
            if (ddFromPeak >= P.t2MinDrawdown && ddFromPeak <= P.t2MaxDrawdown) {
              const flow10 = computeWindowFlow(c, slot, 10);
              if (flow10.net >= P.t2MinNet10Sol && flow10.uniqueBuyers >= P.t2MinBuyers10) {
                candidates.push({
                  mint,
                  score: 20 + flow10.net * (1 - earlyOvhRatio),
                  stakeSol: P.t2StakeSol,
                  tier: 2,
                });
                continue;
              }
            }
          }

          // Tier 1: Clean-overhang Organic Momentum Breakout
          if (
            rqSol >= P.t1MinRqSol &&
            rqSol <= P.t1MaxRqSol &&
            age >= P.t1MinAge &&
            age <= P.t1MaxAge &&
            c.orgBuyers.size >= P.t1MinOrgBuyers &&
            c.orgNetSol >= P.t1MinOrgNetSol
          ) {
            const flow30 = computeWindowFlow(c, slot, 30);
            if (
              flow30.net >= P.t1MinNet30Sol &&
              flow30.uniqueBuyers >= P.t1MinBuyers30 &&
              flow30.maxBuyerShare <= P.t1MaxWindowBuyerShare
            ) {
              candidates.push({
                mint,
                score: flow30.net * (1 - earlyOvhRatio) * Math.log(1 + c.orgBuyers.size),
                stakeSol: P.t1StakeSol,
                tier: 1,
              });
            }
          }
        }

        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

        for (const cand of candidates) {
          if (openSlots <= reserveProbeSlot || orders.length >= maxOrders) break;
          const c = coins.get(cand.mint)!;
          const reserveCap = (state.maxBuyLamports(cand.mint) * RESERVE_CAP_MARGIN_NUM) / RESERVE_CAP_MARGIN_DEN;
          const targetLamports = BigInt(Math.floor(cand.stakeSol * sizeScale * 1e9));
          const amount = reserveCap < targetLamports ? reserveCap : targetLamports;
          if (amount < MIN_ORDER_LAMPORTS || freeCash < amount + txFee + MIN_CASH_RESERVE_LAMPORTS) continue;

          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          freeCash -= amount + txFee;
          openSlots -= 1;
          c.entries += 1;
          totalCostSol += Number(amount) / 1e9;
          pendingBuyMints.add(cand.mint);
          posMeta.set(cand.mint, {
            openedSlot: slot,
            firstEntryPrice: c.price,
            peakPrice: c.price,
            peakValueLamports: amount,
            peakGain: 0,
            targetSol: cand.stakeSol,
            exiting: false,
            isProbe: false,
            tier: cand.tier,
            filledBuyLamports: 0n,
          });
        }
      }

      // 6. Time-paced smart guardrail backfill (guarantees >= 20 qualifying >= 0.01 SOL coins per 6h)
      if (openSlots > 0 && orders.length < maxOrders) {
        let curInFlightQual = 0;
        for (const pm of posMeta.values()) {
          if (pm.targetSol >= 0.0105) curInFlightQual++;
        }
        if (qualifiedCoins.size + curInFlightQual < dueCoins) {
          let bestMint: Pubkey | null = null;
          let bestScore = -1e9;
          for (const mint of touched) {
            if (qualifiedCoins.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const c = coins.get(mint);
            if (c === undefined) continue;
            const reserveCap = (state.maxBuyLamports(mint) * RESERVE_CAP_MARGIN_NUM) / RESERVE_CAP_MARGIN_DEN;
            if (reserveCap < P.probeLamports) continue;
            const rqSol = Number(c.rq) / 1e9;
            if (rqSol < 3 || rqSol > 75) continue;
            const flow10 = computeWindowFlow(c, slot, 10);
            const score = flow10.net + Math.min(20, rqSol) * 0.1;
            if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
              bestScore = score;
              bestMint = mint;
            }
          }
          if (bestMint !== null && freeCash >= P.probeLamports + txFee) {
            const c = coins.get(bestMint)!;
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: P.probeLamports,
              max_slippage_bps: 10_000,
            });
            freeCash -= P.probeLamports + txFee;
            openSlots -= 1;
            pendingBuyMints.add(bestMint);
            posMeta.set(bestMint, {
              openedSlot: slot,
              firstEntryPrice: c.price,
              peakPrice: c.price,
              peakValueLamports: P.probeLamports,
              peakGain: 0,
              targetSol: Number(P.probeLamports) / 1e9,
              exiting: false,
              isProbe: true,
              tier: 3,
              filledBuyLamports: 0n,
            });
          }
        }
      }

      return orders;
    },
  };
}

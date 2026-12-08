// Causal launch-overhang, 1-slot pipelined CPPI, and asymmetric win re-entry strategy for agent-fun/replay/v2.
//
// Core microstructure & execution architecture:
// 1. Causal Overhang & Dispersion Gate: tracks early launch-cohort (age <= 5 slots) and creator
//    token balances from CreateEvent onward, converting remaining holdings to exact constant-product
//    SOL liquidation overhang relative to real_quote_reserves, while capping top-1/top-3 holder shares.
// 2. Dual-Engine Signal Selection:
//    - Tier 2 (Primary): Second-Wind Pullback Rebound on clean-overhang curves (peak >= 20 SOL,
//      15%-45% shakeout, immediate multi-wallet organic absorption).
//    - Tier 1 (Breakout): Clean-overhang organic momentum across young & mid-age flushed curves
//      (age 5..1200 slots) with sustained post-launch buyer breadth and net SOL inflow.
// 3. Exact BotOffset 1-Slot Execution Pipelining: tracks persistent per-mint self-impact offsets
//    from Fill events to compute bit-exact decision-time reserves (`exactDecisionReserves`),
//    pipelining 1%-of-real-reserve tranches every consecutive slot across both pending-open and
//    filled positions without waiting for 2-slot fill latency, while keeping emergency exits unblocked.
// 4. Smooth CPPI Equity Compounding & Liquidity Caps: sizes positions proportionally to live
//    mark-to-market equity bounded by per-curve liquidity caps (`0.45 * rq`) and a linear CPPI
//    drawdown throttle (`16% -> 40%`), preserving deep safety margin below the 50% drawdown cliff.
// 5. Flow-Gated Breakeven, Asymmetric Win Re-Entry & Pre-Graduation Trim:
//    - Uses quantity-invariant per-token unit valuation (`unitVal` / `avgCost`) with coin-specific fee bps.
//    - Gates breakeven exits on negative short-horizon flow (`flow10.net < 0`) to avoid shakeouts.
//    - Allows scaled (`0.65x`, tighter `14%` SL) re-entry up to 3 waves ONLY after proven winners
//      (realized profit > 0, or >= +25% peak gain scratch >= -3%), permanently locking out rug losers.
//    - Partially trims oversized positions near graduation (`rq >= 78 SOL`, `tokens > 35% rt`) to
//      mitigate CompleteEvent (`rt = 0`) curve-offset scaling impact, plus 6h-paced guardrail backfill.
//
// Strictly deterministic: pure function of protocol hello/batch messages; no clock, no randomness,
// no environment or filesystem reads; explicit lexicographic base58 mint tie-breaking everywhere.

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
  // Causal overhang & holder dispersion
  earlySlots: number;
  maxDevOvh: number;
  maxTop1Share: number;
  maxTop3Share: number;
  maxEarlyOvh: number;
  // Tier 1: Clean-overhang organic momentum breakout
  t1MinRqSol: number;
  t1MaxRqSol: number;
  t1MinAge: number;
  t1MaxAge: number;
  t1MinOrgBuyers: number;
  t1MinOrgNetSol: number;
  t1MinNet30Sol: number;
  t1MinBuyers30: number;
  t1MaxWindowBuyerShare: number;
  t1BaseFrac: number;
  // Tier 2: Clean-overhang second-wind pullback rebound
  t2MinPeakRqSol: number;
  t2MinRqSol: number;
  t2MaxRqSol: number;
  t2MinDrawdown: number;
  t2MaxDrawdown: number;
  t2MinOrgBuyers: number;
  t2MinNet10Sol: number;
  t2MinBuyers10: number;
  t2BaseFrac: number;
  // Execution, pipelining & CPPI portfolio sizing
  buySlippageBps: number;
  addBandUp: number;
  addBandDown: number;
  ddBrakeStart: number;
  ddHardStop: number;
  ddMinThrottle: number;
  maxEqMult: number;
  maxExposureFrac: number;
  maxBaseLiqFrac: number;
  // Asymmetric profit/loss re-entry
  maxWinEntries: number;
  maxLossEntries: number;
  winScratchPeakGain: number;
  winScratchMinPnl: number;
  winCooldownSlots: number;
  lossCooldownSlots: number;
  reentryStakeMult: number;
  reentryStopLoss: number;
  // Risk, adaptive exits & pre-graduation protection
  stopLoss: number;
  breakevenArm: number;
  breakevenFloor: number;
  trailArm: number;
  trailDrawdown: number;
  maxHoldSlots: number;
  rideGraduationRqSol: number;
  bigSellExitFrac: number;
  exitOnDevSell: boolean;
  preGradTrimRqSol: number;
  preGradTrimRtFrac: number;
  preGradTrimSellFrac: number;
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
  t1MaxAge: 1200,
  t1MinOrgBuyers: 25,
  t1MinOrgNetSol: 6,
  t1MinNet30Sol: 2.0,
  t1MinBuyers30: 5,
  t1MaxWindowBuyerShare: 0.60,
  t1BaseFrac: 0.14,
  t2MinPeakRqSol: 20,
  t2MinRqSol: 10,
  t2MaxRqSol: 58,
  t2MinDrawdown: 0.15,
  t2MaxDrawdown: 0.45,
  t2MinOrgBuyers: 30,
  t2MinNet10Sol: 2.0,
  t2MinBuyers10: 4,
  t2BaseFrac: 0.30,
  buySlippageBps: 2500,
  addBandUp: 0.35,
  addBandDown: 0.10,
  ddBrakeStart: 0.16,
  ddHardStop: 0.40,
  ddMinThrottle: 0.25,
  maxEqMult: 6.0,
  maxExposureFrac: 0.90,
  maxBaseLiqFrac: 0.45,
  maxWinEntries: 3,
  maxLossEntries: 1,
  winScratchPeakGain: 0.25,
  winScratchMinPnl: -0.03,
  winCooldownSlots: 25,
  lossCooldownSlots: 400,
  reentryStakeMult: 0.65,
  reentryStopLoss: 0.14,
  stopLoss: 0.18,
  breakevenArm: 0.22,
  breakevenFloor: 0.0,
  trailArm: 0.08,
  trailDrawdown: 0.28,
  maxHoldSlots: 1600,
  rideGraduationRqSol: 70,
  bigSellExitFrac: 0.16,
  exitOnDevSell: true,
  preGradTrimRqSol: 78,
  preGradTrimRtFrac: 0.35,
  preGradTrimSellFrac: 0.50,
  targetQualCoins: 24,
  paceWindowSecs: 19_000,
  probeLamports: 11_000_000n,
};

const MIN_QUAL_BUY_LAMPORTS = 10_000_000n;
const MIN_ORDER_LAMPORTS = 12_000_000n;
const MIN_ADD_LAMPORTS = 15_000_000n;
const MIN_CASH_RESERVE_LAMPORTS = 50_000_000n;
const RESERVE_CAP_NUM = 995n;
const RESERVE_CAP_DEN = 1000n;
const FALLBACK_CURVE_FEE_BPS = 125n;

interface TradeRec {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CurveReserves {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

interface CoinTrack {
  createSlot: number;
  creator: string;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  feeBps: bigint;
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
  // Exact persistent bot self-impact offset (quote added, tokens removed) for bit-exact reserve caps
  botOffQuote: bigint;
  botOffTokens: bigint;
  winEntries: number;
  lossEntries: number;
  coolUntil: number;
}

interface PositionTrack {
  openedSlot: number;
  firstEntryPrice: number;
  peakPrice: number;
  peakUnitVal: number;
  peakUnitGain: number;
  baseFrac: number;
  isReentry: boolean;
  exiting: boolean;
  forceExit: boolean;
  trimmedPreGrad: boolean;
  isProbe: boolean;
  tier: number;
  filledBuyLamports: bigint;
  filledSellLamports: bigint;
}

interface WindowFlow {
  net: number;
  buy: number;
  sell: number;
  uniqueBuyers: number;
  maxBuyerShare: number;
}

/** Exact decision-time reserves matching the replay engine's offsetReserves scaling. */
function exactDecisionReserves(c: CoinTrack, mark: Mark | undefined): CurveReserves {
  if (mark !== undefined) {
    return {
      vq: BigInt(mark.virtual_quote_reserves),
      vt: BigInt(mark.virtual_token_reserves),
      rq: BigInt(mark.real_quote_reserves),
      rt: BigInt(mark.real_token_reserves),
    };
  }
  let num = 1n;
  let den = 1n;
  if (c.botOffTokens > c.rt) {
    num = c.rt;
    den = c.botOffTokens;
  }
  if (c.botOffQuote < 0n && c.rq * den < num * -c.botOffQuote) {
    num = c.rq;
    den = -c.botOffQuote;
  }
  const scale = (x: bigint) => (num === den ? x : x >= 0n ? (x * num) / den : -((-x * num) / den));
  const q = scale(c.botOffQuote);
  const t = scale(c.botOffTokens);
  return { vq: c.vq + q, rq: c.rq + q, vt: c.vt - t, rt: c.rt - t };
}

/** Exact net SOL proceeds from selling `tokens` against decision-time reserves (curve fees deducted). */
function liquidationValueLamports(res: CurveReserves, tokens: bigint, feeBps: bigint): bigint {
  if (tokens <= 0n || res.vt + tokens === 0n) return 0n;
  let quoteOut = (tokens * res.vq) / (res.vt + tokens);
  if (quoteOut > res.rq) quoteOut = res.rq;
  const curveFee = (quoteOut * feeBps + BPS - 1n) / BPS;
  return quoteOut > curveFee ? quoteOut - curveFee : 0n;
}

/** Exact pre-fee SOL liquidation value of `tokens` on the bonding curve (in SOL). */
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

function computeOverhangs(c: CoinTrack, rqSol: number): { devOvhRatio: number; earlyOvhRatio: number } {
  const denom = Math.max(0.01, rqSol);
  const devOvhRatio = tokenOverhangSol(c.devBal, c.vq, c.vt) / denom;
  let earlyTokens = 0n;
  for (const bal of c.earlyBal.values()) earlyTokens += bal;
  const earlyOvhRatio = tokenOverhangSol(earlyTokens, c.vq, c.vt) / denom;
  return { devOvhRatio, earlyOvhRatio };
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

      const pendingBuyLamports = new Map<Pubkey, bigint>();
      const pendingSellMints = new Set<Pubkey>();
      for (const pendingOrder of state.pending.values()) {
        if (pendingOrder.order.side === 'buy') {
          const amt = BigInt(pendingOrder.order.quote_lamports);
          pendingBuyLamports.set(
            pendingOrder.order.mint,
            (pendingBuyLamports.get(pendingOrder.order.mint) ?? 0n) + amt,
          );
        } else {
          pendingSellMints.add(pendingOrder.order.mint);
        }
      }

      // 1. Reconcile fills, exact BotOffset impact state, and asymmetric win/loss entry accounting
      for (const f of batch.fills) {
        const c = coins.get(f.mint);
        const pm = posMeta.get(f.mint);
        if (f.status === 'filled' && c !== undefined) {
          const q = BigInt(f.quote_lamports);
          const fee = BigInt(f.fee_lamports);
          const tok = BigInt(f.token_amount);
          if (f.side === 'buy') {
            c.botOffQuote += q > fee ? q - fee : 0n;
            c.botOffTokens += tok;
          } else {
            c.botOffQuote -= q + fee;
            c.botOffTokens -= tok;
          }
        }
        if (f.side === 'buy' && f.status === 'filled' && pm !== undefined) {
          pm.filledBuyLamports += BigInt(f.quote_lamports);
        } else if (f.side === 'sell') {
          if (pm !== undefined) {
            if (f.status === 'filled') pm.filledSellLamports += BigInt(f.quote_lamports);
            pm.exiting = false;
          }
          if (!state.positions.has(f.mint)) {
            const hasPendBuy = (pendingBuyLamports.get(f.mint) ?? 0n) > 0n;
            if (!hasPendBuy) {
              if (pm !== undefined && pm.filledBuyLamports >= MIN_QUAL_BUY_LAMPORTS) {
                qualifiedCoins.add(f.mint);
              }
              if (c !== undefined && pm !== undefined && !pm.isProbe && pm.filledBuyLamports > 0n) {
                const pnlPct =
                  Number(pm.filledSellLamports - pm.filledBuyLamports) / Number(pm.filledBuyLamports);
                const qualifiedWin =
                  pnlPct > 0 ||
                  (pnlPct >= P.winScratchMinPnl && pm.peakUnitGain >= P.winScratchPeakGain);
                if (qualifiedWin) {
                  c.winEntries += 1;
                  c.coolUntil = slot + P.winCooldownSlots;
                } else {
                  c.lossEntries += 1;
                  c.coolUntil = slot + P.lossCooldownSlots;
                }
              }
              posMeta.delete(f.mint);
            } else if (pm !== undefined) {
              // Liquidate any straggler tokens as soon as the in-flight buy settles
              pm.forceExit = true;
            }
          }
        } else if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
          if ((pendingBuyLamports.get(f.mint) ?? 0n) === 0n) {
            // If an earlier sell/complete already closed a filled position, preserve its guardrail credit
            if (pm !== undefined && pm.filledBuyLamports >= MIN_QUAL_BUY_LAMPORTS) {
              qualifiedCoins.add(f.mint);
            }
            // Opening buy rejected or failed: release posMeta without burning the coin's entry allowance
            posMeta.delete(f.mint);
          }
        }
      }

      // 2. Ingest current slot events and update causal per-coin state
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const vq = BigInt(e.virtual_quote_reserves);
          const vt = BigInt(e.virtual_token_reserves);
          const rt = BigInt(e.real_token_reserves);
          const p0 = vt > 0n ? Number(vq) / Number(vt) : 0;
          coins.set(e.mint, {
            createSlot: e.slot,
            creator: e.creator,
            vq,
            vt,
            rq: 0n,
            rt,
            feeBps: FALLBACK_CURVE_FEE_BPS,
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
            botOffQuote: 0n,
            botOffTokens: 0n,
            winEntries: 0,
            lossEntries: 0,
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
          c.rt = BigInt(e.real_token_reserves);
          const protoBps = BigInt(e.fee_basis_points);
          if (protoBps > 0n) c.feeBps = protoBps + BigInt(e.creator_fee_basis_points);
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
          // Compact rolling trade history lazily
          while (c.histHead < c.hist.length && slot - c.hist[c.histHead]!.slot > 320) {
            c.histHead++;
          }
          if (c.histHead > 128 && c.histHead * 2 >= c.hist.length) {
            c.hist = c.hist.slice(c.histHead);
            c.histHead = 0;
          }
          touched.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          // Release per-wallet state once a curve completes (it can never be traded again)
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

      // 3. Portfolio mark-to-market equity and smooth CPPI drawdown scaling
      const txFee = state.txFeeLamports();
      let currentEquity = state.cash;
      let totalCommittedSol = 0;
      for (const [mint, h] of state.positions) {
        const c = coins.get(mint);
        const res =
          c !== undefined
            ? exactDecisionReserves(c, marks.get(mint))
            : { vq: 0n, vt: 0n, rq: 0n, rt: 0n };
        const val = liquidationValueLamports(res, h.token_amount, c?.feeBps ?? FALLBACK_CURVE_FEE_BPS);
        if (val > txFee) currentEquity += val - txFee;
        totalCommittedSol += Number(h.cost_lamports) / 1e9;
      }
      for (const amt of pendingBuyLamports.values()) {
        totalCommittedSol += Number(amt) / 1e9;
      }

      if (currentEquity > peakEquityLamports) peakEquityLamports = currentEquity;
      const drawdown =
        peakEquityLamports > 0n
          ? Number(peakEquityLamports - currentEquity) / Number(peakEquityLamports)
          : 0;

      const equitySol = Number(currentEquity) / 1e9;
      const startSol = Number(startCapitalLamports) / 1e9;
      let cppiThrottle = 1.0;
      if (drawdown > P.ddBrakeStart) {
        const span = Math.max(0.01, P.ddHardStop - P.ddBrakeStart);
        cppiThrottle = Math.max(P.ddMinThrottle, (P.ddHardStop - drawdown) / span);
      }
      const effectiveEqSol = Math.min(equitySol, startSol * P.maxEqMult) * cppiThrottle;
      const maxExposureSol = effectiveEqSol * P.maxExposureFrac;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const maxOrderBps = BigInt(state.hello.caps.max_order_bps_of_real_reserve);
      let freeCash = state.freeCashLamports();

      const exactMaxBuyLamports = (mint: Pubkey, c: CoinTrack): bigint => {
        const res = exactDecisionReserves(c, marks.get(mint));
        const rawCap = (res.rq * maxOrderBps) / BPS;
        return (rawCap * RESERVE_CAP_NUM) / RESERVE_CAP_DEN;
      };

      // 4. Manage active positions & pending-open mints (sorted base58 mint order)
      const activeMints = [...posMeta.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const mint of activeMints) {
        if (orders.length >= maxOrders) break;
        const pm = posMeta.get(mint)!;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const c = coins.get(mint);
        if (c === undefined) continue;
        if (pendingSellMints.has(mint)) continue;

        const holding = state.positions.get(mint);
        const pendBuyLam = pendingBuyLamports.get(mint) ?? 0n;
        const rqSol = Number(c.rq) / 1e9;

        if (holding !== undefined) {
          // Liquidate straggler tokens immediately if a prior exit already fired
          if (pm.forceExit || pm.exiting) {
            if (freeCash >= txFee) {
              orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
              pm.exiting = true;
              pendingSellMints.add(mint);
              freeCash -= txFee;
            }
            continue;
          }

          // Guardrail probe closes cleanly on the next batch after fill
          if (pm.isProbe) {
            if (pendBuyLam === 0n && freeCash >= txFee) {
              orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
              pm.exiting = true;
              pendingSellMints.add(mint);
              freeCash -= txFee;
            }
            continue;
          }

          const res = exactDecisionReserves(c, marks.get(mint));
          const val = liquidationValueLamports(res, holding.token_amount, c.feeBps);
          const tokNum = Number(holding.token_amount);
          const avgCost = tokNum > 0 ? Number(holding.cost_lamports) / tokNum : 0;
          const unitVal = tokNum > 0 ? Number(val) / tokNum : 0;
          if (c.price > pm.peakPrice) pm.peakPrice = c.price;
          if (unitVal > pm.peakUnitVal) pm.peakUnitVal = unitVal;

          const unitGain = avgCost > 0 ? unitVal / avgCost - 1 : 0;
          const peakUnitGainNow = avgCost > 0 ? pm.peakUnitVal / avgCost - 1 : 0;
          if (peakUnitGainNow > pm.peakUnitGain) pm.peakUnitGain = peakUnitGainNow;

          const ddFromPeakUnitVal = pm.peakUnitVal > 0 ? 1 - unitVal / pm.peakUnitVal : 0;
          const ddFromPeakPrice = pm.peakPrice > 0 ? 1 - c.price / pm.peakPrice : 0;

          const flow30 = computeWindowFlow(c, slot, 30);
          const flow10 = computeWindowFlow(c, slot, 10);
          const ridingGraduation = rqSol >= P.rideGraduationRqSol && flow30.net > 0;
          const activeSl = pm.isReentry ? P.reentryStopLoss : P.stopLoss;
          const hitStopLoss = unitGain <= -activeSl;
          const hitBreakeven =
            !ridingGraduation &&
            pm.peakUnitGain >= P.breakevenArm &&
            unitGain <= P.breakevenFloor &&
            flow10.net < 0;
          const hitTrail =
            !ridingGraduation &&
            peakUnitGainNow >= P.trailArm &&
            Math.max(ddFromPeakUnitVal, ddFromPeakPrice) >= P.trailDrawdown;
          const hitTime = !ridingGraduation && slot - pm.openedSlot >= P.maxHoldSlots;
          const hitBigSell = P.bigSellExitFrac > 0 && c.lastBigSellFrac >= P.bigSellExitFrac;
          const hitDevSell = P.exitOnDevSell && c.devSoldThisSlot;

          if (hitStopLoss || hitBreakeven || hitTrail || hitTime || hitBigSell || hitDevSell) {
            if (freeCash >= txFee) {
              orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
              pm.exiting = true;
              if (pendBuyLam > 0n) pm.forceExit = true;
              pendingSellMints.add(mint);
              freeCash -= txFee;
            }
            continue;
          }

          // Pre-graduation partial trim for large positions to mitigate CompleteEvent offset scaling
          if (
            !pm.trimmedPreGrad &&
            rqSol >= P.preGradTrimRqSol &&
            c.rt > 0n &&
            Number(holding.token_amount) > P.preGradTrimRtFrac * Number(c.rt) &&
            pendBuyLam === 0n &&
            freeCash >= txFee
          ) {
            const trimTokens = BigInt(Math.floor(Number(holding.token_amount) * P.preGradTrimSellFrac));
            if (trimTokens > 0n) {
              orders.push({ side: 'sell', mint, token_amount: trimTokens, max_slippage_bps: 10_000 });
              pm.trimmedPreGrad = true;
              pendingSellMints.add(mint);
              freeCash -= txFee;
              continue;
            }
          }

          // 1-slot pipelined base-zone accumulation within exact 1%-of-real-reserve cap
          if (effectiveEqSol > 0 && totalCommittedSol < maxExposureSol && rqSol >= 5 && rqSol <= 68) {
            const committedSol = Number(holding.cost_lamports + pendBuyLam) / 1e9;
            const relMove = pm.firstEntryPrice > 0 ? c.price / pm.firstEntryPrice - 1 : 0;
            const baseTargetSol = Math.min(pm.baseFrac * effectiveEqSol, P.maxBaseLiqFrac * rqSol);
            if (
              committedSol < baseTargetSol * 0.96 &&
              relMove >= -P.addBandDown &&
              relMove <= P.addBandUp &&
              flow30.net > 0
            ) {
              const reserveCap = exactMaxBuyLamports(mint, c);
              const remPos = BigInt(Math.max(0, Math.floor((baseTargetSol - committedSol) * 1e9)));
              const remExp = BigInt(Math.max(0, Math.floor((maxExposureSol - totalCommittedSol) * 1e9)));
              let amount = remPos < reserveCap ? remPos : reserveCap;
              if (remExp < amount) amount = remExp;
              if (amount >= MIN_ADD_LAMPORTS && freeCash >= amount + txFee + MIN_CASH_RESERVE_LAMPORTS) {
                orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
                freeCash -= amount + txFee;
                totalCommittedSol += Number(amount) / 1e9;
                pendingBuyLamports.set(mint, pendBuyLam + amount);
              }
            }
          }
        } else if (!pm.isProbe && !pm.exiting && !pm.forceExit && pendBuyLam > 0n) {
          // Pipeline slot s+1, s+2 tranches on pending-open positions without waiting for slot s fill
          if (effectiveEqSol > 0 && totalCommittedSol < maxExposureSol && rqSol >= 5 && rqSol <= 68) {
            const committedSol = Number(pendBuyLam) / 1e9;
            const relMove = pm.firstEntryPrice > 0 ? c.price / pm.firstEntryPrice - 1 : 0;
            const baseTargetSol = Math.min(pm.baseFrac * effectiveEqSol, P.maxBaseLiqFrac * rqSol);
            const flow30 = computeWindowFlow(c, slot, 30);
            if (
              committedSol < baseTargetSol * 0.96 &&
              relMove >= -P.addBandDown &&
              relMove <= P.addBandUp &&
              flow30.net > 0
            ) {
              const reserveCap = exactMaxBuyLamports(mint, c);
              const remPos = BigInt(Math.max(0, Math.floor((baseTargetSol - committedSol) * 1e9)));
              const remExp = BigInt(Math.max(0, Math.floor((maxExposureSol - totalCommittedSol) * 1e9)));
              let amount = remPos < reserveCap ? remPos : reserveCap;
              if (remExp < amount) amount = remExp;
              if (amount >= MIN_ADD_LAMPORTS && freeCash >= amount + txFee + MIN_CASH_RESERVE_LAMPORTS) {
                orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
                freeCash -= amount + txFee;
                totalCommittedSol += Number(amount) / 1e9;
                pendingBuyLamports.set(mint, pendBuyLam + amount);
              }
            }
          }
        }
      }

      // 5. Evaluate touched coins for new dual-engine entries (O(1) gates before holder-dispersion scan)
      const elapsedSecs =
        firstBlockTime !== null && lastBlockTime !== null
          ? Math.max(0, lastBlockTime - firstBlockTime)
          : Math.max(0, (slot - firstSlot) * 0.4);
      const dueCoins = Math.floor(P.targetQualCoins * Math.min(1, elapsedSecs / P.paceWindowSecs));
      let inFlightQual = 0;
      for (const pm of posMeta.values()) {
        if (pm.isProbe || pm.baseFrac * Math.max(effectiveEqSol, 1) >= 0.0105) inFlightQual++;
      }
      const reserveProbeSlot =
        elapsedSecs >= 12_000 && dueCoins - (qualifiedCoins.size + inFlightQual) >= 4 ? 1 : 0;

      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (
        openSlots > reserveProbeSlot &&
        orders.length < maxOrders &&
        effectiveEqSol > 0 &&
        totalCommittedSol < maxExposureSol &&
        drawdown < P.ddHardStop
      ) {
        const candidates: { mint: Pubkey; score: number; baseFrac: number; tier: number }[] = [];

        for (const mint of touched) {
          if (state.positions.has(mint) || (pendingBuyLamports.get(mint) ?? 0n) > 0n) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const c = coins.get(mint);
          if (c === undefined || slot < c.coolUntil) continue;
          if (c.lossEntries >= P.maxLossEntries || c.winEntries >= P.maxWinEntries) continue;

          const rqSol = Number(c.rq) / 1e9;
          const age = slot - c.createSlot;
          const orgUB = c.orgBuyers.size;
          if (rqSol < 4 || age < 3) continue;

          // Cheap O(1) sleeve pre-check before O(holders) dispersion loop
          const ddFromPeak = c.peakPrice > 0 ? 1 - c.price / c.peakPrice : 1;
          const candT2 =
            c.peakRqSol >= P.t2MinPeakRqSol &&
            rqSol >= P.t2MinRqSol &&
            rqSol <= P.t2MaxRqSol &&
            orgUB >= P.t2MinOrgBuyers &&
            ddFromPeak >= P.t2MinDrawdown &&
            ddFromPeak <= P.t2MaxDrawdown;
          const candT1 =
            rqSol >= P.t1MinRqSol &&
            rqSol <= P.t1MaxRqSol &&
            age >= P.t1MinAge &&
            age <= P.t1MaxAge &&
            orgUB >= P.t1MinOrgBuyers &&
            c.orgNetSol >= P.t1MinOrgNetSol;
          if (!candT2 && !candT1) continue;

          // Causal creator & early-cohort launch overhang check
          const { devOvhRatio, earlyOvhRatio } = computeOverhangs(c, rqSol);
          if (devOvhRatio > P.maxDevOvh || earlyOvhRatio > P.maxEarlyOvh) continue;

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

          // Tier 2 (Primary): Clean-overhang Second-Wind Pullback Rebound
          if (candT2) {
            const flow10 = computeWindowFlow(c, slot, 10);
            if (flow10.net >= P.t2MinNet10Sol && flow10.uniqueBuyers >= P.t2MinBuyers10) {
              candidates.push({
                mint,
                score: 20 + flow10.net * (1 - earlyOvhRatio),
                baseFrac: P.t2BaseFrac,
                tier: 2,
              });
              continue;
            }
          }

          // Tier 1: Clean-overhang Organic Momentum Breakout
          if (candT1) {
            const flow30 = computeWindowFlow(c, slot, 30);
            if (
              flow30.net >= P.t1MinNet30Sol &&
              flow30.uniqueBuyers >= P.t1MinBuyers30 &&
              flow30.maxBuyerShare <= P.t1MaxWindowBuyerShare
            ) {
              candidates.push({
                mint,
                score: flow30.net * (1 - earlyOvhRatio) * Math.log(1 + orgUB),
                baseFrac: P.t1BaseFrac,
                tier: 1,
              });
            }
          }
        }

        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

        for (const cand of candidates) {
          if (openSlots <= reserveProbeSlot || orders.length >= maxOrders || totalCommittedSol >= maxExposureSol) {
            break;
          }
          const c = coins.get(cand.mint)!;
          const rqSol = Number(c.rq) / 1e9;
          const isReentry = c.winEntries > 0;
          const effBaseFrac = isReentry ? cand.baseFrac * P.reentryStakeMult : cand.baseFrac;
          const reserveCap = exactMaxBuyLamports(cand.mint, c);
          const baseTargetSol = Math.min(effBaseFrac * effectiveEqSol, P.maxBaseLiqFrac * rqSol);
          const targetLamports = BigInt(Math.max(0, Math.floor(baseTargetSol * 1e9)));
          const remExp = BigInt(Math.max(0, Math.floor((maxExposureSol - totalCommittedSol) * 1e9)));
          let amount = reserveCap < targetLamports ? reserveCap : targetLamports;
          if (remExp < amount) amount = remExp;
          if (amount < MIN_ORDER_LAMPORTS || freeCash < amount + txFee + MIN_CASH_RESERVE_LAMPORTS) continue;

          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          freeCash -= amount + txFee;
          openSlots -= 1;
          totalCommittedSol += Number(amount) / 1e9;
          pendingBuyLamports.set(cand.mint, (pendingBuyLamports.get(cand.mint) ?? 0n) + amount);
          posMeta.set(cand.mint, {
            openedSlot: slot,
            firstEntryPrice: c.price,
            peakPrice: c.price,
            peakUnitVal: 0,
            peakUnitGain: 0,
            baseFrac: effBaseFrac,
            isReentry,
            exiting: false,
            forceExit: false,
            trimmedPreGrad: false,
            isProbe: false,
            tier: cand.tier,
            filledBuyLamports: 0n,
            filledSellLamports: 0n,
          });
        }
      }

      // 6. Time-paced smart guardrail backfill (guarantees >= 20 qualifying >= 0.01 SOL coins per 6h)
      if (openSlots > 0 && orders.length < maxOrders) {
        let curInFlightQual = 0;
        for (const pm of posMeta.values()) {
          if (pm.isProbe || pm.baseFrac * Math.max(effectiveEqSol, 1) >= 0.0105) curInFlightQual++;
        }
        if (qualifiedCoins.size + curInFlightQual < dueCoins) {
          let bestMint: Pubkey | null = null;
          let bestScore = -1e9;
          for (const mint of touched) {
            if (
              qualifiedCoins.has(mint) ||
              state.positions.has(mint) ||
              (pendingBuyLamports.get(mint) ?? 0n) > 0n
            ) {
              continue;
            }
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const c = coins.get(mint);
            if (c === undefined) continue;
            const reserveCap = exactMaxBuyLamports(mint, c);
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
          if (bestMint !== null && freeCash >= P.probeLamports + txFee * 2n) {
            const c = coins.get(bestMint)!;
            orders.push({
              side: 'buy',
              mint: bestMint,
              quote_lamports: P.probeLamports,
              max_slippage_bps: 10_000,
            });
            freeCash -= P.probeLamports + txFee;
            openSlots -= 1;
            pendingBuyLamports.set(bestMint, P.probeLamports);
            posMeta.set(bestMint, {
              openedSlot: slot,
              firstEntryPrice: c.price,
              peakPrice: c.price,
              peakUnitVal: 0,
              peakUnitGain: 0,
              baseFrac: 0.0011,
              isReentry: false,
              exiting: false,
              forceExit: false,
              trimmedPreGrad: false,
              isProbe: true,
              tier: 3,
              filledBuyLamports: 0n,
              filledSellLamports: 0n,
            });
          }
        }
      }

      return orders;
    },
  };
}

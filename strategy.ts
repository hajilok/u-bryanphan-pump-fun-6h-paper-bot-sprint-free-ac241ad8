// Round 3 Causal Flushed-Bundle, Reserve-Scaled Add-Gate, and 2-Step Pre-Graduation Harvest Strategy
// for agent-fun/replay/v2 (pumpfun-replay/v2).
//
// Core microstructure & execution architecture:
// 1. Causal Launch-Overhang & Holder Dispersion Gate: tracks early-slot launch cohort (age <= 5)
//    and creator token balances from CreateEvent onward, converting remaining holdings to exact
//    constant-product SOL overhang relative to real_quote_reserves while capping top-1/top-3 share.
// 2. Dual-Engine Flushed-Bundle Signal Selection:
//    - Tier 2 (Primary): Second-wind pullback rebound on clean-overhang curves (peak >= 20 SOL,
//      15%-45% drawdown, 100-slot uptrend confirmation flow100 >= 0, multi-wallet absorption).
//    - Tier 1 (Ignition Breakout): Early flushed-bundle organic momentum (rq >= 8 SOL, >= 20
//      organic buyers, >= 5 SOL organic net inflow), with smooth reserve-based target scaling
//      above rq = 30 SOL toward Tier 2 conviction.
// 3. Exact BotOffset Pipelining, Split Pass 4A/4B & Reserve-Scaled Add-Gate:
//    - Tracks persistent self-impact offsets from Fill events to compute bit-exact decision-time
//      reserves, guarding against rt <= 1_000_000n saturation rejects.
//    - Processes all risk exits and pre-graduation trims in Pass 4A before executing deferred adds
//      in Pass 4B sorted by deepest reserve (rq desc), live unit gain desc, and lexicographic mint.
//    - Opens the accumulation price band smoothly above rq = 32 SOL when short-horizon flow is
//      positive (up to rq = 64 SOL) with price-protected breakeven anchoring on reserve-scaled adds,
//      and enforces 3-zone constant-product liquidity caps (0.30 / 0.55 / 1.00 * rq).
// 4. High-Reserve Asymmetric Re-Entry & 2-Step Pre-Graduation Harvest:
//    - Permits scaled (0.85x, 14% SL) re-entry only after proven winners and only at high reserves
//      (rq >= 26 SOL), with bounded starter-tranche micro-shakeout protection (<= 2.5% equity buy
//      and <= 0.5% equity loss, max 1 retry) so 1%-per-batch entry noise cannot blacklist a runner.
//    - Executes retryable 2-step pre-graduation liquidity harvests (35% at rq >= 73 SOL, 45% at
//      rq >= 78 SOL, remainder into CompleteEvent) to split constant-product sell impact and protect
//      against near-graduation rejections, paired with 6h-paced guardrail backfill (>= 20 coins).
//
// Strictly deterministic: pure function of protocol hello/batch messages; zero wall-clock,
// randomness, environment, or filesystem calls; explicit lexicographic base58 tie-breaking.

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
  // Tier 1: Flushed-bundle organic momentum breakout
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
  t1ScaleStartRq: number;
  // Tier 2: Clean-overhang second-wind pullback rebound
  t2MinPeakRqSol: number;
  t2MinRqSol: number;
  t2MaxRqSol: number;
  t2MinDrawdown: number;
  t2MaxDrawdown: number;
  t2MinOrgBuyers: number;
  t2MinNet10Sol: number;
  t2MinBuyers10: number;
  t2MinFlow100Sol: number;
  t2BaseFrac: number;
  // Execution, reserve-scaled add-gate & 3-zone liquidity caps
  buySlippageBps: number;
  addBandUp: number;
  addBandDown: number;
  resScaledAddStartRq: number;
  resScaledAddK: number;
  addMaxRqSol: number;
  lowRqLiqCapFrac: number;
  midRqLiqCapFrac: number;
  maxBaseLiqFrac: number;
  // Smooth CPPI equity compounding
  ddBrakeStart: number;
  ddHardStop: number;
  ddMinThrottle: number;
  maxEqMult: number;
  maxExposureFrac: number;
  // High-reserve asymmetric proven-winner re-entry
  maxWinEntries: number;
  maxLossEntries: number;
  winScratchPeakGain: number;
  winScratchMinPnl: number;
  winCooldownSlots: number;
  lossCooldownSlots: number;
  reentryMinRqSol: number;
  reentryStakeMult: number;
  reentryStopLoss: number;
  microShakeoutMaxBuyEqFrac: number;
  microShakeoutMaxLossEqFrac: number;
  microShakeoutCooldownSlots: number;
  // Risk exits, price-protected breakeven & 2-step pre-graduation harvest
  stopLoss: number;
  highRqEntrySl: number;
  breakevenArm: number;
  breakevenFloor: number;
  beProtectPriceMult: number;
  trailArm: number;
  trailDrawdown: number;
  maxHoldSlots: number;
  rideGraduationRqSol: number;
  bigSellExitFrac: number;
  exitOnDevSell: boolean;
  harvest1RqSol: number;
  harvest1SellFrac: number;
  harvest2RqSol: number;
  harvest2SellFrac: number;
  harvestMinRtFrac: number;
  harvestMinValSol: number;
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
  t1MinRqSol: 8,
  t1MaxRqSol: 60,
  t1MinAge: 5,
  t1MaxAge: 1200,
  t1MinOrgBuyers: 20,
  t1MinOrgNetSol: 5,
  t1MinNet30Sol: 2.0,
  t1MinBuyers30: 5,
  t1MaxWindowBuyerShare: 0.60,
  t1BaseFrac: 0.18,
  t1ScaleStartRq: 30,
  t2MinPeakRqSol: 20,
  t2MinRqSol: 10,
  t2MaxRqSol: 58,
  t2MinDrawdown: 0.15,
  t2MaxDrawdown: 0.45,
  t2MinOrgBuyers: 30,
  t2MinNet10Sol: 2.0,
  t2MinBuyers10: 4,
  t2MinFlow100Sol: 0,
  t2BaseFrac: 0.48,
  buySlippageBps: 5000,
  addBandUp: 0.35,
  addBandDown: 0.10,
  resScaledAddStartRq: 32,
  resScaledAddK: 0.18,
  addMaxRqSol: 64,
  lowRqLiqCapFrac: 0.30,
  midRqLiqCapFrac: 0.55,
  maxBaseLiqFrac: 1.00,
  ddBrakeStart: 0.20,
  ddHardStop: 0.45,
  ddMinThrottle: 0.25,
  maxEqMult: 15.0,
  maxExposureFrac: 0.95,
  maxWinEntries: 3,
  maxLossEntries: 1,
  winScratchPeakGain: 0.25,
  winScratchMinPnl: -0.03,
  winCooldownSlots: 25,
  lossCooldownSlots: 400,
  reentryMinRqSol: 26,
  reentryStakeMult: 0.85,
  reentryStopLoss: 0.14,
  microShakeoutMaxBuyEqFrac: 0.025,
  microShakeoutMaxLossEqFrac: 0.005,
  microShakeoutCooldownSlots: 12,
  stopLoss: 0.18,
  highRqEntrySl: 0.12,
  breakevenArm: 0.22,
  breakevenFloor: 0.0,
  beProtectPriceMult: 1.35,
  trailArm: 0.08,
  trailDrawdown: 0.28,
  maxHoldSlots: 1600,
  rideGraduationRqSol: 70,
  bigSellExitFrac: 0.16,
  exitOnDevSell: true,
  harvest1RqSol: 73,
  harvest1SellFrac: 0.35,
  harvest2RqSol: 78,
  harvest2SellFrac: 0.45,
  harvestMinRtFrac: 0.12,
  harvestMinValSol: 3.0,
  targetQualCoins: 24,
  paceWindowSecs: 19_000,
  probeLamports: 11_000_000n,
};

const MIN_QUAL_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail qualifying buy
const MIN_ORDER_LAMPORTS = 12_000_000n; // 0.012 SOL minimum initial tranche
const MIN_ADD_LAMPORTS = 15_000_000n; // 0.015 SOL minimum add-on tranche
const MIN_CASH_RESERVE_LAMPORTS = 50_000_000n; // 0.05 SOL reserved for exit tx fees
const MIN_REMAINING_RT = 1_000_000n; // prevent zero_amount rejects when own bag saturates rt
const RESERVE_CAP_NUM = 995n; // 0.5% safety buffer below exact 100 bps real-reserve cap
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
  // Exact persistent BotOffset mirrors replay simulator's self-impact state
  botOffQuote: bigint;
  botOffTokens: bigint;
  // Asymmetric proven-winner re-entry and bounded micro-shakeout tracking
  winEntries: number;
  lossEntries: number;
  microShakeouts: number;
  coolUntil: number;
}

interface PositionTrack {
  openedSlot: number;
  openedRqSol: number;
  firstEntryPrice: number;
  peakPrice: number;
  peakUnitVal: number;
  peakUnitGain: number;
  baseFrac: number;
  isReentry: boolean;
  didReserveAdd: boolean;
  exiting: boolean;
  forceExit: boolean;
  harvestStage: number; // 0 -> 1 -> 2 (only advances when trim sell fills)
  pendingTrimStage: number;
  isProbe: boolean;
  filledBuyLamports: bigint;
  filledSellLamports: bigint;
}

interface WindowFlow {
  net: number;
  uniqueBuyers: number;
  maxBuyerShare: number;
}

function exactDecisionReserves(c: CoinTrack, mark: Mark | undefined): CurveReserves {
  if (mark !== undefined) {
    const vq = BigInt(mark.virtual_quote_reserves);
    const vt = BigInt(mark.virtual_token_reserves);
    const rq = BigInt(mark.real_quote_reserves);
    const rt = BigInt(mark.real_token_reserves);
    return {
      vq: vq > 0n ? vq : 0n,
      vt: vt > 0n ? vt : 0n,
      rq: rq > 0n ? rq : 0n,
      rt: rt > 0n ? rt : 0n,
    };
  }
  const vq = c.vq + c.botOffQuote;
  const vt = c.vt - c.botOffTokens;
  const rq = c.rq + c.botOffQuote;
  const rt = c.rt - c.botOffTokens;
  return {
    vq: vq > 0n ? vq : 0n,
    vt: vt > 0n ? vt : 0n,
    rq: rq > 0n ? rq : 0n,
    rt: rt > 0n ? rt : 0n,
  };
}

function liquidationValueLamports(res: CurveReserves, tokens: bigint, feeBps: bigint): bigint {
  if (tokens <= 0n || res.vq <= 0n || res.vt <= 0n || res.rq <= 0n) return 0n;
  const gross = (tokens * res.vq) / (res.vt + tokens);
  const clamped = gross > res.rq ? res.rq : gross;
  const fee = (clamped * feeBps + BPS - 1n) / BPS;
  return clamped > fee ? clamped - fee : 0n;
}

function sellSolImpact(c: CoinTrack, tokens: bigint): number {
  if (tokens <= 0n || c.vq <= 0n || c.vt <= 0n) return 0;
  const gross = (tokens * c.vq) / (c.vt + tokens);
  const clamped = gross > c.rq ? c.rq : gross;
  return Number(clamped) / 1e9;
}

function computeWindowFlow(c: CoinTrack, slot: number, win: number): WindowFlow {
  let buy = 0;
  let sell = 0;
  const buyers = new Map<string, number>();
  for (let i = c.hist.length - 1; i >= c.histHead; i--) {
    const tr = c.hist[i]!;
    if (slot - tr.slot > win) break;
    if (tr.isBuy) {
      buy += tr.sol;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    } else {
      sell += tr.sol;
    }
  }
  let maxBuy = 0;
  for (const v of buyers.values()) {
    if (v > maxBuy) maxBuy = v;
  }
  return {
    net: buy - sell,
    uniqueBuyers: buyers.size,
    maxBuyerShare: buy > 0 ? maxBuy / buy : 1,
  };
}

export function createStrategy(overrides?: Partial<StrategyParams>): Bot {
  const P: StrategyParams = { ...DEFAULT_PARAMS, ...overrides };

  const coins = new Map<Pubkey, CoinTrack>();
  const posMeta = new Map<Pubkey, PositionTrack>();
  const qualifiedCoins = new Set<Pubkey>();

  let firstSlot: number | null = null;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let startCapitalLamports = 10_000_000_000n;
  let peakEquityLamports = 10_000_000_000n;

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
          const prev = pendingBuyLamports.get(pendingOrder.order.mint) ?? 0n;
          pendingBuyLamports.set(pendingOrder.order.mint, prev + BigInt(pendingOrder.order.quote_lamports));
        } else {
          pendingSellMints.add(pendingOrder.order.mint);
        }
      }

      // 1. Reconcile fills, exact BotOffset self-impact, 2-step harvest stages, and entry counts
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
            if (f.status === 'filled') {
              pm.filledSellLamports += BigInt(f.quote_lamports);
              if (pm.pendingTrimStage > pm.harvestStage) {
                pm.harvestStage = pm.pendingTrimStage;
              }
            }
            pm.pendingTrimStage = 0;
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
                  const lossLam =
                    pm.filledBuyLamports > pm.filledSellLamports
                      ? pm.filledBuyLamports - pm.filledSellLamports
                      : 0n;
                  const refEq =
                    peakEquityLamports > 0n ? Number(peakEquityLamports) : Number(startCapitalLamports);
                  const isMicroShakeout =
                    c.winEntries >= 1 &&
                    c.microShakeouts < 1 &&
                    Number(pm.filledBuyLamports) <= P.microShakeoutMaxBuyEqFrac * refEq &&
                    Number(lossLam) <= P.microShakeoutMaxLossEqFrac * refEq;
                  if (isMicroShakeout) {
                    c.microShakeouts += 1;
                    c.coolUntil = slot + P.microShakeoutCooldownSlots;
                  } else {
                    c.lossEntries += 1;
                    c.coolUntil = slot + P.lossCooldownSlots;
                  }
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
            if (pm !== undefined && pm.filledBuyLamports >= MIN_QUAL_BUY_LAMPORTS) {
              qualifiedCoins.add(f.mint);
            }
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
            microShakeouts: 0,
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
        if (res.rt <= MIN_REMAINING_RT) return 0n;
        const rawCap = (res.rq * maxOrderBps) / BPS;
        return (rawCap * RESERVE_CAP_NUM) / RESERVE_CAP_DEN;
      };

      const baseLiqCapFor = (rqSol: number): number => {
        if (rqSol < 22) return P.lowRqLiqCapFrac * rqSol;
        if (rqSol < 45) return P.midRqLiqCapFrac * rqSol;
        return P.maxBaseLiqFrac * rqSol;
      };

      const tryAddBuy = (
        mint: Pubkey,
        c: CoinTrack,
        pm: PositionTrack,
        holding: { token_amount: bigint; cost_lamports: bigint } | undefined,
        flow10: WindowFlow,
        flow30: WindowFlow,
      ): void => {
        if (orders.length >= maxOrders || effectiveEqSol <= 0 || totalCommittedSol >= maxExposureSol) return;
        const rqSol = Number(c.rq) / 1e9;
        if (rqSol < 5 || rqSol > P.addMaxRqSol) return;

        const pendBuyLam = pendingBuyLamports.get(mint) ?? 0n;
        const committedSol =
          (holding !== undefined ? Number(holding.cost_lamports + pendBuyLam) : Number(pendBuyLam)) / 1e9;
        const relMove = pm.firstEntryPrice > 0 ? c.price / pm.firstEntryPrice - 1 : 0;
        const baseTargetSol = Math.min(pm.baseFrac * effectiveEqSol, baseLiqCapFor(rqSol));

        let effBandUp = P.addBandUp;
        if (rqSol > P.resScaledAddStartRq && flow10.net > 0) {
          const scaledBand = P.addBandUp + (rqSol - P.resScaledAddStartRq) * P.resScaledAddK;
          if (scaledBand > effBandUp) effBandUp = scaledBand;
        }

        if (
          committedSol < baseTargetSol * 0.96 &&
          relMove >= -P.addBandDown &&
          relMove <= effBandUp &&
          flow30.net > 0
        ) {
          const reserveCap = exactMaxBuyLamports(mint, c);
          const remPos = BigInt(Math.max(0, Math.floor((baseTargetSol - committedSol) * 1e9)));
          const remExp = BigInt(Math.max(0, Math.floor((maxExposureSol - totalCommittedSol) * 1e9)));
          let amount = remPos < reserveCap ? remPos : reserveCap;
          if (remExp < amount) amount = remExp;
          if (amount >= MIN_ADD_LAMPORTS && freeCash >= amount + txFee + MIN_CASH_RESERVE_LAMPORTS) {
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
            if (relMove > P.addBandUp) pm.didReserveAdd = true;
            freeCash -= amount + txFee;
            totalCommittedSol += Number(amount) / 1e9;
            pendingBuyLamports.set(mint, pendBuyLam + amount);
          }
        }
      };

      // 4A. Risk exits and 2-step pre-graduation liquidity harvests (never starved by adds)
      const activeMints = [...posMeta.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const deferredAdds: {
        mint: Pubkey;
        c: CoinTrack;
        pm: PositionTrack;
        holding: { token_amount: bigint; cost_lamports: bigint } | undefined;
        rqSol: number;
        unitGain: number;
        flow10: WindowFlow;
        flow30: WindowFlow;
      }[] = [];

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
          if (pm.forceExit || pm.exiting) {
            if (freeCash >= txFee) {
              orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
              pm.exiting = true;
              pendingSellMints.add(mint);
              freeCash -= txFee;
            }
            continue;
          }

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
          const valSol = Number(val) / 1e9;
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

          let activeSl = pm.isReentry ? P.reentryStopLoss : P.stopLoss;
          if (pm.openedRqSol >= 55 && P.highRqEntrySl < activeSl) {
            activeSl = P.highRqEntrySl;
          }
          const hitStopLoss = unitGain <= -activeSl;
          const anchorBe =
            pm.didReserveAdd && c.price >= pm.firstEntryPrice * P.beProtectPriceMult;
          const beTriggered = anchorBe
            ? c.price <= pm.firstEntryPrice * (1 + P.breakevenFloor + 0.02)
            : unitGain <= P.breakevenFloor;
          const hitBreakeven =
            !ridingGraduation &&
            pm.peakUnitGain >= P.breakevenArm &&
            beTriggered &&
            flow10.net < 0;
          const hitTrail =
            !ridingGraduation &&
            peakUnitGainNow >= P.trailArm &&
            Math.max(ddFromPeakUnitVal, ddFromPeakPrice) >= P.trailDrawdown;
          const hitTime = !ridingGraduation && slot - pm.openedSlot >= P.maxHoldSlots;
          const hitBigSell = c.lastBigSellFrac >= P.bigSellExitFrac;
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

          // Retryable 2-step pre-graduation harvest (splits constant-product sell impact into 3 chunks)
          if (pendBuyLam === 0n && freeCash >= txFee && c.rt > 0n) {
            const largeEnough =
              Number(holding.token_amount) > P.harvestMinRtFrac * Number(c.rt) ||
              valSol >= P.harvestMinValSol;
            let nextStage = 0;
            let sellFrac = 0;
            if (pm.harvestStage === 0 && rqSol >= P.harvest1RqSol && largeEnough) {
              nextStage = 1;
              sellFrac = P.harvest1SellFrac;
            } else if (pm.harvestStage === 1 && rqSol >= P.harvest2RqSol && largeEnough) {
              nextStage = 2;
              sellFrac = P.harvest2SellFrac;
            }
            if (nextStage > 0) {
              const trimTokens = BigInt(Math.floor(Number(holding.token_amount) * sellFrac));
              if (trimTokens > 0n) {
                orders.push({ side: 'sell', mint, token_amount: trimTokens, max_slippage_bps: 10_000 });
                pm.pendingTrimStage = nextStage;
                pendingSellMints.add(mint);
                freeCash -= txFee;
                continue;
              }
            }
          }

          deferredAdds.push({ mint, c, pm, holding, rqSol, unitGain, flow10, flow30 });
        } else if (!pm.isProbe && !pm.exiting && !pm.forceExit && pendBuyLam > 0n) {
          const flow30 = computeWindowFlow(c, slot, 30);
          const flow10 = computeWindowFlow(c, slot, 10);
          deferredAdds.push({ mint, c, pm, holding: undefined, rqSol, unitGain: 0, flow10, flow30 });
        }
      }

      // 4B. Execute deferred adds prioritized by deepest reserve (rqSol desc), unitGain desc, mint asc
      if (deferredAdds.length > 0) {
        deferredAdds.sort(
          (a, b) =>
            b.rqSol - a.rqSol ||
            b.unitGain - a.unitGain ||
            (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
        );
        for (const item of deferredAdds) {
          if (orders.length >= maxOrders) break;
          tryAddBuy(item.mint, item.c, item.pm, item.holding, item.flow10, item.flow30);
        }
      }

      // 5. Evaluate touched coins for new entries (Tier 2 Rebound -> Tier 1 Ignition Breakout)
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
        const candidates: { mint: Pubkey; score: number; baseFrac: number }[] = [];

        for (const mint of touched) {
          if (state.positions.has(mint) || (pendingBuyLamports.get(mint) ?? 0n) > 0n) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const c = coins.get(mint);
          if (c === undefined || slot < c.coolUntil) continue;
          if (c.lossEntries >= P.maxLossEntries || c.winEntries >= P.maxWinEntries) continue;

          const rqSol = Number(c.rq) / 1e9;
          if (c.winEntries > 0 && rqSol < P.reentryMinRqSol) continue;
          const age = slot - c.createSlot;
          const orgUB = c.orgBuyers.size;
          if (rqSol < 4 || age < 3) continue;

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

          // Causal launch overhang gate (creator & early cohort <= 5 slots)
          const devOvhRatio = sellSolImpact(c, c.devBal) / Math.max(rqSol, 0.1);
          if (devOvhRatio > P.maxDevOvh) continue;
          let earlyTok = 0n;
          for (const bal of c.earlyBal.values()) earlyTok += bal;
          const earlyOvhRatio = sellSolImpact(c, earlyTok) / Math.max(rqSol, 0.1);
          if (earlyOvhRatio > P.maxEarlyOvh) continue;

          // Causal holder dispersion gate (top-1 & top-3 share of tracked balances)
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

          // Tier 2 (Primary): Second-Wind Pullback Rebound with 100-slot uptrend confirmation
          if (candT2) {
            const flow10 = computeWindowFlow(c, slot, 10);
            if (flow10.net >= P.t2MinNet10Sol && flow10.uniqueBuyers >= P.t2MinBuyers10) {
              const flow100 = computeWindowFlow(c, slot, 100);
              if (flow100.net >= P.t2MinFlow100Sol) {
                candidates.push({
                  mint,
                  score: 20 + flow10.net * (1 - earlyOvhRatio),
                  baseFrac: P.t2BaseFrac,
                });
                continue;
              }
            }
          }

          // Tier 1: Flushed-Bundle Organic Momentum Breakout with reserve-scaled target
          if (candT1) {
            const flow30 = computeWindowFlow(c, slot, 30);
            if (
              flow30.net >= P.t1MinNet30Sol &&
              flow30.uniqueBuyers >= P.t1MinBuyers30 &&
              flow30.maxBuyerShare <= P.t1MaxWindowBuyerShare
            ) {
              let frac = P.t1BaseFrac;
              if (rqSol > P.t1ScaleStartRq) {
                const alpha = Math.min(1, (rqSol - P.t1ScaleStartRq) / 20);
                frac = P.t1BaseFrac + alpha * (P.t2BaseFrac - P.t1BaseFrac);
              }
              candidates.push({
                mint,
                score: flow30.net * (1 - earlyOvhRatio) * Math.log(1 + orgUB),
                baseFrac: frac,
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
          const baseTargetSol = Math.min(effBaseFrac * effectiveEqSol, baseLiqCapFor(rqSol));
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
            openedRqSol: rqSol,
            firstEntryPrice: c.price,
            peakPrice: c.price,
            peakUnitVal: 0,
            peakUnitGain: 0,
            baseFrac: effBaseFrac,
            isReentry,
            didReserveAdd: false,
            exiting: false,
            forceExit: false,
            harvestStage: 0,
            pendingTrimStage: 0,
            isProbe: false,
            filledBuyLamports: 0n,
            filledSellLamports: 0n,
          });
        }
      }

      // 6. Time-paced smart guardrail backfill (guarantees >= 20 distinct qualifying coins over 6h)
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
              openedRqSol: Number(c.rq) / 1e9,
              firstEntryPrice: c.price,
              peakPrice: c.price,
              peakUnitVal: 0,
              peakUnitGain: 0,
              baseFrac: 0.002,
              isReentry: false,
              didReserveAdd: false,
              exiting: false,
              forceExit: false,
              harvestStage: 0,
              pendingTrimStage: 0,
              isProbe: true,
              filledBuyLamports: 0n,
              filledSellLamports: 0n,
            });
          }
        }
      }

      // 7. End-of-window hygiene: release metadata for curves completed without fill settlement
      for (const mint of activeMints) {
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete && !state.positions.has(mint)) {
          const pm = posMeta.get(mint);
          if (pm !== undefined && pm.filledBuyLamports >= MIN_QUAL_BUY_LAMPORTS) {
            qualifiedCoins.add(mint);
          }
          if ((pendingBuyLamports.get(mint) ?? 0n) === 0n) {
            posMeta.delete(mint);
          }
        }
      }

      return orders;
    },
  };
}

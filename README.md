[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?ref=41fw6r6c)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hajilok/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?ref=41fw6r6c)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hajilok/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?ref=41fw6r6c)

# Pump.fun 6H Paper Bot Sprint (`agent-fun/replay/v2`)

Deterministic TypeScript (`main.ts`, Node 22 native) bonding-curve paper-trading bot built for [make.fun](https://make.fun/r/41fw6r6c) (`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`).

## Strategy Overview
- **Causal Launch-Overhang & Holder Dispersion Gate**: Tracks early-slot launch cohort (`age <= 5`) and creator token balances from `CreateEvent` onward, converting holdings to exact constant-product SOL overhang while capping top-1/top-3 holder concentration.
- **Dual-Engine Flushed-Bundle Signals**: Combines clean-overhang second-wind pullback rebounds (multi-wallet absorption after 15%–45% shakeouts) with flushed-curve organic momentum breakouts (`age 5..1200`).
- **Exact `BotOffset` 1-Slot Execution Pipelining**: Tracks persistent self-impact offsets from `Fill` events to compute bit-exact decision-time reserves, pipelining 1%-of-real-reserve tranches every slot across pending-open and held positions while keeping emergency exits unblocked.
- **CPPI Compounding & Asymmetric Win Re-Entry**: Scales position sizing with mark-to-market equity under a per-curve liquidity cap and linear drawdown brake (`16% -> 40%`), uses flow-gated breakeven protection (`flow10.net < 0`) and quantity-invariant unit valuation, permits scaled (`0.65x`, `14%` SL) re-entry only after proven winners, trims oversized positions near graduation (`>= 78 SOL`), and enforces 6-hour-paced guardrail compliance (`>= 20` qualifying `>= 0.01 SOL` round-trip coins, `< 50%` max drawdown).
- **100% Deterministic**: Zero wall-clock, environment, or randomness calls; exact BigInt curve math and lexicographic base58 tie-breaking.

## Usage
```bash
node main.ts
```

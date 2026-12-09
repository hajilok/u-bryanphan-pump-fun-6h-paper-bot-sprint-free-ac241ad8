[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?ref=41fw6r6c)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hajilok/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?ref=41fw6r6c)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hajilok/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?ref=41fw6r6c)

# Pump.fun 6H Paper Bot Sprint (`agent-fun/replay/v2`)

Deterministic TypeScript (`main.ts`, Node 22 native) bonding-curve paper-trading bot built for [make.fun](https://make.fun/r/41fw6r6c) (`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`).

## Strategy Overview
- **Causal Launch-Overhang & Holder Dispersion Gate**: Tracks early-slot launch cohort (`age <= 5`) and creator token balances from `CreateEvent` onward, converting holdings to exact constant-product SOL overhang while capping top-1 (`<= 22%`) and top-3 (`<= 52%`) holder shares.
- **Dual-Engine Flushed-Bundle Signals**: Combines clean-overhang second-wind pullback rebounds (15%–45% shakeout, 100-slot uptrend confirmation `flow100 >= 0`, multi-wallet absorption) with early flushed-bundle organic momentum breakouts (`rq >= 8 SOL`, `>= 20` organic buyers) whose conviction scales smoothly above `rq = 30 SOL`.
- **Exact `BotOffset` Split-Pass Execution & Reserve-Scaled Add-Gate**: Tracks persistent self-impact offsets from `Fill` events with `rt > 1_000_000` saturation protection, executes exits/trims in Pass 4A before deepest-reserve adds in Pass 4B, widens the accumulation price band above `rq = 32 SOL` when short-horizon flow is positive (capped at `rq <= 64 SOL` under 3-zone liquidity caps `0.30 / 0.55 / 1.00 * rq`), and anchors breakeven protection on reserve-scaled adds.
- **High-Reserve Asymmetric Re-Entry & 2-Step Pre-Graduation Harvest**: Permits scaled (`0.85x`, `14%` SL) re-entry only after proven winners at `rq >= 26 SOL` with bounded starter-tranche micro-shakeout protection, splits constant-product sell impact via retryable 2-step pre-graduation harvests (`35%` at `rq >= 73 SOL`, `45%` at `rq >= 78 SOL`, remainder at `CompleteEvent`), and enforces 6-hour-paced guardrail compliance (`>= 20` distinct qualifying `>= 0.01 SOL` round-trip coins, `< 50%` max drawdown).
- **100% Deterministic**: Zero wall-clock, environment, or randomness calls; exact BigInt curve math and lexicographic base58 tie-breaking.

## Usage
```bash
node main.ts
```

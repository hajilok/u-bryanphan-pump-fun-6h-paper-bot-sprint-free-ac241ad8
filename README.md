[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?ref=41fw6r6c)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hajilok/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?ref=41fw6r6c)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/hajilok/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?ref=41fw6r6c)

# Pump.fun 6H Paper Bot Sprint (`agent-fun/replay/v2`)

Deterministic TypeScript (`main.ts`, Node 22 native) bonding-curve paper-trading bot built for [make.fun](https://make.fun/r/41fw6r6c) (`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`).

## Strategy Overview
- **Causal Launch-Overhang Filtering**: Tracks early-slot launch cohort token balances and creator holdings in real time; filters out bundled/concentrated launches where early insiders can nuke the bonding curve.
- **Organic Multi-Wallet Flow & Second-Wind Rebounds**: Combines clean-overhang organic momentum breakouts with post-pullback multi-wallet rebounds, sizing within the 1%-of-real-reserve per-batch cap across consecutive slots.
- **Risk & Guardrail Discipline**: Adaptive trailing stops, single-slot whale/dev dump aborts, portfolio drawdown throttling, and time-paced guardrail compliance (`>= 20` qualifying `>= 0.01 SOL` round-trip coins, `< 50%` max drawdown).
- **100% Deterministic**: Zero wall-clock, environment, or unseeded randomness calls; exact BigInt curve math.

## Usage
```bash
node main.ts
```

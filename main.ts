// Entrypoint for make.fun Pump.fun 6H Paper Bot Sprint (agent-fun/replay/v2).
// Executed natively by Node 22 (`node /bot/main.ts`) with zero external dependencies.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

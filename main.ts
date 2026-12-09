// Surge Rider: selective early-momentum paper bot for the pump.fun 6H replay.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the wire shim is the kit's vendor/agentfun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/agentfun-bot.ts';
import { createSurgeRider, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createSurgeRider(DEFAULT_PARAMS));

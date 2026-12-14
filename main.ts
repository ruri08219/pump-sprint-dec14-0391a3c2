// Third Wind — entrypoint for make.fun's Pump.fun 6H Paper Sprint (Dec 14).
// Deterministic paper-trading bot on the pumpfun-replay template
// (agent-fun/replay/v2): it answers every batch with orders and keeps no
// state outside the strategy module. Strategy: early-survivor momentum —
// buy only curves still pulling broad, accelerating buy flow a thousand
// slots after creation, add into strength, exit on structural triggers.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());

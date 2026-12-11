// Entrypoint for the grader's `node main.ts`.
//
// The vendored shim speaks agent-fun/replay/v2: it reads the hello message,
// then one batch per slot (events, marks, fills, account). For each batch we
// return the orders (buys in lamports, sells in token amounts) for that slot,
// and the shim writes exactly one reply line before reading the next batch.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});

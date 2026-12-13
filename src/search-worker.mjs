// Worker thread for `loom search --regex` (src/search.mjs regexJudge). One regex check cannot
// be interrupted, so it runs here, where the main thread can terminate it.
//
// Each batch carries a shared Int32Array: slot 0 is the number of lines finished (-1 until the
// batch starts), slot i + 1 the verdict of line i (1 match, 0 no match). The worker notifies
// slot 0 after every line, so the main thread knows which line is running and since when.

import { parentPort, workerData } from 'node:worker_threads';

import { compileRegex } from './eth/filter/regex.mjs';

const { pattern, ignoreCase, sizeLimit } = workerData;
const regex = compileRegex(ignoreCase ? '(?i)' + pattern : pattern, { unicode: true, sizeLimit });

parentPort.on('message', ({ state, texts }) => {
  Atomics.store(state, 0, 0);
  Atomics.notify(state, 0);
  for (let i = 0; i < texts.length; i++) {
    state[i + 1] = regex.isMatch(texts[i]) ? 1 : 0;
    Atomics.store(state, 0, i + 1);
    Atomics.notify(state, 0);
  }
});

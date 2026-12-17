'use strict';

// Runs the courier launch of message 9010 with this process out of file descriptors, then prints the outcome as JSON.
// Run it under a low `ulimit -n`: it opens at most 256 descriptors and exits 2 when that does not exhaust them.
// usage: node courier-launch-without-descriptors.cjs <db> <command> <session root> <route id>
setTimeout(() => process.exit(124), 15_000).unref();

const fs = require('node:fs');
const { createSurfaceConsumer } = require('../../src/discord');
const { CodexProvider, runCodex } = require('../../src/native');
const { SurfaceState } = require('../../src/state');

const [db, command, root, routeId] = process.argv.slice(2);

function withoutDescriptors(launch) {
  const held = [];
  try {
    for (let opened = 0; opened < 256; opened++) held.push(fs.openSync('/dev/null', 'r'));
  } catch (error) {
    if (error.code !== 'EMFILE') throw error;
  }
  try {
    if (held.length === 256) {
      console.error('the descriptor limit is too high to exhaust');
      process.exit(2);
    }
    return launch();
  } finally {
    for (const fd of held) fs.closeSync(fd);
  }
}

const escaped = [];
process.on('uncaughtExceptionMonitor', error => escaped.push(String(error)));
const state = new SurfaceState(db);
const courier = new CodexProvider({ command, root, run: (...args) => withoutDescriptors(() => runCodex(...args)) });
const consumer = createSurfaceConsumer({
  state,
  courierRoute: { routeId },
  providers: {
    codex: {
      dispatchCourier: (envelope, options) => courier.dispatchCourier(envelope, options),
      async dispatch() { throw new Error('the parent session is not dispatched here'); },
      async observe() { throw new Error('nothing is observed here'); }
    }
  },
  sendReply: async () => ({ id: 'reply' }),
  sendTransportReceipt: async () => ({ id: 'receipt' })
});

(async () => {
  const result = await consumer.processAccepted(state.getMessage('9010'));
  await consumer.waitForNativeWork();
  console.log(JSON.stringify({ result: result.status, state: state.getMessage('9010').state, escaped }));
  state.close();
})();

'use strict';

// Child process: an uncaught throw ends it with a nonzero exit, which the parent test reads.
const { mock } = require('node:test');
const { setImmediate: realImmediate, setTimeout: realTimeout, clearTimeout: realClearTimeout } = require('node:timers');
const { fixture } = require('./intake-recovery-fixture');

const RECOVERY_TIMEOUT_MS = 60_000;

const selfDestruct = realTimeout(() => {
  process.stdout.write(`${JSON.stringify({ outcome: 'self-destruct' })}\n`);
  process.exit(70);
}, 30_000);

function seedReplyReady(state, message) {
  state.acceptDiscordMessage({ ...message, authorId: 'operator', isBot: false });
  state.claimDispatch(message.id);
  state.markSubmitted(message.id);
  const stored = state.getMessage(message.id);
  state.recordNativeReply({
    provider: stored.provider,
    messageId: stored.id,
    nativeId: stored.nativeId,
    generation: stored.generation,
    text: 'saved reply'
  });
}

async function main() {
  const cleanups = [];
  const f = fixture({ after: cleanup => cleanups.push(cleanup) });
  seedReplyReady(f.state, f.message('101', '1000'));
  f.enableDelivery();
  f.gateway.recoveryTimeoutMs = RECOVERY_TIMEOUT_MS;

  let locked = false;
  const getMessage = f.state.getMessage.bind(f.state);
  f.state.getMessage = id => {
    if (locked) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
    return getMessage(id);
  };
  let deliveryStarted;
  const started = new Promise(resolve => { deliveryStarted = resolve; });
  f.channels.get('1000').send = () => {
    locked = true;
    deliveryStarted();
    return new Promise(() => {});
  };

  mock.timers.enable({ apis: ['setTimeout'] });
  const caller = f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true })
    .then(() => 'resolved', error => `rejected: ${error.message}`);
  await started;
  // Fire the reply deadline from a macrotask so a throw that escapes it is uncaught, as in production.
  realImmediate(() => mock.timers.tick(RECOVERY_TIMEOUT_MS));
  const outcome = await caller;
  mock.timers.reset();
  locked = false;
  const state = f.state.getMessage('101')?.state;
  for (const cleanup of cleanups.reverse()) await cleanup();
  realClearTimeout(selfDestruct);
  process.stdout.write(`${JSON.stringify({ outcome, state })}\n`);
}

main().catch(error => {
  realClearTimeout(selfDestruct);
  process.stdout.write(`${JSON.stringify({ outcome: `child failed: ${error.message}` })}\n`);
  process.exitCode = 1;
});

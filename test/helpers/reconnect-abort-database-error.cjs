'use strict';

// Child process: an uncaught throw ends it with a nonzero exit, which the parent test reads.
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { fixture } = require('./intake-recovery-fixture');

const selfDestruct = setTimeout(() => {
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
  // The fixture's client drops listeners; give it a real emitter and rebuild the Gateway so it registers its own.
  const client = f.gateway.client;
  const events = new EventEmitter();
  client.on = (event, listener) => { events.on(event, listener); return client; };
  client.off = (event, listener) => { events.off(event, listener); return client; };
  await f.reopen();
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  seedReplyReady(f.state, f.message('101', '1000'));
  f.enableDelivery();
  f.gateway.recoveryTimeoutMs = 60_000;

  const file = f.state.db.prepare('PRAGMA database_list').get().file;
  const locker = new DatabaseSync(file);
  // SQLite raises the same lock error after its 5 second wait; skip the wait.
  f.state.db.exec('PRAGMA busy_timeout = 0');
  let deliveryStarted;
  const started = new Promise(resolve => { deliveryStarted = resolve; });
  f.channels.get('1000').send = () => {
    locker.exec('BEGIN EXCLUSIVE');
    deliveryStarted();
    return new Promise(() => {});
  };

  const caller = f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true })
    .then(() => 'resolved', error => `rejected: ${error.message}`);
  await started;
  // Discord emits the disconnect from its socket handler, a macrotask, so a throw that escapes is uncaught.
  setImmediate(() => events.emit('shardDisconnect', new Error('socket lost'), 1006));
  const outcome = await caller;
  await new Promise(resolve => setImmediate(resolve));
  const ready = f.gateway.ready;
  locker.exec('ROLLBACK');
  locker.close();
  f.state.db.exec('PRAGMA busy_timeout = 5000');
  for (const cleanup of cleanups.reverse()) await cleanup();
  clearTimeout(selfDestruct);
  process.stdout.write(`${JSON.stringify({ outcome, ready, lines })}\n`);
}

main().catch(error => {
  clearTimeout(selfDestruct);
  process.stdout.write(`${JSON.stringify({ outcome: `child failed: ${error.message}` })}\n`);
  process.exitCode = 1;
});

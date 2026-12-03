'use strict';

// Child process: one scenario per run, named by the first argument. It prints one JSON line for the parent test.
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

async function gatewayWithEvents(cleanups) {
  const f = fixture({ after: cleanup => cleanups.push(cleanup) });
  // The fixture's client drops listeners; give it a real emitter and rebuild the Gateway so it registers its own.
  const client = f.gateway.client;
  const events = new EventEmitter();
  client.on = (event, listener) => { events.on(event, listener); return client; };
  client.off = (event, listener) => { events.off(event, listener); return client; };
  await f.reopen();
  const lines = [];
  f.gateway.logger = line => lines.push(line);
  f.enableDelivery();
  const file = f.state.db.prepare('PRAGMA database_list').get().file;
  const locker = new DatabaseSync(file);
  const lock = () => {
    // SQLite raises the same lock error after its 5 second wait; skip the wait.
    f.state.db.exec('PRAGMA busy_timeout = 0');
    locker.exec('BEGIN EXCLUSIVE');
  };
  const unlock = () => {
    locker.exec('ROLLBACK');
    f.state.db.exec('PRAGMA busy_timeout = 5000');
  };
  cleanups.push(() => locker.close());
  return { f, events, lines, lock, unlock };
}

// A recovery pass delivers a reply while the database is locked. With `disconnect` a disconnect stops the pass
// mid-send, and with `posted` Discord accepts the reply before the lock clears.
async function lockedReply(cleanups, { disconnect, posted }) {
  const { f, events, lines, lock, unlock } = await gatewayWithEvents(cleanups);
  seedReplyReady(f.state, f.message('101', '1000'));
  f.gateway.recoveryTimeoutMs = 60_000;
  let sendStarted;
  let finishSend;
  const started = new Promise(resolve => { sendStarted = resolve; });
  f.channels.get('1000').send = () => {
    lock();
    sendStarted();
    return new Promise(resolve => { finishSend = resolve; });
  };
  let delivery = null;
  const deliverReply = f.gateway.consumer.deliverReply;
  f.gateway.consumer.deliverReply = (...args) => (delivery = deliverReply(...args));
  const pass = f.gateway.reconcilePending(undefined, { allowPaused: true, readyOnly: true }).catch(() => {});
  await started;
  if (disconnect) {
    events.emit('shardDisconnect', new Error('socket lost'), 1006);
    await pass;
  }
  let recorded = 'still sending';
  if (posted) {
    finishSend({ id: 'posted-reply' });
    recorded = await delivery.then(() => 'recorded', error => `unrecorded: ${error.message}`);
  }
  unlock();
  await f.gateway.recoveryHandoff?.idle();
  return { recorded, state: f.state.getMessage('101').state, lines };
}

// The messageCreate listener fails on the locked database, so the live message is dropped and only Discord history holds it.
async function droppedMessage(cleanups) {
  const { f, events, lines, lock, unlock } = await gatewayWithEvents(cleanups);
  await f.gateway.start(f.secret);
  const ready = f.gateway.ready;
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  lock();
  events.emit('messageCreate', message);
  unlock();
  await f.gateway.recoveryHandoff?.idle();
  return { ready, intaken: Boolean(f.state.getMessage('101')), lines };
}

// As above, and the catch-up's first recovery pass also finds the database locked. The channel's saved
// readiness is still ready, so transport recovery resolves rather than rejects.
async function droppedMessageCatchUpFailsOnce(cleanups) {
  const { f, events, lines, lock, unlock } = await gatewayWithEvents(cleanups);
  await f.gateway.start(f.secret);
  const message = f.message('101', '1000');
  f.history.set('1000', [message]);
  let failedPasses = 0;
  const recoverInbound = f.gateway.recoverInbound;
  f.gateway.recoverInbound = async function (signal, reason, ...rest) {
    if (reason !== 'live intake catch-up' || failedPasses) return recoverInbound.call(this, signal, reason, ...rest);
    failedPasses += 1;
    lock();
    try { return await recoverInbound.call(this, signal, reason, ...rest); }
    finally { unlock(); }
  };
  lock();
  events.emit('messageCreate', message);
  unlock();
  await f.gateway.recoveryHandoff?.idle();
  return { failedPasses, intaken: Boolean(f.state.getMessage('101')), lines };
}

const scenarios = {
  'unrecorded-reply': cleanups => lockedReply(cleanups, { disconnect: true, posted: true }),
  'unsettled-reply': cleanups => lockedReply(cleanups, { disconnect: true, posted: false }),
  'unrecorded-reply-without-disconnect': cleanups => lockedReply(cleanups, { disconnect: false, posted: true }),
  'dropped-message': droppedMessage,
  'dropped-message-catch-up-fails-once': droppedMessageCatchUpFailsOnce
};

async function main() {
  const cleanups = [];
  let result;
  try { result = await scenarios[process.argv[2]](cleanups); }
  finally { for (const cleanup of cleanups.reverse()) await cleanup(); }
  clearTimeout(selfDestruct);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch(error => {
  clearTimeout(selfDestruct);
  process.stdout.write(`${JSON.stringify({ outcome: `child failed: ${error.message}` })}\n`);
  process.exitCode = 1;
});

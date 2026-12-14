'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { enrollChild } = require('./agent-message-fixtures');
const { TOKEN, SOURCE, TARGET, TARGET_THREAD, openStore, bindSource, bindReady, bindTarget,
  broadcastInput, childFor, childEvent, publishRoom } = require('./helpers/town-hall-receiving');

const HOLD_ROWS = "SELECT key, value FROM meta WHERE key GLOB 'town-hall-held-child:*' ORDER BY key";
const holds = state => state.db.prepare(HOLD_ROWS).all();
const details = (state, kind) => state.listReceiptsOfKind(kind).map(row => JSON.parse(row.detail));
const accept = (state, input, options) => state.acceptDiscordMessage(input, { agentToken: TOKEN, ...options });
const SUCCESSOR = '44444444-4444-4444-8444-444444444444';

function setup(t, label, conductor = false) {
  const store = openStore(t, label);
  const source = bindSource(store);
  let target;
  if (conductor) {
    bindReady(store, { ...TARGET, conductorId: 'town-hall-receiver', repoKey: 'repo:town-hall-receiver' }, '160');
    target = enrollChild(store.state, TARGET, TARGET_THREAD, null);
  } else target = bindTarget(store);
  return { store, state: store.state, source, target };
}

function unposted(state, source, target, id = '1001', broadcastId = 'b1') {
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { broadcastId }));
  return { broadcast, event: childEvent(id, target, childFor(broadcast.plan, broadcast.journalKey)) };
}

test('TH9 holds incomplete publication but ends on a final anchor mismatch', t => {
  const { state, source, target } = setup(t, 'anchor-final');
  const { broadcast, event } = unposted(state, source, target);
  assert.equal(accept(state, event).accepted, false);
  const [row] = holds(state);
  const record = JSON.parse(row.value);
  assert.equal(record.cause, 'publication-incomplete');
  publishRoom(state, broadcast.journalKey, '5001');
  const replay = { key: row.key, value: row.value, record };
  assert.equal(accept(state, record.event, { townHallReplay: replay, machineId: 'machine-a' }).accepted, false);
  assert.deepEqual(holds(state), []);
  assert.equal(state.getMessage(event.id), null);
  assert.deepEqual(details(state, 'town-hall-hold-ended').map(entry => [entry.ending, entry.cause]),
    [['final-refusal', 'anchor-mismatch']]);
});

test('TH11 writes the first refusal and hold in the intake transaction and rolls both back on error', t => {
  const { state, source, target } = setup(t, 'transaction');
  const { event } = unposted(state, source, target);
  state.recoverInterruptedOrdinaryHandoffIntake = () => null;
  const transaction = state.transaction;
  let transactions = 0;
  t.mock.method(state, 'transaction', function (operation) {
    transactions += 1;
    return transaction.call(this, operation);
  });
  const receipt = state.receipt;
  const failed = t.mock.method(state, 'receipt', function (...args) {
    receipt.apply(this, args);
    if (args[1] === 'intake-rejected') throw new Error('test rollback after refusal');
  });
  assert.throws(() => accept(state, event), /test rollback after refusal/);
  assert.equal(transactions, 1);
  assert.deepEqual(holds(state), []);
  assert.deepEqual(details(state, 'intake-rejected'), []);
  failed.mock.restore();
  assert.equal(accept(state, event).accepted, false);
  assert.equal(transactions, 2);
  assert.equal(holds(state).length, 1);
  assert.equal(details(state, 'intake-rejected').length, 1);
});

for (const ending of ['unbind', 'rebind', 'handoff', 'deleted-thread']) {
  test(`binding lifecycle records ${ending} exactly once and discards the saved event`, t => {
    const { state, source, target } = setup(t, ending, ending === 'handoff');
    const { broadcast, event } = unposted(state, source, target);
    assert.equal(accept(state, event).accepted, false);
    const [row] = holds(state);
    const record = JSON.parse(row.value);
    const binding = state.getBinding(TARGET.channelId);
    if (ending === 'unbind') state.unbind(binding.channelId);
    if (ending === 'rebind') state.rebind({ ...binding, nativeId: SUCCESSOR }, { intakeCutoff: '1002' });
    if (ending === 'handoff') state.handoffConductor({ ...binding, fromNativeId: binding.nativeId, fromGeneration: binding.generation,
      nativeId: SUCCESSOR, handoffId: 'town-hall-handoff', intakeCutoff: '1002' });
    if (ending === 'deleted-thread') state.retireDeletedThread(target.channelId);
    assert.deepEqual(holds(state), []);
    publishRoom(state, broadcast.journalKey, '5000');
    assert.equal(accept(state, record.event, { townHallReplay: { ...row, record }, machineId: 'machine-a' }).accepted, false);
    assert.equal(state.getMessage(event.id), null);
    assert.deepEqual(details(state, 'town-hall-hold-ended').map(entry => [entry.childId, entry.ending]), [[record.childId, ending]]);
  });
}

test('one record per child retains the first event and status includes it after later receipts', t => {
  const { state, source, target } = setup(t, 'duplicate');
  const { broadcast, event } = unposted(state, source, target);
  accept(state, event);
  const original = holds(state);
  accept(state, { ...event, authorId: '999' });
  publishRoom(state, broadcast.journalKey, '5000');
  assert.equal(accept(state, { ...event, id: '1002' }).accepted, false);
  assert.deepEqual(holds(state), original);
  assert.equal(details(state, 'intake-rejected').find(entry => entry.discordId === '1002').townHallHold, 'duplicate');
  for (let i = 0; i < 225; i += 1) state.receipt(null, 'fixture-noise', { i });
  for (const all of [false, true]) {
    const [visible] = state.statusHistory({ all }).readiness.heldTownHallChildren;
    assert.equal(visible.messageId, '1001');
    assert.equal(visible.generation, target.generation);
    assert.equal(visible.cause, 'publication-incomplete');
    assert.ok(visible.ageMs >= 0);
    assert.equal(Date.parse(visible.nextTryAt) - Date.parse(visible.firstRefusedAt), 60_000);
    assert.ok(!Object.hasOwn(visible, 'event'));
  }
});

test('per-channel and store caps end the excess child and record the reason', t => {
  const { state, source, target } = setup(t, 'caps');
  const targets = [target, ...['104', '105', '106', '107', '108'].map(id => enrollChild(state, TARGET, id, null))];
  let id = 1000;
  const post = destination => {
    id += 1;
    const { event } = unposted(state, source, destination, String(id), `broadcast-${id}`);
    assert.equal(accept(state, event).accepted, false);
    assert.equal(state.getMessage(event.id), null);
    return event;
  };
  for (let n = 0; n < 20; n += 1) post(targets[0]);
  const overflowChannel = post(targets[0]);
  assert.equal(holds(state).length, 20);
  const statusEndings = all => state.statusHistory({ all }).receipts.filter(row => row.kind === 'town-hall-hold-ended')
    .map(row => JSON.parse(row.detail));
  const endingFields = ({ messageId, ending, bound }) => [messageId, ending, bound];
  const channelStatus = statusEndings(false).map(endingFields);
  for (const destination of targets.slice(1, 5)) {
    for (let n = 0; n < 20; n += 1) post(destination);
  }
  assert.equal(holds(state).length, 100);
  const overflowStore = post(targets[5]);
  const overflowBoth = post(targets[0]);
  assert.equal(holds(state).length, 100);
  const expected = [[overflowChannel.id, 'bound', 'channel'], [overflowStore.id, 'bound', 'store'],
    [overflowBoth.id, 'bound', 'store']];
  assert.deepEqual(details(state, 'town-hall-hold-ended').map(endingFields), expected);
  assert.deepEqual(statusEndings(true).map(endingFields), expected);
  assert.deepEqual(channelStatus, expected.slice(0, 1));
  assert.deepEqual(statusEndings(false).slice(-2).map(endingFields), expected.slice(-2));
  assert.deepEqual(details(state, 'intake-rejected').filter(row => row.townHallHold === 'bound').map(row => row.discordId),
    [overflowChannel.id, overflowStore.id, overflowBoth.id]);
  state.retireDeletedThread(targets[1].channelId);
  assert.equal(accept(state, overflowStore).accepted, false);
  assert.equal(holds(state).length, 80);
  assert.equal(details(state, 'town-hall-hold-ended').filter(row => row.messageId === overflowStore.id).length, 1);
  assert.equal(state.getBinding(SOURCE.channelId).active, true);
  const { bound, ...legacyEnding } = statusEndings(true)[0];
  state.receipt(null, 'town-hall-hold-ended', legacyEnding);
  assert.deepEqual(statusEndings(false).at(-1), legacyEnding);
});

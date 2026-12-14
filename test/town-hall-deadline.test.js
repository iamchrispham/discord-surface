'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { SurfaceState, MESSAGE_STATES } = require('../src/state');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { dispatchAndObserve } = require('../src/native');
const { townHallRecipientsDigest } = require('../dist/peer/town-hall-plan');
const { listTownHallHolds } = require('../dist/state/town-hall-journal/held-children');
const { enrollChild } = require('./agent-message-fixtures');
const { TARGET, SOURCE, TOKEN, openStore, bindSource, bindTarget, broadcastInput, childFor,
  childEvent, publishRoom } = require('./helpers/town-hall-receiving');

const NOW = Date.UTC(2026, 11, 13, 22);
const MINUTE = 60_000;
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const rows = (state, kind) => state.listReceiptsOfKind(kind).map(row => JSON.parse(row.detail));

function fixture(t) {
  const store = openStore(t, '217');
  return { ...store, source: bindSource(store), target: bindTarget(store) };
}

function accept(state, broadcast, id = '1001', index = 0, machineId) {
  const recipient = broadcast.plan.recipients[index];
  const child = childFor(broadcast.plan, broadcast.journalKey, { id: recipient.packetId, target: recipient.target });
  return state.acceptDiscordMessage(childEvent(id, recipient.target, child), { agentToken: TOKEN, machineId });
}

test('deadline is explicit, rejects expiry at creation, and cannot change for an existing broadcast', t => {
  const { state, source, target } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { deadlineAt, ...missing } = broadcastInput(source, target);
  assert.equal(deadlineAt, null);
  assert.throws(() => state.createTownHallBroadcast(missing), /invalid town-hall broadcast plan/);
  for (const deadlineAt of [undefined, false, Infinity, NOW + 0.5]) {
    assert.throws(() => state.createTownHallBroadcast({ ...missing, deadlineAt }), /invalid town-hall broadcast plan/);
  }
  assert.throws(() => state.createTownHallBroadcast({ ...missing, deadlineAt: NOW }), /deadline has passed/);
  const { broadcast } = state.createTownHallBroadcast({ ...missing, deadlineAt: NOW + 1 });
  assert.equal(state.checkTownHallDelivery(broadcast.journalKey), null);
  assert.throws(() => state.createTownHallBroadcast({ ...missing, deadlineAt: NOW + 2 }), /broadcast identity conflict/);
  assert.equal(state.getTownHallBroadcast(broadcast.journalKey).plan.deadlineAt, NOW + 1);
  t.mock.timers.tick(1);
  assert.equal(state.checkTownHallDelivery(broadcast.journalKey), 'expired');
  assert.deepEqual(state.listTownHallBroadcasts(), [broadcast]);
});

for (const text of ['z'.repeat(10_000), '界'.repeat(3333) + 'z']) {
  test(`native dispatch gets every byte of the saved instruction (${text.length} characters)`, async t => {
    const { state, source, target } = fixture(t);
    const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { text }));
    publishRoom(state, broadcast.journalKey, '5000');
    assert.equal(accept(state, broadcast).accepted, true);
    let instruction;
    const listener = {
      async dispatch(message) { instruction = message.agentMessage.text; return { status: 'submitted' }; },
      async observe() { return { text: 'Read.' }; }
    };
    await dispatchAndObserve(state, '1001', { [target.provider]: listener });
    assert.equal(Buffer.byteLength(instruction), 10_000);
    assert.deepEqual(Buffer.from(instruction), Buffer.from(text));
  });
}

test('time between authorization and a dispatch claim ends the child and frees later work', async t => {
  const { state, source, target } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { deadlineAt: NOW + 1 }));
  publishRoom(state, broadcast.journalKey, '5000');
  assert.equal(accept(state, broadcast).accepted, true);
  t.mock.timers.tick(1);
  let submitted = 0;
  const listener = { async dispatch() { submitted++; return { status: 'submitted' }; }, async observe() { return { text: 'Read' }; } };
  assert.equal((await dispatchAndObserve(state, '1001', { [target.provider]: listener })).status, 'expired');
  assert.equal(submitted, 0);
  assert.equal(state.getMessage('1001').state, MESSAGE_STATES.REJECTED);
  assert.deepEqual(rows(state, 'town-hall-delivery-ended'), [{ journalKey: broadcast.journalKey, reason: 'expired' }]);
  t.mock.timers.setTime(NOW - 60 * MINUTE);
  assert.equal(state.claimDispatch('1001').claimed, false);
  assert.equal(rows(state, 'town-hall-delivery-ended').length, 1);
  assert.equal(accept(state, broadcast, '1002').accepted, false);
  const later = state.acceptDiscordMessage({
    id: '1003', guildId: target.guildId, channelId: target.channelId, authorId: '900', content: 'Later instruction'
  });
  assert.equal(later.accepted, true);
  assert.equal(state.claimDispatch('1003').claimed, true);
  assert.equal(state.statusHistory({ all: true }).messages.find(message => message.id === '1001').error, 'expired');
  assert.equal(state.withdrawTownHallBroadcast(source, 'b1').recipients[0].status, 'ended');
});

test('a late arrival is a final refusal even when the publication is incomplete', t => {
  const { state, source, target } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { deadlineAt: NOW + 1 }));
  t.mock.timers.tick(1);
  assert.equal(accept(state, broadcast).accepted, false);
  assert.equal(rows(state, 'intake-rejected').at(-1).townHallRefusal, 'expired');
  assert.equal(state.getMessage('1001'), null);
  assert.equal(state.getReadiness().heldTownHallChildren, undefined);
  t.mock.timers.setTime(NOW - MINUTE);
  publishRoom(state, broadcast.journalKey, '5000');
  assert.equal(accept(state, broadcast, '1002').accepted, false);
  assert.equal(rows(state, 'intake-rejected').length, 1);
  const { recipients } = state.withdrawTownHallBroadcast(source, 'b1');
  assert.deepEqual([recipients[0].status, recipients[0].messageId], ['ended', '1001']);
});

for (const expired of [true, false]) {
  test(`withdrawal reports a hold ${expired ? 'expired' : 'finally refused'} earlier as ended`, t => {
    const { state, source, target } = fixture(t);
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, {
      deadlineAt: expired ? NOW + 1 : null
    }));
    assert.equal(accept(state, broadcast).accepted, false);
    const [hold] = listTownHallHolds(state);
    assert.ok(hold);
    if (expired) {
      t.mock.timers.tick(1);
      assert.equal(state.expireTownHallHolds([hold]).size, 1);
    } else {
      publishRoom(state, broadcast.journalKey, '5001');
      assert.equal(state.acceptDiscordMessage(hold.record.event, { agentToken: TOKEN, townHallReplay: hold }).accepted, false);
    }
    assert.equal(rows(state, 'town-hall-hold-ended').at(-1).ending, expired ? 'expired' : 'final-refusal');
    assert.deepEqual(listTownHallHolds(state), []);

    const answer = state.withdrawTownHallBroadcast(source, 'b1');
    assert.equal(answer.recorded, true);
    assert.deepEqual([answer.recipients[0].status, answer.recipients[0].messageId], ['ended', '1001']);
    const receipts = state.listReceipts();
    assert.deepEqual(state.withdrawTownHallBroadcast(source, 'b1'), { ...answer, recorded: false });
    assert.deepEqual(state.listReceipts(), receipts);
  });
}

test('withdrawal distinguishes a kept child from an arrival refused for the same reason', t => {
  const { state, source, target, dir } = fixture(t);
  const other = bindTarget({ state, dir }, {
    ...TARGET, channelId: '201', nativeId: '22222222-2222-4222-8222-222222222223'
  }, '301');
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { recipients: [target, other] }));
  assert.equal(accept(state, broadcast, '1001').accepted, false);
  const [held] = listTownHallHolds(state);
  assert.equal(held.record.messageId, '1001');

  publishRoom(state, broadcast.journalKey, '5001');
  assert.equal(state.acceptDiscordMessage(held.record.event, { agentToken: TOKEN, townHallReplay: held }).accepted, false);
  assert.equal(accept(state, broadcast, '1002', 1).accepted, false);
  const refusals = rows(state, 'intake-rejected').slice(-2);
  assert.deepEqual(refusals.map(({ discordId, townHallRefusal }) => [discordId, townHallRefusal]),
    [['1001', 'anchor-mismatch'], ['1002', 'anchor-mismatch']]);
  assert.deepEqual(listTownHallHolds(state), []);

  const { recipients } = state.withdrawTownHallBroadcast(source, 'b1');
  assert.deepEqual(recipients.map(({ target: { channelId }, status, messageId }) => [channelId, status, messageId]), [
    [target.channelId, 'ended', '1001'],
    [other.channelId, 'withdrawn', null]
  ]);
});

test('withdrawal ends held and accepted children and reports dispatching, uncertain and submitted custody', t => {
  const { state, source, target, dir } = fixture(t);
  const recipients = [target];
  for (let index = 1; index <= 6; index++) {
    const address = { ...TARGET, channelId: String(200 + index), nativeId: `22222222-2222-4222-8222-22222222222${index + 2}` };
    recipients.push(bindTarget({ state, dir }, address, String(300 + index)));
  }
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { recipients }));
  publishRoom(state, broadcast.journalKey, '5000');
  assert.equal(accept(state, broadcast, '1001', 0, null).accepted, false);
  for (let index = 1; index <= 5; index++) assert.equal(accept(state, broadcast, String(1001 + index), index).accepted, true);
  for (const id of ['1003', '1004', '1005', '1006']) assert.equal(state.claimDispatch(id).claimed, true);
  state.markUncertain('1004', new Error('lost outcome'));
  state.markSubmitted('1005');
  const acknowledged = state.getMessage('1006');
  assert.equal(recordNativeAcknowledgment(state, { provider: acknowledged.provider, messageId: acknowledged.id,
    nativeId: acknowledged.nativeId, generation: acknowledged.generation }).recorded, true);
  assert.throws(() => state.withdrawTownHallBroadcast(target, 'b1'), /requires the current broadcast source/);

  const result = state.withdrawTownHallBroadcast(source, 'b1');
  assert.equal(result.recorded, true);
  assert.deepEqual(result.recipients.map(child => child.status),
    ['withdrawn', 'withdrawn', 'possibly-delivered', 'possibly-delivered', 'in-session', 'in-session', 'withdrawn']);
  assert.deepEqual(result.recipients.map(child => child.messageId), ['1001', '1002', '1003', '1004', '1005', '1006', null]);
  assert.equal(state.checkTownHallDelivery(broadcast.journalKey), 'withdrawn');
  assert.equal(state.getMessage('1001'), null);
  assert.deepEqual(['1002', '1003', '1004', '1005', '1006'].map(id => state.getMessage(id).state),
    [MESSAGE_STATES.REJECTED, MESSAGE_STATES.DISPATCHING, MESSAGE_STATES.UNCERTAIN, MESSAGE_STATES.SUBMITTED, MESSAGE_STATES.SUBMITTED]);
  assert.equal(state.getReadiness().heldTownHallChildren, undefined);
  assert.equal(rows(state, 'town-hall-hold-ended').at(-1).ending, 'withdrawn');
  assert.equal(rows(state, 'town-hall-delivery-ended').at(-1).reason, 'withdrawn');
  assert.equal(state.claimDispatch('1002').claimed, false);
  assert.equal(accept(state, broadcast, '1007', 6).accepted, false);
  assert.equal(rows(state, 'intake-rejected').at(-1).townHallRefusal, 'withdrawn');
  const receipts = state.listReceipts();
  assert.deepEqual(state.withdrawTownHallBroadcast(source, 'b1'), { ...result, recorded: false });
  assert.deepEqual(state.listReceipts(), receipts);
});

for (const mixed of [true, false]) {
  test(`withdrawal records with ${mixed ? 'one unreadable row among two' : 'an unreadable sole recipient'}`, t => {
    const { state, source, target, dir } = fixture(t);
    const recipients = [target];
    if (mixed) {
      recipients.push(bindTarget({ state, dir }, {
        ...TARGET, channelId: '201', nativeId: '22222222-2222-4222-8222-222222222223'
      }, '301'));
    }
    const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target, { recipients }));
    publishRoom(state, broadcast.journalKey, '5000');
    for (const index of recipients.keys()) {
      assert.equal(accept(state, broadcast, String(1001 + index), index).accepted, true);
    }
    const unreadableId = mixed ? '1002' : '1001';
    state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run(unreadableId);

    const { recorded, recipients: answer } = state.withdrawTownHallBroadcast(source, 'b1');
    assert.equal(recorded, true);
    assert.deepEqual(answer.map(({ messageId, status }) => [messageId, status]), mixed
      ? [['1001', 'withdrawn'], [unreadableId, 'possibly-delivered']]
      : [[unreadableId, 'possibly-delivered']]);
    assert.equal(rows(state, `town-hall-withdrawal/v1:${broadcast.journalKey}`).length, 1);
    assert.deepEqual(rows(state, 'town-hall-delivery-ended'), mixed
      ? [{ journalKey: broadcast.journalKey, reason: 'withdrawn' }]
      : []);
    if (mixed) assert.equal(state.claimDispatch('1001').claimed, false);
    assert.equal(state.checkTownHallDelivery(broadcast.journalKey), 'withdrawn');
  });
}

test('a claim with an open transaction wins over a concurrent withdrawal', t => {
  const { state, source, target, dir } = fixture(t);
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target));
  publishRoom(state, broadcast.journalKey, '5000');
  assert.equal(accept(state, broadcast).accepted, true);
  const other = new SurfaceState(path.join(dir, 'surface.sqlite'), { machineIdReader: () => 'machine-a' });
  t.after(() => other.close());
  other.db.exec('PRAGMA busy_timeout=0');
  const receipt = state.receipt;
  let collided = false;
  t.mock.method(state, 'receipt', function (...args) {
    if (args[1] === 'dispatching') {
      assert.throws(() => other.withdrawTownHallBroadcast(source, 'b1'), /locked/);
      collided = true;
    }
    return receipt.apply(this, args);
  });
  assert.equal(state.claimDispatch('1001').claimed, true);
  assert.equal(collided, true);
  assert.equal(other.withdrawTownHallBroadcast(source, 'b1').recipients[0].status, 'possibly-delivered');
  assert.equal(state.getMessage('1001').state, MESSAGE_STATES.DISPATCHING);
  assert.deepEqual(rows(state, 'town-hall-delivery-ended'), []);
});

test('neither a stale source nor a rebound source can withdraw the frozen generation', t => {
  const { state, source, target } = fixture(t);
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target));
  state.rebind(state.getBinding(SOURCE.channelId), { intakeCutoff: '180' });
  const rebound = enrollChild(state, SOURCE, source.channelId, null);
  assert.notEqual(rebound.generation, source.generation);
  for (const caller of [source, rebound]) {
    assert.throws(() => state.withdrawTownHallBroadcast(caller, 'b1'), /requires the current broadcast source/);
  }
  assert.equal(state.checkTownHallDelivery(broadcast.journalKey), null);
  assert.deepEqual(rows(state, `town-hall-withdrawal/v1:${broadcast.journalKey}`), []);
});

for (const scoped of [false, true]) {
  test(`reads the ${scoped ? 'scoped' : 'pre-scope'} manifest, publication and retained child without a deadline`, t => {
    const { state, source, target } = fixture(t);
    const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target));
    const { journalKey, plan } = broadcast;
    const { broadcastId, townHall, text, recipients } = plan;
    const targets = recipients.map(recipient => recipient.target);
    const tuple = address => [address.guildId, address.channelId, address.provider, address.nativeId, address.generation];
    const fingerprint = scoped ? digest(['discord-surface/town-hall-plan/v2', broadcastId, 'machine',
      [townHall.guildId, townHall.channelId], tuple(source), text, townHallRecipientsDigest(targets)]) :
      digest(['discord-surface/town-hall-plan/v1', broadcastId, townHall, source, text, targets]);
    const legacy = { version: 1, broadcastId, ...(scoped ? { scope: 'machine' } : {}),
      townHall, source, text, recipients, fingerprint };
    state.db.prepare('UPDATE receipts SET detail=? WHERE kind=?')
      .run(JSON.stringify({ version: 1, journalKey, plan: legacy }), `town-hall-manifest/v1:${journalKey}`);
    state.db.prepare("UPDATE receipts SET detail=json_set(detail, '$.fingerprint', ?) WHERE kind=?")
      .run(fingerprint, `town-hall-recipient/v1:${journalKey}`);
    const stored = state.getTownHallBroadcast(journalKey);
    assert.equal(stored.plan.deadlineAt, null);
    assert.equal(stored.plan.fingerprint, fingerprint);
    assert.deepEqual(stored.plan.recipients, recipients);
    assert.deepEqual(state.listTownHallBroadcasts(), [stored]);
    const publication = state.getTownHallPublicationSet(journalKey);
    assert.equal(publication.parts.length, 1);
    assert.ok(publication.parts[0].content.includes(JSON.stringify(legacy)));
    assert.equal(accept(state, stored).accepted, false);
    const [hold] = state.getReadiness().heldTownHallChildren;
    assert.equal(hold.childId, recipients[0].packetId);
    publishRoom(state, journalKey, '5000');
    const [saved] = require('../dist/state/town-hall-journal/held-children').listTownHallHolds(state);
    assert.equal(state.acceptDiscordMessage(saved.record.event, { agentToken: TOKEN, townHallReplay: saved }).accepted, true);
    assert.equal(rows(state, 'town-hall-hold-ended').at(-1).ending, 'delivered');
    assert.equal(state.getMessage('1001').agentMessage.text, text);
  });
}

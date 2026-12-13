'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SurfaceState, BindingError, READINESS } = require('../src/state');
const { TOWN_HALL_CHILD_CONTRACT } = require('../src/town-hall-child');
const { planTownHallBroadcast, townHallPacketId } = require('../dist/peer/town-hall-plan');
const {
  TOWN_HALL_CHILD_INTAKE_REASON,
  TOWN_HALL_CHILD_REFUSALS
} = require('../dist/state/town-hall-journal/index.js');
const { enrollChild } = require('./agent-message-fixtures');
const { encodeAgentMessage } = require('../src/agent-message');

const ROOT = path.resolve(__dirname, '..');
const { TOKEN, SOURCE, TARGET, ROOM, TAG_DOMAIN, openStore, bindSource, bindTarget, broadcastInput, childFor,
  publishRoom, childEvent, journalRows, storedTag } = require('./helpers/town-hall-receiving');

function expectRefusal(run, message) {
  assert.throws(run, error => {
    assert.ok(error instanceof BindingError, `expected BindingError, got ${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.message, message);
    return true;
  });
}

// "Writes nothing and submits nothing": no message row, no agent packet, no journal change; only the rejection receipt.
function assertRefusedChild(state, event, refusal, journalBefore) {
  const receiptsBefore = state.listReceipts().length;
  const result = state.acceptDiscordMessage(event, { agentToken: TOKEN });
  assert.deepEqual(result, { accepted: false, reason: TOWN_HALL_CHILD_INTAKE_REASON });
  assert.equal(state.getMessage(event.id), null);
  assert.equal(state.listMessages().some(message => message.discordId === event.id), false);
  const added = state.listReceipts().slice(receiptsBefore);
  assert.deepEqual(added.map(row => row.kind), ['intake-rejected']);
  const detail = JSON.parse(added[0].detail);
  assert.equal(detail.reason, TOWN_HALL_CHILD_INTAKE_REASON);
  assert.equal(detail.townHallRefusal, refusal);
  assert.equal(state.listReceiptsOfKind('agent-message').length, 0);
  assert.deepEqual(journalRows(state).map(row => row.id), journalBefore.map(row => row.id));
}

test('sender refuses a recipient that only the other store binds', t => {
  const sender = openStore(t, 'sender');
  const other = openStore(t, 'other');
  const source = bindSource(sender);
  bindSource(other);
  const destination = bindTarget(other);
  const input = broadcastInput(source, destination);

  expectRefusal(() => sender.state.createTownHallBroadcast(input), 'town-hall recipient is not bound on this machine');
  assert.deepEqual(journalRows(sender.state), []);

  const created = other.state.createTownHallBroadcast(input);
  assert.equal(created.created, true);
  assert.equal(created.broadcast.plan.scope, 'machine');
});

test('sender refuses a source that only the other store binds', t => {
  const sender = openStore(t, 'sender');
  const other = openStore(t, 'other');
  const source = bindSource(other);
  const destination = bindTarget(sender);
  const input = broadcastInput(source, destination);

  expectRefusal(() => sender.state.createTownHallBroadcast(input), 'town-hall source is not bound on this machine');
  assert.deepEqual(journalRows(sender.state), []);
});

test('sender refuses a recipient binding that is not ready or no longer active', t => {
  const sender = openStore(t, 'sender');
  const source = bindSource(sender);
  const destination = bindTarget(sender);
  const binding = sender.state.getBinding(TARGET.channelId);
  sender.state.setBindingReadiness(TARGET.channelId, READINESS.RECOVERING, 'fixture recovering', binding);
  expectRefusal(() => sender.state.createTownHallBroadcast(broadcastInput(source, destination)),
    'town-hall recipient is not bound on this machine');

  const stale = { ...destination, generation: destination.generation + 1 };
  expectRefusal(() => sender.state.createTownHallBroadcast(broadcastInput(source, stale)),
    'town-hall recipient is not bound on this machine');
  assert.deepEqual(journalRows(sender.state), []);
});

test('missing scope plans machine, and a refused send never retries as global', t => {
  const sender = openStore(t, 'sender');
  const other = openStore(t, 'other');
  const source = bindSource(sender);
  bindSource(other);
  const destination = bindTarget(other);
  const input = broadcastInput(source, destination);

  assert.equal(planTownHallBroadcast(input).scope, 'machine');
  expectRefusal(() => sender.state.createTownHallBroadcast(input), 'town-hall recipient is not bound on this machine');
  expectRefusal(() => sender.state.createTownHallBroadcast({ ...input, scope: 'machine' }),
    'town-hall recipient is not bound on this machine');
  expectRefusal(() => sender.state.createTownHallBroadcast({ ...input, scope: 'global' }),
    'global town-hall delivery is not available');
  assert.throws(() => sender.state.createTownHallBroadcast({ ...input, scope: 'everywhere' }), /invalid town-hall broadcast/);
  assert.deepEqual(journalRows(sender.state), []);

  // A bound global request is refused too: global delivery has no custody on any machine yet.
  expectRefusal(() => other.state.createTownHallBroadcast({ ...input, scope: 'global' }),
    'global town-hall delivery is not available');
  assert.deepEqual(journalRows(other.state), []);
});

function productionFilesMatching(pattern) {
  const matches = [];
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) { visit(full); continue; }
      if (!/\.(ts|js|cjs|mjs)$/.test(entry.name) || entry.name.endsWith('.d.ts')) continue;
      if (pattern.test(fs.readFileSync(full, 'utf8'))) matches.push(path.relative(ROOT, full).split(path.sep).join('/'));
    }
  };
  visit(path.join(ROOT, 'src'));
  return matches.sort();
}

test('production code names the global scope only in its vocabulary and signing owners', () => {
  const owners = new Set(['src/peer/town-hall-plan.ts', 'src/town-hall-child.ts']);
  const offenders = productionFilesMatching(/TOWN_HALL_SCOPES\.GLOBAL|\bscope\s*:\s*['"`]global['"`]/)
    .filter(file => !owners.has(file));
  assert.deepEqual(offenders, []);
});

// A text inventory: an aliased or re-exported import of the decoder escapes it.
test('only message intake, which authorizes every child, calls the town-hall child decoder', () => {
  assert.deepEqual(productionFilesMatching(/\bdecodeTownHallChild\b/), ['src/state/message-intake.js', 'src/town-hall-child.ts']);
});

test('authorization, dispatch and the pre-post check share one town hall delivery policy', () => {
  const call = /(?<!function )\btownHallDeliveryRefusal\s*\(/;
  const authorization = 'src/state/town-hall-journal/authorization.ts';
  const childPosts = 'src/state/town-hall-journal/child-posts.ts';
  const delivery = 'src/state/town-hall-journal/delivery.ts';
  const progress = 'src/state/town-hall-journal/progress.ts';
  assert.deepEqual(productionFilesMatching(call), [authorization, childPosts, delivery, progress]);
  const occurrences = file => fs.readFileSync(path.join(ROOT, file), 'utf8').match(new RegExp(call.source, 'g')).length;
  assert.equal(occurrences(authorization), 1);
  assert.equal(occurrences(childPosts), 1);
  assert.equal(occurrences(delivery), 2);
  assert.equal(occurrences(progress), 1);
});

test('the surface consumer is the sole caller of the signing credential', () => {
  const file = 'src/discord/surface-consumer.js';
  const call = /\bagentCredential\s*\(/g;
  assert.deepEqual(productionFilesMatching(/\bagentCredential\s*\(/), [file]);
  assert.equal([...fs.readFileSync(path.join(ROOT, file), 'utf8').matchAll(call)].length, 1);
});

test('same-store child is accepted as a local agent request with town-hall custody', t => {
  const store = openStore(t, 'local');
  const source = bindSource(store);
  const destination = bindTarget(store);
  const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, destination));
  publishRoom(store.state, broadcast.journalKey, '5000');
  const child = childFor(broadcast.plan, broadcast.journalKey);
  const event = childEvent('1001', destination, child);

  const intake = store.state.acceptDiscordMessage(event, { agentToken: TOKEN });
  assert.equal(intake.accepted, true, JSON.stringify(intake));
  const stored = store.state.getMessage(event.id);
  assert.deepEqual(stored.agentMessage, {
    id: child.id, kind: 'request', source: child.source, target: child.target,
    replyTo: null, routingVersion: 2, text: broadcast.plan.text
  });
  const [receipt] = store.state.listReceiptsOfKind('agent-message');
  assert.deepEqual(JSON.parse(receipt.detail).townHallChild, {
    journalKey: broadcast.journalKey, broadcastId: 'b1', scope: 'machine',
    planFingerprint: broadcast.plan.fingerprint, roomMessageId: '5000'
  });
  assert.equal(store.state.acceptDiscordMessage({ ...event, id: '1002' }, { agentToken: TOKEN }).accepted, false);
  assert.equal(store.state.acceptDiscordMessage({ ...event, id: '1003' }, { agentToken: 'wrong' }).accepted, false);
  assert.equal(store.state.listReceiptsOfKind('agent-message').length, 1);
});

test('town hall sources and recipients must each use an enrolled thread', t => {
  const store = openStore(t, 'parent-routes');
  const source = bindSource(store);
  const target = bindTarget(store);
  expectRefusal(() => store.state.createTownHallBroadcast(broadcastInput(SOURCE, target)),
    'town-hall source must be an enrolled thread');
  expectRefusal(() => store.state.createTownHallBroadcast(broadcastInput(source, TARGET)),
    'town-hall recipient must be an enrolled thread');
  assert.deepEqual(journalRows(store.state), []);
});

test('intake accepts a result addressed back to the enrolled source of its town hall request', t => {
  const store = openStore(t, 'correlated-result');
  const { state } = store;
  const source = bindSource(store);
  const target = bindTarget(store);
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target));
  publishRoom(state, broadcast.journalKey, '5000');
  const child = childFor(broadcast.plan, broadcast.journalKey);
  const accepted = state.acceptDiscordMessage(childEvent('1001', target, child), { agentToken: TOKEN });
  assert.equal(accepted.accepted, true);
  assert.equal(state.claimDispatch('1001').claimed, true);
  state.markSubmitted('1001');
  const result = { id: 'status-result', kind: 'result', source: target, target: source, replyTo: child.id,
    routingVersion: 2, text: 'Ready to proceed.' };
  const received = state.acceptDiscordMessage({ id: '1002', guildId: source.guildId, channelId: source.channelId,
    authorId: '901', isBot: true, content: encodeAgentMessage(result, TOKEN), attachments: [] }, { agentToken: TOKEN });
  assert.equal(received.accepted, true, received.reason);
  assert.deepEqual(state.getMessage('1002').agentMessage, result);
});

test('receiver with no local journal writes nothing and submits nothing', t => {
  const sender = openStore(t, 'sender');
  const receiver = openStore(t, 'receiver');
  const source = bindSource(sender);
  const senderDestination = bindTarget(sender);
  bindSource(receiver);
  const destination = bindTarget(receiver);
  assert.deepEqual(destination, senderDestination);
  const { broadcast } = sender.state.createTownHallBroadcast(broadcastInput(source, senderDestination));
  assert.equal(storedTag(receiver.state), storedTag(sender.state));

  const event = childEvent('1001', destination, childFor(broadcast.plan, broadcast.journalKey));
  assertRefusedChild(receiver.state, event, TOWN_HALL_CHILD_REFUSALS.JOURNAL_MISSING, []);
});

test('receiver whose source is not bound locally writes nothing and submits nothing', t => {
  const sender = openStore(t, 'sender');
  const receiver = openStore(t, 'receiver');
  const source = bindSource(sender);
  bindTarget(sender);
  bindSource(receiver);
  const destination = bindTarget(receiver);
  const { broadcast } = receiver.state.createTownHallBroadcast(broadcastInput(source, destination));
  receiver.state.unbind(SOURCE.channelId);
  const journalBefore = journalRows(receiver.state);

  const event = childEvent('1001', destination, childFor(broadcast.plan, broadcast.journalKey));
  assertRefusedChild(receiver.state, event, TOWN_HALL_CHILD_REFUSALS.SOURCE_UNBOUND, journalBefore);
  assert.equal(sender.state.listReceiptsOfKind('agent-message').length, 0);
});

test('receiver refuses a signed child that disagrees with its journal or names global', t => {
  const store = openStore(t, 'local');
  const source = bindSource(store);
  const destination = bindTarget(store);
  const input = broadcastInput(source, destination);
  const { broadcast } = store.state.createTownHallBroadcast(input);
  const journalBefore = journalRows(store.state);

  const otherText = planTownHallBroadcast({ ...input, text: 'A different instruction.' });
  assertRefusedChild(store.state, childEvent('1001', destination, childFor(otherText, broadcast.journalKey)),
    TOWN_HALL_CHILD_REFUSALS.PLAN_MISMATCH, journalBefore);

  const global = planTownHallBroadcast({ ...input, scope: 'global' });
  assertRefusedChild(store.state, childEvent('1002', destination, childFor(global, broadcast.journalKey)),
    TOWN_HALL_CHILD_REFUSALS.SCOPE_UNSUPPORTED, journalBefore);
});

const mismatches = [
  ['TH2 changed fingerprint', target => ({ recipients: [target, { ...target, channelId: '104', nativeId: '33333333-3333-4333-8333-333333333333' }] })],
  ['TH3 a fingerprint for another instruction', () => ({ text: 'different text' })],
  ['TH4 changed room', () => ({ townHall: { ...ROOM, channelId: '901' } })]
];

for (const [label, mismatch] of mismatches) {
  test(`${label} never enters intake custody`, t => {
    const store = openStore(t, 'plan-fields');
    const source = bindSource(store);
    const target = bindTarget(store);
    const input = broadcastInput(source, target);
    const { broadcast } = store.state.createTownHallBroadcast(input);
    publishRoom(store.state, broadcast.journalKey, '5000');
    const override = mismatch(target);
    const plan = planTownHallBroadcast({ ...input, ...override });
    assertRefusedChild(store.state, childEvent('1001', target, childFor(plan, broadcast.journalKey)),
      TOWN_HALL_CHILD_REFUSALS.PLAN_MISMATCH, journalRows(store.state));
  });
}

test('TH5 arbitrary fingerprint fails despite a valid signature', t => {
  const store = openStore(t, 'arbitrary-fingerprint');
  const source = bindSource(store);
  const target = bindTarget(store);
  const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, target));
  publishRoom(store.state, broadcast.journalKey, '5000');
  const journal = journalRows(store.state);
  const payload = { ...childFor(broadcast.plan, broadcast.journalKey), planFingerprint: 'a'.repeat(64) };
  const event = childEvent('1004', target, childFor(broadcast.plan, broadcast.journalKey));
  const { prefix, domain } = TOWN_HALL_CHILD_CONTRACT.SCOPE_WIRES.machine;
  const key = crypto.createHmac('sha256', TOKEN).update(domain).digest();
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  event.content = `${prefix}${body}.${crypto.createHmac('sha256', key).update(body).digest('base64url')}`;
  assert.equal(store.state.acceptDiscordMessage(event, { agentToken: TOKEN }).reason, TOWN_HALL_CHILD_INTAKE_REASON);
  assert.equal(JSON.parse(store.state.listReceiptsOfKind('intake-rejected').at(-1).detail).townHallRefusal,
    TOWN_HALL_CHILD_REFUSALS.PLAN_MISMATCH);
  assert.equal(store.state.getMessage(event.id), null);
  assert.equal(store.state.listReceiptsOfKind('agent-message').length, 0);
  assert.deepEqual(journalRows(store.state), journal);
  assert.deepEqual(store.state.getReadiness().heldTownHallChildren ?? [], []);
});

for (const label of ['TH6 unnamed recipient', 'TH7 changed recipient generation']) {
  test(`${label} fails with a current target binding`, t => {
    const store = openStore(t, 'recipient-identity');
    const source = bindSource(store);
    const target = bindTarget(store);
    const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, target));
    publishRoom(store.state, broadcast.journalKey, '5000');
    const journal = journalRows(store.state);
    const child = childFor(broadcast.plan, broadcast.journalKey);
    let destination;
    if (label.startsWith('TH6')) {
      destination = enrollChild(store.state, TARGET, '104', null);
    } else {
      const binding = store.state.getBinding(TARGET.channelId);
      const replacement = store.state.rebind({ ...binding, nativeId: '44444444-4444-4444-8444-444444444444' }, { intakeCutoff: '1001' });
      destination = { ...target, nativeId: replacement.nativeId, generation: replacement.generation };
    }
    const retargeted = { ...child, target: destination, id: townHallPacketId(child.source, child.broadcastId, destination) };
    assertRefusedChild(store.state, childEvent('1002', destination, retargeted), TOWN_HALL_CHILD_REFUSALS.PLAN_MISMATCH, journal);
  });
}

test('receiver refuses a child before the room publication finishes or with another anchor', t => {
  const store = openStore(t, 'local');
  const source = bindSource(store);
  const destination = bindTarget(store);
  const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, destination));
  const child = childFor(broadcast.plan, broadcast.journalKey, { roomMessageId: '5001' });
  assertRefusedChild(store.state, childEvent('1001', destination, child),
    TOWN_HALL_CHILD_REFUSALS.PUBLICATION_INCOMPLETE, journalRows(store.state));

  const [part] = store.state.getTownHallPublicationSet(broadcast.journalKey).parts;
  const { publication } = store.state.reserveTownHallPublication(broadcast.journalKey, part.partId);
  store.state.markTownHallPublicationInFlight(broadcast.journalKey, publication.attemptId, part.partId);
  store.state.recordTownHallPublicationOutcome(broadcast.journalKey, publication.attemptId, 'unknown', undefined, part.partId);
  assertRefusedChild(store.state, childEvent('1002', destination, child),
    TOWN_HALL_CHILD_REFUSALS.PUBLICATION_INCOMPLETE, journalRows(store.state));

  const second = store.state.createTownHallBroadcast(broadcastInput(source, destination, { broadcastId: 'b2' })).broadcast;
  publishRoom(store.state, second.journalKey, '5001');
  const misanchored = childFor(second.plan, second.journalKey, { roomMessageId: '9999' });
  assertRefusedChild(store.state, childEvent('1003', destination, misanchored),
    TOWN_HALL_CHILD_REFUSALS.ANCHOR_MISMATCH, journalRows(store.state));

  const anchored = childFor(second.plan, second.journalKey, { roomMessageId: '5001' });
  assert.equal(store.state.acceptDiscordMessage(childEvent('1004', destination, anchored), { agentToken: TOKEN }).accepted, true);
});

test('machine tag refuses creation and intake when the stubbed id reader changes', t => {
  const store = openStore(t, 'tagged', 'machine-a');
  const source = bindSource(store);
  const destination = bindTarget(store);
  const { broadcast } = store.state.createTownHallBroadcast(broadcastInput(source, destination));
  publishRoom(store.state, broadcast.journalKey, '5000');
  const expectedTag = crypto.createHash('sha256').update(JSON.stringify([TAG_DOMAIN, 'machine-a'])).digest('hex');
  assert.equal(storedTag(store.state), expectedTag);
  const child = childFor(broadcast.plan, broadcast.journalKey);
  const journalBefore = journalRows(store.state);

  store.machineId = 'machine-b';
  assertRefusedChild(store.state, childEvent('1001', destination, child), TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH, journalBefore);
  expectRefusal(() => store.state.createTownHallBroadcast(broadcastInput(source, destination, { broadcastId: 'b2' })),
    'town-hall store belongs to another machine');

  store.machineId = null;
  assertRefusedChild(store.state, childEvent('1002', destination, child), TOWN_HALL_CHILD_REFUSALS.MACHINE_ID_UNREADABLE, journalBefore);
  expectRefusal(() => store.state.createTownHallBroadcast(broadcastInput(source, destination, { broadcastId: 'b3' })),
    'town-hall machine identity is unavailable');
  assert.equal(storedTag(store.state), expectedTag);

  store.machineId = 'machine-a';
  assert.equal(store.state.acceptDiscordMessage(childEvent('1003', destination, child), { agentToken: TOKEN }).accepted, false);
  assert.deepEqual(store.state.getReadiness().heldTownHallChildren.map(hold => hold.messageId), ['1002']);
});

test('a store opened without a readable machine id refuses town-hall intake', t => {
  const sender = openStore(t, 'sender');
  const receiver = openStore(t, 'receiver', null);
  const source = bindSource(sender);
  bindTarget(sender);
  bindSource(receiver);
  const destination = bindTarget(receiver);
  const { broadcast } = sender.state.createTownHallBroadcast(broadcastInput(source, destination));
  assert.equal(storedTag(receiver.state), null);
  receiver.machineId = 'machine-a';
  assertRefusedChild(receiver.state, childEvent('1001', destination, childFor(broadcast.plan, broadcast.journalKey)),
    TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH, []);
});

test('a store records its machine at open, and a copy on another machine refuses', t => {
  const store = openStore(t, 'original', 'machine-a');
  const expectedTag = crypto.createHash('sha256').update(JSON.stringify([TAG_DOMAIN, 'machine-a'])).digest('hex');
  assert.equal(storedTag(store.state), expectedTag);
  const source = bindSource(store);
  const destination = bindTarget(store);
  const input = broadcastInput(source, destination);
  const { broadcast } = store.state.createTownHallBroadcast(input);
  publishRoom(store.state, broadcast.journalKey, '5000');
  const child = childFor(broadcast.plan, broadcast.journalKey);
  store.state.close();

  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'town-hall-scope-copy-'));
  t.after(() => fs.rmSync(copyDir, { recursive: true, force: true }));
  const copyPath = path.join(copyDir, 'surface.sqlite');
  fs.copyFileSync(path.join(store.dir, 'surface.sqlite'), copyPath);
  const copy = new SurfaceState(copyPath, { machineIdReader: () => 'machine-b' });
  t.after(() => { try { copy.close(); } catch {} });
  assert.equal(storedTag(copy), expectedTag);
  expectRefusal(() => copy.createTownHallBroadcast({ ...input, broadcastId: 'b2' }), 'town-hall store belongs to another machine');
  const journalBefore = journalRows(copy);
  assertRefusedChild(copy, childEvent('1001', destination, child), TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH, journalBefore);

  store.state = new SurfaceState(path.join(store.dir, 'surface.sqlite'), { machineIdReader: () => 'machine-a' });
  assert.equal(store.state.acceptDiscordMessage(childEvent('1002', destination, child), { agentToken: TOKEN }).accepted, true);
});

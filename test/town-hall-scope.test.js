'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SurfaceState, BindingError, READINESS } = require('../src/state');
const { encodeTownHallChild } = require('../src/town-hall-child');
const { planTownHallBroadcast, townHallRecipientsDigest } = require('../dist/peer/town-hall-plan');
const {
  TOWN_HALL_CHILD_INTAKE_REASON,
  TOWN_HALL_CHILD_REFUSALS
} = require('../dist/state/town-hall-journal/index.js');
const { enrollChild } = require('./agent-message-fixtures');

const ROOT = path.resolve(__dirname, '..');
const TOKEN = 'town-hall-scope-disposable-credential';
const GUILD = '100';
const ROOM = Object.freeze({ guildId: GUILD, channelId: '900' });
const SOURCE = Object.freeze({
  guildId: GUILD, channelId: '101', provider: 'codex', nativeId: '11111111-1111-4111-8111-111111111111', generation: 1
});
const TARGET = Object.freeze({
  guildId: GUILD, channelId: '102', provider: 'claude', nativeId: '22222222-2222-4222-8222-222222222222', generation: 1
});
const TARGET_THREAD = '103';
const TAG_KEY = 'town-hall-machine-tag';
const TAG_DOMAIN = 'discord-surface/town-hall-machine/v1';

function openStore(t, label, machineId = 'machine-a') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `town-hall-scope-${label}-`));
  const store = { dir, machineId, state: null };
  store.state = new SurfaceState(path.join(dir, 'surface.sqlite'), { machineIdReader: () => store.machineId });
  store.state.setConfig({ operatorId: '900', guildId: GUILD, secretFile: path.join(dir, 'secret') });
  t.after(() => {
    try { store.state.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

// A fresh binding's intake watermark stays pending until live intake has seen the channel.
function bindReady(store, address, liveMessageId) {
  store.state.bind({ ...address, workspace: store.dir, endpoint: `/tmp/th-scope-${address.channelId}.sock` }, { intakeCutoff: '100' });
  const binding = store.state.getBinding(address.channelId);
  store.state.setBindingReadiness(address.channelId, READINESS.READY, 'fixture ready', binding);
  store.state.upsertIntakeWatermark({ id: liveMessageId, guildId: GUILD, channelId: address.channelId }, true);
  assert.equal(store.state.getIntakeWatermark(address.channelId).state, READINESS.READY);
  return { ...address, generation: binding.generation };
}

function bindSource(store) {
  return bindReady(store, SOURCE, '150');
}

function bindTarget(store) {
  bindReady(store, TARGET, '160');
  return enrollChild(store.state, TARGET, TARGET_THREAD, null);
}

function broadcastInput(source, recipient, overrides = {}) {
  return {
    broadcastId: 'b1',
    townHall: { ...ROOM },
    source: { ...source },
    recipients: [{ ...recipient }],
    text: 'Report your branch status.',
    ...overrides
  };
}

function childFor(plan, journalKey, overrides = {}) {
  const recipient = plan.recipients[0];
  return {
    id: recipient.packetId,
    kind: 'request',
    source: { ...plan.source },
    target: { ...recipient.target },
    replyTo: null,
    routingVersion: 2,
    text: plan.text,
    purpose: 'town-hall-child/v1',
    scope: plan.scope,
    broadcastId: plan.broadcastId,
    journalKey,
    planFingerprint: plan.fingerprint,
    recipientsDigest: townHallRecipientsDigest(plan.recipients.map(entry => entry.target)),
    room: { ...plan.townHall },
    roomMessageId: '5000',
    ...overrides
  };
}

// Records every room part as sent; the first part's message is the anchor children carry.
function publishRoom(state, journalKey, anchorMessageId) {
  const { parts } = state.getTownHallPublicationSet(journalKey);
  parts.forEach((part, index) => {
    const { publication } = state.reserveTownHallPublication(journalKey, part.partId);
    state.markTownHallPublicationInFlight(journalKey, publication.attemptId, part.partId);
    const messageId = index === 0 ? anchorMessageId : `${anchorMessageId}${index}`;
    state.recordTownHallPublicationOutcome(journalKey, publication.attemptId, 'sent', { messageId }, part.partId);
  });
  assert.equal(state.getTownHallPublicationSet(journalKey).anchorMessageId, anchorMessageId);
}

function childEvent(id, destination, child) {
  return {
    id,
    guildId: destination.guildId,
    channelId: destination.channelId,
    authorId: '901',
    isBot: true,
    attachments: [],
    content: encodeTownHallChild(child, TOKEN)
  };
}

function journalRows(state) {
  return state.listReceipts().filter(row => row.kind.startsWith('town-hall-'));
}

function storedTag(state) {
  return state.db.prepare('SELECT value FROM meta WHERE key=?').all(TAG_KEY)[0]?.value ?? null;
}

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
    replyTo: null, routingVersion: 2, text: child.text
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
  assertRefusedChild(store.state, childEvent('1002', destination, child), TOWN_HALL_CHILD_REFUSALS.MACHINE_MISMATCH, journalBefore);
  expectRefusal(() => store.state.createTownHallBroadcast(broadcastInput(source, destination, { broadcastId: 'b3' })),
    'town-hall machine identity is unavailable');
  assert.equal(storedTag(store.state), expectedTag);

  store.machineId = 'machine-a';
  assert.equal(store.state.acceptDiscordMessage(childEvent('1003', destination, child), { agentToken: TOKEN }).accepted, true);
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

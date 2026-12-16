'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { unbind } = require('../src/cli');
const { createConductorHandoff } = require('../src/cli/conductor-handoff');
const { SurfaceState } = require('../src/state');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const options = { timeout: 3000 };

async function intake(f, id, damage = true) {
  const event = f.message(id);
  assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
  if (damage) {
    f.state.db.prepare("UPDATE messages SET attachments='{' WHERE discord_id=?").run(id);
    assert.equal((await f.gateway.consumer.intakeMessage(event)).reason, 'stored-message-unreadable');
  }
}

function bindingTrace(f, messageId) {
  assert.deepEqual(f.state.statusHistory().setAsideMessageBindings, [
    { messageId, channelId: f.parent.id, provider: 'codex', nativeId: NATIVE, generation: 1 }
  ]);
}

function ordinaryHandoff(f, intakeCutoff) {
  const proof = { file: path.join(f.dir, 'successor.jsonl'), sessionId: SUCCESSOR, threadId: SUCCESSOR,
    workspace: f.dir, sessionRoot: f.dir };
  return f.state.handoffOrdinary({ channelId: f.parent.id, provider: 'codex', fromNativeId: NATIVE,
    fromGeneration: 1, nativeId: SUCCESSOR, workspace: f.dir, sessionRoot: f.dir, handoffId: 'ordinary-handoff',
    intakeCutoff, identity: { sessionId: SUCCESSOR, threadId: SUCCESSOR }, nativeProof: proof });
}

async function assertEndedAfterRepair(f, id, originalReason, repair = "attachments='[]'") {
  f.state.db.prepare(`UPDATE messages SET ${repair} WHERE discord_id=?`).run(id);
  const message = f.state.getMessage(id);
  const receipts = f.state.db.prepare("SELECT detail FROM receipts WHERE discord_id=? AND kind='accepted-not-executed'").all(id);
  assert.deepEqual({
    state: message.state,
    generation: message.generation,
    dispositions: receipts.map(({ detail }) => {
      const { nativeId, generation, evidenceScope } = JSON.parse(detail);
      return { nativeId, generation, hasReason: Boolean(evidenceScope) };
    })
  }, {
    state: 'rejected',
    generation: 1,
    dispositions: [{ nativeId: NATIVE, generation: 1, hasReason: true }]
  });

  const binding = f.state.getBinding(f.parent.id);
  if (f.state.isOrdinaryBinding(binding)) {
    f.state.recordOrdinaryPreflight(binding, { file: path.join(f.dir, 'proof.jsonl'),
      sessionId: binding.nativeId, threadId: binding.nativeId, workspace: f.dir });
  }
  f.state.setBindingReadiness(f.parent.id, 'ready');
  f.gateway.ready = true;
  const offer = await f.gateway.consumer.intakeMessage(f.message(id, f.parent));
  assert.equal(offer.accepted, false);
  for (let run = 0; run < 2; run++) {
    await f.gateway.reconcilePending(undefined, { messageIds: [id], readyOnly: true });
  }
  await f.gateway.consumer.waitForNativeWork();
  await f.gateway.consumer.waitForReceipts();
  assert.deepEqual(f.dispatched, []);
  assert.equal(f.state.unbind(f.parent.id), true);
  for (const all of [false, true]) {
    const report = f.state.statusHistory({ all });
    assert.equal(report.setAsideMessages.count, 1);
    const [{ messageId, reason, resolution }] = report.setAsideMessages.messages;
    assert.deepEqual({ messageId, reason, resolution }, { messageId: id, reason: originalReason, resolution: 'not_executed' });
  }
  bindingTrace(f, id);
}

test('unbind reports the set-aside count and leaves the thread message with its original binding', options, async t => {
  const f = fixture(t);
  f.ready('2000');
  await intake(f, '2001');
  const reports = [];
  const result = await unbind({ 'channel-id': f.parent.id, 'state-dir': f.dir }, {
    print: report => reports.push(report), requestGatewayRecovery() {}
  }).catch(error => error.message);
  assert.deepEqual(result, { unbound: true, setAsideMessageCount: 1 });
  assert.deepEqual(reports, [result]);
  assert.equal(f.state.getBinding(f.parent.id).active, false);
  assert.equal(f.state.statusHistory({ all: true }).setAsideMessages.count, 1);
  bindingTrace(f, '2001');
});

test('unbind ends the message before an ordinary successor adopts the channel', options, async t => {
  const f = fixture(t, {}, {}, { ordinary: true });
  await intake({ ...f, message: id => f.message(id, f.parent) }, '1001');
  const [{ reason }] = f.state.statusHistory().setAsideMessages.messages;
  assert.ok(reason);
  assert.equal(f.state.unbind(f.parent.id), true);
  assert.equal(f.state.db.prepare("SELECT state FROM messages WHERE discord_id='1001'").get().state, 'rejected');
  assert.equal(ordinaryHandoff(f, '1000').generation, 2);
  await assertEndedAfterRepair(f, '1001', reason);
});

function localConductorHandoff(f, carryAcceptedHuman, times = 1) {
  const args = { provider: 'codex', 'conductor-id': 'conductor', 'repo-key': 'org/repo', 'channel-id': f.parent.id,
    'from-native-id': NATIVE, 'from-generation': '1', 'native-id': SUCCESSOR, workspace: f.dir,
    'handoff-id': 'test-handoff', 'intake-cutoff': '1003' };
  const reports = [];
  const handoff = createConductorHandoff({ required: (input, key) => input[key],
    openState: () => ({ state: new SurfaceState(path.join(f.dir, 'surface.sqlite')) }),
    print: report => reports.push(report), requestGatewayRecovery() {} });
  const held = process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD;
  const carry = process.env.DISCORD_SURFACE_HANDOFF_CARRY_ACCEPTED_HUMAN;
  try {
    process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = '1';
    process.env.DISCORD_SURFACE_HANDOFF_CARRY_ACCEPTED_HUMAN = carryAcceptedHuman ? '1' : '0';
    for (let i = 0; i < times; i++) handoff.localHandoff(args);
  } finally {
    if (held === undefined) delete process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD;
    else process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = held;
    if (carry === undefined) delete process.env.DISCORD_SURFACE_HANDOFF_CARRY_ACCEPTED_HUMAN;
    else process.env.DISCORD_SURFACE_HANDOFF_CARRY_ACCEPTED_HUMAN = carry;
  }
  return reports;
}

for (const carryAcceptedHuman of [false, true]) {
  test(`conductor handoff preserves the predecessor trace with carry ${carryAcceptedHuman}`, options, async t => {
    const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'org/repo' });
    f.gateway.ready = true;
    f.state.setBindingReadiness(f.parent.id, 'ready');
    await intake({ ...f, message: id => f.message(id, f.parent) }, '1001');
    const [{ reason }] = f.state.statusHistory().setAsideMessages.messages;
    assert.ok(reason);
    const reports = localConductorHandoff(f, carryAcceptedHuman, 2);
    assert.deepEqual(reports.map(report => [report.handedOff, report.setAsideMessageCount]), [[true, 1], [true, undefined]]);
    assert.equal(f.state.getBinding(f.parent.id).nativeId, SUCCESSOR);
    bindingTrace(f, '1001');
    await assertEndedAfterRepair(f, '1001', reason);
  });
}

test('carry reports zero ended messages when the only set-aside message was repaired and transferred', options, async t => {
  const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'org/repo' });
  await intake({ ...f, message: id => f.message(id, f.parent) }, '1001');
  f.state.db.prepare("UPDATE messages SET attachments='[]' WHERE discord_id='1001'").run();
  const [report] = localConductorHandoff(f, true);
  assert.equal(report.handedOff, true);
  const { state, nativeId, generation } = f.state.getMessage('1001');
  assert.deepEqual({ state, nativeId, generation }, { state: 'accepted', nativeId: SUCCESSOR, generation: 2 });
  assert.equal(f.state.statusHistory().setAsideMessages.count, 0);
  assert.equal(report.setAsideMessageCount ?? 0, 0);
});

test('successor unbind omits the count when only the predecessor ended a message', options, async t => {
  const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'org/repo' });
  await intake({ ...f, message: id => f.message(id, f.parent) }, '1001');
  localConductorHandoff(f, false);
  f.state.db.prepare("UPDATE messages SET attachments='[]' WHERE discord_id='1001'").run();
  assert.equal(f.state.statusHistory().setAsideMessages.messages[0].resolution, 'not_executed');
  const report = await unbind({ 'channel-id': f.parent.id, 'state-dir': f.dir, db: path.join(f.dir, 'surface.sqlite') }, {
    print() {}, requestGatewayRecovery() {}
  });
  assert.equal(f.state.getBinding(f.parent.id).active, false);
  assert.deepEqual(report, { unbound: true });
});

test('a repaired accepted row holds the binding even before its marker is cleared', options, async t => {
  const f = fixture(t);
  f.ready('2000');
  await intake(f, '2001');
  f.state.db.prepare("UPDATE messages SET attachments='[]' WHERE discord_id='2001'").run();
  assert.throws(() => f.state.unbind(f.parent.id), /work is unresolved/);
  assert.equal(f.state.getBinding(f.parent.id).active, true);
});

test('ordinary handoff leaves a set-aside row with its predecessor', options, async t => {
  const f = fixture(t, {}, {}, { ordinary: true });
  await intake({ ...f, message: id => f.message(id, f.parent) }, '1001');
  const [{ reason }] = f.state.statusHistory().setAsideMessages.messages;
  assert.ok(reason);
  const transferred = ordinaryHandoff(f, '1000');
  assert.equal(transferred.nativeId, SUCCESSOR);
  await assertEndedAfterRepair(f, '1001', reason);
});

const releaseRoutes = {
  unbind(f) {
    assert.equal(f.state.unbind(f.parent.id), true);
    assert.equal(f.state.db.prepare('SELECT state FROM messages WHERE discord_id=?').get('1001').state, 'rejected');
    return ordinaryHandoff(f, '1000');
  },
  ordinary: f => ordinaryHandoff(f, '1000'),
  conductor: f => releaseConductor(f, false),
  carry: f => releaseConductor(f, true)
};

function releaseConductor(f, carryAcceptedHuman, successor = {}) {
  return f.state.handoffConductor({ channelId: f.parent.id, provider: 'codex',
    conductorId: 'conductor', repoKey: 'org/repo', fromNativeId: NATIVE, fromGeneration: 1,
    nativeId: SUCCESSOR, workspace: f.dir, handoffId: 'damaged-custody', intakeCutoff: '1000', carryAcceptedHuman, ...successor });
}

const custodyDamage = [
  ['native ID', 'native_id=CAST(native_id AS BLOB)', 'native_id=CAST(native_id AS TEXT)', /native_id has the wrong type/],
  ['generation', 'generation=9007199254740993', 'generation=1', /integer outside the safe range/]
];

for (const [route, release] of Object.entries(releaseRoutes)) {
  for (const [field, damage, repair, error] of custodyDamage) {
    test(`${route} ends a set-aside message with an unreadable ${field}`, options, async t => {
      const ordinary = route === 'unbind' || route === 'ordinary';
      const f = fixture(t, {}, ordinary ? {} : { conductorId: 'conductor', repoKey: 'org/repo' }, { ordinary });
      const event = f.message('1001', f.parent);
      assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
      f.state.db.prepare(`UPDATE messages SET ${damage} WHERE discord_id=?`).run(event.id);
      assert.equal((await f.gateway.consumer.intakeMessage(event)).reason, 'stored-message-unreadable');
      const [{ reason }] = f.state.statusHistory().setAsideMessages.messages;
      assert.match(reason, error);
      assert.equal(release(f).generation, 2);
      await assertEndedAfterRepair(f, event.id, reason, repair);
    });
  }
}

test('the successor can carry before a predecessor’s ended message is repaired', options, async t => {
  const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'org/repo' });
  const event = f.message('1001', f.parent);
  assert.equal((await f.gateway.consumer.intakeMessage(event)).accepted, true);
  f.state.db.prepare('UPDATE messages SET generation=9007199254740993 WHERE discord_id=?').run(event.id);
  assert.equal((await f.gateway.consumer.intakeMessage(event)).reason, 'stored-message-unreadable');
  assert.equal(releaseConductor(f, true).setAsideMessageCount, 1);
  const successor = releaseConductor(f, true, { fromNativeId: SUCCESSOR, fromGeneration: 2,
    nativeId: 'e3d01c2d-0631-4384-91a7-74967bd2b2ad', handoffId: 'successor-carry' });
  assert.equal(successor.generation, 3);
  assert.equal(successor.setAsideMessageCount, undefined);
  assert.equal(f.state.statusHistory().setAsideMessages.messages[0].resolution, 'not_executed');
});

test('a failed end record rolls back binding release and leaves the message repairable', options, async t => {
  const f = fixture(t);
  f.ready('2000');
  await intake(f, '2001');
  f.state.db.exec(`CREATE TRIGGER refuse_disposition BEFORE INSERT ON receipts
    WHEN NEW.kind='accepted-not-executed' BEGIN SELECT RAISE(ABORT, 'fixture refuses disposition'); END`);
  assert.throws(() => f.state.unbind(f.parent.id), /fixture refuses disposition/);
  assert.equal(f.state.getBinding(f.parent.id).active, true);
  assert.equal(f.state.statusHistory().setAsideMessages.messages[0].resolution, undefined);
  f.state.db.prepare("UPDATE messages SET attachments='[]' WHERE discord_id='2001'").run();
  assert.equal(f.state.getMessage('2001').state, 'accepted');
  assert.throws(() => f.state.unbind(f.parent.id), /work is unresolved/);
});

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

for (const carryAcceptedHuman of [false, true]) {
  test(`conductor handoff preserves the predecessor trace with carry ${carryAcceptedHuman}`, options, async t => {
    const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'org/repo' });
    f.gateway.ready = true;
    f.state.setBindingReadiness(f.parent.id, 'ready');
    await intake({ ...f, message: id => f.message(id, f.parent) }, '1001');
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
      handoff.localHandoff(args);
      handoff.localHandoff(args);
    } finally {
      if (held === undefined) delete process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD;
      else process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = held;
      if (carry === undefined) delete process.env.DISCORD_SURFACE_HANDOFF_CARRY_ACCEPTED_HUMAN;
      else process.env.DISCORD_SURFACE_HANDOFF_CARRY_ACCEPTED_HUMAN = carry;
    }
    assert.deepEqual(reports.map(report => [report.handedOff, report.setAsideMessageCount]), [[true, 1], [true, 1]]);
    assert.equal(f.state.getBinding(f.parent.id).nativeId, SUCCESSOR);
    bindingTrace(f, '1001');
  });
}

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
  f.ready('2000');
  await intake(f, '2001');
  const proof = { file: path.join(f.dir, 'successor.jsonl'), sessionId: SUCCESSOR, threadId: SUCCESSOR,
    workspace: f.dir, sessionRoot: f.dir };
  const transferred = f.state.handoffOrdinary({ channelId: f.parent.id, provider: 'codex', fromNativeId: NATIVE,
    fromGeneration: 1, nativeId: SUCCESSOR, workspace: f.dir, sessionRoot: f.dir, handoffId: 'ordinary-handoff',
    intakeCutoff: '2002', identity: { sessionId: SUCCESSOR, threadId: SUCCESSOR }, nativeProof: proof });
  assert.equal(transferred.nativeId, SUCCESSOR);
  bindingTrace(f, '2001');
});

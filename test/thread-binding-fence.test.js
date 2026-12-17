'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const discord = require('../src/discord');
const { SurfaceState } = require('../src/state');
const { staticConductorMarker } = require('../src/topic');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const TIME = Date.parse('2026-01-01T00:00:00Z');
const idAt = offset => discordIdAt(TIME + offset);
const OPTIONS = { timeout: 8000 };
const ADDRESS = { conductorId: 'conductor', repoKey: 'repo-key', categoryId: 'category' };

function freshFactory(specifier) {
  const filename = require.resolve(specifier);
  const cached = require.cache[filename];
  delete require.cache[filename];
  try {
    return require(filename);
  } finally {
    if (cached) require.cache[filename] = cached;
    else delete require.cache[filename];
  }
}

function setup(t, skew, { refuse = false, onPost = () => {} } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: TIME });
  const f = fixture(t, {}, ADDRESS);
  const child = Object.assign(f.makeChannel(idAt(10), ChannelType.PublicThread), { ownerId: 'operator' });
  f.channels.set(child.id, child);
  f.state.ensureAutoEnrollmentMarker(f.parent.id, idAt(1));
  f.gateway.ready = true;
  const calls = [];
  const fence = idAt(30);
  Object.assign(f.parent, {
    topic: staticConductorMarker({ provider: 'codex', ...ADDRESS }),
    parentId: ADDRESS.categoryId,
    async send() {
      calls.push('post');
      if (refuse) throw new Error('missing send permission');
      onPost(f);
      return { id: fence, async delete() { calls.push('delete'); } };
    }
  });
  class Client {
    channels = f.client.channels;
    guilds = { fetch: async () => ({ channels: f.client.channels }) };
    async login() { calls.push('login'); }
    async destroy() { calls.push('destroy'); }
  }
  t.mock.method(discord, 'requireInstalled', () => ({ Client, GatewayIntentBits: { Guilds: 1 } }));
  t.mock.method(discord, 'readSecret', () => 'fixture-token');
  const db = path.join(f.dir, 'surface.sqlite');
  const deps = {
    required: (args, key) => args[key],
    openState: () => ({ paths: { stateDir: f.dir, db }, state: new SurfaceState(db) }),
    print: () => {},
    requestGatewayRecovery: () => {},
    categoryFor: () => ADDRESS.categoryId,
    pathsFor: () => ({ stateDir: f.dir, db }),
    cliPath: path.join(f.dir, 'fixture-cli.js')
  };
  let commands;
  t.mock.method(childProcess, 'spawnSync', (executable, args) => {
    assert.equal(executable, process.env.DISCORD_SURFACE_PYTHON || 'python3');
    const forwarded = Object.fromEntries(args.slice(1).reduce((pairs, key, index, list) =>
      index % 2 ? pairs : [...pairs, [key.slice(2), list[index + 1]]], []));
    const previous = process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD;
    process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = '1';
    try {
      commands.localHandoff({ ...forwarded, 'handoff-id': 'fixture-lock-handoff' });
    } finally {
      if (previous === undefined) delete process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD;
      else process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = previous;
    }
    return { status: 0 };
  });
  commands = freshFactory('../src/cli/conductor-handoff').createConductorHandoff(deps);
  const binding = freshFactory('../src/cli/binding-commands').createBindingCommands(deps);
  const args = {
    'channel-id': f.parent.id, 'guild-id': 'guild', provider: 'codex', 'native-id': SUCCESSOR,
    workspace: f.dir, 'category-id': ADDRESS.categoryId, 'conductor-id': ADDRESS.conductorId, 'repo-key': ADDRESS.repoKey,
    'from-native-id': NATIVE, 'from-generation': '1', 'handoff-id': 'fixture-handoff'
  };
  t.mock.timers.setTime(TIME + 35 + skew);
  return { ...f, child, fence, calls, args, binding, commands };
}

const transitions = {
  rebind: f => f.binding.bind(f.args, true),
  'unbind then rebind': async f => {
    await f.binding.unbind(f.args);
    await f.binding.bind(f.args, true);
  },
  handoff: f => f.commands.handoffInternal(f.args),
  'handoff from lock': f => f.commands.handoffInternal({
    provider: 'codex', 'conductor-id': ADDRESS.conductorId, 'repo-key': ADDRESS.repoKey,
    'native-id': SUCCESSOR, workspace: f.dir, 'from-lock': true, repo: 'fixture-repo',
    'session-file': path.join(f.dir, 'fixture-session'), 'worker-file': path.join(f.dir, 'fixture-worker')
  })
};

for (const [route, transition] of Object.entries(transitions)) {
  for (const skew of [-2000, 2000]) {
    test(`${route} with no enrolled threads uses the Discord fence under clock skew ${skew}`, OPTIONS, async t => {
      const f = setup(t, skew);
      const [old, atFence, afterFence, live] = [29, 30, 34, 36].map(offset => f.message(idAt(offset), f.child));
      f.histories.set(f.child.id, [old, atFence, afterFence, live]);
      await transition(f);
      assert.deepEqual(f.calls, ['login', 'post', 'delete', 'destroy']);
      const successor = f.state.getBinding(f.parent.id);
      assert.equal(successor.generation, 2);
      assert.equal(f.state.getThreadBindingTransition(successor)?.intakeCutoff, f.fence);
      f.gateway.boundMessage(live);
      await Promise.all([...f.gateway.inFlight]);
      await f.gateway.consumer.waitForNativeWork();
      await f.gateway.consumer.waitForReceipts();
      assert.deepEqual([old, atFence, afterFence, live].map(message => f.state.getMessage(message.id)?.nativeId),
        [undefined, undefined, SUCCESSOR, SUCCESSOR]);
      assert.deepEqual(f.dispatched.map(message => message.id).sort(), [afterFence.id, live.id]);
    });
  }
}

for (const route of ['rebind', 'handoff', 'handoff from lock']) {
  test(`${route} leaves the binding and receipts intact if Discord refuses the fence`, OPTIONS, async t => {
    const f = setup(t, 0, { refuse: true });
    const binding = f.state.getBinding(f.parent.id);
    const receipts = () => f.state.db.prepare('SELECT * FROM receipts ORDER BY id').all();
    const before = receipts();
    await assert.rejects(() => transitions[route](f), /missing send permission.*Run discord-surface (rebind|handoff)/);
    assert.deepEqual(f.state.getBinding(f.parent.id), binding);
    assert.deepEqual(receipts(), before);
    assert.deepEqual(f.calls, ['login', 'post', 'destroy']);
  });
}

test('an enrollment committed while the fence is posted is checked before rebind', OPTIONS, async t => {
  const f = setup(t, 0, { onPost({ state, parent }) {
    state.enrollThread({ threadId: idAt(10), parentChannelId: parent.id, guildId: 'guild', adoptionCutoff: idAt(10) },
      state.getBinding(parent.id));
  } });
  const thread = f.message(idAt(29), f.child);
  f.histories.set(f.child.id, [thread]);
  await assert.rejects(() => transitions.rebind(f), /intake to be durably drained/);
  assert.equal(f.state.getBinding(f.parent.id).generation, 1);
  assert.equal(f.state.getBinding(f.parent.id).nativeId, NATIVE);
  assert.deepEqual(f.calls, ['login', 'post', 'delete', 'destroy']);
});

test('rebind refuses to use a posted fence against a changed source generation', OPTIONS, async t => {
  const f = setup(t, 0, { onPost({ state, parent }) {
    const current = state.getBinding(parent.id);
    state.rebind(current, { intakeCutoff: idAt(31) });
  } });
  await assert.rejects(() => transitions.rebind(f), /rebind source changed.*run discord-surface rebind again/);
  assert.equal(f.state.getBinding(f.parent.id).generation, 2);
  assert.equal(f.state.getBinding(f.parent.id).nativeId, NATIVE);
  assert.deepEqual(f.calls, ['login', 'post', 'delete', 'destroy']);
});

for (const route of ['rebind', 'handoff', 'handoff from lock']) {
  test(`${route} records covered progress when the successor is already owned`, OPTIONS, async t => {
    const f = setup(t, 0);
    const original = f.state.getBinding(f.parent.id);
    f.state.enrollThread({ threadId: f.child.id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: f.child.id }, original);
    f.histories.set(f.child.id, []);
    f.state.markIntakeBoundary(f.parent.id, 'ready', 'fixture ready', null, null, original);
    const before = f.state.getIntakeWatermark(f.parent.id).recovered_through_id;
    const covered = [idAt(25), idAt(26)];
    f.histories.set(f.parent.id, [...covered, f.fence].map(id => f.message(id, f.parent)));
    f.state.bind({
      channelId: '9000', guildId: original.guildId, provider: original.provider, nativeId: SUCCESSOR, workspace: f.dir
    }, { intakeCutoff: '0' });
    for (const id of covered) {
      assert.equal(f.state.acceptDiscordMessage({
        id, guildId: 'guild', channelId: f.parent.id, authorId: 'operator', content: 'covered predecessor message'
      }, { ready: true }).accepted, true);
      assert.ok(f.state.claimDispatch(id));
      f.state.markSubmitted(id);
      f.state.recordNativeReply({ provider: 'codex', messageId: id, nativeId: NATIVE, generation: 1, text: 'answer' });
      f.state.beginReply(id);
      f.state.markReplySent(id, `reply-${id}`);
    }
    assert.notEqual(before, covered.at(-1));
    await assert.rejects(() => transitions[route](f), /native session is already owned/);
    assert.equal(f.state.getBinding(f.parent.id).generation, 1);
    const cursor = f.state.getIntakeWatermark(f.parent.id).recovered_through_id;
    assert.equal(cursor, covered.at(-1));
    const crossed = f.histories.get(f.parent.id).filter(({ id }) => BigInt(id) > BigInt(before || '0') && BigInt(id) <= BigInt(cursor));
    assert.deepEqual(crossed.map(({ id }) => f.state.getMessage(id)?.id), covered);
    assert.deepEqual(crossed.map(({ id }) => f.state.getMessage(id)?.nativeId), [NATIVE, NATIVE]);
    assert.deepEqual(f.calls, ['login', 'post', 'delete', 'destroy']);
  });
}

test('rebind cannot checkpoint past an uncovered predecessor message', OPTIONS, async t => {
  const f = setup(t, 0);
  const original = f.state.getBinding(f.parent.id);
  f.state.enrollThread({ threadId: f.child.id, parentChannelId: f.parent.id, guildId: 'guild', adoptionCutoff: f.child.id }, original);
  const missing = idAt(25);
  f.histories.set(f.parent.id, [f.message(missing, f.parent), f.message(f.fence, f.parent)]);
  const before = f.state.getIntakeWatermark(f.parent.id).recovered_through_id;
  await assert.rejects(() => transitions.rebind(f), /intake to be durably drained/);
  assert.equal(f.state.getIntakeWatermark(f.parent.id).recovered_through_id, before);
  assert.equal(f.state.getMessage(missing), null);
  assert.equal(f.state.getBinding(f.parent.id).generation, 1);
});

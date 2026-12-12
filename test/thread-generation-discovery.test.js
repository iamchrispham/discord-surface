'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');
const realDiscord = require('discord.js');
const { ChannelType } = realDiscord;
const { discordIdAt } = require('../src/discord/thread-enrollment');
const { createBindingCommands } = require('../src/cli/binding-commands');
const { createOrdinaryHandoff } = require('../src/cli/ordinary-handoff');
const { createBindingWakeController, openState, ordinaryBind, ordinaryClaudeBind, GATEWAY_CAPABILITIES, pathsFor } = require('../src/cli');
const { staticConductorMarker } = require('../src/topic');
const conductorPath = require.resolve('../src/cli/conductor-handoff');
const childProcess = require('node:child_process');
const EPOCH = Date.parse('2026-01-01T00:00:00Z');
const idAt = n => discordIdAt(EPOCH + n);
const opts = { timeout: 8000 };
async function settle(gateway) {
  await Promise.all([...gateway.inFlight]);
  await gateway.consumer.waitForNativeWork();
  await gateway.consumer.waitForReceipts();
}

for (const route of ['rebind', 'rebind after unbind', 'direct conductor', 'from-lock', 'ordinary handoff', 'ordinary Codex', 'ordinary Claude', 'held and listed']) {
  test(route + ' retains the fence-to-commit message without a new event', opts, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: EPOCH });
    const f = fixture(t, { ordinaryNativePreflight: async binding => ({
      file: path.join(binding.workspace, 'fake.jsonl'), sessionId: binding.nativeId, threadId: binding.nativeId,
      workspace: binding.workspace, sessionRoot: binding.sessionRoot, endpoint: binding.endpoint,
      harness: binding.provider === 'claude' ? 'claude-code' : undefined
    }) }, {nativeId: '01111111-1111-4111-8111-111111111111'});
    const provider = route === 'ordinary Claude' ? 'claude' : 'codex';
    const ordinary = route.startsWith('ordinary');
    const conductor = route === 'direct conductor' || route === 'from-lock';
    if (provider === 'claude') f.gateway.providers.claude = {
      async dispatch(message) { f.dispatched.push(message); return {status:'submitted'}; }
    };
    const inactive = ['ordinary Codex', 'ordinary Claude', 'rebind after unbind'].includes(route);
    const nativeId = inactive && ordinary ? NATIVE : SUCCESSOR;
    const id = '123456789012345678';
    const db = path.join(f.dir, 'surface.sqlite');
    const endpoint = path.join(f.dir, 'test.sock');
    const transcript = path.join(f.dir, 'fake.jsonl');
    const parent = Object.assign(f.makeChannel(id, ChannelType.GuildText), {
      parentId: 'category', name: 'dev', isTextBased: () => true,
      topic: staticConductorMarker({ provider, conductorId: 'conductor', repoKey: 'repo' })
    });
    const child = Object.assign(f.makeChannel(idAt(10), ChannelType.PublicThread), { parentId: id, ownerId: 'operator' });
    f.channels.set(id, parent);
    f.channels.set(child.id, child);
    f.histories.set(id, []);
    f.histories.set(child.id, []);
    const args = {
      'state-dir': f.dir, db, 'channel-id': id, 'guild-id': 'guild',
      provider, 'native-id': nativeId, workspace: f.dir,
      'from-native-id': NATIVE, 'from-generation': '1', 'handoff-id': 'fixture-fence'
    };
    const input = { channelId: id, guildId: 'guild', provider, workspace: f.dir, nativeId: NATIVE };
    if (!ordinary) {
      args['conductor-id'] = 'conductor';
      args['repo-key'] = 'repo';
      Object.assign(input, { conductorId: 'conductor', repoKey: 'repo', categoryId: 'category' });
    }
    const identity = { sessionId: NATIVE, threadId: NATIVE };
    if (provider === 'claude') f.state.bindOrdinaryClaude({ ...input, endpoint }, { ...identity, harness: 'claude-code' }, '0');
    else if (ordinary) f.state.bindOrdinary(input, identity, '0');
    else f.state.bind(input, { intakeCutoff: '0' });
    if (route === 'ordinary handoff') {
      args['session-root'] = f.dir;
      f.state.recordOrdinaryPreflight(f.state.getBinding(id), {file: transcript, sessionId: NATIVE, threadId: NATIVE, workspace: f.dir});
      f.state.markIntakeBoundary(id, 'ready', 'fixture parent ready', null, null, f.state.getBinding(id));
    }
    f.state.ensureAutoEnrollmentMarker(id, idAt(1));
    f.gateway.ready = true;
    f.gateway.transportReady = true;
    const controller = createBindingWakeController({ getGateway: () => f.gateway, isReady: () => f.gateway.ready, isTransportReady: () => true });
    t.after(() => controller.stop());
    const logs = [];
    f.gateway.logger = line => logs.push(line);
    const heldAndListed = route === 'held and listed';
    const entered = Promise.withResolvers();
    const fail = Promise.withResolvers();
    let attempts = 0;
    const fetch = f.client.channels.fetch;
    t.mock.method(f.client.channels, 'fetch', async key => {
      if ((inactive || heldAndListed) && key === child.id && ++attempts === 1) {
        entered.resolve();
        await fail.promise;
        throw new Error('old fetch failed');
      }
      return fetch(key);
    });
    const old = f.message(idAt(14), child);
    const atFence = f.message(idAt(20), child);
    const older = Object.assign(f.makeChannel(idAt(0), ChannelType.PublicThread), { parentId: id, ownerId: 'operator' });
    f.channels.set(older.id, older);
    const ignored = f.message(idAt(26), older);
    f.histories.set(older.id, [ignored]);
    let listings = 0;
    f.client.rest = { async get() {
      listings++;
      return { threads: [child, older].map(thread => ({
        id: thread.id, type: thread.type, parent_id: id, owner_id: 'operator',
        thread_metadata: { archived: false, locked: false }
      })) };
    } };
    const current = f.message(idAt(25), child);
    fs.writeFileSync(f.state.requireConfig().secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    if (inactive || heldAndListed) {
      t.after(fail.resolve);
      f.gateway.boundMessage(old);
      await entered.promise;
    }
    if (inactive) f.state.unbind(id);
    parent.send = async () => {
      f.histories.set(child.id, [old, atFence, current]);
      if (inactive || heldAndListed) {
        f.gateway.boundMessage(current);
        assert.deepEqual(f.gateway.autoEnrollments.get(child.id)?.waiting.map(item => item.id),
          inactive ? [] : [old.id, current.id]);
      }
      if (inactive) {
        fail.resolve();
        await settle(f.gateway);
      }
      assert.equal(f.state.getBinding(id).generation, 1);
      return { id: idAt(20), async delete() {} };
    };
    const fakeDiscord = { ...realDiscord, Client: class {
      guilds = { fetch: async () => ({ channels: { fetch: async () => parent } }) };
      async login() {}
      async destroy() {}
    } };
    const load = Module._load;
    let conductorCommands;
    t.mock.method(Module, '_load', function(request, ...rest) {
      if (request === 'discord.js') return fakeDiscord;
      if (route === 'from-lock' && request === 'node:child_process') return {
        ...childProcess,
        spawnSync(command, args) {
          assert.match(command, /python3$/);
          assert.match(args[0], /conductor-lock-gate.py$/);
          const forwarded = {};
          for (let index = 1; index < args.length; index += 2) forwarded[args[index].slice(2)] = args[index+1];
          assert.equal(forwarded['intake-cutoff'], idAt(20));
          const oldGate = process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD;
          process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = '1';
          try { conductorCommands.localHandoff({ ...forwarded, 'handoff-id': 'fixture-lock-fence' }); }
          finally { if (oldGate === undefined) delete process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD; else process.env.DISCORD_SURFACE_HANDOFF_GATE_HELD = oldGate; }
          return { status: 0, stdout: '', stderr: '' };
        }
      };
      return load.call(this, request, ...rest);
    });
    let wakes = 0;
    const wake = () => { wakes++; controller.request(); return { requested: true }; };
    const deps = {
      required: (args, field) => {
        assert.equal(typeof args[field], 'string', 'missing --' + field);
        return args[field];
      }, openState, pathsFor, print() {},
      requestGatewayRecovery: wake, categoryFor: () => 'category',
      cliPath: require.resolve('../src/cli.js'),
      requireInstalled: () => fakeDiscord, readSecret: () => 'fixture-token',
      gatewayProcessStatus: () => ({ state: 'running', pid: 4242, capabilities: Object.values(GATEWAY_CAPABILITIES) }),
      killProcess: (_pid, signal) => { assert.equal(signal, 'SIGUSR2'); wake(); },
      acquireHeldLockUntilAvailable: async () => ({ release() {} }),
      validateCodexSessionIdentity: async () => ({ file: transcript, sessionId: nativeId, threadId: nativeId, workspace: f.dir, sessionRoot: f.dir }),
      validateClaudeSessionIdentity: () => ({ file: transcript, workspace: f.dir, sessionId: NATIVE, threadId: NATIVE }),
      resolveClaudeCaller: () => ({ sessionId: NATIVE, harness: 'claude-code' }),
      environment: { CODEX_SESSION_ID: nativeId, CODEX_THREAD_ID: nativeId, PWD: f.dir }
    };
    if (conductor) {
      delete require.cache[conductorPath];
      try {
        conductorCommands = require(conductorPath).createConductorHandoff(deps);
      } finally {
        delete require.cache[conductorPath];
      }
      if (route === 'from-lock') {
        const { ['channel-id']: a, ['from-native-id']: b, ['from-generation']: c, ['handoff-id']: d, ...lockArgs } = args;
        await conductorCommands.handoffInternal({ ...lockArgs, 'from-lock': true, repo: 'https://github.com/fixture/repo.git',
          'session-file': transcript, 'worker-file': path.join(f.dir, 'worker.json') });
      } else await conductorCommands.handoffInternal(args);
    } else if (route === 'ordinary handoff') {
      await createOrdinaryHandoff(deps)(args, deps);
    } else if (route === 'ordinary Codex') {
      await ordinaryBind(args, deps);
    } else if (route === 'ordinary Claude') {
      await ordinaryClaudeBind({ ...args, endpoint, transcript }, deps);
    } else await createBindingCommands(deps).bind(args, true);
    await controller.wait();
    if (heldAndListed) fail.resolve();
    await settle(f.gateway);
    const after = f.state.getBinding(id);
    const cutoff = f.state.getThreadBindingTransition(after)?.intakeCutoff;
    const row = f.state.getMessage(current.id);
    const dispatches = f.dispatched.filter(x => x.id === current.id).length;
    assert.equal(after.generation, 2);
    assert.equal(cutoff, idAt(20));
    assert.equal(wakes, 1);
    assert.equal(f.state.getMessage(old.id), null);
    assert.equal(row?.nativeId, nativeId, 'post-fence message should reach successor custody');
    assert.equal(dispatches, 1);
    assert.equal(f.gateway.autoEnrollmentRetries.has(child.id), false);
    assert.equal(f.state.getMessage(atFence.id), null);
    assert.equal(f.state.getMessage(ignored.id), null);
    controller.request();
    await controller.wait();
    assert.equal(listings, 1, 'one discovery listing for an observed generation');
  });
}

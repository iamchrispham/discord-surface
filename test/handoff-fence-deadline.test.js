const assert = require('node:assert/strict');
const discordJs = require('discord.js');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { createBindingCommands } = require('../src/cli/binding-commands');
const { createConductorHandoff } = require('../src/cli/conductor-handoff');
const { openState, ordinaryBind } = require('../src/cli');
const { RECOVERY_LIMITS } = require('../src/state');
const { staticConductorMarker } = require('../src/topic');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');

const cases = {
  rebind: ['login', 'fetch', 'post', 'coverage', 'thread coverage', 'delete'],
  handoff: ['post', 'delete'],
  'ordinary-bind': ['post', 'delete']
};

for (const [route, calls] of Object.entries(cases)) {
  for (const stalled of calls) test(`${route} finishes when the fence ${stalled} stalls`, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'repo', categoryId: 'category',
      ...(route === 'ordinary-bind' ? { nativeId: SUCCESSOR } : {}) });
    const channel = { id: f.parent.id, guildId: 'guild', parentId: 'category', name: 'dev', isTextBased: () => true,
      topic: staticConductorMarker({ provider: 'codex', conductorId: 'conductor', repoKey: 'repo' }) };
    const config = f.state.requireConfig();
    fs.writeFileSync(config.secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    if (route === 'ordinary-bind') {
      channel.id = '123456789012345678';
      const input = { channelId: channel.id, guildId: 'guild', provider: 'codex', nativeId: NATIVE, workspace: f.dir };
      f.state.bindOrdinary(input, { sessionId: NATIVE, threadId: NATIVE }, '100');
      f.state.unbind(channel.id);
    }
    if (stalled.endsWith('coverage')) {
      f.state.enrollThread({ threadId: f.child.id, parentChannelId: channel.id, guildId: 'guild', adoptionCutoff: '100' },
        f.state.getBinding(channel.id));
    }
    if (stalled === 'thread coverage') {
      const intake = f.state.acceptDiscordMessage({
        id: '125', guildId: 'guild', channelId: channel.id, authorId: 'operator', content: 'covered parent message'
      }, { ready: true });
      assert.equal(intake.accepted, true);
    }
    const before = f.state.getBinding(channel.id);
    const watermark = f.state.getIntakeWatermark(channel.id);
    const receipts = f.state.listReceipts();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const warnings = [];
    const run = async (step, value) => {
      calls.push(step);
      if (step === stalled) {
        entered.resolve();
        await release.promise;
      }
      return value;
    };
    channel.messages = { fetch: () => run('coverage', stalled === 'thread coverage' ? [{ id: '125' }] : []) };
    channel.send = () => run('post', { id: '150', delete: () => run('delete') });
    const discord = { GatewayIntentBits: { Guilds: 1 }, Client: class {
      guilds = { fetch: async () => ({ channels: { fetch: () => run('fetch', channel) } }) };
      channels = { fetch: async () => ({ ...f.child, messages: { fetch: () => run('thread coverage', []) } }) };
      login() { return run('login'); }
      destroy() { calls.push('destroy'); }
    } };
    const load = Module._load;
    t.mock.method(Module, '_load', function(request, ...args) {
      return request === 'discord.js' ? discord : load.call(this, request, ...args);
    });
    const write = process.stderr.write;
    t.mock.method(process.stderr, 'write', function(chunk, ...args) {
      if (!String(chunk).includes('fence')) return write.call(this, chunk, ...args);
      warnings.push(String(chunk));
      return true;
    });
    const printed = [];
    const dependencies = {
      required: (args, key) => args[key], openState, print: value => printed.push(value),
      requestGatewayRecovery() {}, categoryFor: () => 'category',
      gatewayProcessStatus: () => ({ state: 'stopped' }),
      validateCodexSessionIdentity: async () => ({ file: path.join(f.dir, 'fake.jsonl'), sessionId: NATIVE, threadId: NATIVE, workspace: f.dir }),
      environment: { CODEX_SESSION_ID: NATIVE, CODEX_THREAD_ID: NATIVE, PWD: f.dir }
    };
    const args = {
      'state-dir': f.dir, 'channel-id': channel.id, 'guild-id': 'guild', provider: 'codex',
      'native-id': SUCCESSOR, workspace: f.dir, 'conductor-id': 'conductor', 'repo-key': 'repo',
      'from-native-id': NATIVE, 'from-generation': '1', 'handoff-id': 'fence-deadline'
    };
    let operation;
    if (route === 'ordinary-bind') operation = ordinaryBind({ ...args, 'native-id': NATIVE }, dependencies);
    else if (route === 'handoff') operation = createConductorHandoff(dependencies).handoffInternal(args);
    else operation = createBindingCommands(dependencies).bind(args, true);
    const done = operation.then(() => ({ status: 'done' }), error => ({ status: 'refused', error }));
    let observed;
    let binding;
    let destroyed;
    try {
      const started = await Promise.race([entered.promise.then(() => true), done]);
      assert.equal(started, true, started?.error?.message);
      t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs);
      observed = await Promise.race([done, new Promise(resolve => setImmediate(() => resolve({ status: 'pending' })))]);
      binding = f.state.getBinding(channel.id);
      destroyed = calls.includes('destroy');
    } finally {
      release.resolve();
      await done;
      await new Promise(setImmediate);
    }
    assert.equal(observed.status, stalled === 'delete' ? 'done' : 'refused');
    assert.equal(destroyed, true, 'client teardown completes before the remote operation answers');
    if (stalled === 'delete') {
      assert.equal(binding.generation, before.generation + 1);
      assert.equal(printed.length, 1);
      assert.match(warnings.join(''), /fence.*150.*may still be/i);
    } else {
      assert.match(observed.error.message, new RegExp(`(?:deadline|timed out).*Run discord-surface ${route} again`, 'i'));
      assert.deepEqual(binding, before);
      assert.deepEqual(f.state.getBinding(channel.id), before, 'a late answer cannot authorize a transition');
      assert.deepEqual(f.state.getIntakeWatermark(channel.id), watermark);
      assert.deepEqual(f.state.listReceipts(), receipts);
      assert.equal(printed.length, 0);
      if (stalled.endsWith('coverage')) assert.ok(calls.includes('delete'), 'the returned fence is cleaned up on refusal');
      if (stalled === 'post') assert.ok(calls.includes('delete') || /fence.*may still be/i.test(warnings.join('')));
    }
  });
}

// `behind` is how far Date.now() reads behind the timer clock. The retry is due a millisecond after the deadline timer, so
// that timer's promise jobs finish first, as in Node's timer loop, while Date.now() reads the same millisecond for both.
for (const [timing, skew] of [['one millisecond early', 1], ['one millisecond late', -1]]) {
  test(`#854 handoff sends no fence retry after a deadline timer ${timing}`, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const mockedNow = Date.now;
    let behind = 0;
    t.mock.method(Date, 'now', () => mockedNow() - behind);
    const f = fixture(t, {}, { conductorId: 'conductor', repoKey: 'repo', categoryId: 'category' });
    const config = f.state.requireConfig();
    fs.writeFileSync(config.secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
    const route = `/channels/${f.parent.id}/messages`;
    const requests = [];
    const fetching = Promise.withResolvers();
    const limited = Promise.withResolvers();
    let client;
    const channel = { id: f.parent.id, guildId: 'guild', parentId: 'category', name: 'dev', isTextBased: () => true,
      topic: staticConductorMarker({ provider: 'codex', conductorId: 'conductor', repoKey: 'repo' }),
      send: body => client.rest.post(route, { body }) };
    const discord = { GatewayIntentBits: { Guilds: 1 }, Client: class {
      constructor(settings) {
        client = this;
        this.rest = new discordJs.REST({ ...settings.rest, api: 'https://fixture.invalid', offset: 0,
          hashSweepInterval: 0, handlerSweepInterval: 0, makeRequest: async (url, { method }) => {
            requests.push(`${method} ${new URL(url).pathname.replace('/v10', '')}`);
            if (requests.length > 1) return Response.json({ id: '150' });
            // Accepted only because the clock reads behind: the retry is due one millisecond after the deadline.
            behind = 2;
            limited.resolve();
            return Response.json({ retry_after: 29.001 }, { status: 429, headers: { 'Retry-After': '29.001' } });
          } });
        this.rest.setToken('fixture-token');
      }
      // The post starts a second into the command, so the SDK's own request timeout falls after the deadline.
      guilds = { fetch: async () => ({ channels: { fetch: () => {
        fetching.resolve();
        return new Promise(resolve => setTimeout(() => resolve(channel), 1000));
      } } }) };
      login() {}
      destroy() {}
    } };
    const load = Module._load;
    t.mock.method(Module, '_load', function(request, ...args) {
      return request === 'discord.js' ? discord : load.call(this, request, ...args);
    });
    const write = process.stderr.write;
    const warnings = [];
    t.mock.method(process.stderr, 'write', function(chunk, ...args) {
      if (!String(chunk).includes('fence')) return write.call(this, chunk, ...args);
      warnings.push(String(chunk));
      return true;
    });
    const dependencies = { required: (args, key) => args[key], openState, print() {}, requestGatewayRecovery() {},
      categoryFor: () => 'category' };
    const done = createConductorHandoff(dependencies).handoffInternal({
      'state-dir': f.dir, 'channel-id': channel.id, provider: 'codex', 'native-id': SUCCESSOR, workspace: f.dir,
      'conductor-id': 'conductor', 'repo-key': 'repo', 'from-native-id': NATIVE, 'from-generation': '1', 'handoff-id': 'fence-854'
    }).then(() => ({ status: 'done' }), error => ({ status: 'refused', error }));
    assert.equal(await Promise.race([fetching.promise.then(() => true), done]), true);
    t.mock.timers.tick(1000);
    const started = await Promise.race([limited.promise.then(() => true), done]);
    assert.equal(started, true, started?.error?.message);
    behind = skew;
    t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs - 1000);
    await new Promise(resolve => setImmediate(resolve));
    behind = skew + 1;
    t.mock.timers.tick(1);
    const observed = await done;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [`POST ${route}`]);
    assert.equal(observed.status, 'refused');
    assert.match(observed.error.message, /timed out posting the Discord fence.*Run discord-surface handoff again/);
    assert.match(warnings.join(''), /fence from the timed-out post may still be in channel/);
  });
}

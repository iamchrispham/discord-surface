'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { decisionPresent, main } = require('../src/cli');
const { READINESS, SurfaceState } = require('../src/state');

const operatorId = '123456789012345678';
const guildId = '100';
const nativeId = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const researchText = 'research: you decide: panel it, then act on the verdict within existing gates';

async function jsonOutput(call) {
  const write = process.stdout.write;
  let output = '';
  process.stdout.write = function (chunk, ...args) {
    if (typeof chunk !== 'string' || !chunk.startsWith('{\n')) return write.call(this, chunk, ...args);
    output += chunk;
    return true;
  };
  try {
    await call();
    return JSON.parse(output);
  } finally {
    process.stdout.write = write;
  }
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-796-research-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const secretFile = path.join(dir, 'secret');
  const requestFile = path.join(dir, 'request.json');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const posts = [];
  const request = {
    namespace: 'research-setting', requestId: 'decision', target: 'run:test',
    question: 'Publish the change?', menu: ['publish', 'hold'],
    channelId: '101', provider: 'codex', nativeId, generation: 1
  };

  async function cli(command, ...flags) {
    const argv = process.argv;
    try {
      process.argv = [...argv.slice(0, 2), command, '--state-dir', dir, ...flags];
      return await jsonOutput(main);
    } finally {
      process.argv = argv;
    }
  }

  function withState(call) {
    const state = new SurfaceState(db, { machineIdReader: () => null });
    try { return call(state); }
    finally { state.close(); }
  }

  return {
    posts, withState,
    configure: (...flags) => cli('configure', '--operator-id', operatorId, '--guild-id', guildId, '--secret-file', secretFile, ...flags),
    status: async () => (await cli('status')).config.decisionResearchButton,
    configureLegacy: () => withState(state => state.setConfig({ operatorId, guildId, secretFile })),
    bind: () => withState(state => state.bind({
      channelId: request.channelId, guildId, provider: request.provider, nativeId, workspace: dir,
      conductorId: 'conductor', repoKey: 'github.com/example/repo', readiness: READINESS.READY
    }, { intakeCutoff: '0' })),
    present: (extra = {}) => {
      fs.writeFileSync(requestFile, JSON.stringify({ ...request, ...extra }));
      return jsonOutput(() => decisionPresent({ 'state-dir': dir, 'request-file': requestFile }, {
        environment: { HOME: dir, TELEGRAM_ROOT: undefined, TG_CANONICAL_STATE_ROOT: undefined },
        fetchImpl: async (_url, options) => {
          posts.push(JSON.parse(options.body));
          return { ok: true, json: async () => ({ id: String(posts.length) }) };
        }
      }));
    }
  };
}

function buttonLabels(post) {
  return post.components.flatMap(row => row.components.map(button => button.label));
}

test('a legacy store keeps the original extra button even after configure', async t => {
  const f = fixture(t);
  f.configureLegacy();
  await f.configure();
  assert.equal(f.withState(state => state.getConfig().decisionResearchButton), undefined);
  f.bind();

  const result = await f.present();
  assert.deepEqual(result.keys, ['publish', 'hold', 'research']);
  assert.deepEqual(buttonLabels(f.posts[0]), result.keys);
  assert.equal(f.posts[0].content.split('\n').at(-1), researchText);
  assert.equal(await f.status(), undefined);
});

test('the first configure on a fresh store records off and omits the extra button', async t => {
  const f = fixture(t);
  await f.configure();
  f.bind();

  const result = await f.present();
  assert.deepEqual(result.keys, ['publish', 'hold']);
  assert.deepEqual(buttonLabels(f.posts[0]), result.keys);
  assert.doesNotMatch(f.posts[0].content, /research/);
  assert.equal(f.withState(state => state.getConfig().decisionResearchButton), 'off');
  assert.equal(await f.status(), 'off');
});

test('explicit on and off take effect and later configure keeps each value', async t => {
  const f = fixture(t);
  await f.configure('--decision-research-button', 'on');
  assert.equal(await f.status(), 'on');
  f.bind();

  for (const [setting, keys] of [['on', ['publish', 'hold', 'research']], ['off', ['publish', 'hold']]]) {
    await f.configure('--decision-research-button', setting);
    await f.configure();
    assert.equal(await f.status(), setting);
    assert.deepEqual((await f.present({ requestId: setting })).keys, keys);
    assert.deepEqual(buttonLabels(f.posts.at(-1)), keys);
  }
});

test('a caller-supplied research entry keeps its position and consequence at either setting', async t => {
  const f = fixture(t);
  await f.configure();
  f.bind();

  for (const setting of ['off', 'on']) {
    await f.configure('--decision-research-button', setting);
    const result = await f.present({ requestId: setting, menu: [{ key: 'Research', consequence: 'Compare the results' }, 'hold'] });
    assert.deepEqual(result.keys, ['research', 'hold']);
    assert.deepEqual(buttonLabels(f.posts.at(-1)), result.keys);
    assert.equal(f.posts.at(-1).content.split('\n').at(-2), 'research: Compare the results');
  }
});

test('the preflight counts the extra text only when registration adds it', async t => {
  const f = fixture(t);
  await f.configure('--decision-research-button', 'on');
  f.bind();
  const question = 'q'.repeat(1950);
  await assert.rejects(() => f.present({ question }), /complete decision with operator mention exceeds one Discord message/);
  assert.equal(f.posts.length, 0);

  await f.configure('--decision-research-button', 'off');
  assert.deepEqual((await f.present({ question })).keys, ['publish', 'hold']);
  assert.equal(f.posts.length, 1);
});

test('replaying questions after a setting change keeps each saved menu and sends no duplicate', async t => {
  const f = fixture(t);
  await f.configure('--decision-research-button', 'on');
  f.bind();
  const on = await f.present({ requestId: 'on' });

  await f.configure('--decision-research-button', 'off');
  const off = await f.present({ requestId: 'off' });
  assert.deepEqual(await f.present({ requestId: 'on' }), on);

  await f.configure('--decision-research-button', 'on');
  assert.deepEqual(await f.present({ requestId: 'off' }), off);
  assert.equal(f.posts.length, 2);
});

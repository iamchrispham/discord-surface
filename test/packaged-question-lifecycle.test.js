'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { decisionPresent } = require('../src/cli');
const { DiscordGateway } = require('../src/discord');
const { READINESS, SurfaceState } = require('../src/state');

const nativeId = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const operatorId = '123456789012345678';
const questionFixture = path.resolve(__dirname, 'helpers/decision-question-fixture.mjs');
const bundled = path.resolve(__dirname, '../src/decision-canonical/packaged-question.mjs');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-705-lifecycle-'));
  const home = path.join(dir, 'home');
  const stateDir = path.join(dir, 'adapter-state');
  const db = path.join(stateDir, 'surface.sqlite');
  const requestFile = path.join(dir, 'request.json');
  const secretFile = path.join(dir, 'fixture.env');
  const separate = path.join(home, '.claude/skills/phone-notify/scripts/tg-canonical.mjs');
  fs.mkdirSync(home);
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  let state = new SurfaceState(db, { machineIdReader: () => null });
  const request = {
    namespace: 'packaged', requestId: 'fresh', target: 'run:bound', question: 'Which answer goes back?',
    menu: ['keep', 'drop', 'constructor'], channelId: 'channel', provider: 'codex', nativeId, generation: 1
  };
  state.setConfig({ operatorId, guildId: 'guild', secretFile });
  const binding = state.bindOrdinary({
    channelId: 'channel', guildId: 'guild', provider: 'codex', nativeId, workspace: dir
  }, { sessionId: nativeId, threadId: nativeId }, '100');
  state.recordOrdinaryPreflight(binding, {
    file: path.join(dir, 'fixture.jsonl'), sessionId: nativeId, threadId: nativeId, workspace: dir
  });
  state.setBindingReadiness('channel', READINESS.READY);
  t.after(() => {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const posts = [];
  function present(input = request, flags = {}) {
    fs.writeFileSync(requestFile, JSON.stringify(input));
    return decisionPresent({ 'state-dir': stateDir, 'request-file': requestFile, ...flags }, {
      environment: { HOME: home, TELEGRAM_ROOT: path.join(dir, 'ambient'), TG_CANONICAL_STATE_ROOT: undefined },
      resolveInvocationIdentity: () => ({ sessionId: nativeId, threadId: nativeId }),
      fetchImpl: async (_url, options) => {
        const message = { id: `posted-${posts.length + 1}`, ...JSON.parse(options.body) };
        posts.push(message);
        return { ok: true, json: async () => ({ id: message.id }) };
      }
    });
  }
  function restart() {
    state.close();
    state = new SurfaceState(db, { machineIdReader: () => null });
  }
  function installFixture() {
    fs.mkdirSync(path.dirname(separate), { recursive: true });
    fs.copyFileSync(questionFixture, separate);
  }
  return { dir, db, stateDir, get state() { return state; }, request, separate, installFixture, restart, posts, present };
}

for (const restart of [false, true]) {
  test(`a fresh decision returns to its bound session ${restart ? 'after restart and module installation' : 'on the first run'}`, async t => {
    const f = setup(t);
    const presentation = await f.present();
    assert.equal(presentation.presentationOutcome, 'sent');
    assert.equal(presentation.canonicalRoute.executable, bundled);
    assert.equal(presentation.canonicalRoute.stateRoot, f.stateDir);
    assert.ok(fs.existsSync(path.join(f.stateDir, 'decision-questions', 'questions')));
    assert.equal(fs.existsSync(path.join(f.dir, 'ambient')), false);
    if (restart) {
      f.restart();
      f.installFixture();
      const reopened = await f.present();
      assert.equal(reopened.messageId, presentation.messageId);
      assert.deepEqual(reopened.canonicalRoute, presentation.canonicalRoute);
      await assert.rejects(f.present({ ...f.request, question: 'A changed question' }), /presentation identity conflicts/);
      assert.equal(f.posts.length, 1);
    }

    const [posted] = f.posts;
    const buttons = posted.components.flatMap(row => row.components);
    assert.deepEqual(buttons.map(button => button.label), ['keep', 'drop', 'constructor', 'research']);
    const dispatches = [];
    const question = { ...posted, embeds: [], async edit(payload) { Object.assign(this, payload); return this; } };
    const channel = { id: 'channel', messages: { async fetch() { return question; } } };
    const gateway = new DiscordGateway({
      state: f.state,
      client: {
        application: { id: 'application', commands: null },
        channels: { async fetch(id) { assert.equal(id, channel.id); return channel; } },
        on() {}, off() {}, async destroy() {}
      },
      providers: { codex: { async dispatch(message) { dispatches.push(message); return { status: 'submitted' }; } } },
      interactionFetch: async () => ({ ok: true, status: 204, body: { async cancel() {} } })
    });
    t.after(() => gateway.stop());
    gateway.ready = true;
    gateway.started = true;
    gateway.transportReady = true;
    function click(id, index) {
      return gateway.handleInteraction({
        type: 3, id, applicationId: 'application', guildId: 'guild', channelId: 'channel',
        token: 'fixture-click', user: { id: operatorId }, message: { id: posted.id },
        componentType: 2, customId: buttons[index].custom_id
      }, new AbortController().signal);
    }
    assert.equal((await click('first-click', 1)).accepted, true);
    assert.equal((await click('second-click', 0)).accepted, true);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].nativeId, nativeId);
    assert.equal(dispatches[0].decisionResult.qid, presentation.qid);
    assert.equal(dispatches[0].decisionResult.questionGeneration, presentation.questionGeneration);
    assert.equal(dispatches[0].decisionResult.questionMessageId, posted.id);
    assert.equal(dispatches[0].decisionResult.answer, 'drop');
    assert.equal(f.state.getDecisionClick('second-click').canonical.answer, 'drop');
    assert.deepEqual(question.embeds, [{ description: 'drop' }]);
    await gateway.stop();
  });
}

test('a compatible separate module keeps precedence and the flags can override it', async t => {
  const f = setup(t);
  f.installFixture();
  const separateRoot = path.join(f.dir, 'separate-state');
  const separatelyOwned = await f.present(f.request, { 'canonical-state-root': separateRoot });
  assert.equal(separatelyOwned.canonicalRoute.executable, f.separate);
  assert.equal(separatelyOwned.canonicalRoute.stateRoot, separateRoot);
  assert.equal(separatelyOwned.canonicalRoute.telegramRoot, path.join(f.dir, 'ambient'));
  assert.equal(fs.existsSync(path.join(f.stateDir, 'decision-questions')), false);

  const override = path.join(f.dir, 'explicit-state');
  const packaged = await f.present({ ...f.request, requestId: 'overridden' }, {
    'canonical-cli': bundled, 'canonical-state-root': override
  });
  assert.equal(packaged.canonicalRoute.executable, bundled);
  assert.equal(packaged.canonicalRoute.stateRoot, override);
  assert.ok(fs.existsSync(path.join(override, 'decision-questions', 'questions')));

  await assert.rejects(f.present({ ...f.request, requestId: 'missing' }, {
    'canonical-cli': path.join(f.dir, 'missing.mjs')
  }), /file not found.*package includes a question module.*decision-questions\/.*--canonical-state-root.*--canonical-cli/);
  assert.equal(f.posts.length, 2);
});

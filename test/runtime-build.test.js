'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const LEGACY = 'discord-surface example build is missing; run npm run build before starting';
const INCOMPLETE = 'discord-surface build is out of date or incomplete; run npm run build before starting';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'discord-740-build-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'package');
  const filename = path.join(pkg, 'src/loader.js');
  const write = (file, source) => {
    const target = path.join(pkg, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  };
  write('src/runtime-build.js', fs.readFileSync(path.join(__dirname, '../src/runtime-build.js')));
  const { loadRuntimeBuild } = require(path.join(pkg, 'src/runtime-build.js'));
  let original;
  const localRequire = createRequire(filename);
  const load = request => {
    try {
      return localRequire(request);
    } catch (error) {
      original = error;
      throw error;
    }
  };
  return {
    write, loadRuntimeBuild, filename,
    run: () => loadRuntimeBuild(load, filename, '../dist/entry.js', LEGACY),
    original: () => original
  };
}

test('a missing entry keeps its original advice and Node error', t => {
  const f = fixture(t);
  assert.throws(f.run, error => {
    assert.equal(error.message, LEGACY);
    assert.equal(error.cause, f.original());
    assert.equal(error.cause.code, 'MODULE_NOT_FOUND');
    return true;
  });
});

const loaderAdvice = [
  ["src/acknowledgment.js", "../dist/acknowledgment.js", "discord-surface acknowledgment build is missing; run npm run build before starting"],
  ["src/agent-attachment.js", "../dist/agent-attachment.js", "discord-surface agent attachment build is missing; run npm run build before starting"],
  ["src/agent-message.js", "../dist/agent-message.js", "discord-surface agent message build is missing; run npm run build before starting"],
  ["src/agent-presentation.js", "../dist/agent-presentation.js", "discord-surface agent presentation build is missing; run npm run build before starting"],
  ["src/attachments.js", "../dist/attachments.js", "discord-surface attachments build is missing; run npm run build before starting"],
  ["src/board-refresh.js", "../dist/board-refresh.js", "discord-surface board refresh build is missing; run npm run build before starting"],
  ["src/claude-channel.js", "../dist/claude-channel.js", "discord-surface Claude channel build is missing; run npm run build before starting"],
  ["src/claude/socket-ownership.js", "../../dist/claude/socket-ownership.js", "discord-surface Claude socket ownership build is missing; run npm run build before starting"],
  ["src/decision-canonical.js", "../dist/decision-canonical.js", "decision-canonical build is missing; run npm run build first"],
  ["src/direct-post.js", "../dist/direct-post.js", "discord-surface direct post build is missing; run npm run build before starting"],
  ["src/discord-interaction.js", "../dist/discord-interaction.js", "discord-surface interaction build is missing; run npm run build before starting"],
  ["src/discord/board-refresh.js", "../../dist/discord/board-refresh.js", "discord-surface board refresh transport build is missing; run npm run build before starting"],
  ["src/discord/decision.js", "../../dist/discord/decision.js", "discord-surface decision Gateway build is missing; run npm run build before starting"],
  ["src/discord/handoff-fence.js", "../../dist/discord/handoff-fence.js", "discord-surface handoff fence build is missing; run npm run build before starting"],
  ["src/forwarded-message.js", "../dist/forwarded-message.js", "discord-surface forwarded message build is missing; run npm run build before starting"],
  ["src/native-transcript.js", "../dist/native-transcript.js", "discord-surface native transcript build is missing; run npm run build before starting"],
  ["src/native.js", "../dist/native.js", "discord-surface native build is missing; run npm run build before starting"],
  ["src/operator-mention.js", "../dist/operator-mention.js", "discord-surface operator mention build is missing; run npm run build before starting"],
  ["src/ordinary-bind/channel-resolution.js", "../../dist/ordinary-bind/channel-resolution.js", "discord-surface channel resolution build is missing; run npm run build before starting"],
  ["src/ordinary-bind/gateway-capability.js", "../../dist/ordinary-bind/gateway-capability.js", "discord-surface Gateway capability build is missing; run npm run build before starting"],
  ["src/ordinary-codex.js", "../dist/ordinary-codex.js", "discord-surface ordinary Codex build is missing; run npm run build before starting"],
  ["src/ordinary/constants.js", "../../dist/ordinary/constants.js", "discord-surface ordinary constants build is missing; run npm run build before starting"],
  ["src/reply-context.js", "../dist/reply-context.js", "discord-surface reply context build is missing; run npm run build before starting"],
  ["src/state/agent-completion.js", "../../dist/state/agent-completion.js", "discord-surface agent completion state build is missing; run npm run build before starting"],
  ["src/state/agent-request-withdrawal.js", "../../dist/state/agent-request-withdrawal.js", "discord-surface build is out of date or incomplete; run npm run build before starting"],
  ["src/state/board-refresh.js", "../../dist/state/board-refresh.js", "discord-surface board refresh state build is missing; run npm run build before starting"],
  ["src/state/courier-route.js", "../../dist/state/courier-route/index.js", "discord-surface courier route build is missing; run npm run build before starting"],
  ["src/state/decision.js", "../../dist/state/decision.js", "discord-surface decision state build is missing; run npm run build before starting"],
  ["src/state/direct-post.js", "../../dist/state/direct-post.js", "discord-surface direct post state build is missing; run npm run build before starting"],
  ["src/state/interaction.js", "../../dist/state/interaction.js", "discord-surface interaction state build is missing; run npm run build before starting"],
  ["src/state/maintenance-lock.js", "../../dist/claude/socket-ownership/lock-owner.js", "discord-surface build is out of date or incomplete; run npm run build before starting"],
  ["src/state/message-read.js", "../../dist/agent-presentation", "discord-surface build is out of date or incomplete; run npm run build before starting"],
  ["src/state/ordinary-binding-claude.js", "../../dist/state/ordinary-binding-claude.js", "discord-surface ordinary Claude binding build is missing; run npm run build before starting"],
  ["src/state/ordinary-binding.js", "../../dist/state/ordinary-binding.js", "discord-surface ordinary binding build is missing; run npm run build before starting"],
  ["src/state/process-owner-evidence.js", "../../dist/state/process-owner-evidence.js", "discord-surface process owner evidence build is missing; run npm run build before starting"],
  ["src/state/receipt-message-id.js", "../../dist/state/receipt-message-id.js", "discord-surface receipt message id build is missing; run npm run build before starting"],
  ["src/state/town-hall-journal.js", "../../dist/state/town-hall-journal/index.js", "discord-surface town-hall journal build is missing; run npm run build before starting"],
  ["src/state/town-hall-publication.js", "../../dist/state/town-hall-publication/index.js", "discord-surface town-hall publication build is missing; run npm run build before starting"],
  ["src/state/watcher-notice.js", "../../dist/state/watcher-notice.js", "discord-surface watcher notice state build is missing; run npm run build before starting"],
  ["src/topic.js", "../dist/topic.js", "discord-surface topic build is missing; run npm run build before starting"],
  ["src/town-hall-child.js", "../dist/town-hall-child.js", "discord-surface town-hall child build is missing; run npm run build before starting"],
  ["src/watcher-notice.js", "../dist/watcher-notice.js", "discord-surface watcher notice build is missing; run npm run build before starting"],
];

for (const [loader, request, message] of loaderAdvice) {
  test(`${loader} reports its own missing build file`, t => {
    const f = fixture(t);
    f.write(loader, fs.readFileSync(path.join(__dirname, '..', loader)));
    const requireFixture = createRequire(f.filename);
    const load = () => {
      const loaded = requireFixture(`../${loader}`);
      if (loader === 'src/state/maintenance-lock.js') {
        f.write('store.sqlite.maintenance', JSON.stringify({ pid: 1, start: 'fixture' }));
        loaded.assertNoStoreMaintenance(path.join(path.dirname(f.filename), '..', 'store.sqlite'));
      }
    };
    assert.throws(load, error => {
      assert.equal(error.message, message);
      assert.equal(error.cause?.code, 'MODULE_NOT_FOUND');
      assert.equal(error.cause.message.split('\n')[0], `Cannot find module '${request}'`);
      return true;
    });
  });
}

test('a missing internal module gets rebuild advice with the Node error as cause', t => {
  const f = fixture(t);
  f.write('dist/entry.js', "module.exports = require('./nested/absent');");
  assert.throws(f.run, error => {
    assert.equal(error.message, INCOMPLETE);
    assert.equal(error.cause, f.original());
    assert.match(error.cause.message, /^Cannot find module '\.\/nested\/absent'/);
    return true;
  });
});

for (const [label, files, message] of [
  ['bare dependency', { 'dist/entry.js': "require('discord-740-absent-dependency');" }, /discord-740-absent-dependency/],
  ['dependency with its own dist', {
    'dist/entry.js': "require('discord-740-dependency');",
    'node_modules/discord-740-dependency/index.js': "require('./dist/absent');"
  }, /\.\/dist\/absent/],
  ['external directory named dist', {
    'dist/entry.js': "require('../../outside/dist/absent');"
  }, /outside\/dist\/absent/],
  ['sibling named dist-extra', { 'dist/entry.js': "require('../dist-extra/absent');" }, /dist-extra\/absent/],
  ['syntax error', { 'dist/entry.js': 'module.exports = ;' }, /Unexpected token/],
  ['application error', { 'dist/entry.js': "throw new Error('entry failed');" }, /entry failed/]
]) {
  test(`passes through a ${label} unchanged`, t => {
    const f = fixture(t);
    for (const [file, source] of Object.entries(files)) f.write(file, source);
    assert.throws(f.run, error => {
      assert.equal(error, f.original());
      assert.match(error.message, message);
      return true;
    });
  });
}

test('an error that lacks a require stack keeps its identity', t => {
  const f = fixture(t);
  const error = Object.assign(new Error("Cannot find module '../dist/entry.js'"), { code: 'MODULE_NOT_FOUND' });
  const load = () => { throw error; };
  assert.throws(() => f.loadRuntimeBuild(load, f.filename, '../dist/entry.js', LEGACY),
    thrown => thrown === error);
});

test('a complete CommonJS build retains export identity across repeated loads', t => {
  const f = fixture(t);
  f.write('dist/entry.js', 'module.exports = { value: 740 };');
  const first = f.run();
  assert.deepEqual(first, { value: 740 });
  assert.equal(f.run(), first);
});

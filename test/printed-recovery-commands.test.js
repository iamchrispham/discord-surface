'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { recordNativeAcknowledgment } = require('../src/acknowledgment');
const { main, parseArgs, pathsFor } = require('../src/cli');
const { createFenceCommand } = require('../src/cli/handoff-fence-command');
const { threadDeadlineStatus } = require('../src/cli/thread-deadline-status');
const { createDecisionConsumer } = require('../src/discord/decision');
const { createNotSubmittedFollowUp } = require('../src/discord/not-submitted-follow-up');
const { RECOVERY_DEADLINE_MARKER_PREFIX } = require('../src/discord/recovery-fetch');
const { ordinaryBind } = require('../src/ordinary-bind/codex');
const { ordinaryBindingDecision } = require('../src/ordinary-codex');
const { BindingError, MESSAGE_STATES, SurfaceState } = require('../src/state');
const { fixture, NATIVE, SUCCESSOR } = require('./issue-thread-fixture');
const { createFixture, markSubmitted, submitCourierAttempt } = require('./helpers/courier-public-recovery.cjs');
const { runPrintedCommand } = require('./helpers/printed-cli-command.cjs');

async function cliOutput(t, ...args) {
  const argv = process.argv;
  let output = '';
  const stdout = t.mock.method(process.stdout, 'write', chunk => { output += chunk; return true; });
  try {
    process.argv = [...argv.slice(0, 2), ...args];
    await main();
    return output;
  } finally {
    process.argv = argv;
    stdout.mock.restore();
  }
}

function statusCommands(value) {
  if (Array.isArray(value)) return value.flatMap(statusCommands);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, field]) => {
    const commandField = key.endsWith('Command') || key === 'endsWith';
    if (commandField && typeof field === 'string' && field !== 'automatic') return [field];
    return statusCommands(field);
  });
}

function quotedCommands(text) {
  return Array.from(text.matchAll(/`([^`]+)`/g), match => match[1]);
}

function acceptMessage(f, id, channelId = f.parent.id) {
  const accepted = f.state.acceptDiscordMessage({ id, channelId, guildId: 'guild',
    authorId: 'operator', content: 'question', isBot: false }, { ready: true });
  assert.equal(accepted.accepted, true);
}

test('status prints a complete courier hold command and refused-thread command', async t => {
  const f = createFixture(t);
  const { attempt } = submitCourierAttempt(f);
  markSubmitted(f);
  assert.equal(f.state.recoverCourierAttempt(f.messageId, attempt.attemptId).retired, true);
  const thread = '2000';
  f.state.markThreadBoundary(thread, 'unavailable', 'Missing Access', null, null, f.binding,
    undefined, undefined, f.state.getThreadEnrollment(thread), 'missing-access');

  for (const flags of [[], ['--all']]) {
    const output = await cliOutput(t, 'status', ...flags, '--state-dir', f.dir);
    assert.deepEqual(statusCommands(JSON.parse(output)).sort(), [
      `discord-surface recover --courier-message-id ${f.messageId} --courier-attempt-id ${attempt.attemptId} --state-dir='${f.dir}'`,
      `discord-surface recover --intake-channel-id ${thread} --state-dir='${f.dir}'`
    ]);
  }
});

test('message status prints the resend command with its original store flags', async t => {
  const f = fixture(t);
  const id = '101';
  const accepted = f.state.acceptDiscordMessage({ id, channelId: f.parent.id, guildId: 'guild',
    authorId: 'operator', content: 'question', isBot: false }, { ready: true });
  assert.equal(accepted.accepted, true);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markNotSubmitted(id, new Error('first attempt was not submitted'));
  const { claimed, claimReceiptId, message } = f.state.claimDispatch(id);
  assert.equal(claimed, true);
  const { provider, nativeId, generation } = message;
  assert.equal(recordNativeAcknowledgment(f.state, { messageId: id, provider, nativeId, generation }).recorded, true);
  f.state.markNotSubmitted(id, new Error('second attempt was refused'), { claimReceiptId });

  const db = f.state.dbPath;
  const output = await cliOutput(t, 'status', '--message-id', id, '--state-dir', f.dir, '--db', db);
  assert.deepEqual(statusCommands(JSON.parse(output)), [
    `discord-surface recover --message-id ${id} --resolution resend_refused --dispatch-number 2 --state-dir='${f.dir}' --db='${db}'`
  ]);
});

test('status prints a complete command for an uncertain session hold', async t => {
  const f = fixture(t);
  const id = '101';
  acceptMessage(f, id);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markUncertain(id, new Error('transport did not confirm'));

  const output = await cliOutput(t, 'status', '--state-dir', f.dir);
  assert.deepEqual(statusCommands(JSON.parse(output)), [
    `discord-surface recover --message-id ${id} --resolution <submitted|not_submitted|hold_released> --state-dir='${f.dir}'`
  ]);
});

test('following a held-session command releases only the selected store', async t => {
  const selected = fixture(t);
  const defaultStore = fixture(t);
  const id = '101';
  for (const f of [selected, defaultStore]) {
    acceptMessage(f, id);
    assert.equal(f.state.claimDispatch(id).claimed, true);
    f.state.markUncertain(id, new Error('transport did not confirm'));
  }
  const previous = process.env.DISCORD_SURFACE_DIR;
  process.env.DISCORD_SURFACE_DIR = defaultStore.dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DISCORD_SURFACE_DIR;
    else process.env.DISCORD_SURFACE_DIR = previous;
  });
  const selectedDir = path.join(selected.dir, 'other state dir');
  const selectedDb = selected.state.dbPath;
  const output = await cliOutput(t, 'status', '--state-dir', selectedDir, '--db', selectedDb);
  const [command] = statusCommands(JSON.parse(output).heldSessions);
  const words = command.replace('<submitted|not_submitted|hold_released>', 'hold_released')
    .match(/--[\w-]+='[^']*'|\S+/g).map(word => word.replace(/='([^']*)'$/, '=$1'));
  assert.equal(words.shift(), 'discord-surface');
  const routed = pathsFor(parseArgs(words).args);
  assert.ok([selectedDb, defaultStore.state.dbPath].includes(routed.db));
  assert.ok([selectedDir, defaultStore.dir].includes(routed.stateDir));

  const release = JSON.parse(await cliOutput(t, ...words));
  assert.equal(release.gatewayWake.requested, false);
  const isReleased = f => Boolean(f.state.listUncertainHolds(id)[0].holdReleasedAt);
  assert.deepEqual({ selected: isReleased(selected), default: isReleased(defaultStore) },
    { selected: true, default: false });
});

test('status prints a complete command for a dispatch that was not submitted', async t => {
  const f = fixture(t);
  const id = '101';
  acceptMessage(f, id);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markNotSubmitted(id, new Error('dispatch was interrupted'));

  const output = await cliOutput(t, 'status', '--state-dir', f.dir);
  assert.deepEqual(statusCommands(JSON.parse(output)), [
    `discord-surface recover --intake-channel-id ${f.parent.id} --state-dir='${f.dir}'`
  ]);
});

test('status prints a complete hold command for a gapped or unavailable thread', async t => {
  const f = fixture(t);
  f.ready();
  acceptMessage(f, '101', f.child.id);

  for (const boundary of ['gap', 'unavailable']) {
    f.state.markThreadBoundary(f.child.id, boundary, 'fixture hold');
    const output = await cliOutput(t, 'status', '--state-dir', f.dir);
    assert.deepEqual(statusCommands(JSON.parse(output).heldSessions), [
      `discord-surface recover --intake-channel-id ${f.child.id} --state-dir='${f.dir}'`
    ]);
  }
});

test('status names the full command for showing omitted history', async t => {
  const f = fixture(t);
  const markReplied = f.state.db.prepare('UPDATE messages SET state=? WHERE discord_id=?');
  for (let index = 0; index < 251; index++) {
    const id = String(1000 + index);
    acceptMessage(f, id);
    if (index < 201) {
      assert.equal(f.state.claimDispatch(id).claimed, true);
      f.state.markSubmitted(id);
      const { provider, nativeId, generation } = f.state.getMessage(id);
      assert.equal(recordNativeAcknowledgment(f.state, { messageId: id, provider, nativeId, generation }).recorded, true);
    }
    markReplied.run(MESSAGE_STATES.REPLIED, id);
  }

  const fallback = fixture(t);
  acceptMessage(fallback, '9000');
  const stateDir = path.join(f.dir, "selected store's runtime");
  const output = JSON.parse(await cliOutput(t, 'status', '--state-dir', stateDir, '--db', f.state.dbPath));
  const [, command] = /^1 owed message left out, (.+) shows them$/.exec(output.window.leftOut);
  const all = runPrintedCommand(command, fallback.dir);
  assert.equal(all.exit, 0, all.error);
  assert.deepEqual(all.output.messages.map(message => message.id), f.state.listMessageIds());
  assert.equal(all.output.window.leftOut, undefined);
});

test('status projects the exhausted thread retry command with its store flags', () => {
  const threadId = '2000';
  const parentChannelId = '1000';
  const generation = 1;
  const retries = threadDeadlineStatus({ state: 'running', threadDeadlineRetries: [
    { threadId, parentChannelId, generation, attempts: 10, nextTryAt: null, retriesExhausted: true }
  ] }, { threadEnrollments: [
    { threadId, parentChannelId, active: true, state: 'unavailable', detail: `${RECOVERY_DEADLINE_MARKER_PREFIX}fixture timeout` }
  ] }, [{ channelId: parentChannelId, active: true, generation }], " --state-dir='/tmp/fixture'");
  assert.deepEqual(statusCommands(retries), [`discord-surface recover --intake-channel-id ${threadId} --state-dir='/tmp/fixture'`]);
});

test('all shell commands in an uncertain-delivery notice name the program', async t => {
  const f = fixture(t);
  const id = '101';
  const accepted = f.state.acceptDiscordMessage({ id, channelId: f.parent.id, guildId: 'guild',
    authorId: 'operator', content: 'question', isBot: false }, { ready: true });
  assert.equal(accepted.accepted, true);
  assert.equal(f.state.claimDispatch(id).claimed, true);
  f.state.markUncertain(id, new Error('transport did not confirm'));

  const posts = [];
  const work = [];
  const followUp = createNotSubmittedFollowUp({ state: f.state, stopping: () => false, canSendNotice: () => true,
    track: pending => work.push(pending), send: async (_message, { content }) => {
      posts.push(content);
      return { id: '102' };
    } });
  try {
    followUp.noteUncertain(f.state.getMessage(id));
    await Promise.all(work);
    assert.deepEqual(posts.flatMap(quotedCommands), [
      `discord-surface recover --message-id ${id} --resolution submitted`,
      `discord-surface recover --message-id ${id} --resolution not_submitted`,
      `discord-surface recover --message-id ${id} --resolution hold_released`,
      `discord-surface status --message-id ${id}`
    ]);
  } finally {
    followUp.schedule.clear();
  }
});

test('both refused decision replies print a complete recovery command', async () => {
  for (const [state, reason] of [['gap', 'thread-gap'], ['unavailable', 'thread-unavailable']]) {
    const thread = '2000';
    const replies = [];
    const consumer = createDecisionConsumer({
      state: {
        getDecisionPresentation: () => ({ keys: ['yes'] }),
        getMessageRoute: () => ({ binding: { active: true, readiness: 'ready', provider: 'codex' }, enrollment: { state } })
      },
      interactionFetch: async (_url, request) => {
        replies.push(JSON.parse(request.body).data.content);
        return { ok: true, status: 200, json: async () => ({ resource: { message: { id: '102' } } }) };
      }
    });

    const reply = await consumer.handleParsed({ id: '101', channelId: thread, token: 'fixture', customId: 'd:question:0' });
    assert.equal(reply.reason, reason);
    assert.deepEqual(replies.flatMap(quotedCommands), [`discord-surface recover --intake-channel-id ${thread}`]);
  }
});

test('every recover help example includes the program name', async t => {
  const help = await cliOutput(t, 'recover', '--help');
  const examples = help.split('\n').map(line => line.trim()).filter(line => /^(?:\S+ )?recover --/.test(line));
  assert.equal(examples.length, 4);
  for (const example of examples) assert.match(example, /^discord-surface recover --/);
});

test('incomplete manual liaison preview names the full command', async t => {
  await assert.rejects(cliOutput(t, 'liaison'), {
    message: 'usage: discord-surface liaison draft --receipt-id RECEIPT_ID'
  });
});

const internalCommands = [
  ['ordinary-bind-run', 'DISCORD_SURFACE_ORDINARY_BIND_LOCK_HELD', 'ordinary-bind', ''],
  ['ordinary-claude-bind-run', 'DISCORD_SURFACE_ORDINARY_CLAUDE_BIND_LOCK_HELD', 'ordinary-claude-bind', ''],
  ['provision-run', 'DISCORD_SURFACE_PROVISION_LOCK_HELD', 'provision', ' so the singleton lock is held'],
  ['handoff-run', 'DISCORD_SURFACE_PROVISION_LOCK_HELD', 'handoff', ' so the singleton lock is held'],
  ['run', 'DISCORD_SURFACE_LOCK_HELD', 'start', ' so the singleton lock is held'],
  ['handoff-local', 'DISCORD_SURFACE_HANDOFF_GATE_HELD', 'handoff --from-lock', '']
];

function setEnvironment(t, name, value) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

for (const [internal, lock, publicCommand, reason] of internalCommands) {
  test(`${internal} names the public command when called outside the lock`, async t => {
    const f = fixture(t);
    setEnvironment(t, lock, undefined);
    await assert.rejects(cliOutput(t, internal, '--state-dir', f.dir), {
      message: `${internal} is internal; use discord-surface ${publicCommand}${reason}`
    });
  });
}

test('local handoff without a fence names the lock-gated command', async t => {
  const f = fixture(t, {}, { conductorId: 'fixture-conductor', repoKey: 'fixture-repo' });
  setEnvironment(t, 'DISCORD_SURFACE_HANDOFF_GATE_HELD', '1');
  await assert.rejects(cliOutput(t, 'handoff-local', '--state-dir', f.dir, '--provider', 'codex',
    '--conductor-id', 'fixture-conductor', '--repo-key', 'fixture-repo', '--channel-id', f.parent.id,
    '--from-native-id', NATIVE, '--from-generation', '1', '--native-id', SUCCESSOR,
    '--workspace', f.dir, '--handoff-id', 'new-handoff'), {
    message: 'conductor handoff requires a Discord fence; run discord-surface handoff --from-lock again'
  });
});

test('a different ordinary Codex caller gets the takeover command', async t => {
  const f = fixture(t, {}, {}, { ordinary: true });
  class Client {
    async login() {}
    async destroy() {}
    guilds = { fetch: async () => ({
      channels: { fetch: async () => ({ ...f.parent, isTextBased: () => true }) }
    }) };
  }
  await assert.rejects(ordinaryBind({ 'state-dir': f.dir, 'channel-id': f.parent.id }, {
    environment: { CODEX_SESSION_ID: SUCCESSOR, CODEX_THREAD_ID: SUCCESSOR, PWD: f.dir },
    requireInstalled: () => ({ Client, GatewayIntentBits: { Guilds: 1 } }),
    readSecret: () => 'fixture-token'
  }), { message: 'channel is already bound to another owner; use explicit discord-surface handoff --ordinary' });
});

test('ordinary Codex tombstone owner mismatch names the takeover command', t => {
  const f = fixture(t, {}, {}, { ordinary: true });
  const binding = f.state.getBinding(f.parent.id);
  f.state.unbind(f.parent.id);
  assert.throws(() => f.state.rebindOrdinary({ ...binding, nativeId: SUCCESSOR }, {
    sessionId: SUCCESSOR, threadId: SUCCESSOR
  }), { message: 'ordinary binding owner changed; use explicit discord-surface handoff --ordinary' });
});

for (const [provider, bindCommand] of [['codex', 'ordinary-bind'], ['claude', 'ordinary-claude-bind']]) {
  test(`an occupied channel names unbind and the ${provider} bind command`, () => {
    const request = { provider, channelId: '1000', guildId: 'guild', nativeId: SUCCESSOR, workspace: '/work' };
    const binding = { ...request, conductorId: 'fixture-conductor', nativeId: NATIVE, active: true };
    assert.throws(() => ordinaryBindingDecision(binding, request), {
      message: `channel is already bound to a conductor. Drain the existing binding and run discord-surface unbind before retrying discord-surface ${bindCommand}`
    });
  });
}

test('ordinary takeover advice prints the entire handoff command', () => {
  const binding = { provider: 'codex', channelId: '1000', guildId: '100', nativeId: 'prior',
    workspace: '/work', generation: 3, active: true };
  const request = { ...binding, nativeId: 'next' };
  assert.throws(() => ordinaryBindingDecision(binding, request, true), {
    message: 'channel is already bound to another owner; run discord-surface handoff --ordinary --provider codex ' +
      '--channel-id 1000 --from-native-id prior --from-generation 3 --native-id next --workspace /work --handoff-id <unique-id>'
  });
});

test('a duplicate bind caught before the transaction prints the program name', t => {
  const { state, parent, dir } = fixture(t);
  const input = { channelId: parent.id, guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: dir };
  const transact = t.mock.method(state, 'transaction');

  assert.throws(() => state.bind(input, { intakeCutoff: '0' }), {
    constructor: BindingError,
    message: 'channel is already bound; use discord-surface rebind after work drains'
  });
  assert.equal(transact.mock.callCount(), 0);
});

test('a competing bind caught inside the transaction prints the program name', t => {
  const { state, dir } = fixture(t);
  const input = { channelId: '3000', guildId: 'guild', provider: 'codex', nativeId: SUCCESSOR, workspace: dir };
  const options = { intakeCutoff: '0' };
  const competitor = new SurfaceState(state.dbPath);
  const transaction = state.transaction.bind(state);
  const transact = t.mock.method(state, 'transaction', operation => {
    competitor.bind(input, options);
    return transaction(operation);
  });

  try {
    assert.throws(() => state.bind(input, options), {
      constructor: BindingError,
      message: 'channel is already bound; use discord-surface rebind after work drains'
    });
    assert.equal(transact.mock.callCount(), 1);
    assert.equal(competitor.getBinding(input.channelId).nativeId, SUCCESSOR);
  } finally {
    competitor.close();
  }
});

test('a refused fence post prints the whole retry command', async () => {
  const fence = createFenceCommand('ordinary handoff', 'handoff --ordinary', {
    requireInstalled: () => ({ Client: class {}, GatewayIntentBits: { Guilds: 1 } })
  });
  await assert.rejects(() => fence.post({ send: async () => { throw new Error('no send permission'); } }), {
    message: 'ordinary handoff could not post a Discord fence: no send permission. Run discord-surface handoff --ordinary again.'
  });
});

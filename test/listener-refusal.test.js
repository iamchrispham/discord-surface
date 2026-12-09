'use strict';

// What a Claude listener's refusal does to its message and to the messages behind it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DiscordGateway } = require('../src/discord');
const { ClaudeProvider } = require('../src/native');
const { MESSAGE_STATES, SurfaceState } = require('../src/state');
const { CLAUDE_ID, fixture } = require('./surface-fixtures');

const CHANNEL = 'channel-claude';
const failureNotice = code => `This message was not delivered: Claude channel rejected event: ${code}. It will not be tried again. Send it again to retry.`;

test('a 409 from the listener is a conflict the store can clear, and every other 4xx refuses the event outright', async () => {
  const outcome = statusCode => new ClaudeProvider({ post: async () => ({ statusCode, body: '', wrote: true }) })
    .dispatch({ id: '200', nativeId: CLAUDE_ID, generation: 1, content: 'held', endpoint: '/tmp/claude.sock' });
  for (const code of [400, 404, 413, 422]) {
    const result = await outcome(code);
    assert.deepEqual([result.status, result.refused, result.conflict, result.error.message],
      ['not_submitted', true, undefined, `Claude channel rejected event: ${code}`], String(code));
  }
  const conflict = await outcome(409);
  assert.deepEqual([conflict.status, conflict.refused, conflict.conflict], ['not_submitted', undefined, true]);
  assert.equal((await outcome(202)).status, 'submitted');
  assert.equal((await outcome(503)).status, 'uncertain');
});

// A Claude session whose listener answers each delivery with the next status from `answers` for message 200.
function harness(t, answers) {
  const { dir, db, state } = fixture();
  state.bind({ channelId: CHANNEL, guildId: 'guild-1', provider: 'claude', nativeId: CLAUDE_ID, workspace: dir, endpoint: path.join(dir, 'claude.sock') }, { intakeCutoff: '100' });
  state.markIntakeBoundary(CHANNEL, 'ready');
  const posted = [];
  const notices = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, request) => {
    if (request.method !== 'POST') return { ok: true, status: 204 };
    notices.push({ channelId: String(url).split('/channels/')[1].split('/')[0], ...JSON.parse(request.body) });
    return { ok: true, status: 200, json: async () => ({ id: `notice-${notices.length}` }) };
  };
  const provider = new ClaudeProvider({
    post: async (_socketPath, body) => {
      posted.push(body.messageId);
      const statusCode = body.messageId === '200' ? answers.shift() ?? 202 : 202;
      return { statusCode, body: '', wrote: true };
    }
  });
  const states = [state];
  const gateways = [];
  const client = { user: { id: 'bot-1' }, rest: {}, channels: { fetch: async id => ({ id, guildId: 'guild-1' }) }, on() {}, off() {}, async destroy() {} };
  const h = {
    db, state, posted, notices,
    gateway(current = state) {
      const gateway = new DiscordGateway({ state: current, client, providers: { claude: provider } });
      gateway.ready = true;
      gateway.discordToken = 'fake-token';
      gateways.push(gateway);
      return gateway;
    },
    reopen() {
      const reopened = new SurfaceState(db);
      states.push(reopened);
      return reopened;
    },
    async pass(gateway) {
      await gateway.reconcilePending(new Date(Date.now() + 1000).toISOString());
      await gateway.consumer.waitForNativeWork();
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  t.after(async () => {
    globalThis.fetch = originalFetch;
    for (const gateway of gateways) await gateway.stop().catch(() => {});
    for (const opened of states) { try { opened.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const id of ['200', '201']) {
    state.acceptDiscordMessage({ id, guildId: 'guild-1', channelId: CHANNEL, authorId: 'operator-1', isBot: false, content: `held ${id}` }, { ready: true });
  }
  return h;
}

test('a message the listener keeps answering 409 ends failed at its third refusal, across a restart, with one notice, and frees the session', async t => {
  const h = harness(t, [409, 409, 409, 409]);
  const first = h.gateway();
  await h.pass(first);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  await h.pass(first);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  assert.equal(h.state.countListenerRefusals('200'), 2);
  await first.stop();

  // The count is stored with the message, so a restarted Gateway resumes it rather than starting over.
  const restarted = h.reopen();
  const second = h.gateway(restarted);
  await h.pass(second);
  assert.equal(restarted.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(restarted.getMessage('201').state, MESSAGE_STATES.SUBMITTED);
  await h.pass(second);
  assert.equal(h.posted.filter(id => id === '200').length, 3);
  assert.deepEqual(h.notices.filter(notice => notice.content.startsWith('This message was not delivered')).map(notice => [notice.channelId, notice.content]),
    [[CHANNEL, failureNotice(409)]]);
  assert.deepEqual(h.notices.filter(notice => notice.content.startsWith('A delivery attempt')), []);
});

test('a refusal that turns into an acceptance on a retry delivers the message with no notice', async t => {
  const h = harness(t, [409, 202]);
  const gateway = h.gateway();
  await h.pass(gateway);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.ACCEPTED);
  await h.pass(gateway);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(h.posted, ['200', '200']);
  assert.deepEqual(h.notices, []);
});

test('a 400 from the listener ends the message at once and the next message is delivered', async t => {
  const h = harness(t, [400]);
  const gateway = h.gateway();
  await h.pass(gateway);
  await h.pass(gateway);
  assert.equal(h.state.getMessage('200').state, MESSAGE_STATES.DISPATCH_FAILED);
  assert.equal(h.state.getMessage('201').state, MESSAGE_STATES.SUBMITTED);
  assert.deepEqual(h.posted, ['200', '201']);
  assert.deepEqual(h.notices.map(notice => notice.content), [failureNotice(400)]);
});

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ChannelType } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { discordIdAt } = require('../src/discord/thread-enrollment');
const canonical = require('../src/decision-canonical');
const { fixture, closeFixture, canonicalRoute, presentation, click } = require('./decision-state-fixture');

const START = 1_765_000_000_000;
const SLOW = discordIdAt(START);
const PEER = discordIdAt(START + 1);
const MINUTE = 60_000;
const HOUR = 3_600_000;

function admit({ state, dir }, id, thread) {
  const binding = state.getBinding('channel');
  state.enrollThread({ threadId: thread, parentChannelId: 'channel', guildId: 'guild', adoptionCutoff: '100' }, binding);
  const input = presentation(state, { channelId: thread, binding, presentationId: `presentation-${id}`,
    requestId: `request-${id}`, qid: `question-${id}`, questionGeneration: `generation-${id}`,
    target: `run:${id}`, canonicalRoute: canonicalRoute(dir, id), content: 'Synthetic question' });
  assert.equal(state.registerDecisionPresentation(input).created, true);
  state.recordDecisionPresentationOutcome(input.presentationId, 'sent', `message-${id}`);
  assert.equal(state.admitDecisionClickAndBeginCallback(click(state, { interactionId: id, channelId: thread,
    presentationId: input.presentationId, messageId: `message-${id}` })).accepted, true);
  state.recordDecisionCallbackOutcome(id, 'sent');
  state.retireDeletedThread(thread);
}

async function setup(t, { peer = false, hold = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const f = fixture();
  const { state } = f;
  const attempts = [];
  const posts = [];
  const held = Promise.withResolvers();
  const elapsed = () => Date.now() - START;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await flush();
  };
  t.mock.method(canonical, 'resolveCanonicalRoute', async ({ stateRoot }) => {
    const id = stateRoot.split('/').at(-2);
    attempts.push([id, elapsed()]);
    if (hold && id === SLOW && elapsed() > 0) await held.promise;
    throw new Error('fixture answer lookup failed');
  });
  const parent = {
    id: 'channel', guildId: 'guild', type: ChannelType.GuildText, isThread: () => false,
    permissionsFor: () => ({ has: () => true }),
    async send({ content }) {
      posts.push([content, elapsed()]);
      return { id: 'fixture-post' };
    }
  };
  const gateway = new DiscordGateway({ state, providers: {}, logger: () => {},
    recoveryOptions: { decisionAttemptTimeoutMs: hold ? HOUR + 1_000 : undefined }, client: {
    user: { id: 'bot' }, on() {}, off() {}, async destroy() {},
    channels: { async fetch() { return parent; } }
  } });
  t.after(async () => {
    held.resolve();
    await gateway.stop();
    closeFixture(f);
  });
  gateway.started = gateway.ready = gateway.transportReady = true;
  admit(f, SLOW, '5551');
  if (peer) admit(f, PEER, '5552');
  await gateway.startDecisionRecovery(undefined, null, true);
  await Promise.all([...gateway.inFlight]);
  const firstNoticeTimes = () => posts.filter(([content]) =>
    content.includes('thread 5551') && content.includes('has not been recorded yet')).map(([, time]) => time);
  const failedTries = () => state.statusHistory().failedDeletedDecisionAnswers
    .find(row => row.interactionId === SLOW).failedTries;
  return { state, gateway, attempts, held, advance, flush, firstNoticeTimes, failedTries };
}

test('a retry held for an hour leaves the peer retry and the first notice on time', async t => {
  const s = await setup(t, { peer: true, hold: true });
  await s.advance(1_000);
  const peerRetry = s.attempts.filter(([id]) => id === PEER)[1]?.[1];
  const passEnded = s.gateway.decisionRecoveryPromise === null;
  await s.advance(58_999);
  assert.deepEqual(s.firstNoticeTimes(), []);
  await s.advance(1);
  const atMinute = s.firstNoticeTimes();
  await s.advance(HOUR - 59_000);
  assert.deepEqual({
    peerRetry, passEnded, atMinute, afterHour: s.firstNoticeTimes(), failedTries: s.failedTries()
  }, { peerRetry: 1_000, passEnded: true, atMinute: [MINUTE], afterHour: [MINUTE], failedTries: 1 });
});

test('repeated failed answer journal reads leave the first notice on time', async t => {
  const s = await setup(t);
  const unreadable = t.mock.method(s.state, 'decisionRecoveryWork', () => {
    throw new Error('fixture answer journal unavailable');
  });
  for (let second = 0; second < 180; second += 1) await s.advance(1_000);
  assert.ok(unreadable.mock.callCount() > 1);
  assert.equal(s.failedTries(), 1);
  assert.deepEqual(s.firstNoticeTimes(), [MINUTE]);
});

test('a failed retry just after the parent becomes ready sends the first notice then', async t => {
  const s = await setup(t, { hold: true });
  await s.advance(1_000);
  assert.deepEqual(s.attempts, [[SLOW, 0], [SLOW, 1_000]]);
  await s.advance(58_999);
  s.state.setBindingReadiness('channel', 'recovering');
  await s.advance(1);
  assert.deepEqual(s.firstNoticeTimes(), []);
  await s.advance(100);
  s.state.setBindingReadiness('channel', 'ready');
  s.held.resolve();
  await s.flush();
  const atFailure = s.firstNoticeTimes();
  assert.equal(s.failedTries(), 2);
  await s.advance(2_000);
  assert.deepEqual({ atFailure, afterBackoff: s.firstNoticeTimes() }, { atFailure: [60_100], afterBackoff: [60_100] });
});

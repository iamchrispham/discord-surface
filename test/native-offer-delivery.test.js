'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createMonitorMcp } = require('../src/claude-monitor');
const { CodexProvider, claudeEvent, codexPrompt, messageRequest } = require('../src/native');
const { COURIER_OUTCOMES } = require('../src/state');
const { consumerFor, fixture, humanMessage } = require('./courier-route-fixture');
const { listenerWakeFixture } = require('./helpers/claude-reoffer-fixture.cjs');
const {
  beginPredecessor, consumerInput, createWatcherFixture, retireByPublicRecovery
} = require('./helpers/watcher-retired-recovery.cjs');

const sent = Date.parse('2026-09-01T12:00:00.000Z');
const id = (((BigInt(sent) - 1420070400000n) << 22n) | 17n).toString();
const advice = 'The request may be out of date, so check that it still applies before acting and ask the sender if that is unclear.';
const line = label => `Discord request sent at 2026-09-01T12:00:00.000Z (${label}). ${advice}`;
const offers = [
  { name: 'fresh first offer', age: 5_000, repeat: false, expected: null },
  { name: 'late first offer', age: 601_000, repeat: false, expected: line('10 minutes ago, first offer') },
  { name: 'repeat offer', age: 120_000, repeat: true, expected: line('2 minutes ago, repeat offer') }
];

function withAge(text, offer, index) {
  if (!offer.expected) return text;
  const lines = text.split('\n');
  lines.splice(index, 0, offer.expected);
  return lines.join('\n');
}

function assertAge(text, offer) {
  assert.deepEqual(text.split('\n').filter(value => value.startsWith('Discord request sent at ')),
    offer.expected ? [offer.expected] : []);
}

function recordingCodex(f, packets, options) {
  return new CodexProvider({
    root: f.sessionRoot,
    async run(_command, packet) {
      packets.push(packet);
      return { status: COURIER_OUTCOMES.SUBMITTED };
    },
    ...options
  });
}

async function offerToListener(t, offer, notifyFor) {
  const f = listenerWakeFixture(t);
  f.enqueue(id);
  await f.replaceListener(notifyFor(f));
  if (offer.repeat) {
    assert.ok(f.state.claimDispatch(id).claimed);
    assert.equal(f.state.markSubmitted(id).state, 'submitted');
    await f.restartScan();
  } else {
    await f.trigger();
  }
  return f.state.getMessage(id);
}

function persistedCourierOffer(t, offer) {
  const f = fixture(t, { includeInitialAgent: false });
  const message = humanMessage(f, id, 'Forward the current request.');
  const input = { ...consumerInput(f, message), prompt: withAge(codexPrompt(message, null, null, { now: () => sent }), offer, 2) };
  assert.ok(f.state.claimDispatch(id).claimed);
  const pending = f.state.beginCourierAttempt(id, input);
  assert.equal(pending.accepted, true);
  const authorized = f.state.authorizeCourierAttempt(id, pending.attempt.attemptId, input);
  assert.equal(authorized.authorized, true);
  return { f, envelope: authorized.envelope };
}

for (const offer of offers) {
  test(`direct queue submission: ${offer.name}`, async t => {
    t.mock.method(Date, 'now', () => sent + offer.age);
    const f = fixture(t, { includeInitialAgent: false });
    const message = humanMessage(f, id, 'Check the current request.');
    const packets = [];
    const provider = recordingCodex(f, packets);
    const result = await provider.dispatch(message, offer.repeat ? { repeatOffer: true } : undefined);
    assert.equal(result.status, COURIER_OUTCOMES.SUBMITTED);
    assert.equal(packets.length, 1);
    const baseline = codexPrompt(message, null, null, { now: () => sent });
    assertAge(packets[0].text, offer);
    assert.deepEqual(packets[0], { threadId: message.nativeId, text: withAge(baseline, offer, 2) });
  });

  test(`socket listener notification: ${offer.name}`, async t => {
    t.mock.method(Date, 'now', () => sent + offer.age);
    const events = [];
    const message = await offerToListener(t, offer, () => event => events.push(event));
    assert.equal(events.length, 1);
    const { params } = events[0];
    assert.equal(params.meta.messageId, id);
    const baseline = claudeEvent(message, null, { now: () => sent }).content;
    assertAge(params.content, offer);
    assert.equal(params.content, withAge(baseline, offer, 1));
    assert.equal(params.offerAge ?? null, offer.expected);
  });

  test(`file-based listener payload: ${offer.name}`, async t => {
    t.mock.method(Date, 'now', () => sent + offer.age);
    const pointers = [];
    const message = await offerToListener(t, offer, f => {
      const stdout = new PassThrough();
      stdout.on('data', data => pointers.push(JSON.parse(data.toString())));
      const monitor = createMonitorMcp({ state: f.state, stateDir: f.dir, stdout });
      t.after(() => monitor.close());
      return event => monitor.notification(event);
    });
    assert.equal(pointers.length, 1);
    const payload = JSON.parse(fs.readFileSync(pointers[0].payloadPath, 'utf8'));
    assertAge(payload.instructions, offer);
    assert.equal(payload.content, messageRequest(message));
  });

  test(`courier admission envelope: ${offer.name}`, async t => {
    let now = sent;
    t.mock.method(Date, 'now', () => now);
    const { f, message } = createWatcherFixture(t, { messageId: id });
    if (offer.repeat) {
      const { claim } = beginPredecessor(f, message);
      assert.equal(retireByPublicRecovery(f, message, claim).retired, true);
    }
    const baseline = consumerInput(f, message).prompt;
    now = sent + offer.age;
    const calls = [];
    await consumerFor(f, { courierCalls: calls }).processAccepted(f.state.getMessage(id));
    assert.equal(calls.length, 1);
    const { envelope } = calls[0];
    assertAge(envelope.prompt, offer);
    const suffix = offer.repeat ? `\n\n[discord-courier-delivery-attempt:${envelope.attemptId}]` : '';
    assert.equal(envelope.prompt, withAge(baseline, offer, 2) + suffix);
    assert.equal(f.state.getCourierAttempt(id).attempt.envelope.prompt, envelope.prompt);
  });

  test(`courier parent inline input: ${offer.name}`, async t => {
    const { f, envelope } = persistedCourierOffer(t, offer);
    const packets = [];
    assert.equal((await recordingCodex(f, packets).dispatchCourier(envelope)).status, COURIER_OUTCOMES.SUBMITTED);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].threadId, envelope.courier.nativeId);
    const inputLine = packets[0].text.split('\n').find(value => value.startsWith('Tool input: '));
    assert.ok(inputLine, 'courier queue packet has an inline tool input');
    const input = JSON.parse(inputLine.slice('Tool input: '.length));
    assertAge(input.prompt, offer);
    assert.deepEqual(input, { ...envelope.recipient, prompt: envelope.prompt });
  });

  test(`courier parent program send: ${offer.name}`, async t => {
    const { f, envelope } = persistedCourierOffer(t, offer);
    const packets = [];
    const provider = recordingCodex(f, packets, { courierInputFor: () => ['courier-input'] });
    assert.equal((await provider.dispatchCourier(envelope)).status, COURIER_OUTCOMES.SUBMITTED);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].threadId, envelope.courier.nativeId);
    assert.ok(!packets[0].text.includes(envelope.prompt), 'the reader program carries no raw prompt');
    const fenced = /```javascript\n([\s\S]+)\n```/.exec(packets[0].text);
    assert.ok(fenced, 'courier queue packet has a JavaScript forwarding program');
    const sends = [];
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('tools', fenced[1])({
      async exec_command() {
        const input = f.state.readCourierInput(f.route.routeId, id, envelope.attemptId, envelope.courier.nativeId, f.dir);
        return { exit_code: 0, output: JSON.stringify(input) };
      },
      async mcp__codex_app__send_message_to_thread(input) {
        sends.push(input);
      }
    });
    assert.equal(sends.length, 1);
    assertAge(sends[0].prompt, offer);
    assert.deepEqual(sends[0], { ...envelope.recipient, prompt: envelope.prompt });
  });
}

'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const ts = require('typescript');
const { offerAgeLine } = require('../dist/native/offer-age');
const { claudeEvent, codexPrompt, CodexProvider, messageRequest } = require('../src/native');
const { createMonitorMcp } = require('../src/claude-monitor');
const { townHallChildAgentRequest } = require('../src/town-hall-child');
const { KINDS } = require('../src/agent-message');
const { createWatcherNotice } = require('../src/watcher-notice');
const { listenerWakeFixture, acknowledgeNotifications } = require('./helpers/claude-reoffer-fixture.cjs');
const { consumerFor, fixture, humanMessage } = require('./courier-route-fixture');

const sent = Date.parse('2026-09-01T12:00:00.000Z');
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const idAt = timestamp => (((BigInt(timestamp) - 1420070400000n) << 22n) | 17n).toString();
const id = idAt(sent);
const advice = 'The request may be out of date, so check that it still applies before acting and ask the sender if that is unclear.';
const expectedLine = (age, offer) => `Discord request sent at 2026-09-01T12:00:00.000Z (${age}, ${offer}). ${advice}`;

const offers = [
  ['fresh first offer', 5_000, false, null],
  ['first offer at the threshold', 10 * minute, false, null],
  ['first offer just past the threshold', 10 * minute + 1, false, expectedLine('10 minutes ago', 'first offer')],
  ['late first offer', 11 * minute, false, expectedLine('11 minutes ago', 'first offer')],
  ['repeat within one minute', 5_000, true, expectedLine('less than 1 minute ago', 'repeat offer')],
  ['two-minute repeat', 2 * minute, true, expectedLine('2 minutes ago', 'repeat offer')],
  ['one-hour repeat', hour, true, expectedLine('1 hour ago', 'repeat offer')],
  ['two-hour repeat', 2 * hour, true, expectedLine('2 hours ago', 'repeat offer')],
  ['two-day repeat', 2 * day, true, expectedLine('2 days ago', 'repeat offer')],
  ['44-day repeat', 44 * day, true, expectedLine('44 days ago', 'repeat offer')],
  ['90-day repeat', 90 * day, true, expectedLine('90 days ago', 'repeat offer')]
];

test('offer age uses the Discord posting time and strictly more than ten minutes for first offers', () => {
  for (const [name, age, repeatOffer, expected] of offers) {
    assert.equal(offerAgeLine(id, repeatOffer, () => sent + age), expected, name);
  }
});

test('unusable IDs and clocks cannot fabricate elapsed time', () => {
  for (const badId of ['0', '101', 'abc', '-123', `0${id}`, `${id}\n`, '18446744073709551616', '9'.repeat(400), undefined]) {
    assert.equal(offerAgeLine(badId, true, () => sent + day), null, badId);
  }
  assert.equal(offerAgeLine(id, true, () => NaN), null);
  assert.equal(offerAgeLine(idAt(Date.UTC(2120, 0, 1)), false, () => sent), null);
  assert.equal(offerAgeLine(id, true, () => sent - minute),
    expectedLine('age unavailable because the timestamp is ahead of the Gateway clock', 'repeat offer'));
});

const source = { guildId: '100', channelId: '101', provider: 'claude', nativeId: '11111111-1111-1111-1111-111111111111', generation: 1 };
const target = { ...source, channelId: '102', nativeId: '22222222-2222-2222-2222-222222222222' };
const message = { id, ...target, state: 'dispatching', workspace: '/tmp', content: 'Please check the current request.' };
const agent = { id: 'packet', kind: KINDS.REQUEST, source, target, replyTo: null, text: 'Check the implementation.' };
function watcherFor(provider) {
  return createWatcherNotice({
    armKey: 'arm', triggerKey: 'trigger', source: { ...target, channelId: source.channelId, provider },
    target: { ...target, provider }, text: 'A check finished.'
  });
}
const decisionResult = {
  qid: 'decision', questionGeneration: 'question-1', target: 'discord:100/102',
  canonicalSource: 'history', canonicalReference: 'history://decision', answer: 'Proceed',
  questionMessageId: idAt(sent - 90 * day), interactionId: id, selectedKey: 'yes'
};
const townHall = townHallChildAgentRequest({ source, target, id: 'packet-child' }, 'Check the town hall follow-up.');
const cases = {
  text: message,
  attachment: { ...message, attachments: [{ url: 'https://example.test/file.txt', filename: 'file.txt', contentType: 'text/plain', size: 42 }] },
  command: { ...message, content: '/cs' },
  request: { ...message, agentMessage: agent, agentRoute: target.channelId },
  result: { ...message, agentMessage: { ...agent, kind: KINDS.RESULT, replyTo: 'request' } },
  watcherClaude: { ...message, watcherNotice: watcherFor('claude') },
  watcherCodex: { ...message, provider: 'codex', watcherNotice: watcherFor('codex') },
  decision: { ...message, decisionResult },
  townHall: { ...message, agentMessage: townHall, agentRoute: target.channelId }
};

const baselineDigests = {
  text: [
    '4e1e185677cf5fe60da755b307982eefe9e3eab4ebb3e703410f5604e9189bb0',
    '6f2e49c682e7d12aa218e273b92beb268925e4e8acacb93aef59ed039589238e'
  ],
  attachment: [
    '5fe14cb0bafa893360f9e9c39c26c50d5344b93fa1cd2d5a60fa30956ebbf532',
    '6e537977f672191069935fe711992dbfda59d0c21b102ff8d7b62e41601b4e1d'
  ],
  command: [
    'e98ece5c8d023b6acc6bb217e9ddabe4a645bbc5871d4eee3becaa2244f8e2a3',
    '5676fdaf3a21749dbf9878be0faab11aefb54923fe779d462a9afa9c18d09068'
  ],
  request: [
    '47050781752bd5f80da5a2c19253e783a4174c013cb0ceaa0a5b651bfbf2e90f',
    '19a0c6cac3b7e49821b29484f3b17cce3f474ba5dea10b502f2ead59937f6751'
  ],
  result: [
    'cd532131d8a677eba4a2d7d7909b42eaa39b0f471fac00c0259d05a4d46c8786',
    '8be7cf2cdaf23d083024d64ff872842a7eaa7e4366ff56230235d7a35b2ebcca'
  ],
  watcherClaude: [
    'fee8e7e926dae2a7aa510c6f16e88ab596d64089493fb9b5781525e71036d9c2',
    'c060f5252336c40703c14e6db49632d0d9ada05151ac326d86138b8cebb32765'
  ],
  watcherCodex: [
    'cf5d1d96e26eeb8d77a030fbe2bb8fc1df696b3e815de03f1d26f2b287109c7f',
    'b6637bdc56dc8f7fc64d83d2586dfbf97d6cd228b4cd93a6c4543485e47f76f1'
  ],
  decision: [
    'd3472ca07a1d881efc129a90c5a7d57677dbe1c48cbb8035146075dcb4b0af93',
    '7a5d65cbf87c13a11668f647faea10805f2025c265c5a51f0b16a519754279d4'
  ],
  townHall: [
    '651af2b4ba01e4dec00439778bb1d7c71c30dc81584468eda2d99d8cc16cb0d1',
    'f8a3434b25ea66cba37ec39ba0ee9fed8805fdae405be3e3a6c9cfa8d4de05d8'
  ]
};

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

for (const [kind, input] of Object.entries(cases)) {
  test(`${kind} offer preserves the fresh payload and adds exactly one Gateway line`, () => {
    const previous = { ...input, id: 'synthetic-id' };
    const freshCodex = codexPrompt(previous).replaceAll(previous.id, id);
    const freshClaude = JSON.parse(JSON.stringify(claudeEvent(previous)).replaceAll(previous.id, id));
    assert.deepEqual([digest(freshCodex), digest(freshClaude)], baselineDigests[kind]);
    for (const [name, age, repeatOffer, expected] of offers) {
      const options = { repeatOffer, now: () => sent + age };
      const codex = codexPrompt(input, null, null, options);
      const claude = claudeEvent(input, null, options);
      assert.equal(codex, expected ? insertLine(freshCodex, expected, 2) : freshCodex, `Codex: ${name}`);
      assert.deepEqual(claude, expected ? {
        ...freshClaude, content: insertLine(freshClaude.content, expected, 1), offerAge: expected
      } : freshClaude, `Claude: ${name}`);
    }
  });
}

function insertLine(text, line, index) {
  const lines = text.split('\n');
  lines.splice(index, 0, line);
  return lines.join('\n');
}

test('a lookalike sender line stays in the request body', () => {
  const senderText = expectedLine('90 days ago', 'repeat offer');
  const input = { ...message, content: senderText };
  const expected = expectedLine('11 minutes ago', 'first offer');
  const options = { now: () => sent + 11 * minute };
  const codex = codexPrompt(input, null, null, options);
  const claude = claudeEvent(input, null, options);
  assert.equal(codex.split('\n')[2], expected);
  assert.equal(claude.offerAge, expected);
  for (const text of [codex, claude.content]) assert.ok(text.endsWith(`\n\n${senderText}`), text);
});

test('Codex native dispatch renders a repeat with the current clock even after clock rollback', async t => {
  const f = fixture(t, { includeInitialAgent: false });
  let clock = sent + 5_000;
  t.mock.method(Date, 'now', () => clock);
  const texts = [];
  const provider = new CodexProvider({ root: f.sessionRoot, async run(_command, { text }) {
    texts.push(text);
    return { status: 'submitted' };
  } });
  const input = humanMessage(f, id, message.content);
  await provider.dispatch(input);
  clock = sent - minute;
  await provider.dispatch(input, { repeatOffer: true });
  const age = expectedLine('age unavailable because the timestamp is ahead of the Gateway clock', 'repeat offer');
  assert.deepEqual(texts, [codexPrompt(input), insertLine(codexPrompt(input), age, 2)]);
});

test('the Monitor uses Gateway metadata and gives a changed offer its own immutable payload', async t => {
  const f = listenerWakeFixture(t);
  let clock = sent + 5_000;
  t.mock.method(Date, 'now', () => clock);
  f.enqueue(id);
  const pointers = [];
  const replaceMonitor = async () => {
    const stdout = new PassThrough();
    stdout.on('data', data => pointers.push(JSON.parse(data.toString())));
    const mcp = createMonitorMcp({ state: f.state, stateDir: f.dir, stdout });
    t.after(() => mcp.close());
    await f.replaceListener(event => mcp.notification(event));
  };
  await replaceMonitor();
  await f.trigger();
  const initial = fs.readFileSync(pointers[0].payloadPath, 'utf8');
  assert.doesNotMatch(JSON.parse(initial).instructions, /Discord request sent at/);

  clock = sent + 2 * minute;
  await replaceMonitor();
  await f.trigger();
  assert.equal(pointers.length, 2, 'replacement notification must reference its own payload');
  const second = JSON.parse(fs.readFileSync(pointers[1].payloadPath, 'utf8'));
  assert.equal(second.instructions, `${JSON.parse(initial).instructions}\n${expectedLine('2 minutes ago', 'repeat offer')}`);
  assert.equal(second.content, messageRequest(f.state.getMessage(id)));
  assert.notEqual(pointers[1].payloadPath, pointers[0].payloadPath);
  assert.equal(fs.readFileSync(pointers[0].payloadPath, 'utf8'), initial);
});

test('a restart re-offers a 90-day-old submitted request and acknowledgment fences the next offer', async t => {
  const f = listenerWakeFixture(t);
  const old = idAt(sent);
  t.mock.method(Date, 'now', () => sent + 90 * day);
  const events = [];
  await f.replaceListener(event => events.push(event));
  f.enqueue(old);
  assert.ok(f.state.claimDispatch(old).claimed);
  assert.equal(f.state.markSubmitted(old).state, 'submitted');

  await f.restartScan();
  assert.deepEqual(events.map(event => event.params.meta.messageId), [old]);
  assert.equal(events[0].params.content.split('\n')[1], expectedLine('90 days ago', 'repeat offer'));
  assert.equal(f.state.getMessage(old).state, 'submitted');
  assert.deepEqual(acknowledgeNotifications(f.state, [old]), [{ recorded: true, duplicate: false }]);
  await f.replaceListener(event => events.push(event));
  await f.restartScan();
  assert.equal(events.length, 1);
});

test('courier admission freezes the age inside the existing exact parent payload', async t => {
  const f = fixture(t, { includeInitialAgent: false });
  const input = humanMessage(f, id, message.content);
  let clock = sent + 11 * minute;
  t.mock.method(Date, 'now', () => clock);
  const courierCalls = [];
  await consumerFor(f, { courierCalls, dispatchCourier() {
    clock = sent + 12 * minute;
    return { status: 'submitted' };
  } }).processAccepted(input);
  assert.equal(courierCalls.length, 1);
  const { envelope } = courierCalls[0];
  assert.equal(envelope.prompt.split('\n')[2], expectedLine('11 minutes ago', 'first offer'));
  assert.equal(f.state.getCourierAttempt(id).attempt.envelope.prompt, envelope.prompt);
  assert.equal(f.state.getCourierAttempt(id).outcome.outcome, 'submitted');
});

test('the courier keeps an otherwise admissible prompt that has no space for an extra line', () => {
  const base = codexPrompt(message, null, null, { now: () => sent + 5_000 });
  assert.equal(codexPrompt(message, null, null, { now: () => sent + day, maxLength: base.length }), base);
});

test('Claude preserves the event when duplicating the age for Monitor would exceed the listener limit', () => {
  const baseLength = JSON.stringify(claudeEvent({ ...message, content: '' }, null, { now: () => sent })).length;
  const input = { ...message, content: 'x'.repeat(20000 - baseLength) };
  const original = claudeEvent(input, null, { now: () => sent + 5_000 });
  assert.equal(JSON.stringify(original).length, 20000);
  assert.deepEqual(claudeEvent(input, null, { now: () => sent + day }), original);
});

test('every native delivery text and transport writer is accounted for', () => {
  const root = path.resolve(__dirname, '../src');
  const calls = [];
  const names = new Set([
    'codexPrompt', 'claudeEvent', 'messageRequest', 'monitorEvent', 'watcherNoticePrompt', 'courierForwardingPrompt',
    'dispatchCourier', 'notification', 'writePayloadFile', 'offerAgeLine'
  ]);
  const providerSinks = new Set(['this.run', 'this.post']);
  for (const name of fs.readdirSync(root, { recursive: true })) {
    if (!/\.[jt]s$/.test(name)) continue;
    const source = ts.createSourceFile(name, fs.readFileSync(path.join(root, name), 'utf8'), ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const callee = ts.isPropertyAccessExpression(expression) ? expression.name.text : expression.getText(source);
        const receiver = ts.isPropertyAccessExpression(expression) ? expression.expression.getText(source) : '';
        const sink = `${receiver}.${callee}`;
        if (names.has(callee) || providerSinks.has(sink)) calls.push(`${name}: ${callee}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  assert.deepEqual(calls.sort(), [
    'claude-channel.ts: notification',
    'claude-monitor.js: messageRequest',
    'claude-monitor.js: monitorEvent',
    'claude-monitor.js: writePayloadFile',
    'discord/surface-consumer.js: codexPrompt',
    'discord/surface-consumer.js: dispatchCourier',
    'native/claude-provider.ts: claudeEvent',
    'native/claude-provider.ts: post',
    'native/claude-provider.ts: post',
    'native/codex-provider.ts: codexPrompt',
    'native/codex-provider.ts: courierForwardingPrompt',
    'native/codex-provider.ts: courierForwardingPrompt',
    'native/codex-provider.ts: run',
    'native/codex-provider.ts: run',
    'native/prompts.ts: messageRequest',
    'native/prompts.ts: messageRequest',
    'native/prompts.ts: offerAgeLine',
    'native/prompts.ts: offerAgeLine',
    'native/prompts.ts: watcherNoticePrompt'
  ]);
});

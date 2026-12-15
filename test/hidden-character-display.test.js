'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { KINDS } = require('../src/agent-message');
const { agentMessagePreview } = require('../src/agent-presentation');
const { decisionTransportFailure } = require('../src/discord-interaction');
const { runBoundedSpark } = require('../src/liaison-process');
const { moduleChangedError, moduleLoadError } = require('../dist/decision-canonical/module-loader');
const { processFailureReason } = require('../dist/decision-canonical/process');
const { planTownHallRoomParts } = require('../dist/peer/town-hall-room-parts');

const inlineExamples = [
  ['\r\n', ' ', ' '],
  ['\t', ' ', ' '],
  ['\v\f', ' ', ' '],
  ['\u0000', '\\u0000', '\\u0000'],
  ['\u007f', '\\u007f', '\\u007f'],
  ['\u009b', '\\u009b', '\\u009b'],
  ['\u200b', '\\u200b', '\\u200b'],
  ['\u202e', '\\u202e', '\\u202e'],
  ['\u2028', ' ', '\\u2028'],
  ['\u2029', ' ', '\\u2029'],
  ['\u00a0', ' ', '\u00a0'],
  ['\ufeff', '\\ufeff', '\\ufeff'],
  ['\u{e0001}', '\\udb40\\udc01', '\\udb40\\udc01'],
];

const previewPrefix = 'Agent request from codex to claude: ';
function preview(text) {
  return agentMessagePreview({ kind: KINDS.REQUEST, source: { provider: 'codex' }, target: { provider: 'claude' }, text });
}

test('attachment previews escape hidden characters and preserve inline whitespace handling', () => {
  assert.deepEqual(
    [...inlineExamples.map(([input]) => preview('a' + input + 'b')), preview('\ufeff\u200b\u202e')],
    [...inlineExamples.map(([, expected]) => previewPrefix + 'a' + expected + 'b'), previewPrefix + '\\ufeff\\u200b\\u202e'],
  );
});

test('decision transport reasons distinguish invisible characters and preserve error classification', () => {
  const errors = inlineExamples.map(([input]) => new Error('a' + input + 'b'));
  assert.deepEqual(errors.map(error => decisionTransportFailure(error).reason),
    inlineExamples.map(([, , expected]) => 'a' + expected + 'b'));
  assert.equal(decisionTransportFailure({ message: '\ufeff\u2028' }).reason, '\\ufeff\\u2028');
  assert.equal(decisionTransportFailure({ message: 'ab' }).reason, 'ab');
  assert.equal(decisionTransportFailure({ message: 'a\u200bb' }).reason, 'a\\u200bb');
  assert.equal(decisionTransportFailure({ message: ' \t\n ' }).reason, 'Discord request failed without a reason');
  assert.equal(decisionTransportFailure(new Error()).reason, 'Error');
  assert.deepEqual(decisionTransportFailure({ status: 403, outcome: 'rejected', message: '\u200b' }),
    { outcome: 'rejected', reason: 'Discord HTTP 403' });
  assert.deepEqual(decisionTransportFailure({ code: 429, message: '\u200b' }),
    { outcome: 'rate_limited', reason: 'Discord rate limited the request' });
});

test('the preview limit applies after escaping and keeps escape tokens and code points whole', () => {
  const cases = [
    [234, '\u200b', '\\u200b'],
    [233, '\u200bmore', '\\u200b…'],
    [234, '\u200bmore', '…'],
    [238, '😀more', '…'],
    [230, '\u{e0001}more', '…'],
  ];
  assert.deepEqual(cases.map(([length, rest]) => preview('a'.repeat(length) + rest)),
    cases.map(([length, , rest]) => previewPrefix + 'a'.repeat(length) + rest));
  assert.equal(preview('\u202e'.repeat(100_000)), previewPrefix + '\\u202e'.repeat(39) + '…');
});

test('the transport reason limit applies after escaping and never splits a code point', () => {
  const cases = [
    [194, '\u200bmore', '\\u200b'],
    [195, '\u200bmore', ''],
    [199, '😀more', ''],
    [190, '\u{e0001}more', ''],
  ];
  assert.deepEqual(cases.map(([length, rest]) => decisionTransportFailure({ message: 'a'.repeat(length) + rest }).reason),
    cases.map(([length, , rest]) => 'a'.repeat(length) + rest));
  assert.equal(decisionTransportFailure({ message: '\u202e'.repeat(100_000) }).reason, '\\u202e'.repeat(33));
});

const examples = [
  ['JSON control', '\t', '\\t', ''],
  ['C1 control', '\u009b', '\\u009b', ''],
  ['direction override', '\u202e', '\\u202e', ''],
  ['left-to-right mark', '\u200e', '\\u200e', ''],
  ['right-to-left mark', '\u200f', '\\u200f', ''],
  ['zero-width space', '\u200b', '\\u200b', ''],
  ['line separator', '\u2028', '\\u2028', ''],
  ['paragraph separator', '\u2029', '\\u2029', ''],
  ['supplementary format character', '\u{e0001}', '\\udb40\\udc01', ''],
  ['backtick', '\u0060', '\u0060', '\u0060'],
  ['plain text', 'plain', 'plain', 'plain'],
];

function refusedModel(model) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const event = {
    type: 'turn.failed',
    error: { message: "The '" + model + "' model is not supported when using Codex with a ChatGPT account." },
  };
  return runBoundedSpark({
    timeoutMs: 1000,
    spawnProcess() {
      queueMicrotask(() => {
        child.stdout.end(JSON.stringify(event) + '\n');
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child;
    },
  });
}

function roomParts(text) {
  return planTownHallRoomParts({
    broadcastId: 'b1',
    deadlineAt: null,
    townHall: { guildId: '100', channelId: '900' },
    source: {
      guildId: '100', channelId: '200', provider: 'codex',
      nativeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', generation: 1,
    },
    recipients: [{
      guildId: '100', channelId: '300', provider: 'codex',
      nativeId: '11111111-1111-4111-8111-aabbccddeeff', generation: 1,
    }],
    text,
  }).parts;
}

for (const [label, value, escaped, stripped] of examples) {
  const text = 'a' + value + 'b';
  test('display escapes the expected bytes for ' + label, async () => {
    const refusal = await refusedModel(text);
    assert.equal(refusal.reason, 'model-unavailable');
    assert.equal(refusal.guidance, "Your account cannot use the command's default model " +
      '"a' + escaped + 'b". Set DISCORD_SURFACE_LIAISON_MODEL to a model your account can use.');

    const executable = '/example/' + text;
    const displayedPath = '"/example/a' + escaped + 'b"';
    const missing = moduleLoadError(executable, 'DISCORD_SURFACE_QUESTION_MODULE:file not found\n');
    assert.ok(missing.message.startsWith('Question module unavailable at ' + displayedPath + ' (file not found).'));
    assert.equal(moduleChangedError(executable).displayedPath, displayedPath);

    const roomEscape = label === 'backtick' ? '\\u0060' : escaped;
    const [part] = roomParts(text);
    const document = part.content.split('\n')[4];
    assert.ok(document.includes('"text":"a' + roomEscape + 'b"'), document);
    assert.equal(JSON.parse(document).text, text);
  });

  test('decision stderr displays the expected bytes for ' + label, () => {
    const failure = processFailureReason('register', 'failed', {
      exitCode: 1, signal: null, error: null, stderr: 'Error: ' + text,
    });
    assert.equal(failure, 'register exited with status 1: Error: a' + stripped + 'b');
  });
}

test('Town hall keeps the same bytes and part IDs at the 2,000-unit boundary', () => {
  const text = 'plain\t\u009b\u202e\u200b\u2028\u2029\u0060' + 'A'.repeat(1575) + '\u{e0001}' + 'B'.repeat(300);
  const parts = roomParts(text);
  assert.deepEqual(parts.map(({ partId, content }) => [
    partId, content.length, createHash('sha256').update(content).digest('hex'),
  ]), [
    ['townhall_room_a63c485395685b6d05f14d566b6f7ddc68ef43c62a9e7150cfdab18b866ff72a', 2000,
      '60c1056188911eeff126a3907b708cefbb2be17d038e1c7b1d78381ff7276240'],
    ['townhall_room_919265f89c47a3eb79a33b715f3946a712368ead83c44a6de8c37993ce095bc2', 794,
      'ab09d2a4106162ac28703d13105f009b346b3d4aa95caebfc654728d13e08a64'],
  ]);
  assert.ok(parts[1].content.split('\n')[4].startsWith('\\udb40\\udc01B'));
});

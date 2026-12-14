'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { runBoundedSpark } = require('../src/liaison-process');
const { moduleChangedError, moduleLoadError } = require('../dist/decision-canonical/module-loader');
const { processFailureReason } = require('../dist/decision-canonical/process');
const { planTownHallRoomParts } = require('../dist/peer/town-hall-room-parts');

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

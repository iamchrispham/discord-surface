'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const READ = /[\w$\])]\??\.attachments\b/g;

// Every read of a message's attachments under src, by file. Which attachments a session is shown is answered only by
// sessionAttachments in src/voice-message.js, so a new read must say here why it is not a session payload.
const READS = {
  'src/agent-attachment.ts': [2, 'an incoming bot packet before intake'],
  'src/claude-channel.ts': [2, 'the Claude event, built by claudeEvent from the owner'],
  'src/claude-monitor.js': [2, 'the incoming channel event, and the payload event the owner filled'],
  'src/discord.js': [1, 'the Discord library message at intake'],
  'src/discord/operator-town-hall.js': [2, 'a Town Hall input and its saved record before intake'],
  'src/discord/surface-consumer.js': [7, 'intake input and a stored agent attachment'],
  'src/forwarded-message.ts': [4, 'forwarded snapshots, shown as quoted material'],
  'src/native/prompts.ts': [2, 'the Claude event the owner filled, and forwarded material'],
  'src/state/message-intake.js': [1, 'intake input'],
  'src/state/message-read.js': [1, 'the stored row a message is read from'],
  'src/state/town-hall-journal/held-children.ts': [2, 'a held Town Hall copy before intake'],
  'src/voice-message.js': [3, 'the owner, and the voice checks of a Discord message'],
  'src/voice-transcript/queue.js': [1, 'the message read again by id for its recording link'],
  'src/voice-transcript/store.js': [2, 'the stored recording the transcription job downloads']
};
const OWNER_CALLERS = ['src/native/prompts.ts', 'src/claude-monitor.js', 'src/state/courier-route/envelope.ts'];

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

test('every read of a message\'s attachments under src is listed, and session payloads ask the one owner', () => {
  const found = {};
  for (const file of sourceFiles(SRC)) {
    const count = (fs.readFileSync(file, 'utf8').match(READ) ?? []).length;
    if (count) found[path.relative(ROOT, file)] = count;
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(READS).map(([file, [count]]) => [file, count])));
  for (const file of OWNER_CALLERS) {
    assert.match(fs.readFileSync(path.join(ROOT, file), 'utf8'), /sessionAttachments\(message\)/, `${file} does not ask the owner`);
  }
});

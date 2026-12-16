'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SurfaceState } = require('../../src/state');
const { recordTicketThreadOpened, TICKET_THREAD_RECEIPT_KINDS } = require('../../src/state/ticket-threads');

const CLI = path.join(__dirname, '../../src/cli.js');
const NATIVE = '9caa5d21-2169-429d-918b-5f08651b5dbd';

function runThreadOpen(t, retryMs, preload = 'thread-open-rate-limit.cjs') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-open-812-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'surface.sqlite');
  const secretFile = path.join(dir, 'fixture.secret');
  const trace = path.join(dir, 'trace.jsonl');
  fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fixture-token\n', { mode: 0o600 });
  const state = new SurfaceState(db);
  let binding;
  try {
    state.setConfig({ operatorId: '3000', guildId: '4000', secretFile });
    state.bind({ channelId: '1000', guildId: '4000', provider: 'codex', nativeId: NATIVE,
      workspace: dir, conductorId: 'conductor', repoKey: 'repo' }, { intakeCutoff: '0' });
    binding = state.getBinding('1000');
    state.enrollThread({ threadId: '2000', parentChannelId: '1000', guildId: '4000', adoptionCutoff: '2000' }, binding);
    recordTicketThreadOpened(state, binding, { ticket: 'TEST-812', threadId: '2000', created: true });
  } finally {
    state.close();
  }

  const child = spawnSync(process.execPath, ['--require', path.join(__dirname, preload), CLI, 'thread-open',
    '--state-dir', dir, '--db', db, '--channel-id', '1000', '--native-id', NATIVE,
    '--generation', String(binding.generation), '--ticket', 'TEST-812'], {
    cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir,
      DISCORD_812_RETRY_MS: String(retryMs), DISCORD_812_TRACE: trace }
  });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  assert.ok(child.stdout.endsWith('}\n'), 'the CLI must write the complete JSON line');
  const result = JSON.parse(child.stdout);
  assert.equal(result.ticket, 'TEST-812');
  assert.equal(result.threadId, '2000');
  assert.equal(result.parentChannelId, '1000');
  assert.equal(result.created, false);
  assert.equal(result.gatewayWake, null);
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const finishedState = new SurfaceState(db);
  try {
    const claims = finishedState.db.prepare(`SELECT json_extract(detail, '$.claimId') AS id FROM receipts
      WHERE kind IN (?, ?) ORDER BY id`).all(TICKET_THREAD_RECEIPT_KINDS.OPEN_CLAIMED, TICKET_THREAD_RECEIPT_KINDS.OPEN_RELEASED);
    assert.equal(claims.length, 2, 'the CLI must release its ticket-open claim before exit');
    assert.equal(claims[0].id, claims[1].id);
  } finally {
    finishedState.close();
  }
  return { events, membership: result.operatorMembership };
}

module.exports = { runThreadOpen };

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SurfaceState } = require('../../src/state');

const EPOCH = Date.parse('2026-12-15T16:00:00Z');
const TIMESTAMP = new Date(EPOCH).toISOString();
const channelId = i => String(1000 + i);
const nativeId = i => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
const messages = [
  ['submitted', 68], ['accepted', 3], ['replied', 2229],
  ['agent_handled_without_post', 1443], ['rejected', 663], ['reply_failed', 1]
];
const receipts = [
  ['binding-readiness', 759010], ['thread-boundary', 38905], ['intake-boundary', 34648],
  ['dispatching', 20130], ['intake-rejected', 17653], ['dispatch-not-submitted', 16344],
  ['direct-post-outcome', 10304], ['direct-post-attempt', 10176],
  ['intake-checkpoint', 3300], ['native-ack', 3000], ['reply-sent', 2900],
  ['ordinary-handoff', 36], ['accepted', 4400], ['submitted', 4400],
  ['recovery-unavailable', 4400], ['reply-part-sent', 4400], ['reply-attempt', 4400],
  ['intake-baseline', 4400], ['rebound', 4400], ['unbound', 3100]
];

function seedBindings(state, dir) {
  const db = state.db;
  const binding = db.prepare(`INSERT INTO bindings
    (channel_id, guild_id, provider, native_id, workspace, session_root, readiness, generation, active, updated_at)
    VALUES (?, 'guild', 'codex', ?, ?, ?, ?, 1, ?, ?)`);
  const watermark = db.prepare(`INSERT INTO intake_watermarks
    (channel_id, guild_id, last_seen_id, recovered_through_id, state, detail, updated_at)
    VALUES (?, 'guild', '100', '100', ?, ?, ?)`);
  const enrollment = db.prepare(`INSERT INTO thread_enrollments
    (thread_id, parent_channel_id, guild_id, state, active, adopted_through_id, last_seen_id, recovered_through_id, created_at, updated_at)
    VALUES (?, ?, 'guild', 'ready', ?, '100', '100', '100', ?, ?)`);
  for (let i = 0; i < 18; i++) {
    const readiness = i < 10 || i >= 15 ? 'ready' : i < 14 ? 'unavailable' : 'pending';
    binding.run(channelId(i), nativeId(i), dir, dir, readiness, Number(i < 15), TIMESTAMP);
    watermark.run(channelId(i), readiness, 'Synthetic boundary', TIMESTAMP);
  }
  for (let i = 0; i < 51; i++) {
    enrollment.run(String(3000 + i), channelId(i % 18), Number(i % 18 < 10), TIMESTAMP, TIMESTAMP);
    if (i < 6) watermark.run(String(3000 + i), 'ready', 'Synthetic boundary', TIMESTAMP);
  }
}

function seedMessages(db, dir, waiting) {
  const message = db.prepare(`INSERT INTO messages
    (discord_id, guild_id, channel_id, delivery_channel_id, author_id, content,
    provider, native_id, workspace, generation, state, created_at, updated_at)
    VALUES (?, 'guild', ?, ?, 'operator', 'Synthetic message', 'codex', ?, ?, 1, ?, ?, ?)`);
  let id = 10000;
  for (const [status, count] of messages) {
    for (let i = 0; i < count; i++, id++) {
      const owner = status === 'accepted' ? 7 + i : i % 7;
      message.run(String(id), channelId(owner), channelId(owner), nativeId(owner), dir,
        !waiting && ['accepted', 'submitted'].includes(status) ? 'rejected' : status, TIMESTAMP, TIMESTAMP);
    }
  }
  const part = db.prepare(`INSERT INTO reply_parts
    (discord_id, part_index, content, nonce, state, message_id, updated_at)
    VALUES (?, ?, 'Synthetic reply', ?, 'sent', ?, ?)`);
  for (let i = 0; i < 2493; i++) {
    part.run(String(10071 + i % 2229), Math.floor(i / 2229), `nonce-${i}`, String(20000 + i), TIMESTAMP);
  }
}

function seedReceipts(db, scale) {
  const insert = db.prepare(`INSERT INTO receipts (kind, detail, created_at) VALUES (?, ?, ?)`);
  for (const [kind, fullCount] of receipts) {
    for (let i = 0; i < Math.floor(fullCount * scale); i++) {
      const detail = { channelId: channelId(i % 18), generation: 0, messageId: String(40000 + i),
        nonce: `seed-${i}`, sample: 'Synthetic receipt data. '.repeat(16) };
      insert.run(kind, JSON.stringify(detail), TIMESTAMP);
    }
  }
}

function seedLiveWaitingShape(state, dir) {
  const old = new Date(EPOCH - 8 * 86_400_000).toISOString();
  const oldest = new Date(EPOCH - 65 * 86_400_000).toISOString();
  const submittedOwners = [...Array(60).fill(7), 0, 0, 0, 10, 10, 11, 11, 12];
  const bindingStatus = i => i === 14 ? 'pending' : [7, 8, 9, 15].includes(i) ? 'unavailable' : 'ready';
  const provider = i => i < 10 ? 'claude' : 'codex';
  const endpoint = i => i < 10 ? path.join(dir, `${i}.sock`) : null;
  const file = i => path.join(dir, `rollout-${nativeId(i)}.jsonl`);
  const setReadiness = state.db.prepare('UPDATE bindings SET readiness=? WHERE channel_id=? AND readiness<>?');
  const setWatermark = state.db.prepare('UPDATE intake_watermarks SET state=? WHERE channel_id=? AND state<>?');
  const keepReadiness = () => state.transaction(() => {
    for (let i = 0; i < 16; i++) {
      const status = bindingStatus(i);
      setReadiness.run(status, channelId(i), status);
      setWatermark.run(status, channelId(i), status);
    }
  });
  state.transaction(() => {
    const binding = state.db.prepare('UPDATE bindings SET provider=?, endpoint=?, active=? WHERE channel_id=?');
    for (let i = 0; i < 18; i++) binding.run(provider(i), endpoint(i), Number(i < 16), channelId(i));
    const message = state.db.prepare(`UPDATE messages SET channel_id=?, delivery_channel_id=?, native_id=?,
      provider=?, endpoint=?, created_at=?, updated_at=?, observer_cursor=? WHERE discord_id=?`);
    for (const [position, owner] of [...submittedOwners, 1, 8, 9].entries()) {
      const timestamp = position === 67 ? TIMESTAMP : position === 68 ? oldest : old;
      const cursor = [10, 11].includes(owner) ? JSON.stringify({ file: file(owner), offset: 0, since: EPOCH, tail: '' }) : null;
      message.run(channelId(owner), channelId(owner), nativeId(owner), provider(owner), endpoint(owner),
        timestamp, timestamp, cursor, String(10000 + position));
    }
  });
  keepReadiness();
  for (const index of [10, 11]) {
    fs.writeFileSync(file(index), JSON.stringify({ timestamp: old, type: 'session_meta', payload: { id: nativeId(index), cwd: dir } }) + '\n');
  }
  return { bindingStatus, keepReadiness, file };
}

function createIdleStore(dir, { waiting = true, scale = 1, empty = false, history = true } = {}) {
  const state = new SurfaceState(path.join(dir, '760-idle.sqlite'), { machineIdReader: () => 'fake-machine' });
  try {
    const secretFile = path.join(dir, '760-discord.env');
    fs.writeFileSync(secretFile, 'DISCORD_TOKEN=fake-token\n', { mode: 0o600 });
    state.setConfig({ operatorId: 'operator', guildId: 'guild', secretFile });
    if (!empty) state.transaction(() => {
      seedBindings(state, dir);
      if (history) seedMessages(state.db, dir, waiting);
      const meta = state.db.prepare('INSERT INTO meta VALUES (?, ?)');
      for (let i = 0; i < 3; i++) meta.run(`synthetic-${i}`, 'sample');
      seedReceipts(state.db, scale);
    });
    return { state, secretFile };
  } catch (error) {
    state.close();
    throw error;
  }
}

module.exports = { EPOCH, channelId, createIdleStore, nativeId, seedLiveWaitingShape };

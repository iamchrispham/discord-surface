'use strict';

const { planTownHallBroadcast } = require('../dist/peer/town-hall-plan');

const BOUND_AT = '2026-01-01T00:00:00.000Z';

// A machine-scoped broadcast is refused unless its source and recipients have a current route
// in the sending store, so custody suites bind the participants their input names.
function bindTownHallParticipants(state, input) {
  let plan;
  try {
    plan = planTownHallBroadcast(input);
  } catch {
    return;
  }
  const config = state.db.prepare('INSERT OR IGNORE INTO config(key, value) VALUES(?, ?)');
  config.run('guildId', plan.source.guildId);
  config.run('operatorId', '1');
  config.run('secretFile', '/nonexistent/town-hall-fixture-secret');
  const bind = state.db.prepare(`INSERT INTO bindings(channel_id, guild_id, provider, native_id, workspace,
    readiness, generation, active, updated_at) VALUES(?, ?, ?, ?, ?, 'ready', ?, 1, ?)
    ON CONFLICT(channel_id) DO UPDATE SET guild_id=excluded.guild_id, provider=excluded.provider,
      native_id=excluded.native_id, readiness='ready', generation=excluded.generation, active=1`);
  const enroll = state.db.prepare(`INSERT OR IGNORE INTO thread_enrollments
    (thread_id, parent_channel_id, guild_id, state, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?)`);
  for (const address of [plan.source, ...plan.recipients.map(recipient => recipient.target)]) {
    const parentChannelId = `9${address.channelId}`;
    bind.run(parentChannelId, address.guildId, address.provider, address.nativeId, '/tmp/town-hall-fixture', address.generation, BOUND_AT);
    enroll.run(address.channelId, parentChannelId, address.guildId, BOUND_AT, BOUND_AT);
  }
}

function createLocalTownHallBroadcast(state, input) {
  bindTownHallParticipants(state, input);
  return state.createTownHallBroadcast(input);
}

module.exports = { bindTownHallParticipants, createLocalTownHallBroadcast };

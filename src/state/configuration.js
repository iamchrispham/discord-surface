'use strict';

const { randomUUID } = require('node:crypto');
const TOWN_HALL_POSITION_KEY = 'operator-town-hall:position';

function assertNotTownHall(state, channelId, BindingError) {
  const room = state.db.prepare("SELECT value FROM config WHERE key='townHallChannelId'").get();
  if (room?.value === channelId) throw new BindingError('channel is configured as the town hall');
}

function createConfigurationHandlers({ assertText, BindingError }) { function setConfig(values) {
    const allowed = ['operatorId', 'guildId', 'secretFile', 'codexCategoryId', 'claudeCategoryId'];
    const current = this.getConfig();
    const merged = { ...current };
    for (const key of allowed) {
      if (values[key] !== undefined) merged[key] = values[key];
      if (merged[key] !== undefined) assertText(merged[key], key, 4096);
    }
    for (const key of ['operatorId', 'guildId', 'secretFile']) {
      if (!merged[key]) throw new BindingError(`surface is not configured: missing ${key}`);
    }
    const townHall = values.townHallChannelId;
    if (townHall !== undefined && townHall !== 'none' && (typeof townHall !== 'string' || !/^\d{1,20}$/.test(townHall))) {
      throw new BindingError('town hall channel ID must be a Discord channel ID or none');
    }
    return this.transaction(() => {
      const previous = current.townHallChannelId || townHall !== undefined ? this.getConfig() : current;
      if (townHall === 'none') delete merged.townHallChannelId;
      else if (townHall !== undefined) merged.townHallChannelId = townHall;
      else if (previous.townHallChannelId) merged.townHallChannelId = previous.townHallChannelId;
      else delete merged.townHallChannelId;
      const channelId = merged.townHallChannelId;
      if (channelId && (this.getBinding(channelId)?.active || this.getThreadEnrollment(channelId)?.active)) {
        throw new BindingError('town hall channel is already bound to a session');
      }
      const stmt = this.db.prepare('INSERT INTO config(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      for (const [key, value] of Object.entries(merged)) if (allowed.includes(key)) stmt.run(key, value);
      if (channelId && (channelId !== previous.townHallChannelId || previous.guildId !== merged.guildId ||
          previous.operatorId !== merged.operatorId)) {
        stmt.run('townHallChannelId', channelId);
        this.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(TOWN_HALL_POSITION_KEY, JSON.stringify({ activation: randomUUID(), channelId, guildId: merged.guildId,
            operatorId: merged.operatorId, startedAt: Date.now(), after: null }));
      } else if (!channelId && previous.townHallChannelId) {
        this.db.prepare("DELETE FROM config WHERE key='townHallChannelId'").run();
        this.db.prepare('DELETE FROM meta WHERE key=?').run(TOWN_HALL_POSITION_KEY);
      }
      this.receipt(null, 'configured', { guildId: merged.guildId, operatorId: merged.operatorId });
      return merged;
    });
  }
function getConfig() {
    const rows = this.db.prepare('SELECT key, value FROM config').all();
    return Object.fromEntries(rows.map(row => [row.key, row.value]));
  }
function requireConfig() {
    const config = this.getConfig();
    for (const key of ['operatorId', 'guildId', 'secretFile']) {
      if (!config[key]) throw new BindingError(`surface is not configured: missing ${key}`);
    }
    return config;
  } return { setConfig, getConfig, requireConfig }; } module.exports = { createConfigurationHandlers, TOWN_HALL_POSITION_KEY, assertNotTownHall };

'use strict';

const { randomUUID } = require('node:crypto');
const { speechEngineSection } = require('../voice-transcript/engine');

const DECISION_RESEARCH_BUTTON = Object.freeze({ ON: 'on', OFF: 'off' });

function effectiveDecisionResearchButton(config) {
  return config.decisionResearchButton ?? DECISION_RESEARCH_BUTTON.ON;
}

function loadTownHallMeta() {
  return require('../../dist/state/town-hall-journal/held-children');
}

function assertNotTownHall(state, channelId, BindingError) {
  const room = state.db.prepare("SELECT value FROM config WHERE key='townHallChannelId'").get();
  if (room?.value === channelId) throw new BindingError('channel is configured as the town hall');
}

function createConfigurationHandlers({ assertText, BindingError }) { function setConfig(values, { initializeDecisionResearchButton = false } = {}) {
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
    const researchButton = values.decisionResearchButton;
    if (researchButton !== undefined && !Object.values(DECISION_RESEARCH_BUTTON).includes(researchButton)) {
      throw new BindingError('--decision-research-button must be on or off');
    }
    if (townHall !== undefined && townHall !== 'none' && (typeof townHall !== 'string' || !/^\d{1,20}$/.test(townHall))) {
      throw new BindingError('town hall channel ID must be a Discord channel ID or none');
    }
    const speechEngine = values.speechEngine === undefined || values.speechEngine === 'none'
      ? values.speechEngine
      : speechEngineSection(values.speechEngine, BindingError);
    return this.transaction(() => {
      if (speechEngine === 'none') this.db.prepare("DELETE FROM config WHERE key='speechEngine'").run();
      else if (speechEngine !== undefined) {
        this.db.prepare("INSERT INTO config(key, value) VALUES('speechEngine', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
          .run(speechEngine);
      }
      const readCurrentConfig = current.townHallChannelId || townHall !== undefined || initializeDecisionResearchButton;
      const previous = readCurrentConfig ? this.getConfig() : current;
      if (townHall === 'none') delete merged.townHallChannelId;
      else if (townHall !== undefined) merged.townHallChannelId = townHall;
      else if (previous.townHallChannelId) merged.townHallChannelId = previous.townHallChannelId;
      else delete merged.townHallChannelId;
      const channelId = merged.townHallChannelId;
      if (channelId && (this.getBinding(channelId)?.active || this.getThreadEnrollment(channelId)?.active)) {
        throw new BindingError('town hall channel is already bound to a session');
      }
      const stmt = this.db.prepare('INSERT INTO config(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      const firstConfigure = initializeDecisionResearchButton && Object.keys(previous).length === 0;
      const newResearchButton = researchButton ?? (firstConfigure ? DECISION_RESEARCH_BUTTON.OFF : undefined);
      if (newResearchButton !== undefined) stmt.run('decisionResearchButton', newResearchButton);
      const savedResearchButton = newResearchButton ?? previous.decisionResearchButton;
      if (savedResearchButton !== undefined) merged.decisionResearchButton = savedResearchButton;
      for (const [key, value] of Object.entries(merged)) if (allowed.includes(key)) stmt.run(key, value);
      if (channelId && (channelId !== previous.townHallChannelId || previous.guildId !== merged.guildId ||
          previous.operatorId !== merged.operatorId)) {
        const { TOWN_HALL_POSITION_KEY, readTownHallMeta, writeTownHallMeta } = loadTownHallMeta();
        stmt.run('townHallChannelId', channelId);
        writeTownHallMeta(this, TOWN_HALL_POSITION_KEY, { activation: randomUUID(), channelId, guildId: merged.guildId,
          operatorId: merged.operatorId, startedAt: Date.now(), after: null }, readTownHallMeta(this, TOWN_HALL_POSITION_KEY)?.value);
      } else if (!channelId && previous.townHallChannelId) {
        const { TOWN_HALL_POSITION_KEY, deleteTownHallMeta } = loadTownHallMeta();
        this.db.prepare("DELETE FROM config WHERE key='townHallChannelId'").run();
        deleteTownHallMeta(this, TOWN_HALL_POSITION_KEY);
      }
      this.receipt(null, 'configured', { guildId: merged.guildId, operatorId: merged.operatorId });
      if (speechEngine === 'none') delete merged.speechEngine;
      else if (speechEngine !== undefined) merged.speechEngine = speechEngine;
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
  } return { setConfig, getConfig, requireConfig }; }

module.exports = {
  DECISION_RESEARCH_BUTTON,
  effectiveDecisionResearchButton,
  createConfigurationHandlers,
  get TOWN_HALL_POSITION_KEY() { return loadTownHallMeta().TOWN_HALL_POSITION_KEY; },
  assertNotTownHall
};

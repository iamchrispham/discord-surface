'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { ChannelType, Client } = require('discord.js');
const { DiscordGateway } = require('../src/discord');
const { withRateLimitWait } = require('../src/discord/rate-limit-wait');
const { fixture } = require('./helpers/intake-recovery-fixture');
const { presentation, click, materializedWinner } = require('./decision-state-fixture');

const bot = { id: '1234', username: 'bot', bot: true };
const channelData = { id: '1000', type: ChannelType.GuildText, guild_id: 'guild', name: 'room', permission_overwrites: [] };
const questionData = () => ({ id: '3100', channel_id: '1000', guild_id: 'guild', author: bot, type: 0, content: 'question',
  timestamp: new Date().toISOString() });

// A recovered answer whose question message is edited again, read through a real client whose GETs take 75 ms.
function recoveredAnswer(t, { cacheChannel }) {
  const { state } = fixture(t);
  const common = { channelId: '1000', binding: state.getBinding('1000') };
  assert.equal(state.registerDecisionPresentation(presentation(state, common)).created, true);
  state.recordDecisionPresentationOutcome('presentation-1', 'sent', '3100');
  assert.equal(state.admitDecisionClick(click(state, { ...common, messageId: '3100' })).accepted, true);
  state.beginDecisionCallback('interaction-1');
  state.recordDecisionCallbackOutcome('interaction-1', 'sent');
  assert.equal(state.importDecisionWinner('interaction-1', materializedWinner()).accepted, true);
  const client = new Client({ intents: [], rest: { hashSweepInterval: 0, handlerSweepInterval: 0 } });
  client.user = client.users._add(bot);
  const guild = client.guilds._add({ id: 'guild', name: 'tester', roles: [], owner_id: '4321' });
  if (cacheChannel) client.channels._add(channelData, guild);
  client.rest.setToken('fixture');
  client.rest.options.api = 'https://fixture.invalid';
  const started = Promise.withResolvers();
  const requests = [];
  client.rest.options.makeRequest = async (url, init) => {
    const { pathname } = new URL(url);
    requests.push(`${init.method} ${pathname.replace(/^\/v\d+/, '')}`);
    started.resolve();
    await delay(75, null, { signal: init.signal });
    return Response.json(pathname.endsWith('/3100') ? questionData() : channelData);
  };
  withRateLimitWait(client);
  const gateway = new DiscordGateway({ state, client, providers: { codex: {
    async dispatch() { assert.fail('no native dispatch'); }, async observe() { assert.fail('no observation'); }
  } } });
  return { state, gateway, requests, started: started.promise };
}

for (const [read, cacheChannel, request] of [['channel', false, 'GET /channels/1000'], ['question message', true, 'GET /channels/1000/messages/3100']]) {
  test(`a stop during the projection's ${read} read records not sent and a later outcome is accepted, as on main`, { timeout: 4000 }, async t => {
    const { state, gateway, requests, started } = recoveredAnswer(t, { cacheChannel });
    const recovery = gateway.startDecisionRecovery(new AbortController().signal);
    await Promise.race([started, recovery.then(() => assert.fail('the projection made no request'))]);
    await Promise.all([gateway.stop(), recovery]);
    const saved = state.getDecisionClick('interaction-1');
    assert.deepEqual(requests, [request]);
    assert.deepEqual([saved.projectionOutcome, saved.projectionReason], ['not_sent', 'decision projection stopped']);
    assert.equal(state.recordDecisionProjectionOutcome('interaction-1', 'not_sent', 'decision projection stopped').reason,
      'projection-outcome-recorded');
    assert.equal(saved.canonical.answer, 'canonical answer');
  });
}

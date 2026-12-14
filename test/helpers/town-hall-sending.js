'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SurfaceState } = require('../../src/state');
const { issueAgentAddress } = require('../../src/agent-message');
const { recordNativeAcknowledgment } = require('../../src/acknowledgment');
const { decodeTownHallChild } = require('../../src/town-hall-child');
const { createTownHallCommands } = require('../../src/cli/town-hall-commands');
const { createDirectPostCommands } = require('../../src/cli/direct-post-commands');
const { parseArgs } = require('../../src/cli');
const { enrollChild } = require('../agent-message-fixtures');
const { TOKEN, ROOM, SOURCE, TARGET, openStore, bindReady, bindTarget, childEvent } = require('./town-hall-receiving');

const CLI = path.resolve(__dirname, '../../src/cli.js');
const EXTRA = { ...TARGET, channelId: '104', nativeId: '33333333-3333-4333-8333-333333333333' };

function transport(respond = () => null, firstId = 7000) {
  const calls = [];
  const accepted = [];
  const fetchImpl = async (url, options) => {
    assert.equal(options.method, 'POST');
    const channelId = /\/channels\/(\d+)\/messages$/.exec(url)?.[1];
    const payload = JSON.parse(options.body);
    assert.equal(payload.enforce_nonce, true);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    const call = { channelId, ...payload, id: String(firstId + calls.length) };
    calls.push(call);
    const override = await respond(call);
    if (override) return override;
    accepted.push(call);
    return { ok: true, json: async () => ({ id: call.id }) };
  };
  return { calls, accepted, fetchImpl };
}

function refused(status, retryAfter, global = false) {
  return { ok: false, status, json: async () => ({ retry_after: retryAfter, global }) };
}

function fixture(t, targetAddress = TARGET) {
  const store = openStore(t, '217-send');
  const { state, dir } = store;
  bindReady(store, { ...SOURCE, conductorId: 'source', repoKey: 'repo:source' }, '150');
  const source = enrollChild(state, SOURCE, '109', null);
  const target = bindTarget(store, targetAddress);
  const extra = bindTarget(store, EXTRA, '105');
  const recipientsFile = path.join(dir, '217-recipients.json');
  const textFile = path.join(dir, '217-text.txt');
  fs.writeFileSync(recipientsFile, JSON.stringify([issueAgentAddress(target, TOKEN), extra]));
  fs.writeFileSync(textFile, 'Report your branch status.');
  fs.writeFileSync(state.requireConfig().secretFile, `DISCORD_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  const db = state.db.location();
  const opts = ['--state-dir', dir, '--db', db];
  const base = ['--provider', source.provider, '--channel-id', SOURCE.channelId, '--native-id', source.nativeId,
    '--generation', String(source.generation), '--agent-thread-id', source.channelId, '--broadcast-id', '217'];
  const plan = ['--town-hall', ROOM.channelId, '--recipients-file', recipientsFile, '--text-file', textFile];
  const required = (args, name) => {
    if (typeof args[name] !== 'string' || !args[name]) throw new Error(`missing --${name}`);
    return args[name];
  };
  const { assertOrdinaryPostCaller } = createDirectPostCommands({ required });
  const command = createTownHallCommands({ required, assertOrdinaryPostCaller, openState: () => ({
    state: new SurfaceState(db, { machineIdReader: () => store.machineId })
  }) });
  async function run(name, flags = [], dependencies = {}, caller = base) {
    const exit = process.exitCode;
    const output = [];
    try {
      const { args } = parseArgs([name, ...caller, ...flags]);
      process.exitCode = 0;
      const result = await command(name, args, { fetchImpl: () => assert.fail('unexpected Discord request'), ...dependencies,
        print: value => output.push(value) });
      assert.deepEqual(output, [result]);
      return { result, exit: process.exitCode };
    } finally { process.exitCode = exit; }
  }
  function cli(name, flags = []) {
    const result = spawnSync(process.execPath, [CLI, name, ...opts, ...flags], { encoding: 'utf8', timeout: 6000 });
    if (result.error) throw result.error;
    return { result: result.stdout ? JSON.parse(result.stdout) : null, exit: result.status, error: result.stderr };
  }
  return { state, store, source, target, extra, base, plan, run, cli, textFile, recipientsFile,
    send: (dependencies, flags = [...plan, '--no-deadline']) => run('town-hall-send', flags, dependencies) };
}

function acceptChild(state, post, target) {
  const packet = decodeTownHallChild(post.content, TOKEN, target);
  const intake = state.acceptDiscordMessage(childEvent(post.id, target, packet), { agentToken: TOKEN });
  assert.equal(intake.accepted, true, intake.reason);
  return packet;
}

function submitChild(state, messageId, target) {
  assert.equal(state.claimDispatch(messageId).claimed, true);
  state.markSubmitted(messageId);
  return { messageId, provider: target.provider, nativeId: target.nativeId, generation: target.generation };
}

function pickUpChild(state, messageId, target) {
  const owner = submitChild(state, messageId, target);
  recordNativeAcknowledgment(state, owner);
  return owner;
}

module.exports = { EXTRA, acceptChild, fixture, pickUpChild, refused, submitChild, transport };

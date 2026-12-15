'use strict';

const fs = require('node:fs');
const { BindingError, StateCorruptError, MESSAGE_STATES, discordNonce } = require('../state');
const { resolveDirectBinding } = require('../direct-post');
const { verifyAgentAddress, validAddress } = require('../agent-message');
const { readSecret } = require('../discord');
const { caughtError } = require('../discord/recovery-fetch');
const { openRegularFile } = require('../direct-post-file');
const { rebuildTownHallPlan } = require('../../dist/peer/town-hall-plan');
const { readTownHallSourceInTransaction, TOWN_HALL_SOURCE_ACTION } = require('../../dist/state/town-hall-journal/source-access');
const { TownHallChildPosts } = require('../../dist/state/town-hall-journal/child-posts');
const { readTownHallProgress, TOWN_HALL_PROGRESS } = require('../../dist/state/town-hall-journal/progress');
const { runTownHallSend } = require('../town-hall-send');

const journalDependencies = { BindingError, StateCorruptError, discordNonce };
const RECIPIENTS_FILE_MAX_BYTES = 1_048_576;
const PLAN_FLAGS = ['town-hall', 'recipients-file', 'text-file', 'deadline', 'no-deadline'];
const ZONED_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i;

function readBoundedFile(file, label, maxBytes) {
  if (!fs.statSync(file).isFile()) throw new Error(`${label} must be a regular file`);
  const fd = openRegularFile(file, label);
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let count = 0;
    while (count < buffer.length) {
      const read = fs.readSync(fd, buffer, count, buffer.length - count, count);
      if (read === 0) break;
      count += read;
    }
    if (count > maxBytes) throw new Error(`${label} is too large`);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, count));
  } finally { fs.closeSync(fd); }
}

function deadlineFrom(args, required) {
  const deadlineGiven = Object.hasOwn(args, 'deadline');
  const noDeadlineGiven = Object.hasOwn(args, 'no-deadline');
  if (deadlineGiven === noDeadlineGiven) {
    throw new Error('choose exactly one of --deadline and --no-deadline. There is no default because only the sender can weigh a late instruction against a missed one.');
  }
  if (noDeadlineGiven) {
    if (args['no-deadline'] !== true) throw new Error('--no-deadline takes no value');
    return null;
  }
  const deadline = required(args, 'deadline');
  const timestamp = ZONED_TIME.test(deadline) ? Date.parse(deadline) : NaN;
  // Date.parse can normalize an out-of-range day to the next month.
  const day = deadline.slice(0, 10);
  const midnight = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(timestamp) || !Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) {
    throw new Error('--deadline requires an ISO 8601 time with Z or a UTC offset');
  }
  return timestamp;
}

function planFrom(args, required, source, broadcastId, token, deadlineAt) {
  const input = JSON.parse(readBoundedFile(required(args, 'recipients-file'), 'recipients file', RECIPIENTS_FILE_MAX_BYTES));
  if (!Array.isArray(input)) throw new Error('recipients file must contain a JSON array of agent addresses');
  const recipients = input.map(address => validAddress(address) ? address : verifyAgentAddress(address, token));
  return { source, broadcastId, deadlineAt, recipients,
    townHall: { guildId: source.guildId, channelId: required(args, 'town-hall') },
    text: readBoundedFile(required(args, 'text-file'), 'text file', 10_000) };
}

function createTownHallCommands({ required, print, openState, assertOrdinaryPostCaller }) {
  async function resolveCaller(state, args, dependencies) {
    const provider = required(args, 'provider');
    if (!['codex', 'claude'].includes(provider)) throw new Error('invalid agent provider');
    const channelId = required(args, 'channel-id');
    const nativeId = required(args, 'native-id');
    const generation = required(args, 'generation');
    const ordinary = state.isOrdinaryBindingRecord(state.getBinding(channelId));
    if (ordinary) await assertOrdinaryPostCaller(state, { provider, channelId, nativeId, generation }, dependencies);
    const binding = resolveDirectBinding(state, { provider, channelId, nativeId, generation: Number(generation), ordinary });
    const threadId = args['agent-thread-id'];
    if (!threadId || threadId === binding.channelId) throw new Error('town-hall source must be an enrolled thread of the caller, not its parent channel');
    if (required(args, 'agent-thread-id').length > 128) throw new BindingError('agent-thread-id must be a non-empty string');
    const source = { guildId: binding.guildId, channelId: threadId, provider: binding.provider,
      nativeId: binding.nativeId, generation: binding.generation };
    return { source, parentChannelId: binding.channelId };
  }

  async function townHallCommand(command, args, dependencies = {}) {
    const output = dependencies.print ?? print;
    const now = dependencies.now ?? Date.now;
    let state;
    let broadcast;
    let withdrawal;
    let broadcastId = args['broadcast-id'] ?? null;
    const view = (stopped) => readTownHallProgress(journalDependencies, state, MESSAGE_STATES, broadcast, now(), stopped);
    try {
      broadcastId = required(args, 'broadcast-id');
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(broadcastId)) throw new Error('invalid town-hall broadcast id');
      ({ state } = openState(args));
      const { source, parentChannelId } = await resolveCaller(state, args, dependencies);
      const action = command === 'town-hall-send' ? TOWN_HALL_SOURCE_ACTION.SEND : TOWN_HALL_SOURCE_ACTION.READ;
      broadcast = state.transaction(() =>
        readTownHallSourceInTransaction(journalDependencies, state, source, broadcastId, action, parentChannelId));
      if (command === 'town-hall-send') {
        const describesPlan = PLAN_FLAGS.some(flag => Object.hasOwn(args, flag));
        const deadlineAt = (!broadcast || describesPlan) ? deadlineFrom(args, required) : null;
        const token = readSecret(state.requireConfig().secretFile);
        if (!broadcast || describesPlan) {
          const input = planFrom(args, required, source, broadcastId, token, deadlineAt);
          if (broadcast) {
            const candidate = rebuildTownHallPlan(input, broadcast.plan.version);
            if (candidate.fingerprint !== broadcast.plan.fingerprint || deadlineAt !== broadcast.plan.deadlineAt) {
              throw new Error('town-hall broadcast identity conflict');
            }
          } else {
            ({ broadcast } = state.createTownHallBroadcast(input));
          }
        }
        const controller = new AbortController();
        const interrupt = () => controller.abort();
        process.once('SIGINT', interrupt);
        process.once('SIGTERM', interrupt);
        let stopped;
        try {
          stopped = await runTownHallSend({ state, broadcast, token, now, wait: dependencies.wait,
            fetchImpl: dependencies.fetchImpl, signal: controller.signal,
            posts: new TownHallChildPosts(journalDependencies, state, broadcast) });
        } finally {
          process.removeListener('SIGINT', interrupt);
          process.removeListener('SIGTERM', interrupt);
        }
        const result = view(stopped);
        if (!result.allPosted || result.recipients.some(row => row.recover)) process.exitCode = 1;
        output(result);
        return result;
      }
      if (!broadcast) throw new Error('town-hall broadcast not found for this source');
      if (command === 'town-hall-withdraw') {
        withdrawal = state.withdrawTownHallBroadcast(source, broadcastId, parentChannelId);
        const progress = view();
        const byPacket = new Map(progress.recipients.map(row => [row.packetId, row]));
        const recipients = withdrawal.recipients.map(row => {
          const observed = byPacket.get(row.packetId);
          const mayArrive = [TOWN_HALL_PROGRESS.UNKNOWN, TOWN_HALL_PROGRESS.POSSIBLY_DELIVERED].includes(observed.state);
          const status = mayArrive && row.status === 'withdrawn' ? 'possibly-delivered' : row.status;
          const disposition = { 'possibly-delivered': 'may still arrive', 'in-session': 'already in session',
            withdrawn: 'stopped', ended: 'stopped' }[status];
          return { ...row, status, disposition };
        });
        const result = { ...progress, withdrawal: { ...withdrawal, recipients } };
        output(result);
        return result;
      }
      const result = view();
      output(result);
      return result;
    } catch (error) {
      process.exitCode = 1;
      const failure = caughtError(error);
      let result;
      if (broadcast && !withdrawal) {
        try { result = view(failure.message); } catch {}
      }
      const stopped = withdrawal ? `Progress could not be read after withdrawal. ${failure.message}` : failure.message;
      result ??= { broadcastId, deadlineAt: broadcast?.plan.deadlineAt ?? null, withdrawn: withdrawal ? true : null,
        room: null, stopped, recipients: [], allPosted: false, postedIsDelivered: false, ...(withdrawal ? { withdrawal } : {}) };
      output(result);
      return result;
    } finally { state?.close(); }
  }
  return townHallCommand;
}

module.exports = { createTownHallCommands };

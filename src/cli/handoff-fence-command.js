const { readSecret, requireInstalled, waitForRecoveryOperation } = require('../discord');
const { CODEX_VALIDATION_KINDS } = require('../native');
const { RECOVERY_LIMITS } = require('../state');
const { createHandoffFence, fenceFailureReason } = require('../discord/handoff-fence');
const { caughtField } = require('../discord/recovery-fetch');
const { installFenceRequest } = require('./handoff-fence-rest');
const { printedCommand } = require('./printed-command');

function createFenceCommand(operation, command, { requireInstalled: install = requireInstalled, readSecret: read = readSecret } = {}) {
  const retryCommand = printedCommand(command);
  const timeout = RECOVERY_LIMITS.timeoutMs;
  const { Client, GatewayIntentBits } = install('discord.js');
  const client = new Client({
    intents: [GatewayIntentBits.Guilds],
    rest: { timeout, retries: 0, globalRequestsPerSecond: Infinity, rejectOnRateLimit: () => true }
  });
  const deadline = Date.now() + timeout;
  let requests = new AbortController();
  let cleanupDeadline = null;
  installFenceRequest(client.rest?.options, () => ({
    signal: requests.signal, deadline: cleanupDeadline ?? deadline, cleanup: cleanupDeadline !== null
  }));
  let fence;
  let fenceChannel;
  const expired = error => error?.recoveryKind === CODEX_VALIDATION_KINDS.DEADLINE;
  const warn = detail => process.stderr.write(`discord-surface: ${detail}\n`);

  async function wait(step, call) {
    try {
      return await waitForRecoveryOperation(call, null, deadline);
    } catch (error) {
      if (expired(error)) {
        throw new Error(`${operation} timed out ${step}. Run ${retryCommand} again.`, { cause: error });
      }
      const detail = fenceFailureReason(error);
      if (detail === caughtField(error, 'message')) throw error;
      throw new Error(`${operation} failed ${step}: ${detail}. Run ${retryCommand} again.`, { cause: error });
    }
  }

  async function post(channel) {
    let started = false;
    let timedOut = false;
    try {
      return await wait('posting the Discord fence', async () => {
        started = true;
        const message = await createHandoffFence(channel, operation, retryCommand);
        if (timedOut) {
          warn(`Discord fence ${message.id} may still be in channel ${channel.id} after a late post.`);
        } else {
          fence = message;
          fenceChannel = channel.id;
        }
        return message;
      });
    } catch (error) {
      timedOut = expired(error?.cause);
      if (timedOut && started) {
        warn(`A zero-width Discord fence from the timed-out post may still be in channel ${channel.id}.`);
      }
      throw error;
    }
  }

  async function deleteFence() {
    requests.abort();
    requests = new AbortController();
    cleanupDeadline = Date.now() + timeout;
    try {
      if (typeof fence?.delete === 'function') {
        await waitForRecoveryOperation(() => fence.delete(), null, cleanupDeadline);
      }
    } catch {
      warn(`Discord fence ${fence.id} may still be in channel ${fenceChannel}.`);
    } finally {
      requests.abort();
    }
  }

  return {
    client, wait, post, deleteFence,
    login: config => wait('logging in to Discord', () => client.login(read(config.secretFile))),
    readCoverage: call => wait('reading Discord coverage', call)
  };
}

module.exports = { createFenceCommand };

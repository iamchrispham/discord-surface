// Issue #110: every selected CLI command must reject flags it does not consume
// before opening state, claiming custody, or writing to Discord. This module owns
// the per-command allowed-flag vocabulary, the unknown-flag error text, and the
// nearest-option suggestion. It is intentionally free of I/O so src/cli.js can run
// it at parse time, ahead of the courier-guard startup path and main dispatch.

const { MESSAGE_RECOVERY_RESOLUTIONS } = require('../state/message-recovery-resolutions');

const COMMON_FLAGS = Object.freeze(['state-dir', 'db', 'help']);
const DIRECT_HANDOFF_FLAGS = Object.freeze(['ordinary', 'from-lock', 'provider', 'conductor-id', 'repo-key', 'from-native-id', 'native-id',
  'from-generation', 'endpoint', 'workspace', 'channel-id', 'handoff-id', 'category-id']);
const ORDINARY_HANDOFF_FLAGS = Object.freeze(['ordinary', 'provider', 'from-native-id', 'native-id',
  'from-generation', 'workspace', 'channel-id', 'handoff-id', 'session-root']);
const LOCK_HANDOFF_FLAGS = Object.freeze(['from-lock', 'repo', 'provider', 'conductor-id', 'repo-key',
  'native-id', 'endpoint', 'workspace', 'session-file', 'worker-file', 'category-id']);
const LOCAL_HANDOFF_FLAGS = Object.freeze(['provider', 'conductor-id', 'repo-key', 'from-native-id', 'native-id',
  'from-generation', 'endpoint', 'workspace', 'channel-id', 'handoff-id', 'enrollment-proof', 'intake-cutoff', 'reuse']);
const TOWN_HALL_CALLER_FLAGS = ['provider', 'channel-id', 'agent-thread-id', 'native-id', 'generation', 'broadcast-id'];
const TOWN_HALL_RECOVER_FLAGS = ['town-hall-broadcast-id', 'town-hall-journal-key', 'town-hall-attempt-id',
  'town-hall-message-id', 'town-hall-nonce', 'resolution'];
const RECOVER_FLAGS = Object.freeze({
  board: ['board-attempt-id', 'board-channel-id', 'board-evidence-scope', 'board-guild-id', 'board-message-id',
    'board-no-hidden-retry', 'board-readback', 'board-readback-at', 'board-resolution', 'board-single-attempt', 'board-sole-writer'],
  topic: ['topic-channel-id', 'topic-request-id', 'resolution', 'evidence-scope', 'topic-readback', 'topic-readback-at'],
  intake: ['intake-channel-id', 'intake-expectation-file'],
  reply: ['message-id', 'resolution', 'part-index', 'reply-message-id'],
  directPost: ['direct-post-request-id', 'direct-post-attempt-id', 'direct-post-message-id', 'direct-post-nonce',
    'resolution', 'evidence-scope'],
  message: ['message-id', 'resolution'],
  refusedDispatch: ['message-id', 'resolution', 'dispatch-number'],
  accepted: ['message-id', 'resolution', 'native-id', 'generation', 'evidence-scope'],
  courier: ['courier-message-id', 'courier-attempt-id'],
  townHallRoom: [...TOWN_HALL_RECOVER_FLAGS, 'town-hall-part-id'],
  townHallChild: [...TOWN_HALL_RECOVER_FLAGS, 'town-hall-recipient-id'],
  restart: []
});

// Recover selectors that identify every non-courier mode. A courier recovery is
// exclusive: it cannot be combined with any of these.
const RECOVER_NON_COURIER_SELECTORS = Object.freeze([
  'intake-channel-id', 'topic-channel-id', 'board-attempt-id', 'direct-post-request-id',
  'message-id', 'resolution'
]);

function recoverMode(args = {}) {
  if (args['courier-message-id'] !== undefined || args['courier-attempt-id'] !== undefined) return 'courier';
  if (args['town-hall-part-id'] !== undefined) return 'townHallRoom';
  if (Object.keys(args).some(key => key.startsWith('town-hall-'))) return 'townHallChild';
  if (Object.keys(args).some(key => key.startsWith('board-') && args[key] !== undefined)) return 'board';
  if (args['topic-channel-id']) return 'topic';
  if (args['intake-channel-id']) return 'intake';
  if (args['message-id'] && [MESSAGE_RECOVERY_RESOLUTIONS.REPLY_SENT, MESSAGE_RECOVERY_RESOLUTIONS.REPLY_NOT_SENT].includes(args.resolution)) return 'reply';
  if (args['direct-post-request-id']) return 'directPost';
  if (args['message-id'] && args.resolution === MESSAGE_RECOVERY_RESOLUTIONS.NOT_EXECUTED) return 'accepted';
  if (args['message-id'] && args.resolution === MESSAGE_RECOVERY_RESOLUTIONS.RESEND_REFUSED) return 'refusedDispatch';
  if (args['message-id'] && args.resolution) return 'message';
  return 'restart';
}

// FIXED inventory from the issue-110 build brief. Group identical families; the
// policy is per selected command, never one global set. A missing entry fails
// closed in validateFlags so a future dispatch case cannot silently pass.
const COMMAND_FLAGS = Object.freeze({
  configure: ['operator-id', 'guild-id', 'secret-file', 'codex-category-id', 'claude-category-id', 'town-hall-channel-id', 'decision-research-button',
    'speech-engine', 'speech-decoder', 'speech-program', 'speech-model', 'speech-prompt-file', 'speech-vad-model', 'speech-time-limit',
    'speech-max-seconds'],
  bind: ['channel-id', 'guild-id', 'provider', 'native-id', 'workspace', 'endpoint', 'category-id', 'conductor-id', 'repo-key'],
  rebind: ['channel-id', 'guild-id', 'provider', 'native-id', 'workspace', 'endpoint', 'category-id', 'conductor-id', 'repo-key'],
  'ordinary-bind': ['channel', 'channel-id', 'workspace', 'session-root', 'native-id'],
  'ordinary-bind-run': ['channel', 'channel-id', 'workspace', 'session-root', 'native-id'],
  'ordinary-claude-bind': ['channel', 'channel-id', 'endpoint', 'socket', 'transcript', 'workspace', 'native-id'],
  'ordinary-claude-bind-run': ['channel', 'channel-id', 'endpoint', 'socket', 'transcript', 'workspace', 'native-id'],
  unbind: ['channel-id'],
  status: ['all', 'message-id'],
  'compact-store': ['swap'],
  'verify-store': [],
  mcp: ['provider'],
  'peer-result': ['provider', 'correlation-id'],
  recover: RECOVER_FLAGS.restart,
  'board-refresh': ['channel-id', 'dedupe-key', 'generation', 'message-id', 'native-id', 'request-id', 'text-file'],
  provision: ['provider', 'native-id', 'conductor-id', 'repo-key', 'channel-id', 'task-name', 'workspace', 'endpoint', 'category-id', 'migrate-legacy-topic'],
  'provision-run': ['provider', 'native-id', 'conductor-id', 'repo-key', 'channel-id', 'task-name', 'workspace', 'endpoint', 'category-id', 'migrate-legacy-topic'],
  handoff: DIRECT_HANDOFF_FLAGS,
  'handoff-run': DIRECT_HANDOFF_FLAGS,
  'handoff-local': LOCAL_HANDOFF_FLAGS,
  start: ['courier-route-id'],
  run: ['courier-route-id', 'reply-timeout-ms'],
  stop: [],
  'claude-channel': ['native-id', 'socket'],
  'claude-monitor': ['native-id', 'socket'],
  'native-ack': ['provider', 'message-id', 'native-id', 'generation'],
  'native-reply': ['provider', 'generation', 'message-id', 'native-id', 'text-file', 'attachment-file'],
  'claude-reply': ['generation', 'message-id', 'native-id', 'text-file', 'attachment-file'],
  'agent-address': ['provider', 'channel-id', 'agent-thread-id', 'native-id', 'generation'],
  'agent-send': ['provider', 'channel-id', 'agent-thread-id', 'native-id', 'generation', 'target-file', 'text-file', 'attachment-file',
    'dedupe-key', 'request-id', 'agent-presentation', 'agent-reply-to', 'resume', 'in-reply-to'],
  'town-hall-send': [...TOWN_HALL_CALLER_FLAGS, 'town-hall', 'recipients-file', 'text-file', 'deadline', 'no-deadline'],
  'town-hall-status': TOWN_HALL_CALLER_FLAGS,
  'town-hall-withdraw': TOWN_HALL_CALLER_FLAGS,
  'agent-complete': ['provider', 'message-id', 'native-id', 'generation', 'channel-id'],
  'agent-withdraw': ['provider', 'message-id', 'packet-id', 'native-id', 'generation'],
  'watcher-arm': ['arm-key', 'provider', 'channel-id', 'agent-thread-id', 'native-id', 'generation'],
  'watcher-send': ['arm-key', 'trigger-key', 'text-file'],
  'watcher-consume': ['provider', 'message-id', 'native-id', 'generation', 'channel-id'],
  'decision-present': ['request-file', 'canonical-cli', 'canonical-state-root'],
  'thread-enroll': ['channel-id', 'thread-id'],
  'thread-open': ['channel-id', 'native-id', 'generation', 'ticket'],
  'thread-archive': ['channel-id', 'native-id', 'generation', 'thread-id'],
  post: ['native-id', 'generation', 'channel-id', 'thread-id', 'text-file', 'attachment-file', 'dedupe-key', 'request-id', 'resume', 'in-reply-to', 'page'],
  'ordinary-post': ['native-id', 'generation', 'channel-id', 'thread-id', 'text-file', 'attachment-file', 'dedupe-key', 'request-id', 'resume', 'in-reply-to', 'page'],
  'ordinary-claude-post': ['native-id', 'generation', 'channel-id', 'thread-id', 'text-file', 'attachment-file', 'dedupe-key', 'request-id', 'resume', 'in-reply-to', 'page'],
  'claude-post': ['native-id', 'generation', 'channel-id', 'thread-id', 'text-file', 'attachment-file', 'dedupe-key', 'request-id', 'resume', 'in-reply-to', 'page'],
  'post-file-cleanup': ['preparation-id'],
  'native-reply-file-cleanup': ['message-id', 'preparation-id', 'part-index'],
  liaison: ['receipt-id'],
  'courier-guard': ['courier-route-id'],
  'table-image': ['input-file', 'output-file', 'theme'],
  'courier-input': ['courier-route-id', 'message-id', 'attempt-id', 'native-id']
});

// The only flags that may repeat, per command; every other repeat is refused at parse time.
const REPEATABLE_FLAGS = Object.freeze({
  post: ['attachment-file'],
  'ordinary-post': ['attachment-file'],
  'ordinary-claude-post': ['attachment-file'],
  'claude-post': ['attachment-file']
});

// Subcommand-scoped policies. A subcommand that is not listed falls back to the
// command entry, so an added subcommand must opt in with its own vocabulary.
const SUBCOMMAND_FLAGS = Object.freeze({
  'liaison draft': ['receipt-id']
});

function allowedFlags(command, subcommand, args) {
  if (command === 'liaison' && subcommand === 'draft') return SUBCOMMAND_FLAGS['liaison draft'];
  if (command === 'recover') return RECOVER_FLAGS[recoverMode(args)];
  if (command === 'handoff' || command === 'handoff-run') {
    if (args?.ordinary === true || args?.ordinary === 'true') return ORDINARY_HANDOFF_FLAGS;
    if (args?.['from-lock'] === true || args?.['from-lock'] === 'true') return LOCK_HANDOFF_FLAGS;
  }
  const entry = Object.hasOwn(COMMAND_FLAGS, command) ? COMMAND_FLAGS[command] : null;
  if (entry === null) return null;
  return entry;
}

function levenshtein(a, b) {
  const previous = new Array(b.length + 1);
  const current = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) previous[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) previous[j] = current[j];
  }
  return previous[b.length];
}

// A candidate qualifies when the unknown name is a hyphen-prefix of it (such as
// --attachment for --attachment-file) or when the edit distance is at most two.
// Ties resolve lexically so the message is deterministic.
function suggestionFor(unknown, allowed) {
  let winner = null;
  let winnerDistance = Infinity;
  for (const candidate of allowed) {
    const prefixed = candidate.startsWith(`${unknown}-`);
    const distance = levenshtein(unknown, candidate);
    if (!prefixed && distance > 2) continue;
    if (distance < winnerDistance || (distance === winnerDistance && (winner === null || candidate < winner))) {
      winner = candidate;
      winnerDistance = distance;
    }
  }
  return winner;
}

const BOOLEAN_FLAGS = new Set([
  'resume',
  'migrate-legacy-topic',
  'board-no-hidden-retry',
  'board-single-attempt',
  'board-sole-writer',
  'ordinary',
  'from-lock',
  'reuse',
  'page'
]);
const BOOLEAN_VALUES = new Set([true, false, 'true', 'false']);
const REQUIRED_VALUE_FLAGS = new Set(['part-index', 'courier-message-id', 'courier-attempt-id']);

// Validates the parsed args for one selected command. `help` and `--help` are
// read-only and bypass unknown-flag validation; callers run that check after the
// duplicate-flag check. Throws an Error with .command set so the courier-guard
// startup path can keep its existing deny JSON and exit code 2.
function validateFlags({ command, subcommand, args } = {}) {
  if (command === 'help' || args?.help === true) return;
  // Courier recovery is its own exclusive recover mode: both selector flags are
  // required together, a valueless flag is refused, and no other recover selector
  // may accompany it. This runs before the unknown-flag scan and before state is
  // opened, so a malformed invocation can never create a database file.
  if (command === 'recover' && recoverMode(args) === 'courier') {
    const conflict = RECOVER_NON_COURIER_SELECTORS.find(flag => Object.hasOwn(args || {}, flag));
    if (conflict !== undefined) {
      throw Object.assign(new Error(`--${conflict} cannot be combined with courier recovery`), { command });
    }
    for (const flag of RECOVER_FLAGS.courier) {
      const value = (args || {})[flag];
      if (!Object.hasOwn(args || {}, flag)) {
        throw Object.assign(
          new Error('courier recovery requires both --courier-message-id and --courier-attempt-id'),
          { command }
        );
      }
      if (value === true) throw Object.assign(new Error(`--${flag} requires a value`), { command });
      if (typeof value !== 'string' || value.length === 0) {
        throw Object.assign(new Error(`--${flag} requires a non-empty value`), { command });
      }
    }
  }
  const allowed = allowedFlags(command, subcommand, args);
  const unknown = Object.keys(args || {}).find(key => {
    if (allowed === null) return true;
    return !COMMON_FLAGS.includes(key) && !allowed.includes(key);
  });
  if (unknown === undefined) {
    for (const flag of BOOLEAN_FLAGS) {
      if (Object.hasOwn(args || {}, flag) && !BOOLEAN_VALUES.has(args[flag])) {
        throw Object.assign(new Error(`--${flag} takes only true or false`), { command });
      }
    }
    const missingValue = [...REQUIRED_VALUE_FLAGS].find(flag => Object.hasOwn(args || {}, flag) && args[flag] === true);
    if (missingValue !== undefined) {
      throw Object.assign(new Error(`--${missingValue} requires a value`), { command });
    }
    if (Object.hasOwn(args || {}, 'help') && args.help !== true) {
      throw Object.assign(new Error('--help takes no value'), { command });
    }
    return;
  }
  // Common flags are options for this command too, so they are candidate suggestions.
  const candidates = allowed === null ? null : [...allowed, ...COMMON_FLAGS];
  const suggestion = candidates === null ? null : suggestionFor(unknown, candidates);
  const base = `unknown --${unknown} for ${command}`;
  const message = suggestion === null ? base : `${base}; did you mean --${suggestion}?`;
  throw Object.assign(new Error(message), { command });
}

module.exports = { allowedFlags, COMMAND_FLAGS, COMMON_FLAGS, levenshtein, RECOVER_FLAGS, recoverMode, REPEATABLE_FLAGS, suggestionFor, validateFlags };

'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { isInterruptedRetryBoundary } = require('../discord/recovery-fetch');
const { isRetryableThreadDelivery, threadRecoveryCommand } = require('../discord/thread-deadline-retry');

function publishThreadDeadlineRetries(pidFile, identity, retries) {
  const runtime = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  if (runtime.pid !== identity.pid || runtime.startedAt !== identity.startedAt) return;
  if (!retries.length && !Object.hasOwn(runtime, 'threadDeadlineRetries')) return;
  if (retries.length) runtime.threadDeadlineRetries = retries;
  else delete runtime.threadDeadlineRetries;
  const temporary = `${pidFile}.${randomUUID()}`;
  fs.writeFileSync(temporary, JSON.stringify(runtime), { flag: 'wx', mode: 0o600 });
  try { fs.renameSync(temporary, pidFile); }
  catch (error) {
    fs.unlinkSync(temporary);
    throw error;
  }
}

function threadDeadlineStatus(runtime, readiness, bindings, storeFlags = '') {
  if (runtime.state !== 'running' || !Array.isArray(runtime.threadDeadlineRetries)) return [];
  const enrollments = new Map(readiness.threadEnrollments.map(row => [row.threadId, row]));
  const generations = new Map(bindings.filter(row => row.active).map(row => [row.channelId, row.generation]));
  const refused = new Set((readiness.refusedThreads ?? []).map(row => row.threadId));
  return runtime.threadDeadlineRetries.flatMap(row => {
    const enrollment = enrollments.get(row?.threadId);
    if (!enrollment?.active || enrollment.parentChannelId !== row.parentChannelId || !generations.has(row.parentChannelId) ||
        generations.get(row.parentChannelId) !== row.generation || refused.has(row.threadId) ||
        !(isRetryableThreadDelivery(enrollment) || isInterruptedRetryBoundary(enrollment))) return [];
    const { threadId, attempts, nextTryAt, retriesExhausted } = row;
    return [{
      threadId, attempts, nextTryAt,
      ...(retriesExhausted ? { retriesExhausted, recoverCommand: threadRecoveryCommand(threadId) + storeFlags } : {})
    }];
  });
}

module.exports = { publishThreadDeadlineRetries, threadDeadlineStatus };

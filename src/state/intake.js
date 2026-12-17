const crypto = require('node:crypto');
const { PERSISTENCE_REFUSAL_DETAILS } = require('../discord/history-access');
const { READINESS_CAUSES } = require('./readiness-receipts');
const { TOWN_HALL_CHILD_INTAKE_REASON } = require('../../dist/state/town-hall-journal/types');

const FINAL_INTAKE_REFUSAL_REASONS = Object.freeze([
  'bot-source',
  'automatic-publication',
  'unauthorized-sender',
  'invalid-event',
  'agent-message-duplicate',
  TOWN_HALL_CHILD_INTAKE_REASON
]);

function persistenceRefusal(BindingError, detail) {
  // Guard the refusal constructor: a mis-referenced constant must fail loudly with
  // a programmer error, never silently construct an empty-message BindingError.
  if (typeof detail !== 'string' || detail.length === 0) {
    throw new Error('persistence refusal requires a non-empty detail');
  }
  const error = new BindingError(detail);
  error.detail = detail;
  return error;
}

function qualifiedCoverageId(value) {
  return typeof value === 'string' && value.length <= 128 && /^\d+$/.test(value) ? value : null;
}

function assertIntakeGuild(watermark, binding, guildId, BindingError) {
  const knownGuildId = watermark?.guild_id || binding?.guildId;
  if (knownGuildId && knownGuildId !== guildId) throw new BindingError('intake channel belongs to another guild');
}

function pauseOrdinaryHandoffIntake(state, channelId, expectedBinding, pendingState, detail) {
  const binding = state.getBinding(channelId);
  const watermark = state.getIntakeWatermark(channelId);
  const snapshot = {
    state: watermark?.state || (binding?.readiness === 'ready' ? 'ready' : 'pending'),
    detail: watermark?.detail || null,
    gapFrom: watermark?.gap_from || null,
    gapTo: watermark?.gap_to || null,
    expectedBinding: expectedBinding || binding || null,
    ownerPid: process.pid,
    ownerIdentity: state.directPostOwnerIdentity?.(process.pid) || null,
    ownerToken: crypto.randomUUID()
  };
  state.ordinaryHandoffPauseSnapshots?.set(channelId, snapshot);
  state.ordinaryHandoffPauses.add(channelId);
  try {
    const result = state.markIntakeBoundary(channelId, pendingState, detail, null, null, expectedBinding, {
      channelId,
      ownerPid: snapshot.ownerPid,
      ownerIdentity: snapshot.ownerIdentity,
      ownerToken: snapshot.ownerToken,
      pauseState: pendingState,
      pauseDetail: String(detail || '').slice(0, 1000) || null,
      snapshot: {
        state: snapshot.state,
        detail: snapshot.detail,
        gapFrom: snapshot.gapFrom,
        gapTo: snapshot.gapTo,
        readiness: null
      },
      expectedBinding: snapshot.expectedBinding
    });
    if (!result) {
      state.ordinaryHandoffPauses.delete(channelId);
      state.ordinaryHandoffPauseSnapshots?.delete(channelId);
    } else {
      snapshot.pausedReadiness = state.getBinding(channelId)?.readiness;
    }
    return result;
  } catch (error) {
    state.ordinaryHandoffPauses.delete(channelId);
    state.ordinaryHandoffPauseSnapshots?.delete(channelId);
    throw error;
  }
}

function restoreOrdinaryHandoffIntake(state, channelId, expectedBinding) {
  const snapshot = state.ordinaryHandoffPauseSnapshots?.get(channelId);
  let result = null;
  if (snapshot) {
    const pauseMetadata = { ownerToken: snapshot.ownerToken };
    if (Object.prototype.hasOwnProperty.call(snapshot, 'pausedReadiness')) {
      pauseMetadata.expectedReadiness = snapshot.pausedReadiness;
    }
    result = state.markIntakeBoundary(channelId, snapshot.state, snapshot.detail, snapshot.gapFrom, snapshot.gapTo,
      expectedBinding || snapshot.expectedBinding || null, pauseMetadata);
  }
  if (!snapshot || result) {
    state.ordinaryHandoffPauses.delete(channelId);
    state.ordinaryHandoffPauseSnapshots?.delete(channelId);
  }
  return result;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function pauseOwnerAlive(state, pause) {
  if (!processAlive(pause.ownerPid)) return false;
  if (!pause.ownerIdentity || typeof state.directPostOwnerIdentity !== 'function') return true;
  const actualIdentity = state.directPostOwnerIdentity(pause.ownerPid);
  if (!actualIdentity) return true;
  if (pause.ownerIdentity.ownerStartTime && actualIdentity.ownerStartTime !== pause.ownerIdentity.ownerStartTime) return false;
  if (pause.ownerIdentity.ownerCommand && actualIdentity.ownerCommand !== pause.ownerIdentity.ownerCommand) return false;
  return true;
}

function persistedHandoffPause(state, channelId) {
  const watermark = state.getIntakeWatermark(channelId);
  if (!watermark) return null;
  const row = state.db.prepare("SELECT kind, detail FROM receipts WHERE kind IN ('ordinary-handoff-intake-paused', 'ordinary-handoff-intake-pause-superseded') AND json_extract(detail, '$.channelId')=? ORDER BY id DESC LIMIT 1").get(channelId);
  if (!row || row.kind !== 'ordinary-handoff-intake-paused') return null;
  let pause;
  try { pause = JSON.parse(row.detail); } catch { return null; }
  if (!pause || typeof pause !== 'object') return null;
  if (pause.pauseState !== watermark.state || pause.pauseDetail !== watermark.detail) return null;
  return pause;
}

function supersedePersistedHandoffPause(state, channelId, pauseMetadata, now) {
  if (!pauseMetadata?.ownerToken) return;
  state.db.prepare("UPDATE intake_watermarks SET detail=NULL, updated_at=? WHERE channel_id=? AND state='unavailable'")
    .run(now(), channelId);
  state.receipt(null, 'ordinary-handoff-intake-pause-superseded', {
    channelId,
    ownerToken: pauseMetadata.ownerToken,
    pauseState: pauseMetadata.pauseState,
    pauseDetail: pauseMetadata.pauseDetail,
    reason: 'unavailable-readiness-preserved'
  });
}

function intakePauseAllowsUpdate(state, channelId, pauseMetadata = null) {
  if (state.ordinaryHandoffPauses?.has(channelId)) {
    const snapshot = state.ordinaryHandoffPauseSnapshots?.get(channelId);
    return Boolean(snapshot && pauseMetadata?.ownerToken && pauseMetadata.ownerToken === snapshot.ownerToken);
  }
  const pause = persistedHandoffPause(state, channelId);
  if (!pause) return true;
  return Boolean(pauseMetadata?.ownerToken && pauseMetadata.ownerToken === pause.ownerToken);
}

function recoverInterruptedOrdinaryHandoffIntake(state, channelId, expectedBinding, readyState, handoffDetail) {
  if (state.ordinaryHandoffPauses?.has(channelId)) return null;
  const watermark = state.getIntakeWatermark(channelId);
  if (!watermark || watermark.detail !== handoffDetail) return null;
  const row = state.db.prepare("SELECT kind, detail FROM receipts WHERE kind IN ('ordinary-handoff-intake-paused', 'ordinary-handoff-intake-pause-superseded') AND json_extract(detail, '$.channelId')=? ORDER BY id DESC LIMIT 1").get(channelId);
  if (!row || row.kind !== 'ordinary-handoff-intake-paused') return null;
  let pause;
  try { pause = JSON.parse(row.detail); } catch { return null; }
  if (pauseOwnerAlive(state, pause)) {
    return { deferred: true };
  }
  const snapshot = pause.snapshot;
  if (!snapshot || typeof snapshot.state !== 'string') return null;
  const pauseMetadata = { ownerToken: pause.ownerToken, preserveUnavailable: true };
  const restored = state.markIntakeBoundary(channelId, snapshot.state || readyState, snapshot.detail || null,
    snapshot.gapFrom || null, snapshot.gapTo || null, expectedBinding || pause.expectedBinding || null,
    pauseMetadata);
  if (!restored) return null;
  state.receipt(null, 'ordinary-handoff-intake-recovered', {
    channelId,
    ownerPid: pause.ownerPid,
    ownerIdentity: pause.ownerIdentity,
    ownerToken: pause.ownerToken,
    state: restored.state
  });
  return restored;
}

function intakeCutoffDecision(eventId, cutoffId, compare) {
  if (cutoffId === null) return null;
  if (!/^\d+$/.test(eventId) || !/^\d+$/.test(cutoffId)) return 'incomparable-intake-cutoff';
  return compare(eventId, cutoffId) <= 0 ? 'before-intake-cutoff' : null;
}

function intakeBoundaryMatches(existing, expected, binding, expectedReadiness = undefined) {
  if (expectedReadiness !== undefined && binding?.readiness !== expectedReadiness) return false;
  if (expected === undefined) return true;
  if (expected === null) return existing == null;
  if (!existing) return false;
  return [
    'channel_id', 'guild_id', 'last_seen_id', 'recovered_through_id',
    'state', 'detail', 'gap_from', 'gap_to'
  ].every(field => (existing[field] ?? null) === (expected[field] ?? null));
}

function sameIntakeExpectationRow(row, expected) {
  return row != null && expected != null && Object.keys(row).length === Object.keys(expected).length &&
    Object.keys(row).every(key => Object.hasOwn(expected, key) && row[key] === expected[key]);
}

function assertGuardedRecoveryTime(proof) {
  if (!(Number.isSafeInteger(proof.deadlineMs) && Date.now() < proof.deadlineMs &&
        Number.isFinite(proof.monotonicDeadline) && performance.now() < proof.monotonicDeadline)) {
    throw Object.assign(new Error('guarded parent intake recovery expired'), { code: 'INTAKE_RECOVERY_EXPIRED' });
  }
}

function createIntakeHandlers({ BindingError, READINESS, assertText, bindingMatchesExpected, compareDiscordIds, now }) {
  function canCheckpointHeldBinding(surface, binding, watermark) {
    if (!binding?.active || binding.provider !== 'codex' || binding.readiness !== READINESS.UNAVAILABLE) return false;
    const boundary = watermark === undefined ? surface.getIntakeWatermark(binding.channelId) : watermark;
    if (boundary?.state !== READINESS.READY || !boundary.recovered_through_id ||
        boundary.guild_id !== binding.guildId || !intakePauseAllowsUpdate(surface, binding.channelId)) return false;
    const receipt = surface.getBindingReadinessReceipt(binding.channelId);
    return receipt?.cause === READINESS_CAUSES.CODEX_APP_SERVER_START_FAILED &&
      ['guildId', 'provider', 'nativeId', 'generation', 'conductorId', 'readiness'].every(key => receipt[key] === binding[key]);
  }

  return {
    canCheckpointHeldBinding,
    hasIntakeEvidence(state, discordId) {
      assertText(discordId, 'discordId', 128);
      const row = state.db.prepare(`SELECT 1 FROM messages message WHERE message.discord_id=?
        AND NOT EXISTS (SELECT 1 FROM receipts origin WHERE origin.discord_id=message.discord_id AND origin.kind='interaction-origin')
        UNION ALL SELECT 1 FROM receipts WHERE kind='intake-rejected'
          AND json_extract(detail, '$.discordId')=?
          AND json_extract(detail, '$.reason') IN (SELECT value FROM json_each(?))
        UNION ALL SELECT 1 FROM receipts WHERE kind='direct-post-outcome'
          AND json_extract(detail, '$.messageId')=?
          AND json_extract(detail, '$.deliveryChannelId') IS NULL
          AND json_extract(detail, '$.outcome')='sent'
        UNION ALL SELECT 1 FROM receipts callback
          WHERE callback.kind='transport-receipt-outcome'
            AND json_extract(callback.detail, '$.transport')='interaction-callback'
            AND json_extract(callback.detail, '$.responseMessageId')=?
            AND callback.discord_id<>?
        LIMIT 1`).get(discordId, discordId, JSON.stringify(FINAL_INTAKE_REFUSAL_REASONS), discordId, discordId, discordId);
      return Boolean(row);
    },

    listPendingOrdinaryHandoffChannels(state) {
      return state.db.prepare(`SELECT DISTINCT b.channel_id AS channelId
        FROM bindings b
        JOIN receipts r ON r.kind='ordinary-handoff'
          AND json_extract(r.detail, '$.channelId')=b.channel_id
          AND CAST(json_extract(r.detail, '$.generation') AS INTEGER)=b.generation
        WHERE b.active=1 AND b.readiness IN ('pending', 'recovering')
        ORDER BY b.channel_id`).all().map(row => row.channelId);
    },

    checkpointIntake(state, channelId, coverageId, expectedBinding = null) {
      assertText(channelId, 'channelId', 128);
      assertText(coverageId, 'coverageId', 128);
      return state.transaction(() => {
        const binding = state.getBinding(channelId);
        if (!binding || !binding.active) throw new BindingError('intake channel is not active');
        if (!bindingMatchesExpected(binding, expectedBinding)) return null;
        const existing = state.getIntakeWatermark(channelId);
        if (!existing) throw new BindingError('intake watermark is unknown');
        if (existing.last_seen_id && compareDiscordIds(existing.last_seen_id, coverageId) < 0) {
          return existing;
        }
        const recoveredThrough = existing.recovered_through_id && compareDiscordIds(existing.recovered_through_id, coverageId) >= 0
          ? existing.recovered_through_id
          : coverageId;
        state.db.prepare('UPDATE intake_watermarks SET recovered_through_id=?, updated_at=? WHERE channel_id=?')
          .run(recoveredThrough, now(), channelId);
        state.receipt(null, 'intake-checkpoint', { channelId, coverageId: recoveredThrough });
        return state.getIntakeWatermark(channelId);
      });
    },

    setIntakeCutoff(state, channelId, guildId, lastSeenId, detail, expectedBinding = undefined) {
      assertText(channelId, 'channelId', 128);
      assertText(guildId, 'guildId', 128);
      assertText(lastSeenId, 'lastSeenId', 128);
      return state.transaction(() => this.setIntakeCutoffInTransaction(state, channelId, guildId, lastSeenId, detail, expectedBinding));
    },

    setIntakeCutoffInTransaction(state, channelId, guildId, lastSeenId, detail, expectedBinding = undefined) {
      const binding = state.getBinding(channelId);
      if (expectedBinding !== undefined && (expectedBinding === null
        ? binding !== null
        : !bindingMatchesExpected(binding, expectedBinding))) return null;
      const existing = state.getIntakeWatermark(channelId);
      assertIntakeGuild(existing, binding, guildId, BindingError);
      const retainedLastSeen = existing?.last_seen_id && compareDiscordIds(existing.last_seen_id, lastSeenId) > 0
        ? existing.last_seen_id
        : lastSeenId;
      const retainedRecoveredThrough = existing?.recovered_through_id && compareDiscordIds(existing.recovered_through_id, lastSeenId) > 0
        ? existing.recovered_through_id
        : lastSeenId;
      const cutoffDetail = String(detail || '').slice(0, 1000) || null;
      if (existing) {
        state.db.prepare('UPDATE intake_watermarks SET guild_id=?, last_seen_id=?, recovered_through_id=?, state=?, detail=?, gap_from=NULL, gap_to=NULL, updated_at=? WHERE channel_id=?')
          .run(guildId, retainedLastSeen, retainedRecoveredThrough, 'pending', cutoffDetail, now(), channelId);
      } else {
        state.db.prepare('INSERT INTO intake_watermarks(channel_id, guild_id, last_seen_id, recovered_through_id, state, detail, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
          .run(channelId, guildId, retainedLastSeen, retainedRecoveredThrough, 'pending', cutoffDetail, now());
      }
      state.receipt(null, 'intake-baseline', { channelId, lastSeenId: retainedLastSeen, detail: cutoffDetail });
      return state.getIntakeWatermark(channelId);
    },

    markIntakeBoundary(state, channelId, boundaryState, detail = null, gapFrom = null, gapTo = null, expectedBinding = null, pauseMetadata = null, expectedBoundary = undefined, expectedReadiness = undefined, guardedRecovery = null) {
      assertText(channelId, 'channelId', 128);
      if (!['pending', 'ready', 'gap', 'unavailable'].includes(boundaryState)) throw new BindingError('invalid intake watermark state');
      return state.transaction(() => {
        const binding = state.getBinding(channelId);
        const existing = state.getIntakeWatermark(channelId);
        if (!bindingMatchesExpected(binding, expectedBinding)) return null;
        if (!intakeBoundaryMatches(existing, expectedBoundary, binding, expectedReadiness)) return null;
        if (guardedRecovery) {
          const savedBinding = state.db.prepare('SELECT * FROM bindings WHERE channel_id=?').get(channelId);
          if (pauseMetadata || boundaryState !== READINESS.PENDING || detail !== 'explicit intake reconciliation requested' ||
              typeof guardedRecovery.requestId !== 'string' || !guardedRecovery.requestId || !binding?.active ||
              binding.readiness !== READINESS.UNAVAILABLE || existing?.state !== READINESS.UNAVAILABLE ||
              existing.detail !== 'getaddrinfo ENOTFOUND discord.com' || savedBinding.guild_id !== existing.guild_id ||
              gapFrom !== existing.gap_from || gapTo !== existing.gap_to ||
              !sameIntakeExpectationRow(savedBinding, guardedRecovery.binding) ||
              !sameIntakeExpectationRow(existing, guardedRecovery.watermark) ||
              state.db.prepare('SELECT 1 FROM thread_enrollments WHERE thread_id=? AND active=1').get(channelId)) return null;
        }
        if (!intakePauseAllowsUpdate(state, channelId, pauseMetadata)) return null;
        if (pauseMetadata && Object.prototype.hasOwnProperty.call(pauseMetadata, 'expectedReadiness')
          && binding?.readiness !== pauseMetadata.expectedReadiness) return null;
        if (pauseMetadata?.preserveUnavailable && binding?.readiness === READINESS.UNAVAILABLE) {
          supersedePersistedHandoffPause(state, channelId, pauseMetadata, now);
          return state.getIntakeWatermark(channelId);
        }
        if (!existing && !binding) throw new BindingError('intake channel is unknown');
        if (boundaryState === 'ready' && state.isOrdinaryBinding(binding) && !state.hasOrdinaryPreflight(binding)) {
          throw new BindingError('ordinary Codex native preflight is required before READY');
        }
        if (boundaryState === 'ready') state.assertLegacyMigrationSafe(channelId);
        const guildId = existing?.guild_id || binding.guildId;
        if (guardedRecovery) assertGuardedRecoveryTime(guardedRecovery);
        if (existing) {
          state.db.prepare('UPDATE intake_watermarks SET state=?, detail=?, gap_from=?, gap_to=?, updated_at=? WHERE channel_id=?')
            .run(boundaryState, detail ? String(detail).slice(0, 1000) : null, gapFrom, gapTo, now(), channelId);
        } else {
          state.db.prepare('INSERT INTO intake_watermarks(channel_id, guild_id, state, detail, gap_from, gap_to, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)')
            .run(channelId, guildId, boundaryState, detail ? String(detail).slice(0, 1000) : null, gapFrom, gapTo, now());
        }
        if (binding) {
          const readiness = boundaryState === 'ready' ? READINESS.READY : boundaryState === 'gap' ? READINESS.GAP : boundaryState === 'unavailable' ? READINESS.UNAVAILABLE : READINESS.PENDING;
          if (pauseMetadata?.snapshot && typeof pauseMetadata.snapshot === 'object') {
            pauseMetadata.snapshot.readiness = readiness;
          }
          state.db.prepare('UPDATE bindings SET readiness=?, updated_at=? WHERE channel_id=?').run(readiness, now(), channelId);
        }
        state.receipt(null, 'intake-boundary', {
          channelId, state: boundaryState, detail: detail || undefined, gapFrom: gapFrom || undefined, gapTo: gapTo || undefined,
          ...(guardedRecovery ? { requestId: guardedRecovery.requestId } : {})
        });
        if (guardedRecovery) {
          const saved = state.db.prepare('SELECT w.state, b.readiness FROM intake_watermarks w JOIN bindings b ON b.channel_id=w.channel_id WHERE w.channel_id=?').get(channelId);
          if (saved?.state !== READINESS.PENDING || saved.readiness !== READINESS.PENDING) {
            throw new BindingError('guarded intake recovery readback failed');
          }
          assertGuardedRecoveryTime(guardedRecovery);
          return saved;
        }
        if (pauseMetadata) state.receipt(null, 'ordinary-handoff-intake-paused', pauseMetadata);
        return state.getIntakeWatermark(channelId);
      });
    },

    reconcileIntake(state, channelId, expectedBinding = null, expectedBoundary = null) {
      assertText(channelId, 'channelId', 128);
      return state.transaction(() => {
        if (!intakePauseAllowsUpdate(state, channelId)) return null;
        const binding = state.getBinding(channelId);
        const watermark = state.getIntakeWatermark(channelId);
        if (!binding || !binding.active) throw new BindingError('intake boundary is unknown');
        if (!bindingMatchesExpected(binding, expectedBinding)) return null;
        if (!watermark) {
          if (expectedBoundary) return null;
          throw new BindingError('intake boundary is unknown');
        }
        if (expectedBoundary) {
          const allowedStates = Array.isArray(expectedBoundary.states) ? expectedBoundary.states : [];
          if (!allowedStates.includes(watermark.state) ||
            typeof expectedBoundary.detailPrefix !== 'string' ||
            typeof watermark.detail !== 'string' ||
            !watermark.detail.startsWith(expectedBoundary.detailPrefix)) return watermark;
        }
        state.db.prepare("UPDATE intake_watermarks SET state='pending', detail=?, gap_from=NULL, gap_to=NULL, updated_at=? WHERE channel_id=?")
          .run('explicit intake reconciliation requested', now(), channelId);
        state.db.prepare('UPDATE bindings SET readiness=?, updated_at=? WHERE channel_id=?').run(READINESS.PENDING, now(), channelId);
        state.receipt(null, 'intake-reconcile-requested', { channelId, conductorId: binding.conductorId });
        return state.getIntakeWatermark(channelId);
      });
    },

    upsertIntakeWatermark(surface, event, ready, coverageId = null) {
      const existing = surface.db.prepare('SELECT * FROM intake_watermarks WHERE channel_id=?').get(event.channelId);
      const lastSeen = existing?.last_seen_id && compareDiscordIds(existing.last_seen_id, event.id) >= 0 ? existing.last_seen_id : event.id;
      const confirmedCoverageId = coverageId;
      const verifiedEmptyCoverage = existing?.state === READINESS.READY &&
        !existing.last_seen_id && !existing.recovered_through_id;
      const qualifyingEmptyCoverage = verifiedEmptyCoverage && !confirmedCoverageId;
      const recoveredThrough = confirmedCoverageId && (!existing?.recovered_through_id || compareDiscordIds(existing.recovered_through_id, confirmedCoverageId) < 0)
        ? confirmedCoverageId
        : existing?.recovered_through_id || (verifiedEmptyCoverage ? '0' : null);
      const binding = ready ? null : surface.getBinding(event.channelId);
      const preserveReady = binding?.guildId === event.guildId && canCheckpointHeldBinding(surface, binding, existing);
      const pending = qualifyingEmptyCoverage || (!ready && !preserveReady);
      let state = pending ? READINESS.PENDING : READINESS.READY;
      if (existing?.state === READINESS.GAP || existing?.state === READINESS.UNAVAILABLE) state = existing.state;
      if (existing) {
        surface.db.prepare('UPDATE intake_watermarks SET guild_id=?, last_seen_id=?, recovered_through_id=?, state=?, updated_at=? WHERE channel_id=?')
          .run(event.guildId, lastSeen, recoveredThrough, state, now(), event.channelId);
      } else {
        surface.db.prepare('INSERT INTO intake_watermarks(channel_id, guild_id, last_seen_id, recovered_through_id, state, updated_at) VALUES(?, ?, ?, ?, ?, ?)')
          .run(event.channelId, event.guildId, lastSeen, recoveredThrough, state, now());
      }
      if (pending) {
        const currentBinding = binding || surface.getBinding(event.channelId);
        if (currentBinding?.active && currentBinding.guildId === event.guildId) {
          const readiness = qualifyingEmptyCoverage ? READINESS.PENDING : READINESS.RECOVERING;
          const updated = surface.db.prepare('UPDATE bindings SET readiness=?, updated_at=? WHERE channel_id=? AND active=1 AND readiness=?')
            .run(readiness, now(), event.channelId, READINESS.READY);
          if (Number(updated.changes) === 1) {
            surface.receipt(null, 'binding-readiness', { channelId: event.channelId, readiness });
          }
        }
      }
    },

    getIntakeWatermark(surface, channelId) {
      assertText(channelId, 'channelId', 128);
      return surface.db.prepare('SELECT * FROM intake_watermarks WHERE channel_id=?').get(channelId) || null;
    },

    setIntakeBaseline(surface, channelId, lastSeenId, detail, expectedBinding = null, expectedBoundary = undefined, expectedReadiness = undefined) {
      assertText(channelId, 'channelId', 128);
      assertText(lastSeenId, 'lastSeenId', 128);
      return surface.transaction(() => {
        const binding = surface.getBinding(channelId);
        if (!binding) throw new BindingError('intake channel is unknown');
        if (!bindingMatchesExpected(binding, expectedBinding)) return null;
        const existing = surface.getIntakeWatermark(channelId);
        if (!intakeBoundaryMatches(existing, expectedBoundary, binding, expectedReadiness)) return null;
        // Observation (last_seen_id) and covered coverage are separate facts. A newest
        // observed history row must never be promoted into the covered cursor, so an
        // owned watermark without an already-qualified recovered_through_id refuses.
        if (!existing) throw persistenceRefusal(BindingError, PERSISTENCE_REFUSAL_DETAILS.PARENT_COVERAGE);
        const legacyEmptyReady = existing.state === READINESS.READY &&
          !existing.last_seen_id && !existing.recovered_through_id && lastSeenId === '0';
        if (legacyEmptyReady) {
          const detailText = String(detail || '').slice(0, 1000) || null;
          surface.db.prepare('UPDATE intake_watermarks SET guild_id=?, last_seen_id=?, recovered_through_id=?, state=?, detail=?, gap_from=NULL, gap_to=NULL, updated_at=? WHERE channel_id=?')
            .run(binding.guildId, '0', '0', READINESS.PENDING, detailText, now(), channelId);
          surface.receipt(null, 'intake-baseline', { channelId, lastSeenId: '0', detail: detailText });
          return surface.getIntakeWatermark(channelId);
        }
        const coveredCursor = qualifiedCoverageId(existing.recovered_through_id);
        if (!coveredCursor) throw persistenceRefusal(BindingError, PERSISTENCE_REFUSAL_DETAILS.PARENT_COVERAGE);
        const retainedLastSeen = existing.last_seen_id && compareDiscordIds(existing.last_seen_id, lastSeenId) > 0
          ? existing.last_seen_id
          : lastSeenId;
        surface.db.prepare('UPDATE intake_watermarks SET guild_id=?, last_seen_id=?, state=?, detail=?, gap_from=NULL, gap_to=NULL, updated_at=? WHERE channel_id=?')
          .run(binding.guildId, retainedLastSeen, 'pending', String(detail || '').slice(0, 1000) || null, now(), channelId);
        surface.receipt(null, 'intake-baseline', { channelId, lastSeenId: retainedLastSeen, detail });
        return surface.getIntakeWatermark(channelId);
      });
    }
  };
}

module.exports = {
  FINAL_INTAKE_REFUSAL_REASONS,
  intakeBoundaryMatches,
  createIntakeHandlers,
  intakeCutoffDecision,
  pauseOrdinaryHandoffIntake,
  restoreOrdinaryHandoffIntake,
  recoverInterruptedOrdinaryHandoffIntake,
  persistenceRefusal,
  assertIntakeGuild,
  qualifiedCoverageId
};

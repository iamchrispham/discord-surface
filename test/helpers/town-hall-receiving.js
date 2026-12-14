'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SurfaceState, READINESS } = require('../../src/state');
const { encodeTownHallChild } = require('../../src/town-hall-child');
const { townHallRecipientsDigest } = require('../../dist/peer/town-hall-plan');
const { enrollChild } = require('../agent-message-fixtures');

const TOKEN = 'town-hall-scope-disposable-credential';
const GUILD = '100';
const ROOM = Object.freeze({ guildId: GUILD, channelId: '900' });
const SOURCE = Object.freeze({
  guildId: GUILD, channelId: '101', provider: 'codex', nativeId: '11111111-1111-4111-8111-111111111111', generation: 1
});
const TARGET = Object.freeze({
  guildId: GUILD, channelId: '102', provider: 'claude', nativeId: '22222222-2222-4222-8222-222222222222', generation: 1
});
const TARGET_THREAD = '103';
const TAG_KEY = 'town-hall-machine-tag';
const TAG_DOMAIN = 'discord-surface/town-hall-machine/v1';

function openStore(t, label, machineId = 'machine-a') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `town-hall-scope-${label}-`));
  const store = { dir, machineId, state: null };
  store.state = new SurfaceState(path.join(dir, 'surface.sqlite'), { machineIdReader: () => store.machineId });
  store.state.setConfig({ operatorId: '900', guildId: GUILD, secretFile: path.join(dir, 'secret') });
  t.after(() => {
    try { store.state.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

// A fresh binding's intake watermark stays pending until live intake has seen the channel.
function bindReady(store, address, liveMessageId) {
  store.state.bind({ ...address, workspace: store.dir, endpoint: `/tmp/th-scope-${address.channelId}.sock` }, { intakeCutoff: '100' });
  const binding = store.state.getBinding(address.channelId);
  store.state.setBindingReadiness(address.channelId, READINESS.READY, 'fixture ready', binding);
  store.state.upsertIntakeWatermark({ id: liveMessageId, guildId: GUILD, channelId: address.channelId }, true, liveMessageId);
  assert.equal(store.state.getIntakeWatermark(address.channelId).state, READINESS.READY);
  return { ...address, generation: binding.generation };
}

function bindSource(store) {
  bindReady(store, SOURCE, '150');
  return enrollChild(store.state, SOURCE, '109', null);
}

function bindTarget(store, address = TARGET, threadId = TARGET_THREAD) {
  bindReady(store, address, '160');
  const { conductorId, repoKey, ...target } = address;
  return enrollChild(store.state, target, threadId, null);
}

function broadcastInput(source, recipient, overrides = {}) {
  return {
    broadcastId: 'b1',
    deadlineAt: null,
    townHall: { ...ROOM },
    source: { ...source },
    recipients: [{ ...recipient }],
    text: 'Report your branch status.',
    ...overrides
  };
}

function childFor(plan, journalKey, overrides = {}) {
  const recipient = plan.recipients[0];
  return {
    id: recipient.packetId,
    kind: 'request',
    source: { ...plan.source },
    target: { ...recipient.target },
    replyTo: null,
    routingVersion: 2,
    purpose: 'town-hall-child/v1',
    scope: plan.scope,
    broadcastId: plan.broadcastId,
    journalKey,
    planFingerprint: plan.fingerprint,
    recipientsDigest: townHallRecipientsDigest(plan.recipients.map(entry => entry.target)),
    room: { ...plan.townHall },
    roomMessageId: '5000',
    ...overrides
  };
}

// Records every room part as sent; the first part's message is the anchor children carry.
function publishRoom(state, journalKey, anchorMessageId) {
  const { parts } = state.getTownHallPublicationSet(journalKey);
  parts.forEach((part, index) => {
    const { publication } = state.reserveTownHallPublication(journalKey, part.partId);
    state.markTownHallPublicationInFlight(journalKey, publication.attemptId, part.partId);
    const messageId = index === 0 ? anchorMessageId : `${anchorMessageId}${index}`;
    state.recordTownHallPublicationOutcome(journalKey, publication.attemptId, 'sent', { messageId }, part.partId);
  });
  assert.equal(state.getTownHallPublicationSet(journalKey).anchorMessageId, anchorMessageId);
}

function childEvent(id, destination, child) {
  return {
    id,
    guildId: destination.guildId,
    channelId: destination.channelId,
    authorId: '901',
    isBot: true,
    attachments: [],
    content: encodeTownHallChild(child, TOKEN)
  };
}

function journalRows(state) {
  return state.listReceipts().filter(row => row.kind.startsWith('town-hall-'));
}

function storedTag(state) {
  return state.db.prepare('SELECT value FROM meta WHERE key=?').all(TAG_KEY)[0]?.value ?? null;
}

module.exports = {
  TOKEN, GUILD, ROOM, SOURCE, TARGET, TARGET_THREAD, TAG_DOMAIN, openStore, bindReady, bindSource, bindTarget,
  broadcastInput, childFor, childEvent, publishRoom, journalRows, storedTag
};

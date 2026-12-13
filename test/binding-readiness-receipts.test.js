'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SurfaceState, READINESS } = require('../src/state');
const { readinessFence } = require('../src/state/agent-completion');
const { seededChoice } = require('./helpers/seeded-choice');

const AFTER_EVERY_CUTOFF = '99999999999999999999';

function store(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'readiness-receipts-'));
  const dbPath = path.join(directory, 'surface.sqlite');
  let state = new SurfaceState(dbPath);
  t.after(() => { state.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  state.setConfig({ guildId: '100', operatorId: '900', secretFile: path.join(directory, 'secret') });
  state.bind({ guildId: '100', channelId: '101', provider: 'claude',
    nativeId: '11111111-1111-1111-1111-111111111111', workspace: directory, endpoint: path.join(directory, 'channel.sock'),
    conductorId: 'test-conductor', repoKey: 'github.com/test/repo' }, { intakeCutoff: '100' });
  state.markIntakeBoundary('101', 'ready', 'fixture history recovered');
  return {
    get state() { return state; },
    reopen() { state.close(); state = new SurfaceState(dbPath); return state; },
    set(readiness, detail) { return state.setBindingReadiness('101', readiness, detail, state.getBinding('101')); }
  };
}

function readinessRows(state, channelId = '101') {
  return state.db.prepare(`SELECT id, detail FROM receipts WHERE kind='binding-readiness'
    AND json_extract(detail, '$.channelId')=? ORDER BY id`).all(channelId)
    .map(row => ({ id: row.id, ...JSON.parse(row.detail) }));
}

test('repeating one readiness and detail writes one receipt', t => {
  const f = store(t);
  const before = readinessRows(f.state).length;
  for (let call = 0; call < 3; call++) f.set(READINESS.RECOVERING, 'Gateway shard disconnected');
  const written = readinessRows(f.state).slice(before);
  assert.deepEqual(written.map(row => [row.readiness, row.detail]), [[READINESS.RECOVERING, 'Gateway shard disconnected']]);
  assert.equal(f.state.getBinding('101').readiness, READINESS.RECOVERING);
});

test('a checkpoint between two equal calls keeps the second receipt', t => {
  const f = store(t);
  const before = readinessRows(f.state).length;
  f.set(READINESS.RECOVERING, 'Gateway shard disconnected');
  const checkpoints = () => f.state.listReceipts().filter(row => row.kind === 'intake-checkpoint').length;
  const checkpointsBefore = checkpoints();
  f.state.checkpointIntake('101', '100', f.state.getBinding('101'));
  assert.equal(checkpoints(), checkpointsBefore + 1);
  f.set(READINESS.RECOVERING, 'Gateway shard disconnected');
  assert.equal(readinessRows(f.state).length - before, 2);
});

test('every readiness transition is kept, across a store reopen', t => {
  const f = store(t);
  const before = readinessRows(f.state).length;
  const sequence = [];
  for (let round = 0; round < 50; round++) {
    sequence.push([READINESS.RECOVERING, 'Gateway shard disconnected'], [READINESS.READY, 'Gateway resumed'],
      [READINESS.RECOVERING, `shard ${round % 3} disconnected`]);
  }
  for (const [readiness, detail] of sequence) f.set(readiness, detail);
  const state = f.reopen();
  assert.deepEqual(readinessRows(state).slice(before).map(row => [row.readiness, row.detail]), sequence);
});

// Appends on every call, so this store keeps each repeat the skip drops.
function appendEveryCall(state, readiness, detail) {
  const binding = state.getBinding('101');
  state.db.prepare('UPDATE bindings SET readiness=? WHERE channel_id=?').run(readiness, '101');
  state.receipt(null, 'binding-readiness', { channelId: '101', conductorId: binding.conductorId, guildId: binding.guildId,
    provider: binding.provider, nativeId: binding.nativeId, generation: binding.generation, readiness, detail });
}

function fenceForNextCandidate(state) {
  const candidateId = state.db.prepare('SELECT MAX(id) + 1 AS id FROM receipts').get().id;
  return [null, AFTER_EVERY_CUTOFF].map(discordId => readinessFence(state.db, '101', candidateId, discordId));
}

function replay(t, events) {
  const skipping = store(t);
  const appending = store(t);
  const steps = [];
  for (const event of events) {
    for (const f of [skipping, appending]) {
      const binding = f.state.getBinding('101');
      if (event[0] === 'checkpoint') f.state.checkpointIntake('101', '100', binding);
      else if (event[0] === 'boundary') f.state.markIntakeBoundary('101', event[1], 'fixture boundary', null, null, binding);
      else if (event[0] === 'migration') f.state.receipt(null, 'legacy-intake-migration', { channelId: '101' });
      else if (f === skipping) f.set(event[1], event[2]);
      else appendEveryCall(f.state, event[1], event[2]);
    }
    steps.push({ event, skipping: fenceForNextCandidate(skipping.state), appending: fenceForNextCandidate(appending.state) });
  }
  return { steps, skipped: readinessRows(appending.state).length - readinessRows(skipping.state).length };
}

function assertSameFence({ steps }) {
  for (const [index, step] of steps.entries()) {
    assert.deepEqual(step.skipping, step.appending, `fence answer differs after event ${index}: ${JSON.stringify(step.event)}`);
  }
}

const RECOVERING = ['set', READINESS.RECOVERING, 'Gateway shard disconnected'];

test('skipping a repeat leaves every readiness fence answer unchanged', async t => {
  await t.test('recovering, checkpoint, identical recovering, candidate', t => {
    const result = replay(t, [RECOVERING, ['checkpoint'], RECOVERING]);
    assertSameFence(result);
    assert.equal(result.skipped, 0);
  });

  await t.test('non-ready, checkpoint, two identical recovering, candidate', t => {
    const result = replay(t, [['set', READINESS.GAP, 'history request refused'], ['checkpoint'], RECOVERING, RECOVERING,
      ['set', READINESS.READY, 'Gateway resumed']]);
    assertSameFence(result);
    assert.equal(result.skipped, 1);
  });

  await t.test('a seeded mix of transitions, repeats, checkpoints, boundaries and migrations', t => {
    const next = seededChoice(499);
    const sets = [RECOVERING, ['set', READINESS.RECOVERING, 'Gateway reconnecting'], ['set', READINESS.READY, 'Gateway resumed'],
      ['set', READINESS.PENDING, 'history pending'], ['set', READINESS.GAP, 'history request refused']];
    const rare = [['checkpoint'], ['boundary', 'ready'], ['boundary', 'gap'], ['migration']];
    const events = Array.from({ length: 300 }, () => next(10) < 8 ? sets[next(sets.length)] : rare[next(rare.length)]);
    for (const event of [...sets, ...rare]) assert.ok(events.includes(event), `the seeded run never produced ${JSON.stringify(event)}`);
    const result = replay(t, events);
    assertSameFence(result);
    assert.ok(result.skipped > 0);
    const answers = result.steps.flatMap(step => step.appending);
    for (const [allowed, cutoffFollowsExplicitDemotion] of [[true, false], [false, true], [false, false]]) {
      assert.ok(answers.some(answer => answer.allowed === allowed && answer.cutoffFollowsExplicitDemotion === cutoffFollowsExplicitDemotion),
        `the mix never reached allowed=${allowed} with cutoffFollowsExplicitDemotion=${cutoffFollowsExplicitDemotion}`);
    }
  });
});

test('only the reviewed sites write binding-readiness rows or delete receipts', () => {
  const root = path.resolve(__dirname, '..', 'src');
  const sources = fs.readdirSync(root, { recursive: true }).filter(file => /\.(js|ts)$/.test(file))
    .map(file => ({ file: file.split(path.sep).join('/'), text: fs.readFileSync(path.join(root, file), 'utf8') }));
  const matching = pattern => sources.filter(source => pattern.test(source.text)).map(source => source.file).sort();
  assert.deepEqual(matching(/INSERT\s+(OR\s+\w+\s+)?INTO\s+receipts/i), ['state.js']);
  assert.deepEqual(matching(/receipt\([^,()]*,\s*('binding-readiness'|"binding-readiness"|READINESS_RECEIPT_KIND)/),
    ['state/binding-lifecycle.js', 'state/intake.js']);
  const deleteReceipts = /DELETE\s+FROM\s+receipts\b/i;
  const holdReleaseFile = 'state/uncertain-hold-release.js';
  assert.deepEqual(matching(deleteReceipts), ['state/store-compaction.js', holdReleaseFile]);

  const holdRelease = sources.find(source => source.file === holdReleaseFile);
  const deletes = holdRelease.text.split(deleteReceipts).slice(1);
  assert.equal(deletes.length, 1, 'hold release has exactly one reviewed receipt delete');
  assert.match(deletes[0], /^\s+WHERE\s+kind='\$\{HOLD_RELEASE\.activeReceipt\}'\s+AND\s+discord_id\s*=\s*NEW\.discord_id\s*;/i,
    'hold release deletes only the changed message\'s active release receipt');
});

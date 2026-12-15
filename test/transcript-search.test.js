'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { TranscriptSearch } = require('../dist/native/transcript-search');
const { observeCodexReply } = require('../src/native');

const ID = '11111111-1111-1111-1111-111111111111';
const OTHER_ID = '22222222-2222-2222-2222-222222222222';
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-transcript-733-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeSession(root, id) {
  const file = path.join(root, `${id}.jsonl`);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  return file;
}

test('a late transcript shares retries and is found at the next due time', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const calls = [];
  let file = null;
  const search = new TranscriptSearch({ find: async () => { calls.push(Date.now() - 1_000); return file; } });
  t.after(() => search.close());
  const step = async ms => { t.mock.timers.tick(ms); await flush(); };
  const watch = search.follow(ID, '/test/sessions');
  await flush();
  await step(200);
  file = '/test/sessions/late.jsonl';
  await step(49);
  assert.equal(watch.file, null);
  await step(1);
  assert.equal(watch.file, file);
  assert.deepEqual(calls, [0, 250]);

  watch.fileDisappeared(file);
  file = null;
  await flush();
  for (const wait of [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000]) await step(wait);
  const tries = calls.length;
  await step(40_000);
  file = '/test/sessions/returns.jsonl';
  await step(19_999);
  assert.equal(watch.file, null);
  assert.equal(calls.length, tries);
  await step(1);
  assert.equal(watch.file, file);
  assert.equal(calls.length, tries + 1);
});

test('an observer can read the first found file before its next poll', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const root = fixture(t);
  const file = writeSession(root, ID);
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: {
    type: 'item_completed', item: { phase: 'final_answer', content: [{ type: 'Text', text: 'marker\nready' }] }
  } }) + '\n');
  const search = new TranscriptSearch({ find: async () => {
    t.mock.timers.tick(20);
    return file;
  } });
  t.after(() => search.close());
  const pending = observeCodexReply(ID, null, {
    marker: 'marker', root, transcriptSearch: search, timeoutMs: 50, pollMs: 250
  });
  await flush();
  t.mock.timers.tick(250);
  const outcome = await pending;
  assert.equal(outcome.text, 'ready');
});

for (const count of [1, 60]) {
  test(`the ceiling search wakes ${count} waiting observers at discovery`, { timeout: 3000 }, async t => {
    const startedAt = 1_000;
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: startedAt });
    const root = fixture(t);
    let restoredFile = null;
    const discoveries = [];
    const search = new TranscriptSearch({ find: async () => {
      if (restoredFile) discoveries.push(Date.now() - startedAt);
      return restoredFile;
    } });
    const stop = new AbortController();
    t.after(() => { stop.abort(); search.close(); });
    const replies = [];
    const waiting = Array.from({ length: count }, (_, index) =>
      observeCodexReply(ID, null, {
        marker: `marker-${index}`, root, transcriptSearch: search, signal: stop.signal, continueUntilFinal: true
      }).then(answer => replies.push({ text: answer.text, elapsed: Date.now() - startedAt })));
    await flush();
    for (const wait of [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000, 1]) {
      t.mock.timers.tick(wait);
      await flush();
    }
    assert.equal(Date.now() - startedAt, 243_751);
    restoredFile = writeSession(root, ID);
    for (let index = 0; index < count; index++) {
      fs.appendFileSync(restoredFile, JSON.stringify({ type: 'event_msg', payload: {
        type: 'item_completed', item: { phase: 'final_answer', content: [{ type: 'Text', text: `marker-${index}\nreply-${index}` }] }
      } }) + '\n');
    }
    t.mock.timers.tick(59_999);
    await flush();
    assert.deepEqual(discoveries, [303_750]);
    assert.equal(replies.length, count, 'all replies are due at discovery, before the next observer poll');
    await Promise.all(waiting);
    assert.deepEqual(replies, Array.from({ length: count }, (_, index) => ({ text: `reply-${index}`, elapsed: 303_750 })));
  });
}

test('one observer can leave a shared scan, and same-root rebound replaces it after settlement', { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const calls = [];
  const search = new TranscriptSearch({ find: (id, root, signal) => new Promise(resolve => calls.push({ id, root, signal, resolve })) });
  t.after(() => search.close());
  const old = { channelId: 'channel', generation: 1 };
  const watches = Array.from({ length: 60 }, () => search.follow(ID, '/test/sessions', old));
  await flush();
  assert.equal(calls.length, 1);
  watches[0].release();
  assert.equal(calls[0].signal.aborted, false);

  const rebound = search.follow(ID, '/test/sessions', { ...old, generation: 2 });
  const cursorProbe = search.probe(ID, '/test/sessions', undefined, { ...old, generation: 2 });
  const other = search.follow(OTHER_ID, '/test/sessions', { channelId: 'other', generation: 1 });
  const relocated = search.follow(ID, '/test/relocated', old);
  await flush();
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(calls.map(({ id, root }) => [id, root]), [
    [ID, '/test/sessions'], [ID, '/test/relocated']
  ]);
  calls[0].resolve('/test/sessions/stale.jsonl');
  await flush();
  assert.equal(rebound.file, null);
  assert.deepEqual(calls.map(({ id, root }) => [id, root]), [
    [ID, '/test/sessions'], [ID, '/test/relocated'], [ID, '/test/sessions']
  ]);
  calls[2].resolve('/test/sessions/current.jsonl');
  assert.equal(await cursorProbe, '/test/sessions/current.jsonl');
  assert.equal(rebound.file, '/test/sessions/current.jsonl');
  assert.equal(other.file, null);
  t.mock.timers.tick(750);
  await flush();
  assert.equal(calls[3].id, OTHER_ID);
  for (const watch of watches.slice(1)) watch.release();
  rebound.release();
  other.release();
  relocated.release();
  for (const call of [calls[1], calls[3]]) {
    assert.equal(call.signal.aborted, true);
    call.resolve(null);
  }
});

test('five observer replacements leave one pending open and a healthy folder remains immediately searchable', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const stuckRoot = fixture(t);
  const healthyRoot = fixture(t);
  const healthyFile = writeSession(healthyRoot, OTHER_ID);
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const open = fs.promises.opendir;
  const stuck = new Promise(() => {});
  let stuckOpens = 0;
  t.mock.method(fs.promises, 'opendir', dir => {
    if (dir !== stuckRoot) return open(dir);
    stuckOpens++;
    return stuck;
  });

  for (let cycle = 0; cycle <= 5; cycle++) {
    const waiting = search.follow(ID, stuckRoot);
    await flush();
    assert.equal(stuckOpens, 1, `replacement ${cycle} must share the folder's existing place`);
    if (cycle > 0) {
      const [entry] = search.entries.values();
      assert.equal(entry.timer !== undefined, true);
      assert.equal(entry.searching, undefined);
    }
    const ready = search.follow(OTHER_ID, healthyRoot);
    await ready.firstSearch;
    assert.equal(ready.file, healthyFile);
    assert.equal(Date.now(), 1_000);
    ready.release();
    waiting.release();
    await waiting.firstSearch;
    assert.equal(search.capacity.pending.size, 1);
    assert.equal(search.entries.size, 0);
  }
});

test('two live opens hold the cap and a third folder starts at its scheduled retry', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const [first, second, third] = Array.from({ length: 3 }, () => fixture(t));
  const thirdId = '33333333-3333-3333-3333-333333333333';
  const file = writeSession(third, thirdId);
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const firstOpen = Promise.withResolvers();
  const open = fs.promises.opendir;
  const calls = [];
  t.mock.method(fs.promises, 'opendir', dir => {
    calls.push(dir);
    if (dir === first) return firstOpen.promise;
    if (dir === second) return new Promise(() => {});
    return open(dir);
  });
  const releasedPlace = search.follow(ID, first);
  search.follow(OTHER_ID, second);
  const waiting = search.follow(thirdId, third);
  const found = new Promise(resolve => waiting.onFileFound(resolve));
  await flush();
  assert.deepEqual(calls, [first, second]);
  assert.equal(search.capacity.pending.size, 2);
  assert.equal(search.capacity.waiters?.size ?? 0, 0);
  assert.equal([...search.entries.values()].filter(entry => entry.timer).length, 1);
  assert.equal([...search.entries.values()].filter(entry => entry.searching).length, 2);
  assert.equal(await search.probe(thirdId, third), undefined);
  firstOpen.resolve(await open(first));
  await releasedPlace.firstSearch;
  t.mock.timers.tick(249);
  await flush();
  assert.deepEqual(calls, [first, second]);
  t.mock.timers.tick(1);
  await found;
  assert.equal(waiting.file, file);
  assert.equal(calls[2], third);
  assert.equal(Date.now(), 1_250);
});

test('retired filesystem requests leave at most two opens pending across three folders', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const [first, second, third, healthy] = Array.from({ length: 4 }, () => fixture(t));
  const thirdId = '33333333-3333-3333-3333-333333333333';
  const healthyId = '44444444-4444-4444-4444-444444444444';
  const healthyFile = writeSession(healthy, healthyId);
  const blocked = new Set([first, second, third]);
  const pending = new Map();
  const requests = [];
  const open = fs.promises.opendir;
  t.mock.method(fs.promises, 'opendir', dir => {
    if (!blocked.has(dir)) return open(dir);
    requests.push({ dir, time: Date.now() });
    return new Promise(resolve => {
      pending.set(dir, () => {
        pending.delete(dir);
        resolve({
          read: async () => assert.fail('retired search read a late handle'),
          close: async () => {}
        });
      });
    });
  });
  const retire = async (id, root) => {
    const watch = search.follow(id, root);
    await flush();
    watch.release();
    await watch.firstSearch;
  };

  await retire(ID, first);
  const ready = search.follow(healthyId, healthy);
  await ready.firstSearch;
  assert.equal(ready.file, healthyFile);
  assert.equal(Date.now(), 0);
  ready.release();
  await retire(OTHER_ID, second);

  const waiting = [search.follow(thirdId, third), search.follow(thirdId, third)];
  const sameFolder = search.follow(ID, first);
  await flush();
  for (let elapsed = 0; elapsed < 600_000; elapsed += 250) {
    t.mock.timers.tick(250);
    await flush();
  }
  assert.equal(requests.length, 2, 'only two directory opens can remain pending');
  assert.deepEqual(requests, [{ dir: first, time: 0 }, { dir: second, time: 0 }]);
  assert.equal(pending.size, 2);
  assert.ok(waiting.every(watch => watch.file === null));
  sameFolder.release();

  pending.get(first)();
  await flush();
  assert.equal(pending.size, 1);
  t.mock.timers.tick(3_749);
  await flush();
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(requests.at(-1), { dir: third, time: 603_750 });
  assert.equal(pending.size, 2);
  for (const watch of waiting) watch.release();
});

test('a hung directory open leaves no live scan, and its successor waits for the late close', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const root = fixture(t);
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const open = fs.promises.opendir;
  const pendingOpens = [];
  t.mock.method(fs.promises, 'opendir', dir => dir === root
    ? new Promise(resolve => pendingOpens.push(resolve))
    : open(dir));
  for (let count = 1; count <= 4; count++) {
    const watch = search.follow(ID, root);
    await flush();
    assert.equal(pendingOpens.length, count);
    watch.release();
    const entries = [...search.entries.values()];
    assert.deepEqual({
      timers: entries.filter(entry => entry.timer).length,
      leases: entries.reduce((sum, entry) => sum + entry.watchers, 0),
      liveScans: entries.filter(entry => entry.searching).length
    }, { timers: 0, leases: 0, liveScans: 0 });
    assert.equal(entries.length, 0);
    await watch.firstSearch;
    if (count < 4) {
      pendingOpens[count - 1]({ close: async () => {} });
      await flush();
    }
  }

  const file = writeSession(root, ID);
  fs.promises.opendir.mock.restore();
  const restored = search.follow(ID, root);
  const found = new Promise(resolve => restored.onFileFound(resolve));
  assert.equal(restored.firstSearch, undefined);
  assert.equal(restored.file, null);
  let lateCloses = 0;
  pendingOpens.at(-1)({
    read: async () => assert.fail('retired search read a late directory handle'),
    close: async () => { lateCloses++; }
  });
  await flush();
  assert.equal(lateCloses, 1);
  t.mock.timers.tick(250);
  await found;
  assert.equal(restored.file, file);
  restored.release();
  assert.equal(search.entries.size, 0);
});

test('a known dispatch file is revalidated before reusing its path', { timeout: 3000 }, async t => {
  const root = fixture(t);
  const file = writeSession(root, ID);
  const binding = { channelId: 'channel', generation: 1 };
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const open = fs.promises.opendir;
  let opens = 0;
  t.mock.method(fs.promises, 'opendir', dir => {
    if (dir === root) opens++;
    return open(dir);
  });
  assert.equal(await search.probe(ID, root, undefined, binding), file);
  assert.equal(await search.probe(ID, root, undefined, binding), file);
  assert.equal(opens, 1);
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: OTHER_ID } }) + '\n');
  assert.equal(await search.probe(ID, root, undefined, binding), null);
  assert.equal(opens, 2);
});

test('a dispatch search during observer backoff leaves the next observer retry due', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const calls = [];
  const search = new TranscriptSearch({ find: async () => { calls.push(Date.now()); return null; } });
  t.after(() => search.close());
  const watch = search.follow(ID, '/test/sessions');
  await watch.firstSearch;
  t.mock.timers.tick(200);
  assert.equal(await search.probe(ID, '/test/sessions'), null);
  assert.deepEqual(calls, [1_000, 1_200]);
  t.mock.timers.tick(50);
  await flush();
  assert.deepEqual(calls, [1_000, 1_200, 1_250]);
});

test('dispatches waiting for one folder each read it and owner close releases the remaining wait', { timeout: 3000 }, async t => {
  const root = fixture(t);
  const file = writeSession(root, ID);
  const calls = [];
  const search = new TranscriptSearch({ find: (_id, _root, signal) => new Promise(resolve => calls.push({ resolve, signal })) });
  t.after(() => search.close());
  const watch = search.follow(ID, root);
  await flush();
  const first = search.probe(ID, root);
  const second = search.probe(ID, root);
  const third = search.probe(ID, root);
  calls[0].resolve(null);
  await flush();
  assert.equal(calls.length, 2);
  calls[1].resolve(file);
  assert.equal(await first, file);
  await flush();
  assert.equal(calls.length, 3);
  search.close();
  assert.deepEqual(await Promise.all([second, third]), [undefined, undefined]);
  assert.equal(calls[2].signal.aborted, true);
  assert.equal(calls.length, 3);
  calls[2].resolve(null);
  watch.release();
});

test('entries arriving after a scan was aborted are left unread', { timeout: 3000 }, async t => {
  const root = fixture(t);
  const search = new TranscriptSearch();
  let deliverEntry;
  let inspected = 0;
  let closed = 0;
  t.mock.method(fs.promises, 'opendir', async () => ({
    read: () => new Promise(resolve => { deliverEntry = resolve; }),
    close: async () => { closed++; }
  }));
  const controller = new AbortController();
  const pending = search.probe(ID, root, controller.signal);
  await flush();
  controller.abort();
  assert.equal(await pending, null);
  deliverEntry({ name: ID + '.jsonl', isDirectory: () => { inspected++; return false; }, isFile: () => true });
  await flush();
  assert.equal(inspected, 0);
  assert.equal(closed, 1);
});

test('a retired read keeps its place until its directory handle closes', { timeout: 3000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const [first, second, waiting] = Array.from({ length: 3 }, () => fixture(t));
  const firstRead = Promise.withResolvers();
  const firstClose = Promise.withResolvers();
  const secondOpen = Promise.withResolvers();
  const opens = [];
  t.mock.method(fs.promises, 'opendir', dir => {
    opens.push(dir);
    if (dir === first) return { read: () => firstRead.promise, close: () => firstClose.promise };
    if (dir === second) return secondOpen.promise;
    return { read: async () => null, close: async () => {} };
  });
  for (const root of [first, second]) {
    const watch = search.follow(ID, root);
    await flush();
    watch.release();
    await watch.firstSearch;
  }
  const watch = search.follow(ID, waiting);
  firstRead.resolve(null);
  await flush();
  t.mock.timers.tick(250);
  await flush();
  assert.deepEqual(opens, [first, second]);

  firstClose.resolve();
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.deepEqual(opens, [first, second, waiting]);
  watch.release();
});

test('missing roots, unreadable or disappearing entries, and directory symlinks leave discovery usable', { timeout: 2000 }, async t => {
  const root = fixture(t);
  const search = new TranscriptSearch();
  t.after(() => search.close());
  assert.equal(await search.probe(ID, path.join(root, 'absent')), null);
  fs.mkdirSync(path.join(root, 'unreadable'));
  fs.mkdirSync(path.join(root, 'vanished'));
  fs.symlinkSync(root, path.join(root, 'loop'));
  const open = fs.promises.opendir;
  const directories = [];
  t.mock.method(fs.promises, 'opendir', async dir => {
    directories.push(dir);
    if (dir.endsWith('unreadable')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    if (dir.endsWith('vanished')) throw Object.assign(new Error('directory moved'), { code: 'ENOENT' });
    return open(dir);
  });
  assert.equal(await search.probe(ID, root), null);
  assert.deepEqual(directories.sort(), [root, path.join(root, 'unreadable'), path.join(root, 'vanished')].sort());
  assert.equal(await search.probe(OTHER_ID, root), null);
  const file = writeSession(root, OTHER_ID);
  assert.equal(await search.probe(OTHER_ID, root), file);
});

test('a 100,000-entry transcript search yields to a timer while the walk is active', { timeout: 5000 }, async t => {
  const root = fixture(t);
  const search = new TranscriptSearch();
  t.after(() => search.close());
  const count = 100_000;
  let reads = 0;
  let closeCount = 0;
  let started;
  const opened = new Promise(resolve => { started = resolve; });
  t.mock.method(fs.promises, 'opendir', async dir => {
    assert.equal(dir, root);
    started();
    return {
      async read() {
        if (reads === count) return null;
        return { name: `transcript-${++reads}.jsonl`, isDirectory: () => false, isFile: () => true };
      },
      async close() { closeCount++; }
    };
  });
  const pending = search.probe(ID, root);
  await opened;
  const before = performance.now();
  await delay(1);
  const elapsed = performance.now() - before;
  assert.ok(reads > 0 && reads < count, `timer saw ${reads} of ${count} reads`);
  assert.ok(elapsed <= 11, `1 ms timer took ${elapsed.toFixed(2)} ms`);
  assert.equal(await pending, null);
  assert.equal(reads, count);
  assert.equal(closeCount, 1);
});

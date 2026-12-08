const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { main, parseArgs } = require('../src/cli');
const { runDirectPost } = require('../src/direct-post');
const { fixture, multipartRecorder, fetchRecorder, withFifoSwap } = require('./direct-post-fixture');

const MiB = 1024 * 1024;

function files(dir, names) {
  return names.map(name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.from(`bytes of ${name}`));
    return file;
  });
}

function caption(f, text = 'three diagrams') {
  const file = path.join(f.dir, 'caption.txt');
  fs.writeFileSync(file, text);
  return file;
}

function sentFiles(call) {
  return call.filter(([name]) => /^files\[\d+\]$/.test(name)).map(([name, value]) => ({ name, ...value }));
}

function stagedNames(f) {
  const spool = path.join(f.dir, '.direct-post-files');
  return fs.existsSync(spool) ? fs.readdirSync(spool) : [];
}

test('a post sends several named files in one Discord message', async t => {
  const f = fixture(t);
  const sources = files(f.dir, ['a.png', 'b.png', 'c.md']);
  const recorder = multipartRecorder();
  const result = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f), attachmentFile: sources, dedupeKey: 'three-files', fetchImpl: recorder.fetchImpl });
  assert.equal(result.status, 'sent');
  assert.equal(recorder.calls.length, 1);
  assert.deepEqual(sentFiles(recorder.calls[0]).map(file => [file.name, file.filename, file.bytes.toString()]), [
    ['files[0]', 'a.png', 'bytes of a.png'],
    ['files[1]', 'b.png', 'bytes of b.png'],
    ['files[2]', 'c.md', 'bytes of c.md']
  ]);
  const payload = JSON.parse(recorder.calls[0].find(([name]) => name === 'payload_json')[1]);
  assert.equal(payload.content, 'three diagrams');
});

test('resume sends every admitted file from the staged snapshot after the sources are gone', async t => {
  const f = fixture(t);
  const sources = files(f.dir, ['one.txt', 'two.txt']);
  const stopped = new AbortController();
  stopped.abort();
  const first = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f, 'two files'), attachmentFile: sources, dedupeKey: 'resume-two', signal: stopped.signal,
    fetchImpl: multipartRecorder().fetchImpl });
  assert.equal(first.status, 'not_sent');
  for (const source of sources) fs.unlinkSync(source);
  const recorder = multipartRecorder();
  const resumed = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    resume: true, dedupeKey: 'resume-two', fetchImpl: recorder.fetchImpl });
  assert.equal(resumed.status, 'sent');
  assert.deepEqual(sentFiles(recorder.calls[0]).map(file => [file.filename, file.bytes.toString()]),
    [['one.txt', 'bytes of one.txt'], ['two.txt', 'bytes of two.txt']]);
});

test('a rerun with one changed file conflicts with the admitted file set', async t => {
  const f = fixture(t);
  const sources = files(f.dir, ['one.txt', 'two.txt']);
  const stopped = new AbortController();
  stopped.abort();
  await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f, 'two files'), attachmentFile: sources, dedupeKey: 'changed-second', signal: stopped.signal,
    fetchImpl: multipartRecorder().fetchImpl });
  fs.writeFileSync(sources[1], 'replaced bytes');
  const recorder = multipartRecorder();
  await assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f, 'two files'), attachmentFile: sources, dedupeKey: 'changed-second', fetchImpl: recorder.fetchImpl }),
  /identity conflicts/);
  assert.equal(recorder.calls.length, 0);
});

test('one bad file refuses the whole post before anything is staged or sent', async t => {
  const cases = [
    ['a missing file', dir => path.join(dir, 'missing.png'), /attachment file is unavailable/],
    ['a directory', dir => { const sub = path.join(dir, 'folder'); fs.mkdirSync(sub); return sub; }, /regular file/],
    ['an unreadable file', dir => {
      const locked = path.join(dir, 'locked.png');
      fs.writeFileSync(locked, 'locked bytes');
      fs.chmodSync(locked, 0o000);
      return locked;
    }, /unreadable/],
    ['an oversized file', dir => {
      const big = path.join(dir, 'big.bin');
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 20 * MiB + 1);
      return big;
    }, /20 MiB/]
  ];
  for (const [label, makeBad, expected] of cases) await t.test(label, async t2 => {
    const f = fixture(t2);
    const [good, other] = files(f.dir, ['good.png', 'other.png']);
    const recorder = fetchRecorder();
    await assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: caption(f), attachmentFile: [good, makeBad(f.dir), other], dedupeKey: 'bad-file', fetchImpl: recorder.fetchImpl }), expected);
    assert.equal(recorder.calls.length, 0);
    assert.equal(f.state.directPostFilePreparation('bad-file'), null);
    assert.deepEqual(stagedNames(f), []);
  });
});

test('a post refuses more than ten files and files over 20 MiB together, with nothing sent', async t => {
  await t.test('eleven files', async t2 => {
    const f = fixture(t2);
    const recorder = fetchRecorder();
    const eleven = files(f.dir, Array.from({ length: 11 }, (_, index) => `f${index}.txt`));
    await assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: caption(f), attachmentFile: eleven, dedupeKey: 'eleven', fetchImpl: recorder.fetchImpl }), /at most 10 files/);
    assert.equal(recorder.calls.length, 0);
    assert.equal(f.state.directPostFilePreparation('eleven'), null);
    assert.deepEqual(stagedNames(f), []);
  });
  await t.test('ten files are accepted', async t2 => {
    const f = fixture(t2);
    const recorder = multipartRecorder();
    const ten = files(f.dir, Array.from({ length: 10 }, (_, index) => `f${index}.txt`));
    const result = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: caption(f), attachmentFile: ten, dedupeKey: 'ten', fetchImpl: recorder.fetchImpl });
    assert.equal(result.status, 'sent');
    assert.equal(sentFiles(recorder.calls[0]).length, 10);
  });
  await t.test('two files over 20 MiB together', async t2 => {
    const f = fixture(t2);
    const recorder = fetchRecorder();
    const halves = ['half-a.bin', 'half-b.bin'].map(name => {
      const file = path.join(f.dir, name);
      fs.writeFileSync(file, '');
      fs.truncateSync(file, 10 * MiB + 1);
      return file;
    });
    await assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: caption(f), attachmentFile: halves, dedupeKey: 'too-large-together', fetchImpl: recorder.fetchImpl }), /20 MiB/);
    assert.equal(recorder.calls.length, 0);
    assert.equal(f.state.directPostFilePreparation('too-large-together'), null);
    assert.deepEqual(stagedNames(f), []);
  });
});

test('a later file that grows past the 20 MiB total while an earlier one is copied refuses the post', async t => {
  const f = fixture(t);
  const [first, second] = files(f.dir, ['first.bin', 'second.bin']);
  const recorder = fetchRecorder();
  const originalOpen = fs.openSync;
  let grown = false;
  fs.openSync = (target, ...rest) => {
    if (!grown && path.resolve(String(target)) === first) {
      grown = true;
      fs.truncateSync(second, 20 * MiB);
    }
    return originalOpen(target, ...rest);
  };
  try {
    await assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: caption(f), attachmentFile: [first, second], dedupeKey: 'grown', fetchImpl: recorder.fetchImpl }), /20 MiB limit together/);
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(grown, true);
  assert.equal(recorder.calls.length, 0);
  assert.equal(f.state.directPostFilePreparation('grown').phase, 'released');
  assert.equal(f.state.activeFilePreparationCount(), 0);
  assert.deepEqual(stagedNames(f), []);
  fs.truncateSync(second, 0);
  fs.writeFileSync(second, 'bytes of second.bin');
  const multipart = multipartRecorder();
  const retried = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f), attachmentFile: [first, second], dedupeKey: 'grown', fetchImpl: multipart.fetchImpl });
  assert.equal(retried.status, 'sent');
  assert.deepEqual(sentFiles(multipart.calls[0]).map(file => file.filename), ['first.bin', 'second.bin']);
});

test('a post whose copy fails gives its reservation back and the same key can be posted again', async t => {
  const f = fixture(t);
  const [first, second] = files(f.dir, ['first.bin', 'second.bin']);
  const originalOpen = fs.openSync;
  fs.openSync = (target, ...rest) => {
    if (path.resolve(String(target)) === second) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    return originalOpen(target, ...rest);
  };
  try {
    await assert.rejects(runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
      textFile: caption(f), attachmentFile: [first, second], dedupeKey: 'copy-failed', fetchImpl: fetchRecorder().fetchImpl }),
    /not admitted: injected read failure/);
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(f.state.directPostFilePreparation('copy-failed').phase, 'released');
  assert.equal(f.state.activeFilePreparationCount(), 0);
  assert.deepEqual(stagedNames(f), []);
  const multipart = multipartRecorder();
  const retried = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f), attachmentFile: [first, second], dedupeKey: 'copy-failed', fetchImpl: multipart.fetchImpl });
  assert.equal(retried.status, 'sent');
  assert.deepEqual(sentFiles(multipart.calls[0]).map(file => [file.filename, file.bytes.toString()]),
    [['first.bin', 'bytes of first.bin'], ['second.bin', 'bytes of second.bin']]);
});

test('a caption file swapped for a FIFO after its check is refused without waiting for a writer', async t => {
  const f = fixture(t);
  const textFile = caption(f, 'caption before the swap');
  const recorder = fetchRecorder();
  await withFifoSwap(textFile, 'statSync', () => assert.rejects(runDirectPost({ state: f.state, token: 'fixture',
    nativeId: f.nativeId, generation: 1, textFile, dedupeKey: 'swapped-caption', fetchImpl: recorder.fetchImpl }), /text file must be a regular file/));
  assert.equal(recorder.calls.length, 0);
});

test('a caption that names a local path attaches only the files named as files', async t => {
  const f = fixture(t);
  const [named, mentioned] = files(f.dir, ['named.md', 'mentioned.md']);
  const recorder = multipartRecorder();
  await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f, `Report attached. Notes are in ${mentioned}`), attachmentFile: [named], dedupeKey: 'mention', fetchImpl: recorder.fetchImpl });
  assert.deepEqual(sentFiles(recorder.calls[0]).map(file => file.filename), ['named.md']);
  const textOnly = fetchRecorder();
  const plain = await runDirectPost({ state: f.state, token: 'fixture', nativeId: f.nativeId, generation: 1,
    textFile: caption(f, `See ${mentioned}`), dedupeKey: 'text-only', fetchImpl: textOnly.fetchImpl });
  assert.equal(plain.status, 'sent');
  assert.equal(textOnly.calls[0].body.content, `See ${mentioned}`);
  assert.equal(f.state.directPostFilePreparation('text-only'), null);
});

test('post commands take --attachment-file more than once and every other repeat is still refused', () => {
  for (const command of ['post', 'ordinary-post', 'ordinary-claude-post', 'claude-post']) {
    assert.deepEqual(parseArgs([command, '--attachment-file', 'a.png', '--attachment-file=b.png']).args['attachment-file'], ['a.png', 'b.png']);
    assert.equal(parseArgs([command, '--attachment-file', 'a.png']).args['attachment-file'], 'a.png');
    assert.throws(() => parseArgs([command, '--text-file', 'a', '--text-file', 'b']), /--text-file was given more than once/);
  }
  for (const command of ['claude-reply', 'native-reply', 'agent-send']) {
    assert.throws(() => parseArgs([command, '--attachment-file', 'a', '--attachment-file', 'b']), /--attachment-file was given more than once/);
  }
});

test('claude-post sends four repeated attachment files in one message', async t => {
  const f = fixture(t, 'claude');
  const frames = files(f.dir, ['A.png', 'B.png', 'C.png', 'D.png']);
  const recorder = multipartRecorder();
  const originalFetch = globalThis.fetch;
  const originalArgv = process.argv;
  const originalWrite = process.stdout.write;
  const originalExitCode = process.exitCode;
  globalThis.fetch = recorder.fetchImpl;
  process.argv = ['node', 'src/cli.js', 'claude-post', '--state-dir', f.dir, '--native-id', f.nativeId, '--generation', '1',
    '--text-file', caption(f, 'four frames'), '--dedupe-key', 'four-frames', ...frames.flatMap(file => ['--attachment-file', file])];
  process.stdout.write = () => true;
  try {
    await main();
  } finally {
    process.stdout.write = originalWrite;
    globalThis.fetch = originalFetch;
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
  }
  assert.equal(recorder.calls.length, 1);
  assert.deepEqual(sentFiles(recorder.calls[0]).map(file => file.filename), ['A.png', 'B.png', 'C.png', 'D.png']);
});

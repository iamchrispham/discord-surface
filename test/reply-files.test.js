const {
  assert,
  fs,
  path,
  EventEmitter,
  test,
  MESSAGE_STATES,
  DiscordGateway,
  fixture,
  submitted
} = require('./native-reply-file-fixture');
const { spawnSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createDefaultMcp } = require('../src/claude-channel');
const { withFifoSwap } = require('./direct-post-fixture');

const MiB = 1024 * 1024;

async function connect(t, f) {
  const server = createDefaultMcp({ nativeId: f.nativeId, state: f.state });
  const client = new Client({ name: 'reply-files-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return client;
}

function writeFiles(dir, names) {
  return names.map(name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.from(`content of ${name}`));
    return file;
  });
}

function reply(client, id, text, files) {
  return client.callTool({ name: 'reply', arguments: { messageId: id, generation: 1, text, ...(files ? { files } : {}) } });
}

async function deliver(f, id, send) {
  f.state.beginReply(id);
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const gateway = new DiscordGateway({ state: f.state, client });
  const part = f.state.listReplyParts(id)[0];
  return gateway.sendReply({ id, channel: { id: 'channel', send } }, {
    id, replyText: part.content, replyNonce: part.nonce, replyPart: part
  });
}

function stagedNames(f) {
  const spool = path.join(f.dir, '.direct-post-files');
  return fs.existsSync(spool) ? fs.readdirSync(spool) : [];
}

test('the reply tool sends the files the session names in the same message as its text', async t => {
  const f = fixture(t, 'claude');
  const id = '621001';
  submitted(f, id);
  const client = await connect(t, f);
  const sources = writeFiles(f.dir, ['report.md', 'diagram.png']);
  const result = await reply(client, id, 'Report attached.', sources);
  assert.equal(result.content[0].text, 'Recorded.');
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.REPLY_READY);
  for (const source of sources) fs.unlinkSync(source);
  const calls = [];
  await deliver(f, id, async payload => { calls.push(payload); return { id: 'posted' }; });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content, 'Report attached.');
  assert.deepEqual(calls[0].files.map(file => [file.name, file.attachment.toString()]), [
    ['report.md', 'content of report.md'],
    ['diagram.png', 'content of diagram.png']
  ]);
});

test('the reply tool refuses a bad file list with nothing recorded or staged', async t => {
  const cases = [
    ['a missing file', dir => [path.join(dir, 'missing.md')], 'short text', /unavailable/],
    ['an unreadable file', dir => {
      const [ok, locked] = writeFiles(dir, ['ok.md', 'locked.md']);
      fs.chmodSync(locked, 0o000);
      return [ok, locked];
    }, 'short text', /unreadable/],
    ['an oversized file', dir => {
      const big = path.join(dir, 'big.bin');
      fs.writeFileSync(big, '');
      fs.truncateSync(big, 20 * MiB + 1);
      return [writeFiles(dir, ['ok.md'])[0], big];
    }, 'short text', /20 MiB/],
    ['files over 20 MiB together', dir => ['a.bin', 'b.bin'].map(name => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, '');
      fs.truncateSync(file, 10 * MiB + 1);
      return file;
    }), 'short text', /20 MiB/],
    ['eleven files', dir => writeFiles(dir, Array.from({ length: 11 }, (_, index) => `f${index}.md`)), 'short text', /at most 10 files/],
    ['a relative path', () => ['report.md'], 'short text', /absolute/],
    ['a caption over one message', dir => writeFiles(dir, ['ok.md']), 'x'.repeat(2001), /2000/]
  ];
  for (const [label, makeFiles, text, expected] of cases) await t.test(label, async t2 => {
    const f = fixture(t2, 'claude');
    const id = '621002';
    submitted(f, id);
    const client = await connect(t2, f);
    await assert.rejects(reply(client, id, text, makeFiles(f.dir)), expected);
    assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.SUBMITTED);
    assert.equal(f.state.nativeReplyFilePreparation(id), null);
    assert.deepEqual(stagedNames(f), []);
  });
});

test('a reply whose file copy fails gives its reservation back so the message can still be answered', async t => {
  const f = fixture(t, 'claude');
  const id = '621007';
  submitted(f, id);
  const client = await connect(t, f);
  const [first, second] = writeFiles(f.dir, ['first.md', 'second.md']);
  const originalOpen = fs.openSync;
  fs.openSync = (target, ...rest) => {
    if (path.resolve(String(target)) === second) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
    return originalOpen(target, ...rest);
  };
  try {
    await assert.rejects(reply(client, id, 'Two files.', [first, second]), /not admitted: injected read failure/);
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'released');
  assert.deepEqual(stagedNames(f), []);
  assert.equal(f.state.activeFilePreparationCount(), 0);
  assert.equal((await reply(client, id, 'Answer without the files.')).content[0].text, 'Recorded.');
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.REPLY_READY);
});

test('a reply file swapped for a FIFO after its check is refused at open without waiting for a writer', async t => {
  const f = fixture(t, 'claude');
  const id = '621008';
  submitted(f, id);
  const client = await connect(t, f);
  const [file] = writeFiles(f.dir, ['swapped.md']);
  await withFifoSwap(file, 'openSync', () => assert.rejects(reply(client, id, 'One file.', [file]), /attachment file must be a regular file/));
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.SUBMITTED);
  assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'released');
  assert.deepEqual(stagedNames(f), []);
});

test('a repeated reply call whose file became a FIFO checks it without waiting for a writer', async t => {
  const f = fixture(t, 'claude');
  const id = '621009';
  submitted(f, id);
  const client = await connect(t, f);
  const [file] = writeFiles(f.dir, ['answer.md']);
  assert.equal((await reply(client, id, 'One file.', [file])).content[0].text, 'Recorded.');
  const repeated = await withFifoSwap(file, 'statSync', () => reply(client, id, 'One file.', [file]));
  assert.equal(repeated.content[0].text, 'Already recorded.');
});

// The writer the swap starts: it copies the target, extends the copy sparsely to the given size, renames it over the target and exits.
const GROWN_FILE_WRITER = "const fs = require('node:fs'); setTimeout(() => process.exit(3), 9000).unref(); " +
  "const [target, size] = process.argv.slice(1); fs.copyFileSync(target, target + '.next'); " +
  "fs.truncateSync(target + '.next', Number(size)); fs.renameSync(target + '.next', target);";

// Swaps file for a grown copy just before its next open, after every check on the path, and counts each byte read from that open once.
function withGrownFileSwap(file, size) {
  const swap = { fd: null, bytesRead: 0 };
  const { openSync, readSync, readFileSync } = fs;
  let inReadFile = false;
  fs.openSync = function swapping(target, ...rest) {
    if (swap.fd !== null || path.resolve(String(target)) !== file) return openSync.call(this, target, ...rest);
    const writer = spawnSync(process.execPath, ['-e', GROWN_FILE_WRITER, file, String(size)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(writer.status, 0, writer.stderr || writer.error?.message);
    swap.fd = openSync.call(this, target, ...rest);
    return swap.fd;
  };
  fs.readSync = function counting(fd, ...rest) {
    const count = readSync.call(this, fd, ...rest);
    if (fd === swap.fd && !inReadFile) swap.bytesRead += count;
    return count;
  };
  // readFileSync reads through fs.readSync, so its own reads are counted here and not again there.
  fs.readFileSync = function counting(target, ...rest) {
    inReadFile = true;
    let value;
    try { value = readFileSync.call(this, target, ...rest); } finally { inReadFile = false; }
    if (target === swap.fd) swap.bytesRead += value.length;
    return value;
  };
  swap.restore = () => Object.assign(fs, { openSync, readSync, readFileSync });
  return swap;
}

// Records a file reply, then repeats it while the file grows to grownSize after its check, keeping its first bytes.
async function repeatWithGrownFile(t, id, makeFile, grownSize) {
  const f = fixture(t, 'claude');
  submitted(f, id);
  const client = await connect(t, f);
  const file = makeFile(f.dir);
  const checked = fs.statSync(file).size;
  assert.equal((await reply(client, id, 'One file.', [file])).content[0].text, 'Recorded.');
  const preparation = f.state.nativeReplyFilePreparation(id);
  const swap = withGrownFileSwap(file, grownSize);
  try {
    await assert.rejects(reply(client, id, 'One file.', [file]), /identity conflicts/);
  } finally {
    swap.restore();
  }
  assert.notEqual(swap.fd, null, 'the repeated call never opened the file');
  assert.ok(swap.bytesRead <= checked, `the repeated call read ${swap.bytesRead} bytes of a file checked at ${checked}`);
  assert.deepEqual(f.state.nativeReplyFilePreparation(id), preparation);
  return { client, file };
}

test('a repeated reply call whose file grew after its check reads no more than the checked size and still conflicts', async t => {
  const id = '621011';
  const { client, file } = await repeatWithGrownFile(t, id, dir => writeFiles(dir, ['answer.md'])[0], 21 * MiB);
  fs.unlinkSync(file);
  assert.equal((await reply(client, id, 'One file.', [file])).content[0].text, 'Already recorded.');
});

function limitFile(dir) {
  const [file] = writeFiles(dir, ['limit.bin']);
  fs.truncateSync(file, 20 * MiB);
  return file;
}

test('a repeated reply call whose file at exactly the 20 MiB limit grew after its check reads no more than the limit and still conflicts', async t => {
  await repeatWithGrownFile(t, '621012', limitFile, 21 * MiB);
});

test('a repeated reply call whose file at the 20 MiB limit grew by one byte after its check reads no more than the limit and still conflicts', async t => {
  await repeatWithGrownFile(t, '621013', limitFile, 20 * MiB + 1);
});

test('a reply call with files after a sent text-only reply is refused instead of dropping the files', async t => {
  const f = fixture(t, 'claude');
  const id = '621010';
  submitted(f, id);
  const client = await connect(t, f);
  await reply(client, id, 'Text only.');
  await deliver(f, id, async () => ({ id: 'posted' }));
  f.state.markReplyPartSent(id, 0, 'posted');
  assert.equal(f.state.getMessage(id).state, MESSAGE_STATES.REPLIED);
  const [file] = writeFiles(f.dir, ['late.md']);
  await assert.rejects(reply(client, id, 'Text only.', [file]), /already recorded without file custody/);
  assert.equal(f.state.nativeReplyFilePreparation(id), null);
  assert.equal(f.state.listReplyParts(id)[0].fileManifest, null);
  assert.deepEqual(stagedNames(f), []);
});

test('a file reply that Discord did not take keeps its snapshot for the retry', async t => {
  const f = fixture(t, 'claude');
  const id = '621003';
  submitted(f, id);
  const client = await connect(t, f);
  const sources = writeFiles(f.dir, ['one.md', 'two.md']);
  await reply(client, id, 'Two files.', sources);
  for (const source of sources) fs.unlinkSync(source);
  await assert.rejects(deliver(f, id, async () => { throw Object.assign(new Error('rejected'), { status: 400 }); }));
  f.state.markReplyFailure(id, new Error('rejected'), false, 0);
  f.state.reconcileReplyDelivery(id, 'not_sent');
  assert.equal(f.state.nativeReplyFilePreparation(id).phase, 'admitted');
  const calls = [];
  await deliver(f, id, async payload => { calls.push(payload); return { id: 'posted' }; });
  assert.deepEqual(calls[0].files.map(file => file.attachment.toString()), ['content of one.md', 'content of two.md']);
  assert.equal(calls[0].nonce, f.state.listReplyParts(id)[0].nonce);
});

test('a second reply call for a message with files records nothing new', async t => {
  const f = fixture(t, 'claude');
  const id = '621004';
  submitted(f, id);
  const client = await connect(t, f);
  const sources = writeFiles(f.dir, ['one.md', 'two.md']);
  await reply(client, id, 'Two files.', sources);
  const preparation = f.state.nativeReplyFilePreparation(id);
  assert.equal((await reply(client, id, 'Two files.', sources)).content[0].text, 'Already recorded.');
  fs.writeFileSync(sources[1], 'changed');
  await assert.rejects(reply(client, id, 'Two files.', sources), /identity conflicts/);
  assert.deepEqual(f.state.nativeReplyFilePreparation(id), preparation);
  assert.equal(f.state.listReplyParts(id).length, 1);
});

test('reply text that names a local path attaches only the files named as files', async t => {
  const f = fixture(t, 'claude');
  const client = await connect(t, f);
  const [named, mentioned] = writeFiles(f.dir, ['named.md', 'mentioned.md']);
  submitted(f, '621005');
  await reply(client, '621005', `Read ${mentioned} later.`);
  assert.equal(f.state.listReplyParts('621005')[0].fileManifest, null);
  assert.equal(f.state.nativeReplyFilePreparation('621005'), null);
  const plain = [];
  await deliver(f, '621005', async payload => { plain.push(payload); return { id: 'posted-1' }; });
  assert.equal(plain[0].files, undefined);
  submitted(f, '621006');
  await reply(client, '621006', `Attached. See also ${mentioned}.`, [named]);
  const withFile = [];
  await deliver(f, '621006', async payload => { withFile.push(payload); return { id: 'posted-2' }; });
  assert.deepEqual(withFile[0].files.map(file => file.name), ['named.md']);
});

test('the channel server offers a files list on reply and tells sessions to attach rather than paste a path', async t => {
  const f = fixture(t, 'claude');
  const client = await connect(t, f);
  const reply = (await client.listTools()).tools.find(tool => tool.name === 'reply');
  assert.equal(reply.inputSchema.properties.files.type, 'array');
  assert.equal(reply.inputSchema.properties.files.maxItems, 10);
  assert.deepEqual(reply.inputSchema.required, ['messageId', 'generation', 'text']);
  assert.match(client.getInstructions(), /\battach it with the reply tool's files list instead of pasting its local path\b/i);
});

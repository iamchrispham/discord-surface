'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { MODELS, main, setup } = require('../scripts/speech-setup');

const BODY = Buffer.alloc(300000, 'speech setup 872 ');
const SHA256 = createHash('sha256').update(BODY).digest('hex');
const ENDLESS_CAP = 64 * 1024 * 1024;
const requests = [];
const endless = { sent: 0, finished: false };
let base;

// Stands in for the file host on the loopback address; each route is one way a download can go.
const server = http.createServer((request, response) => {
  requests.push({ url: request.url, userAgent: request.headers['user-agent'] });
  const partly = () => {
    response.writeHead(200, { 'content-length': BODY.length });
    response.write(BODY.subarray(0, 1000));
  };
  if (request.url === '/model.bin') response.end(BODY);
  else if (request.url === '/redirect') response.writeHead(302, { location: '/model.bin' }).end();
  else if (request.url === '/short') response.end(BODY.subarray(0, BODY.length - 1));
  else if (request.url === '/error') response.writeHead(500).end();
  else if (request.url === '/reset') {
    partly();
    setTimeout(() => response.socket.destroy(), 50);
  } else if (request.url === '/stall') {
    partly();
    const deadline = setTimeout(() => response.destroy(), 10000);
    response.on('close', () => clearTimeout(deadline));
  } else if (request.url === '/endless') {
    response.writeHead(200);
    const chunk = Buffer.alloc(65536, 1);
    const pump = () => {
      while (endless.sent < ENDLESS_CAP) {
        endless.sent += chunk.length;
        if (!response.write(chunk)) return void response.once('drain', pump);
      }
      endless.finished = true;
      response.end();
    };
    pump();
  } else response.writeHead(404).end();
});

test.before(() => new Promise(resolve => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  resolve();
})));
test.after(() => {
  server.closeAllConnections();
  server.close();
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-setup-872-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const program = name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o700 });
    return file;
  };
  const folder = path.join(dir, 'speech');
  const lines = [];
  const options = (route, pinned = {}) => ({ folder, decoder: program('ffmpeg'), program: program('whisper-cli'), log: line => lines.push(line),
    sources: { speech: { file: 'model.bin', url: `${base}${route}`, size: BODY.length, sha256: SHA256, ...pinned } } });
  return { dir, folder, lines, options, listing: () => fs.readdirSync(folder).sort() };
}

const requestsSince = start => requests.slice(start).map(request => request.url);

test('a matching file is downloaded to a temporary name, checked and only then named', async t => {
  const f = fixture(t);
  const start = requests.length;
  await setup(f.options('/model.bin'));
  assert.deepEqual(fs.readFileSync(path.join(f.folder, 'model.bin')), BODY);
  assert.deepEqual(f.listing(), ['model.bin', 'names.txt']);
  assert.equal(fs.readFileSync(path.join(f.folder, 'names.txt'), 'utf8'), 'Discord\n');
  assert.deepEqual(requests.slice(start), [{ url: '/model.bin', userAgent: 'speech-model-setup' }]);
  const call = f.lines.slice(f.lines.findIndex(line => line.startsWith('node '))).join('\n');
  assert.match(call, /--guild-id DISCORD_GUILD_ID --operator-id DISCORD_USER_ID --secret-file \/absolute\/path\/to\/discord\.env/);
  for (const [flag, file] of [['decoder', 'ffmpeg'], ['program', 'whisper-cli'], ['model', 'speech/model.bin'], ['prompt-file', 'speech/names.txt']]) {
    assert.ok(call.includes(`--speech-${flag} ${path.join(f.dir, file)}`), call);
  }
});

test('a matching file already in place is kept and not downloaded again', async t => {
  const f = fixture(t);
  await setup(f.options('/model.bin'));
  const start = requests.length;
  await setup(f.options('/model.bin'));
  assert.deepEqual(requestsSince(start), []);
  assert.ok(f.lines.some(line => line.startsWith('model.bin: already in place and checked')), f.lines.join('\n'));
});

test('a redirect from the file host is followed', async t => {
  const f = fixture(t);
  const start = requests.length;
  await setup(f.options('/redirect'));
  assert.deepEqual(requestsSince(start), ['/redirect', '/model.bin']);
  assert.deepEqual(fs.readFileSync(path.join(f.folder, 'model.bin')), BODY);
});

test('a wrong checksum or a wrong size is refused with what was expected and what came, and the model name is never given', async t => {
  const f = fixture(t);
  const wrong = '0'.repeat(64);
  await assert.rejects(setup(f.options('/model.bin', { sha256: wrong })),
    { message: `the downloaded model.bin does not match: expected ${BODY.length} bytes, SHA-256 ${wrong}, got ${BODY.length} bytes, SHA-256 ${SHA256}` });
  await assert.rejects(setup(f.options('/short')), new RegExp(`expected ${BODY.length} bytes, SHA-256 ${SHA256}, got ${BODY.length - 1} bytes`));
  assert.deepEqual(f.listing(), []);
});

test('a body longer than the pinned size is cut off at the bound and refused', async t => {
  const f = fixture(t);
  await assert.rejects(setup(f.options('/endless')), /the file host sent more than the pinned 300000 bytes for model\.bin/);
  assert.deepEqual(f.listing(), []);
  assert.equal(endless.finished, false, `the host sent all ${endless.sent} bytes`);
});

test('a failed download, an error answer, the time limit or a stop leaves no file under the model name', async t => {
  const f = fixture(t);
  await assert.rejects(setup(f.options('/error')), /the file host answered HTTP 500/);
  await assert.rejects(setup(f.options('/reset')), /the download of model\.bin failed/);
  await assert.rejects(setup({ ...f.options('/stall'), timeLimitMs: 300 }), /did not finish within 0\.3 seconds/);
  const controller = new AbortController();
  const stopping = setup({ ...f.options('/stall'), signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(stopping, /setup was stopped while downloading model\.bin/);
  assert.deepEqual(f.listing(), []);
});

test('a download already in progress, or a different file under the model name, is refused and left as it is', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.folder);
  const start = requests.length;
  fs.writeFileSync(path.join(f.folder, 'model.bin.partial'), 'another run');
  await assert.rejects(setup(f.options('/model.bin')), /model\.bin\.partial exists: another setup may be downloading into this folder/);
  assert.equal(fs.readFileSync(path.join(f.folder, 'model.bin.partial'), 'utf8'), 'another run');
  fs.rmSync(path.join(f.folder, 'model.bin.partial'));
  fs.writeFileSync(path.join(f.folder, 'model.bin'), 'a different file');
  await assert.rejects(setup(f.options('/model.bin')), /model\.bin exists but is not the pinned file: expected 300000 bytes, SHA-256 [0-9a-f]{64}, found 16 bytes/);
  assert.equal(fs.readFileSync(path.join(f.folder, 'model.bin'), 'utf8'), 'a different file');
  assert.deepEqual(requestsSince(start), []);
});

test('an existing names file is kept as it is', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.folder);
  fs.writeFileSync(path.join(f.folder, 'names.txt'), 'Ada, Grace\n');
  await setup(f.options('/model.bin'));
  assert.equal(fs.readFileSync(path.join(f.folder, 'names.txt'), 'utf8'), 'Ada, Grace\n');
  assert.ok(f.lines.includes(`names file kept as it is: ${path.join(f.folder, 'names.txt')}`), f.lines.join('\n'));
});

test('a missing program is named with how it is usually installed, before any download', async t => {
  const f = fixture(t);
  const warnings = [];
  const start = requests.length;
  const options = f.options('/model.bin');
  const code = await main(['--folder', f.folder, '--decoder', path.join(f.dir, 'absent'), '--program', options.program],
    { sources: options.sources, log: options.log, warn: line => warnings.push(line) });
  assert.equal(code, 1);
  assert.match(warnings.join('\n'), /The decoder was not found: .*absent is not an executable file\. It is usually installed with on macOS `brew install ffmpeg`/);
  assert.deepEqual(requestsSince(start), []);
  assert.equal(fs.existsSync(f.folder), false);
});

test('no flag replaces a pinned value', async t => {
  const f = fixture(t);
  for (const flag of ['--url', '--sha256', '--size']) {
    const warnings = [];
    assert.equal(await main(['--folder', f.folder, flag, 'x'], { warn: line => warnings.push(line) }), 2);
    assert.match(warnings.join('\n'), new RegExp(`Unknown option '${flag}'`));
  }
  assert.ok(Object.isFrozen(MODELS) && Object.isFrozen(MODELS.speech));
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { MODELS, main, setup } = require('../scripts/speech-setup');
const { SurfaceState } = require('../src/state');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
const BODY = Buffer.alloc(300000, 'speech setup 872 ');
const SHA256 = createHash('sha256').update(BODY).digest('hex');
const VAD_BODY = Buffer.alloc(9000, 'voice detection 872 ');
const VAD_SHA256 = createHash('sha256').update(VAD_BODY).digest('hex');
const ENDLESS_CAP = 64 * 1024 * 1024;
const requests = [];
const endless = { sent: 0, finished: false };
// Each /gate response holds after its first bytes until the test calls the function it leaves here.
const gates = [];
// Each /stall response never ends by itself, so its URL lands here only when the client closes the connection.
const closedStalls = new Set();
let base;

// Stands in for the file host on the loopback address; each route is one way a download can go.
const server = http.createServer((request, response) => {
  requests.push({ url: request.url, userAgent: request.headers['user-agent'] });
  const partly = () => {
    response.writeHead(200, { 'content-length': BODY.length });
    response.write(BODY.subarray(0, 1000));
  };
  if (request.url === '/model.bin') response.end(BODY);
  else if (request.url === '/vad.bin') response.end(VAD_BODY);
  else if (request.url === '/redirect') response.writeHead(302, { location: '/model.bin' }).end();
  else if (request.url === '/short') response.end(BODY.subarray(0, BODY.length - 1));
  else if (request.url === '/error') response.writeHead(500).end();
  else if (request.url === '/reset') {
    partly();
    setTimeout(() => response.socket.destroy(), 50);
  } else if (request.url === '/gate') {
    partly();
    gates.push(() => response.end(BODY.subarray(1000)));
  } else if (request.url.startsWith('/stall')) {
    partly();
    response.on('close', () => closedStalls.add(request.url));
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
  const options = (route, pinned = {}, vadPinned = {}) => ({ folder, cli: CLI, decoder: program('ffmpeg'), program: program('whisper-cli'),
    log: line => lines.push(line),
    sources: { speech: { file: 'model.bin', url: `${base}${route}`, size: BODY.length, sha256: SHA256, ...pinned },
      vad: { file: 'vad.bin', url: `${base}/vad.bin`, size: VAD_BODY.length, sha256: VAD_SHA256, ...vadPinned } } });
  return { dir, folder, lines, options, listing: () => fs.readdirSync(folder).sort() };
}

const requestsSince = start => requests.slice(start).map(request => request.url);

async function until(predicate, label) {
  const end = Date.now() + 10000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('a matching file is downloaded to a temporary name, checked and only then named', async t => {
  const f = fixture(t);
  const start = requests.length;
  await setup(f.options('/model.bin'));
  assert.deepEqual(fs.readFileSync(path.join(f.folder, 'model.bin')), BODY);
  assert.deepEqual(f.listing(), ['model.bin', 'names.txt']);
  assert.equal(fs.readFileSync(path.join(f.folder, 'names.txt'), 'utf8'), 'Discord\n');
  assert.deepEqual(requests.slice(start), [{ url: '/model.bin', userAgent: 'speech-model-setup' }]);
  const call = f.lines.find(line => line.startsWith('node '));
  assert.ok(call.startsWith(`node ${CLI} configure`), call);
  assert.match(call, /--guild-id DISCORD_GUILD_ID --operator-id DISCORD_USER_ID --secret-file \/absolute\/path\/to\/discord\.env/);
  for (const [flag, file] of [['decoder', 'ffmpeg'], ['program', 'whisper-cli'], ['model', 'speech/model.bin'], ['prompt-file', 'speech/names.txt']]) {
    assert.ok(call.includes(`--speech-${flag} ${path.join(f.dir, file)}`), call);
  }
});

for (const vad of [false, true]) test(`the printed configure call${vad ? ' with voice detection' : ''}, filled in, saves the section`, async t => {
  const f = fixture(t);
  await setup({ ...f.options('/model.bin'), vad });
  const home = path.join(f.dir, 'home');
  fs.mkdirSync(path.join(home, '.config', 'discord-surface'), { recursive: true, mode: 0o700 });
  const secret = path.join(f.dir, 'discord.env');
  fs.writeFileSync(secret, 'DISCORD_TOKEN=offline-fixture-only\n', { mode: 0o600 });
  const call = f.lines.find(line => line.startsWith('node ')).replace('DISCORD_GUILD_ID', '100000000000000001').replace('DISCORD_USER_ID', '100000000000000002')
    .replace('/absolute/path/to/discord.env', secret);
  const result = spawnSync('/bin/sh', ['-c', call], { env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const state = new SurfaceState(path.join(home, '.config', 'discord-surface', 'surface.sqlite'));
  t.after(() => state.close());
  assert.deepEqual(JSON.parse(state.getConfig().speechEngine), { timeLimitSecs: 45, maxRecordingSecs: 300,
    decoder: path.join(f.dir, 'ffmpeg'), program: path.join(f.dir, 'whisper-cli'), model: path.join(f.folder, 'model.bin'),
    prompt: path.join(f.folder, 'names.txt'), ...(vad ? { vadModel: path.join(f.folder, 'vad.bin') } : {}) });
});

test('the voice detection model is downloaded and named in the call only with --vad', async t => {
  const f = fixture(t);
  const start = requests.length;
  await setup(f.options('/model.bin'));
  assert.deepEqual(requestsSince(start), ['/model.bin']);
  const plain = f.lines.find(line => line.startsWith('node '));
  assert.ok(!plain.includes('--speech-vad-model'), plain);
  const options = f.options('/model.bin');
  assert.equal(await main(['--folder', f.folder, '--cli', CLI, '--decoder', options.decoder, '--program', options.program, '--vad'],
    { sources: options.sources, log: options.log }), 0);
  assert.deepEqual(requestsSince(start), ['/model.bin', '/vad.bin']);
  assert.deepEqual(fs.readFileSync(path.join(f.folder, 'vad.bin')), VAD_BODY);
  assert.deepEqual(f.listing(), ['model.bin', 'names.txt', 'vad.bin']);
  assert.equal(f.lines.filter(line => line.startsWith('node ')).at(-1), `${plain} \\\n  --speech-vad-model ${path.join(f.folder, 'vad.bin')}`);
});

test('a voice detection model with a wrong checksum or size is refused and nothing is left under its name', async t => {
  const f = fixture(t);
  const wrong = '0'.repeat(64);
  await assert.rejects(setup({ ...f.options('/model.bin', {}, { sha256: wrong }), vad: true }),
    { message: `the downloaded vad.bin does not match: expected ${VAD_BODY.length} bytes, SHA-256 ${wrong}, got ${VAD_BODY.length} bytes, SHA-256 ${VAD_SHA256}` });
  assert.deepEqual(f.listing(), ['model.bin']);
  await assert.rejects(setup({ ...f.options('/model.bin', {}, { size: VAD_BODY.length + 1 }), vad: true }),
    new RegExp(`vad\\.bin does not match: expected ${VAD_BODY.length + 1} bytes, SHA-256 ${VAD_SHA256}, got ${VAD_BODY.length} bytes`));
  assert.deepEqual(f.listing(), ['model.bin']);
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
  await assert.rejects(setup(f.options('/model.bin', { size: BODY.length + 1 })),
    { message: `the downloaded model.bin does not match: expected ${BODY.length + 1} bytes, SHA-256 ${SHA256}, got ${BODY.length} bytes, SHA-256 ${SHA256}` });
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
  const start = requests.length;
  const stopped = assert.rejects(setup({ ...f.options('/stall?stop'), signal: controller.signal }),
    /setup was stopped while downloading model\.bin/);
  await until(() => requestsSince(start).includes('/stall?stop'), 'the request');
  controller.abort();
  await until(() => closedStalls.has('/stall?stop'), 'the stop to close the connection');
  await stopped;
  assert.deepEqual(f.listing(), []);
});

test('SIGINT stops a running setup with exit code 130 and leaves nothing under the model name', async t => {
  const f = fixture(t);
  const options = f.options('/stall?signal');
  const start = requests.length;
  const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'speech-setup-child.cjs'), JSON.stringify(options.sources),
    '--folder', f.folder, '--cli', CLI, '--decoder', options.decoder, '--program', options.program], { stdio: ['ignore', 'ignore', 'pipe'] });
  const pid = child.pid;
  assert.equal(typeof pid, 'number');
  let stderr = '';
  let closed = false;
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('close', () => { closed = true; });
  await until(() => requestsSince(start).includes('/stall?signal'), 'the child\'s request');
  process.kill(pid, 'SIGINT');
  await until(() => closed, 'the child to exit');
  assert.deepEqual([child.exitCode, child.signalCode], [130, null], stderr);
  assert.equal(stderr, 'setup was stopped while downloading model.bin\n');
  assert.deepEqual(f.listing(), []);
});

test('a --cli that names a missing file or a folder is refused before any download', async t => {
  const f = fixture(t);
  const start = requests.length;
  for (const cli of [path.join(f.dir, 'absent-cli.js'), f.dir]) {
    await assert.rejects(setup({ ...f.options('/model.bin'), cli }), { message: `--cli ${cli} is not a file: name the installed src/cli.js.` });
  }
  assert.deepEqual(requestsSince(start), []);
  assert.equal(fs.existsSync(f.folder), false);
});

test('the pinned table names both models with their sizes and checksums, frozen', () => {
  assert.deepEqual(Object.keys(MODELS), ['speech', 'vad']);
  assert.ok(Object.isFrozen(MODELS) && Object.values(MODELS).every(Object.isFrozen));
  assert.deepEqual(MODELS, {
    speech: { file: 'ggml-large-v3-turbo.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
      size: 1624555275, sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69' },
    vad: { file: 'ggml-silero-v5.1.2.bin', url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
      size: 885098, sha256: '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf' }
  });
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
  await assert.rejects(setup(f.options('/model.bin')), /model\.bin exists but is not the pinned file: expected 300000 bytes, SHA-256 [0-9a-f]{64}, found a file of 16 bytes\./);
  assert.equal(fs.readFileSync(path.join(f.folder, 'model.bin'), 'utf8'), 'a different file');
  const sameSize = Buffer.alloc(BODY.length, 'not the model ');
  fs.writeFileSync(path.join(f.folder, 'model.bin'), sameSize);
  await assert.rejects(setup(f.options('/model.bin')), new RegExp(`found a file of ${BODY.length} bytes, SHA-256 ` +
    `${createHash('sha256').update(sameSize).digest('hex')}\\.`));
  assert.deepEqual(fs.readFileSync(path.join(f.folder, 'model.bin')), sameSize);
  fs.rmSync(path.join(f.folder, 'model.bin'));
  fs.symlinkSync(path.join(f.dir, 'nowhere'), path.join(f.folder, 'model.bin'));
  await assert.rejects(setup(f.options('/model.bin')), new RegExp(`found a link to ${path.join(f.dir, 'nowhere')}\\.`));
  assert.equal(fs.readlinkSync(path.join(f.folder, 'model.bin')), path.join(f.dir, 'nowhere'));
  assert.deepEqual(requestsSince(start), []);
});

test('an entry that appears under the model name during the download is never replaced', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.folder);
  const other = path.join(f.dir, 'other.bin');
  fs.writeFileSync(other, 'other file');
  const model = path.join(f.folder, 'model.bin');
  const kinds = {
    'a file of 11 bytes': () => fs.writeFileSync(model, 'eleven byte'),
    [`a link to ${path.join(f.dir, 'nowhere')}`]: () => fs.symlinkSync(path.join(f.dir, 'nowhere'), model),
    [`a link to ${other}`]: () => fs.symlinkSync(other, model),
    'a folder': () => fs.mkdirSync(model)
  };
  for (const [what, place] of Object.entries(kinds)) {
    const running = setup(f.options('/gate'));
    await until(() => gates.length === 1, 'the held download');
    place();
    const before = fs.lstatSync(model);
    gates.shift()();
    await assert.rejects(running, { message: `${model} exists but is not the pinned file: expected ${BODY.length} bytes, SHA-256 ${SHA256}, found ${what}. ` +
      'Move it away and run setup again.' });
    const after = fs.lstatSync(model);
    assert.deepEqual([after.ino, after.size, after.mode], [before.ino, before.size, before.mode], what);
    assert.deepEqual(f.listing(), ['model.bin'], what);
    fs.rmSync(model, { recursive: true });
  }
  assert.equal(fs.readFileSync(other, 'utf8'), 'other file');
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
  const code = await main(['--folder', f.folder, '--cli', CLI, '--decoder', path.join(f.dir, 'absent'), '--program', options.program],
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
  const warnings = [];
  assert.equal(await main(['--folder', f.folder], { warn: line => warnings.push(line) }), 2);
  assert.match(warnings.join('\n'), /--folder and --cli are required/);
});

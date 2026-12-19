'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');

// Every file setup downloads, with the size and SHA-256 it must have. No flag or environment variable replaces them.
const MODELS = Object.freeze({
  speech: Object.freeze({
    file: 'ggml-large-v3-turbo.bin',
    url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin',
    size: 1624555275,
    sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69'
  }),
  // Downloaded only with --vad.
  vad: Object.freeze({
    file: 'ggml-silero-v5.1.2.bin',
    url: 'https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin',
    size: 885098,
    sha256: '29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf'
  })
});
const PROGRAMS = Object.freeze({
  decoder: Object.freeze({ label: 'decoder', name: 'ffmpeg', install: 'on macOS `brew install ffmpeg`, elsewhere the system ffmpeg package' }),
  program: Object.freeze({ label: 'speech program', name: 'whisper-cli',
    install: 'on macOS `brew install whisper.cpp`, elsewhere a build of whisper.cpp, which provides whisper-cli' })
});
const NAMES_FILE = 'names.txt';
const STARTER_NAMES = 'Discord\n';
const DOWNLOAD_TIME_LIMIT_MS = 60 * 60 * 1000;
const USER_AGENT = 'speech-model-setup';
const SIGNAL_EXIT_CODES = Object.freeze({ SIGINT: 130, SIGTERM: 143 });
const USAGE = 'Usage: node scripts/speech-setup.js --folder DIR --cli INSTALLED_CLI_JS [--decoder FILE] [--program FILE] [--vad]\n';

class Refusal extends Error {}

const describe = (size, sha256) => `${size} bytes, SHA-256 ${sha256}`;

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findProgram(name, given, searchPath = process.env.PATH ?? '') {
  if (given !== undefined) return isExecutable(path.resolve(given)) ? path.resolve(given) : null;
  const file = searchPath.split(path.delimiter).filter(Boolean).map(folder => path.resolve(folder, name)).find(isExecutable);
  return file ?? null;
}

async function hashFile(file, signal) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file, { signal })) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest('hex') };
}

// What is under a name, read without following a link, or null when nothing is.
function entryAt(file) {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return null;
  if (entry.isSymbolicLink()) return { what: `a link to ${fs.readlinkSync(file)}` };
  if (!entry.isFile()) return { what: entry.isDirectory() ? 'a folder' : 'something other than a file' };
  return { what: `a file of ${entry.size} bytes`, size: entry.size };
}

const notPinned = (file, source, what) => new Refusal(`${file} exists but is not the pinned file: expected ` +
  `${describe(source.size, source.sha256)}, found ${what}. Move it away and run setup again.`);

// Writes to a temporary name, stops at the pinned size, and gives the file its real name only once size and SHA-256 match.
async function download(source, file, { timeLimitMs = DOWNLOAD_TIME_LIMIT_MS, signal } = {}) {
  const temporary = `${file}.partial`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o644);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Refusal(`${temporary} exists: another setup may be downloading into this folder. If none is running, remove it and run setup again.`);
  }
  const output = fs.createWriteStream(temporary, { fd, flush: true });
  const limit = AbortSignal.timeout(timeLimitMs);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  const hash = createHash('sha256');
  let received = 0;
  const bound = new Transform({
    transform(chunk, encoding, done) {
      received += chunk.length;
      if (received > source.size) {
        done(new Refusal(`the file host sent more than the pinned ${source.size} bytes for ${source.file}, so the download was stopped there`));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    }
  });
  try {
    const response = await fetch(source.url, { headers: { 'user-agent': USER_AGENT }, signal: stop });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Refusal(`the file host answered HTTP ${response.status} for ${source.url}`);
    }
    await pipeline(Readable.fromWeb(response.body), bound, output, { signal: stop });
    const sha256 = hash.digest('hex');
    if (received !== source.size || sha256 !== source.sha256) {
      throw new Refusal(`the downloaded ${source.file} does not match: expected ${describe(source.size, source.sha256)}, got ${describe(received, sha256)}`);
    }
    // A link fails on any entry under the name, a dangling link included, where a rename would replace it.
    try {
      fs.linkSync(temporary, file);
    } catch (error) {
      throw error.code === 'EEXIST' ? notPinned(file, source, entryAt(file)?.what ?? 'an entry') : error;
    }
    fs.rmSync(temporary);
  } catch (error) {
    output.destroy();
    fs.rmSync(temporary, { force: true });
    if (error instanceof Refusal) throw error;
    if (signal?.aborted) throw new Refusal(`setup was stopped while downloading ${source.file}`);
    if (limit.aborted) throw new Refusal(`the download of ${source.file} did not finish within ${timeLimitMs / 1000} seconds`);
    throw new Refusal(`the download of ${source.file} failed: ${error.cause?.message ?? error.message}`);
  }
}

// A file already in place is kept when it matches and refused when it does not, never replaced.
async function ensureModel(folder, source, options, log) {
  const file = path.join(folder, source.file);
  const existing = entryAt(file);
  if (!existing) {
    log(`Downloading ${source.file} (${source.size} bytes) from ${source.url}`);
    await download(source, file, options);
    log(`${source.file}: downloaded and checked, ${describe(source.size, source.sha256)}`);
    return file;
  }
  const sha256 = existing.size === source.size ? (await hashFile(file, options.signal)).sha256 : null;
  if (sha256 !== source.sha256) throw notPinned(file, source, sha256 ? `${existing.what}, SHA-256 ${sha256}` : existing.what);
  log(`${source.file}: already in place and checked, ${describe(source.size, source.sha256)}`);
  return file;
}

function writeStarterNames(file) {
  try {
    fs.writeFileSync(file, STARTER_NAMES, { flag: 'wx', mode: 0o644 });
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

const quote = value => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

function configureCall({ cli, decoder, program, model, names, vad }) {
  return [
    `node ${quote(cli)} configure`,
    '  --state-dir "$HOME/.config/discord-surface"',
    '  --guild-id DISCORD_GUILD_ID --operator-id DISCORD_USER_ID --secret-file /absolute/path/to/discord.env',
    `  --speech-decoder ${quote(decoder)} --speech-program ${quote(program)}`,
    `  --speech-model ${quote(model)}`,
    `  --speech-prompt-file ${quote(names)}`,
    ...(vad ? [`  --speech-vad-model ${quote(vad)}`] : [])
  ].join(' \\\n');
}

async function setup({ folder, cli, decoder, program, vad = false, sources = MODELS, timeLimitMs, signal, log = console.log }) {
  const given = { decoder, program };
  const found = {};
  const missing = [];
  for (const [key, spec] of Object.entries(PROGRAMS)) {
    found[key] = findProgram(spec.name, given[key]);
    if (found[key]) log(`${spec.label}: ${found[key]}`);
    else {
      const where = given[key] === undefined ? `no ${spec.name} on the search path` : `${path.resolve(given[key])} is not an executable file`;
      missing.push(`The ${spec.label} was not found: ${where}. It is usually installed with ${spec.install}.`);
    }
  }
  const command = path.resolve(cli);
  if (!fs.statSync(command, { throwIfNoEntry: false })?.isFile()) missing.push(`--cli ${command} is not a file: name the installed src/cli.js.`);
  if (missing.length) throw new Refusal(missing.join('\n'));
  const target = path.resolve(folder);
  fs.mkdirSync(target, { recursive: true });
  const models = {};
  for (const key of vad ? ['speech', 'vad'] : ['speech']) models[key] = await ensureModel(target, sources[key], { timeLimitMs, signal }, log);
  const names = path.join(target, NAMES_FILE);
  if (writeStarterNames(names)) {
    log(`names file written: ${names}. Replace its text with the names and terms you say that are hard to hear, separated by ` +
      'commas. All of it is handed to the speech program, so add no notes to it.');
  } else log(`names file kept as it is: ${names}`);
  log('\nNothing is configured yet. To name the engine in the configuration, fill in the guild, the operator and the secret file, run:\n');
  log(configureCall({ ...found, cli: command, model: models.speech, names, vad: models.vad }));
  log('\nThen restart the Gateway.');
}

async function main(argv, { log, warn = line => process.stderr.write(`${line}\n`), ...overrides } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { folder: { type: 'string' }, cli: { type: 'string' }, decoder: { type: 'string' },
      program: { type: 'string' }, vad: { type: 'boolean' } } }));
  } catch (error) {
    warn(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (!values.folder || !values.cli) {
    warn(`--folder and --cli are required\n${USAGE}`);
    return 2;
  }
  const controller = new AbortController();
  const handlers = Object.keys(SIGNAL_EXIT_CODES).map(name => [name, () => controller.abort(name)]);
  for (const [name, handler] of handlers) process.once(name, handler);
  try {
    await setup({ ...values, ...overrides, ...(log ? { log } : {}), signal: controller.signal });
    return 0;
  } catch (error) {
    warn(controller.signal.aborted && !(error instanceof Refusal) ? 'setup was stopped' : error.message);
    return SIGNAL_EXIT_CODES[controller.signal.reason] ?? 1;
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { MODELS, Refusal, download, findProgram, main, setup };

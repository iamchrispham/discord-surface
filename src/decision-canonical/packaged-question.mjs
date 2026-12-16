import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { userInfo } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_TTL_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
const RESEARCH = ['research', 'you decide: panel it, then act on the verdict within existing gates'];
const FLAG_NAMES = {
  register: ['namespace', 'request-id', 'target', 'head', 'question', 'menu', 'ttl', 'no-research', 'state-root'],
  settle: ['qid', 'generation', 'target', 'selected', 'provenance', 'state-root'],
  read: ['qid', 'generation', 'state-root']
};

class QuestionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function resolveStateRoot(flags, env) {
  return path.resolve(flags['state-root'] ?? path.join(env.HOME || userInfo().homedir, '.config', 'discord-surface'));
}

export function canonicalPathsFor(root) {
  const stateDir = path.join(root, 'decision-questions');
  return {
    root,
    stateDir,
    questionDir: path.join(stateDir, 'questions'),
    answerDir: path.join(stateDir, 'answers'),
    answeredDir: path.join(stateDir, 'answered'),
    claimsDir: path.join(stateDir, 'claims'),
    claimsDoneDir: path.join(stateDir, 'claims-done'),
    acceptsFile: path.join(stateDir, 'accepts.ndjson'),
    disarmFile: path.join(stateDir, 'disarm')
  };
}

function parseFlags(operation, args) {
  if (!Object.hasOwn(FLAG_NAMES, operation)) throw new QuestionError('INVALID_OPERATION', 'unsupported question operation');
  const flags = Object.create(null);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const name = arg.slice(2);
    if (!arg.startsWith('--') || !FLAG_NAMES[operation].includes(name) || Object.hasOwn(flags, name)) {
      throw new QuestionError('INVALID_ARGUMENT', 'unexpected question argument');
    }
    flags[name] = name === 'no-research' ? true : args[++index];
  }
  return flags;
}

function validText(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit && !value.includes('\0');
}

function requiredText(value, label, limit) {
  if (!validText(value, limit)) throw new QuestionError('INVALID_ARGUMENT', `invalid ${label}`);
  return value;
}

function menuEntries(menu, noResearch) {
  if (!Array.isArray(menu) || !menu.length) throw new QuestionError('INVALID_MENU', 'question menu is empty');
  const entries = menu.map(item => {
    const raw = typeof item === 'string' ? item : requiredText(item?.key, 'menu key', 80);
    const entry = typeof item === 'object' && item?.consequence ? `${raw}=${item.consequence}` : raw;
    const split = entry.indexOf('=');
    const key = (split === -1 ? entry : entry.slice(0, split)).toLowerCase();
    const consequence = split === -1 ? '' : entry.slice(split + 1);
    requiredText(key, 'menu key', 80);
    if (consequence) requiredText(consequence, 'menu consequence', 2000);
    return [key, consequence || null];
  });
  if (!noResearch && !entries.some(([key]) => key === RESEARCH[0])) entries.push(RESEARCH);
  if (entries.length > 25 || new Set(entries.map(([key]) => key)).size !== entries.length) {
    throw new QuestionError('INVALID_MENU', 'question requires 1 to 25 unique menu keys');
  }
  return entries;
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function readRecord(directory) {
  const entry = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isDirectory()) throw new QuestionError('DAMAGED_RECORD', 'question record directory is invalid');
  const fd = fs.openSync(path.join(directory, 'record.json'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.size > 512 * 1024) throw new QuestionError('DAMAGED_RECORD', 'question record cannot be read');
    try {
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch (error) {
      if (error instanceof SyntaxError) throw new QuestionError('DAMAGED_RECORD', 'question record is not valid JSON');
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function privateDirectory(directory) {
  const firstCreated = fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const entry = fs.lstatSync(directory);
  if (!entry.isDirectory() || (entry.mode & 0o077)) {
    throw new QuestionError('UNSAFE_DIRECTORY', 'question storage requires a private directory');
  }
  return firstCreated;
}

function assertAnswerOpen(expiresAt) {
  if (Date.now() >= expiresAt) throw new QuestionError('QUESTION_EXPIRED', 'question has expired');
}

function syncDirectory(directory) {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publishRecord(stateDir, destination, record, expiresAt = Infinity) {
  const parent = path.dirname(destination);
  const createdState = privateDirectory(stateDir);
  const createdParent = privateDirectory(parent);
  const firstCreated = createdState ?? createdParent;
  if (firstCreated) {
    // Flush the path to the parent before a later retry can find a published record.
    const top = path.dirname(firstCreated);
    for (let directory = path.dirname(parent); ; directory = path.dirname(directory)) {
      syncDirectory(directory);
      if (directory === top) break;
    }
  }
  const staged = fs.mkdtempSync(path.join(parent, '.pending-'));
  try {
    fs.writeFileSync(path.join(staged, 'record.json'), JSON.stringify(record), { mode: 0o600, flag: 'wx', flush: true });
    syncDirectory(staged);
    assertAnswerOpen(expiresAt);
    // A rename can publish the complete record, but cannot replace another writer's nonempty directory.
    let created = true;
    try {
      fs.renameSync(staged, destination);
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
      created = false;
    }
    syncDirectory(parent);
    return created;
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
}

function questionRecord(directory, qid, generation) {
  const saved = readRecord(directory);
  if (saved === undefined) return undefined;
  if (saved?.qid !== qid || saved?.question_generation !== generation ||
      saved.qid !== hash([saved.namespace, saved.request_id]).slice(0, 32) ||
      saved.question_generation !== hash([saved.target, saved.head, saved.text, saved.menu, saved.ttl]) ||
      !Array.isArray(saved.menu) || !Number.isFinite(saved.expires_at)) {
    throw new QuestionError('DAMAGED_RECORD', 'question record does not match its identity');
  }
  return saved;
}

function register(flags, paths) {
  const namespace = requiredText(flags.namespace, 'namespace', 256);
  const request_id = requiredText(flags['request-id'], 'request id', 256);
  const target = requiredText(flags.target, 'target', 256);
  const head = requiredText(flags.head, 'head', 256);
  const text = requiredText(flags.question, 'question', 10000);
  const menu = menuEntries(JSON.parse(flags.menu), flags['no-research']);
  const ttl = flags.ttl === undefined ? DEFAULT_TTL_HOURS : Number(flags.ttl);
  const expires_at = Date.now() + ttl * HOUR_MS;
  if (ttl <= 0 || !Number.isFinite(expires_at)) throw new QuestionError('INVALID_TTL', 'question TTL must be positive hours');
  const qid = hash([namespace, request_id]).slice(0, 32);
  const question_generation = hash([target, head, text, menu, ttl]);
  const directory = path.join(paths.questionDir, `${qid}-${question_generation}`);
  const question = { qid, question_generation, namespace, request_id, target, head, text, menu, ttl, expires_at };
  let saved = questionRecord(directory, qid, question_generation);
  if (saved) syncDirectory(paths.questionDir);
  const created = !saved && publishRecord(paths.stateDir, directory, question);
  saved ??= created ? question : questionRecord(directory, qid, question_generation);
  if (!saved) throw new QuestionError('MISSING_QUESTION', 'question record disappeared during registration');
  return {
    qid, question_generation, namespace, request_id, target,
    answers: menu.map(([key]) => key),
    consequences: Object.fromEntries(menu.filter(([, consequence]) => consequence !== null)),
    outcome: created ? 'registered' : 'reused', expires_at: saved.expires_at
  };
}

function answerRecord(directory, question) {
  const saved = readRecord(directory);
  if (saved === undefined) return undefined;
  if (saved?.qid !== question.qid || saved?.question_generation !== question.question_generation ||
      saved?.target !== question.target || !question.menu.some(([key]) => key === saved.answer) ||
      !validText(saved.provenance, 256)) {
    throw new QuestionError('DAMAGED_RECORD', 'answer record does not match its question');
  }
  return saved;
}

function answer(operation, flags, paths) {
  const qid = flags.qid;
  const question_generation = flags.generation;
  if (!/^[a-f0-9]{32}$/.test(qid) || !/^[a-f0-9]{64}$/.test(question_generation)) {
    throw new QuestionError('UNKNOWN_QUESTION', 'question identity is invalid');
  }
  const key = `${qid}-${question_generation}`;
  const question = questionRecord(path.join(paths.questionDir, key), qid, question_generation);
  if (!question) throw new QuestionError('UNKNOWN_QUESTION', 'question generation was not registered');
  const directory = path.join(paths.answerDir, key);
  const reference = { qid, question_generation, evidence_name: `${key}/record.json` };
  let saved = answerRecord(directory, question);
  if (operation === 'read') {
    if (!saved) throw new QuestionError('NO_ANSWER', 'question has no answer');
    return { ...reference, source: 'current', answer: saved };
  }

  const { selected, target, provenance } = flags;
  if (target !== question.target || !question.menu.some(([key]) => key === selected)) {
    throw new QuestionError('INVALID_ANSWER', 'answer does not match the target and menu');
  }
  requiredText(provenance, 'answer provenance', 256);
  if (!saved) {
    assertAnswerOpen(question.expires_at);
    const proposed = { qid, question_generation, target, answer: selected, provenance };
    const created = publishRecord(paths.stateDir, directory, proposed, question.expires_at);
    saved = created ? proposed : answerRecord(directory, question);
    if (!saved) throw new QuestionError('MISSING_ANSWER', 'answer record disappeared during settlement');
  } else {
    syncDirectory(paths.answerDir);
  }
  return {
    ...reference, target, selected, outcome: saved.answer === selected ? 'won' : 'lost',
    winner: { source: 'current', materialized: true }, canonical_reference: reference
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [operation, ...args] = process.argv.slice(2);
  try {
    const flags = parseFlags(operation, args);
    const paths = canonicalPathsFor(resolveStateRoot(flags, process.env));
    const payload = operation === 'register' ? register(flags, paths) : answer(operation, flags, paths);
    process.stdout.write(JSON.stringify({ ok: true, operation, ...payload }));
  } catch (error) {
    const refusal = error instanceof QuestionError
      ? { code: error.code, message: error.message }
      : { code: 'QUESTION_STORAGE_ERROR', message: 'could not use packaged question storage' };
    process.stdout.write(JSON.stringify({ ok: false, error: refusal }));
    process.exitCode = 1;
  }
}

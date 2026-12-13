import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.NODE_TEST_CONTEXT) throw new Error('Decision question fixture requires the test runner');

export function resolveStateRoot(flags, env) {
  return path.resolve(flags['state-root'] ?? env.TG_CANONICAL_STATE_ROOT ?? env.HOME);
}

export function canonicalPathsFor(stateRoot, env) {
  const root = path.resolve(env.TELEGRAM_ROOT ?? path.join(stateRoot, 'producer'));
  const stateDir = path.join(stateRoot, 'state');
  return {
    root, stateDir,
    questionDir: path.join(root, 'questions'),
    answerDir: path.join(root, 'answers'),
    answeredDir: path.join(root, 'answered'),
    claimsDir: path.join(stateDir, 'claims'),
    claimsDoneDir: path.join(stateDir, 'claims-done'),
    acceptsFile: path.join(stateDir, 'accepts'),
    disarmFile: path.join(stateDir, 'disarm')
  };
}

function reply(operation, body) {
  return { ok: true, operation, ...body };
}

function refuse(code, message) {
  return { ok: false, error: { code, message } };
}

function readRecord(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function publishOnce(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), randomUUID());
  fs.writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(temp, file);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    fs.unlinkSync(temp);
  }
}

function menuFrom(value, addResearch) {
  const entries = JSON.parse(value).map(item => {
    const parts = typeof item === 'string' ? item.split('=') : item.key.split('=');
    return [parts[0].toLowerCase(), (typeof item === 'string' ? parts.slice(1).join('=') :
      item.consequence || parts.slice(1).join('=')) || undefined];
  });
  if (addResearch && !entries.some(([key]) => key === 'research')) {
    entries.push(['research', 'you decide: panel it, then act on the verdict within existing gates']);
  }
  return { answers: entries.map(([key]) => key), consequences: Object.fromEntries(entries) };
}

function register(flags, paths) {
  const namespace = flags.get('namespace');
  const request_id = flags.get('request-id');
  const qid = 'fixture-' + createHash('sha256').update(JSON.stringify([namespace, request_id])).digest('hex').slice(0, 24);
  const question = {
    qid, question_generation: 'generation-' + qid, namespace, request_id,
    target: flags.get('target'), head: flags.get('head'), text: flags.get('question'),
    ...menuFrom(flags.get('menu'), !flags.has('no-research'))
  };
  const file = path.join(paths.questionDir, qid + '.json');
  const created = publishOnce(file, question);
  if (!created && JSON.stringify(readRecord(file)) !== JSON.stringify(question)) {
    return refuse('IDEMPOTENCY_CONFLICT', 'the fixture request already has different question data');
  }
  return reply('register', { ...question, outcome: created ? 'registered' : 'reused' });
}

function answer(operation, flags, paths) {
  const qid = flags.get('qid');
  const question = readRecord(path.join(paths.questionDir, qid + '.json'));
  if (!question || question.question_generation !== flags.get('generation')) return refuse('UNKNOWN_QUESTION', 'fixture question not found');
  const { target, question_generation } = question;
  const reference = { qid, question_generation, evidence_name: qid + '.json' };
  const file = path.join(paths.answerDir, reference.evidence_name);
  if (operation === 'settle') {
    const answer = flags.get('selected');
    if (flags.get('target') !== target || !question.answers.includes(answer)) return refuse('INVALID_ANSWER', 'fixture answer does not match the question');
    const won = publishOnce(file, { qid, question_generation, target, answer });
    return reply(operation, { ...reference, target, selected: answer, outcome: won ? 'won' : 'lost',
      winner: { source: 'current', materialized: true }, canonical_reference: reference });
  }
  const saved = readRecord(file);
  return saved ? reply(operation, { ...reference, target, source: 'current', answer: saved }) :
    refuse('NO_ANSWER', 'fixture question has no answer');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [operation, ...parameters] = process.argv.slice(2);
  const flags = new Map();
  for (let index = 0; index < parameters.length; index += 1) {
    const name = parameters[index].slice(2);
    flags.set(name, name === 'no-research' ? true : parameters[++index]);
  }
  const paths = canonicalPathsFor(resolveStateRoot(Object.fromEntries(flags), process.env), process.env);
  if (!['register', 'settle', 'read'].includes(operation)) throw new Error('Unexpected fixture operation: ' + operation);
  const result = operation === 'register' ? register(flags, paths) : answer(operation, flags, paths);
  process.stdout.write(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

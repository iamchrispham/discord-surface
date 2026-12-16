import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
export { canonicalPathsFor, resolveStateRoot } from './decision-question-fixture.mjs';

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [operation, ...args] = process.argv.slice(2);
  const flags = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, index) => args.slice(index * 2, index * 2 + 2)));
  const root = flags['--state-root'];
  assert.ok(process.env.NODE_TEST_CONTEXT && root && fs.existsSync(join(root, 'fixture-779')));
  const file = name => join(root, name);
  const answerFile = file('answer-779.json');
  const reference = { qid: flags['--qid'], question_generation: flags['--generation'], evidence_name: 'answer-779.json' };
  async function hold(marker) {
    const until = performance.now() + 5_000;
    while (!fs.existsSync(file(marker)) && performance.now() < until) await wait(5);
    assert.ok(fs.existsSync(file(marker)), 'store stand-in reached its own deadline');
  }
  if (operation === 'settle') {
    const first = !fs.existsSync(file('first-779'));
    if (first) {
      process.on('SIGTERM', () => fs.writeFileSync(file('sigterm-779'), 'received'));
      fs.writeFileSync(file('first-779'), 'started');
      await hold('release-first-779');
    }
    try {
      fs.writeFileSync(answerFile, JSON.stringify({ qid: reference.qid, question_generation: reference.question_generation,
        target: flags['--target'], answer: flags['--selected'], writer: first ? 'first' : 'retry' }), { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (first) fs.writeFileSync(file('returned-779'), 'settled');
    else {
      fs.writeFileSync(file('retry-779'), 'settled');
      await hold('release-retry-779');
    }
    process.stdout.write(JSON.stringify({ ok: true, operation }));
  } else {
    assert.equal(operation, 'read');
    process.stdout.write(JSON.stringify({ ok: true, operation, ...reference, source: 'current',
      answer: JSON.parse(fs.readFileSync(answerFile, 'utf8')) }));
  }
}

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { selectionRefusal, unrunnableTestFile } = require('../scripts/test-gate');

const PROJECT = path.resolve(__dirname, '..');

const EXCLUDED = new Map([
  ['test/surface.test.js', 'requires the 19 registered surface-*.test.js suites, so listing it would run each of them twice']
]);

// Walks the file system rather than asking git, so the check also holds in an exported copy with no repository.
function testFiles(root, directory = 'test') {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return testFiles(root, relative);
    return /\.test\.[cm]?[jt]s$/.test(entry.name) ? [relative] : [];
  });
}

function withNodeOptions(value, action) {
  const saved = process.env.NODE_OPTIONS;
  if (value === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = value;
  try {
    return action();
  } finally {
    if (saved === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = saved;
  }
}

// The runner also refuses a selection option in the caller's NODE_OPTIONS, so its file check is asked with none set.
const runnerRefusal = (suites, root) => withNodeOptions(undefined, () => selectionRefusal(suites, root));

function registrationProblems(root, excluded) {
  const registered = new Set(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.test.split(/\s+/));
  const files = testFiles(root);
  const present = new Set(files);
  return [
    ...files.filter(file => !excluded.has(file)).map(unrunnableTestFile).filter(Boolean),
    ...files.filter(file => !registered.has(file) && !excluded.has(file) && !unrunnableTestFile(file)).map(file => `${file} is neither in scripts.test nor excluded`),
    ...[...excluded.keys()].filter(file => !present.has(file)).map(file => `${file} is excluded but does not exist`),
    ...[...excluded.keys()].filter(file => registered.has(file)).map(file => `${file} is both excluded and in scripts.test`)
  ];
}

test('every test file is in scripts.test or excluded with a reason', () => {
  assert.deepEqual(registrationProblems(PROJECT, EXCLUDED), []);
  for (const [file, reason] of EXCLUDED) assert.ok(reason.trim(), `${file} needs a reason`);
});

test('a test file in neither list, or a stale exclusion, is refused', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node scripts/test-gate.js test/listed.test.js test/both.test.js' } }));
  for (const file of ['listed.test.js', 'both.test.js', 'excluded.test.js', 'helper.js', 'nested/dark.test.cjs']) {
    fs.writeFileSync(path.join(root, 'test', file), '');
  }
  const excluded = new Map([['test/excluded.test.js', 'reason'], ['test/both.test.js', 'reason'], ['test/gone.test.js', 'reason']]);
  assert.deepEqual(registrationProblems(root, excluded), [
    'test/nested/dark.test.cjs is neither in scripts.test nor excluded',
    'test/gone.test.js is excluded but does not exist',
    'test/both.test.js is both excluded and in scripts.test'
  ]);
});

test('an unlisted .mjs test is refused and a Node snapshot file is not a test', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node scripts/test-gate.js test/zz.test.js' } }));
  fs.writeFileSync(path.join(root, 'test', 'zz.test.js'), '');
  fs.writeFileSync(path.join(root, 'test', 'zz.test.mjs'), '');
  assert.deepEqual(registrationProblems(root, new Map()), [
    'test/zz.test.mjs cannot run: the test runner runs only .js and .cjs files under test/, so rename or move it'
  ]);
  fs.rmSync(path.join(root, 'test', 'zz.test.mjs'));
  fs.writeFileSync(path.join(root, 'test', 'zz.test.js.snapshot'), '');
  assert.deepEqual(registrationProblems(root, new Map()), []);
});

test('the registration check accepts exactly the test files the runner runs, and both refuse the rest by name', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test'));
  for (const callerOptions of [undefined, '--test-name-pattern=x', '--max-old-space-size=4096']) {
    const accepted = [];
    withNodeOptions(callerOptions, () => {
      for (const extension of ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts']) {
        const file = `test/zz.test.${extension}`;
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: `node scripts/test-gate.js ${file}` } }));
        fs.writeFileSync(path.join(root, file), '');
        const refusal = runnerRefusal([file], root);
        assert.deepEqual(registrationProblems(root, new Map()), refusal ? [refusal] : [], `${file} with NODE_OPTIONS ${callerOptions}`);
        if (!refusal) accepted.push(extension);
        fs.rmSync(path.join(root, file));
      }
    });
    assert.deepEqual(accepted, ['js', 'cjs'], `NODE_OPTIONS ${callerOptions}`);
  }
});

test('the runner accepts only the complete registered list, nested paths and names without .test. included', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test', 'nested'), { recursive: true });
  const registered = ['test/zz.test.js', 'test/nested/deep.test.cjs', 'test/scenario.cjs'];
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: `node scripts/test-gate.js ${registered.join(' ')}` } }));
  for (const file of registered) fs.writeFileSync(path.join(root, file), '');
  assert.deepEqual(registrationProblems(root, new Map()), []);
  for (const file of registered) assert.equal(unrunnableTestFile(file), null, file);
  assert.equal(runnerRefusal(registered, root), null);
  const shorterLists = [...registered.map(file => [file]), ...registered.map(file => registered.filter(other => other !== file))];
  for (const suites of shorterLists) {
    assert.equal(runnerRefusal(suites, root), 'test gate requires the complete registered suite list without selection options', suites.join(' '));
  }
});

test('the runner refuses an empty list when none is registered, and the complete list in another order, so its printed arguments always equal scripts.test', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'test'));
  const refusal = 'test gate requires the complete registered suite list without selection options';
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node scripts/test-gate.js' } }));
  assert.equal(runnerRefusal([], root), refusal);
  const registered = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js'];
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: `node scripts/test-gate.js ${registered.join(' ')}` } }));
  assert.equal(runnerRefusal(registered, root), null);
  for (const suites of [[...registered].reverse(), [registered[1], registered[0], registered[2]]]) {
    assert.equal(runnerRefusal(suites, root), refusal, suites.join(' '));
  }
});

test('a runnable test written as ./test/... or as an absolute path is told how to write it', () => {
  const rename = 'cannot run: the test runner runs only .js and .cjs files under test/, so rename or move it';
  for (const [input, message] of [
    ['./test/test-registration.test.js', 'cannot run as written: pass it as test/test-registration.test.js'],
    ['./test/ordinary-claude-scenarios/binding-owner.cjs', 'cannot run as written: pass it as test/ordinary-claude-scenarios/binding-owner.cjs'],
    [path.join(PROJECT, 'test', 'test-registration.test.js'), 'cannot run as written: pass it as test/test-registration.test.js'],
    ['./test/zz.test.mjs', rename],
    [path.join(PROJECT, 'scripts', 'test-gate.js'), rename]
  ]) {
    const result = spawnSync(process.execPath, [path.join(PROJECT, 'scripts', 'test-gate.js'), input], { cwd: PROJECT, encoding: 'utf8' });
    assert.equal(result.status, 4, input);
    assert.equal(result.stderr, `${input} ${message}\n`);
  }
});

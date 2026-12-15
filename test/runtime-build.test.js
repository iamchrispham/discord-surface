'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const LEGACY = 'discord-surface example build is missing; run npm run build before starting';
const INCOMPLETE = 'discord-surface build is out of date or incomplete; run npm run build before starting';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'discord-740-build-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkg = path.join(root, 'package');
  const filename = path.join(pkg, 'src/loader.js');
  const write = (file, source) => {
    const target = path.join(pkg, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  };
  write('src/runtime-build.js', fs.readFileSync(path.join(__dirname, '../src/runtime-build.js')));
  const { loadRuntimeBuild } = require(path.join(pkg, 'src/runtime-build.js'));
  let original;
  const localRequire = createRequire(filename);
  const load = request => {
    try {
      return localRequire(request);
    } catch (error) {
      original = error;
      throw error;
    }
  };
  return {
    write, loadRuntimeBuild, filename,
    run: () => loadRuntimeBuild(load, filename, '../dist/entry.js', LEGACY),
    original: () => original
  };
}

test('a missing entry keeps its original advice and Node error', t => {
  const f = fixture(t);
  assert.throws(f.run, error => {
    assert.equal(error.message, LEGACY);
    assert.equal(error.cause, f.original());
    assert.equal(error.cause.code, 'MODULE_NOT_FOUND');
    return true;
  });
});

test('a missing internal module gets rebuild advice with the Node error as cause', t => {
  const f = fixture(t);
  f.write('dist/entry.js', "module.exports = require('./nested/absent');");
  assert.throws(f.run, error => {
    assert.equal(error.message, INCOMPLETE);
    assert.equal(error.cause, f.original());
    assert.match(error.cause.message, /^Cannot find module '\.\/nested\/absent'/);
    return true;
  });
});

for (const [label, files, message] of [
  ['bare dependency', { 'dist/entry.js': "require('discord-740-absent-dependency');" }, /discord-740-absent-dependency/],
  ['dependency with its own dist', {
    'dist/entry.js': "require('discord-740-dependency');",
    'node_modules/discord-740-dependency/index.js': "require('./dist/absent');"
  }, /\.\/dist\/absent/],
  ['external directory named dist', {
    'dist/entry.js': "require('../../outside/dist/absent');"
  }, /outside\/dist\/absent/],
  ['sibling named dist-extra', { 'dist/entry.js': "require('../dist-extra/absent');" }, /dist-extra\/absent/],
  ['syntax error', { 'dist/entry.js': 'module.exports = ;' }, /Unexpected token/],
  ['application error', { 'dist/entry.js': "throw new Error('entry failed');" }, /entry failed/]
]) {
  test(`passes through a ${label} unchanged`, t => {
    const f = fixture(t);
    for (const [file, source] of Object.entries(files)) f.write(file, source);
    assert.throws(f.run, error => {
      assert.equal(error, f.original());
      assert.match(error.message, message);
      return true;
    });
  });
}

test('an error that lacks a require stack keeps its identity', t => {
  const f = fixture(t);
  const error = Object.assign(new Error("Cannot find module '../dist/entry.js'"), { code: 'MODULE_NOT_FOUND' });
  const load = () => { throw error; };
  assert.throws(() => f.loadRuntimeBuild(load, f.filename, '../dist/entry.js', LEGACY),
    thrown => thrown === error);
});

test('a complete CommonJS build retains export identity across repeated loads', t => {
  const f = fixture(t);
  f.write('dist/entry.js', 'module.exports = { value: 740 };');
  const first = f.run();
  assert.deepEqual(first, { value: 740 });
  assert.equal(f.run(), first);
});

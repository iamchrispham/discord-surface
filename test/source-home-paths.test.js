const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const SCAN_PATHS = ['src', 'test', 'scripts', 'docs', ':(top,glob)*'];
// Literal text only. Tilde expansion and concatenated strings are outside this check.
const HOME_USER = String.raw`(/(Users|home)/|[[:alpha:]]:[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/]+)[[:alnum:]_.@+-]+`;
const LOCAL_GIT_VARIABLES = new Set(execFileSync('git', ['rev-parse', '--local-env-vars'], {
  encoding: 'utf8', timeout: 5000,
}).trim().split('\n'));
const GIT_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !LOCAL_GIT_VARIABLES.has(key))),
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
};

function isDocPlaceholder(file, match) {
  const isDoc = file.startsWith('docs/') || /^[^/]+\.md$/.test(file);
  return isDoc && match.split(/[/\\]/).at(-1) === 'you';
}

function homePaths(root) {
  const hits = new Set();
  for (const copy of [[], ['--cached']]) {
    const result = spawnSync('git', ['--no-replace-objects', 'grep', ...copy, '-I', '-n', '-o', '-z', '-E',
      HOME_USER, '--', ...SCAN_PATHS], { cwd: root, env: GIT_ENV, encoding: 'utf8', timeout: 5000 });
    if (result.error) throw result.error;
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    for (const [, file, line, match] of result.stdout.matchAll(/([^\0]+)\0(\d+)\0([^\n]+)\n/g)) {
      if (!isDocPlaceholder(file, match)) hits.add(`${file}:${line} ${match}`);
    }
  }
  return [...hits].sort();
}

test('tracked source, tests, scripts, docs and root files use portable home paths', () => {
  assert.deepEqual(homePaths(ROOT), []);
});

test('home path scan reads tracked working and staged text, with the named placeholder allowed in docs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-surface-home-paths-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = args => execFileSync('git', args, {
    cwd: root, env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' },
    stdio: 'pipe', timeout: 5000,
  });
  const write = (file, contents) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };
  const mac = ['/Users', 'developer', 'project'].join('/');
  const linux = ['/home', 'builder', 'bin'].join('/');
  const windows = ['C:', 'Users', 'builder', 'bin'].join('\\');
  const escapedWindows = ['D:', 'Users', 'developer', 'bin'].join('\\\\');
  const placeholder = ['/Users', 'you', '.config'].join('/');
  const nearPlaceholder = ['/Users', 'you-too', 'config'].join('/');
  git(['init', '-q']);
  write('docs/setup.md', placeholder);
  write('INSTALL.md', nearPlaceholder);
  write('package.json', JSON.stringify({ scripts: { build: linux } }));
  write('.root-config', 'clean');
  write('scripts/start.sh', [windows, escapedWindows].join('\n'));
  write('test/seed.js', linux);
  write('src/main.js', 'clean');
  git(['add', '.']);
  write('src/main.js', mac);
  write('test/seed.js', 'clean');
  write('package.json', '{}');
  write('.root-config', mac);
  write('untracked.md', mac);
  assert.deepEqual(homePaths(root), [
    `.root-config:1 ${path.posix.dirname(mac)}`,
    `INSTALL.md:1 ${path.posix.dirname(nearPlaceholder)}`,
    `package.json:1 ${path.posix.dirname(linux)}`,
    'scripts/start.sh:1 ' + ['C:', 'Users', 'builder'].join('\\'),
    'scripts/start.sh:2 ' + ['D:', 'Users', 'developer'].join('\\\\'),
    `src/main.js:1 ${path.posix.dirname(mac)}`,
    `test/seed.js:1 ${path.posix.dirname(linux)}`,
  ]);
});

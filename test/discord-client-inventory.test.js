'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OWNER_CALL = 'withRateLimitWait';
const OWNER = 'owner';
const GIVE_UP = 'give-up';

// Every Discord or REST client built under src. A waiting client is built inside withRateLimitWait so a 429 that names
// no wait is not asked again at once. A give-up client has the library reject every rate limit, handles the 429 itself,
// and keeps the library's own transport.
const SITES = {
  'src/cli/binding-commands.js': [OWNER, OWNER],
  'src/cli/handoff-fence-command.js': [GIVE_UP], // its own 429 handling in src/cli/handoff-fence-rest.js
  'src/cli/provision-commands.js': [OWNER, OWNER],
  'src/cli/ticket-thread-commands.js': [OWNER, OWNER],
  'src/discord.js': [OWNER],
  'src/discord/refused-thread-transport.js': [GIVE_UP] // takes the transport beneath the wait
};

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:c|m)?[jt]s$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });
}

function clientSites(file) {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
  const sites = [];
  const visit = node => {
    if (ts.isNewExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(source);
      if (name === 'Client' || name === 'REST') {
        const parent = node.parent;
        const wrapped = ts.isCallExpression(parent) && parent.expression.getText(source) === OWNER_CALL;
        sites.push(wrapped ? OWNER : GIVE_UP);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

test('every Discord client built in src is listed as waiting through the rate limit owner or giving up', () => {
  const found = {};
  for (const file of sourceFiles(SRC)) {
    const sites = clientSites(file);
    if (sites.length) found[path.relative(ROOT, file)] = sites;
  }
  assert.deepEqual(found, SITES);
  assert.equal(Object.values(found).flat().length, 9);
});

'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const test = require('node:test');

test('loading the state entrypoint leaves discord.js unloaded', t => {
  const probe = [
    "const path = require('node:path');",
    'setTimeout(() => process.exit(124), 10_000).unref();',
    'const start = performance.now();',
    'require(process.argv[1]);',
    'const elapsedMs = performance.now() - start;',
    'const files = Object.keys(require.cache);',
    "const sdk = path.sep + path.join('node_modules', 'discord.js') + path.sep;",
    'const discordModules = files.filter(file => file.includes(sdk)).length;',
    'console.log(JSON.stringify({ elapsedMs, modules: files.length, discordModules }));'
  ].join(' ');
  const output = execFileSync(process.execPath, ['-e', probe, require.resolve('../src/state.js')], {
    encoding: 'utf8'
  });
  const { elapsedMs, modules, discordModules } = JSON.parse(output);
  t.diagnostic(`State loaded ${modules} modules in ${elapsedMs.toFixed(2)} ms, ${discordModules} from discord.js`);
  assert.equal(discordModules, 0, 'discord.js modules loaded by the state entrypoint');
});

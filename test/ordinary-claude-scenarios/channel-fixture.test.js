'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { CHILD_KILL_MS, CHILD_TEST_TIMEOUT_MS } = require('../child-process-limits');
const { waitForProcessGone } = require('../surface-fixtures');
const { fixture } = require('./fixture.cjs');
const { expectWithin, spawnChannel, spawnGateway } = require('./channel-fixture.cjs');

// Stands in for a test process that dies before the Gateway's preload runs.
const STAND_IN = `
const [fixturePath, f, pidFile] = process.argv.slice(1);
const gateway = require(fixturePath).spawnGateway({ after() {} }, JSON.parse(f), { messageId: '1', content: 'held' });
require('node:fs').writeFileSync(pidFile, String(gateway.child.pid));
gateway.child.kill('SIGSTOP');
process.exit(0);
`;

test('the channel Gateway exits when its test process died before the preload ran', { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
  const f = fixture(t);
  f.state.close();
  const pidFile = path.join(f.dir, 'gateway.pid');
  const standIn = spawnSync(process.execPath, ['-e', STAND_IN, require.resolve('./channel-fixture.cjs'),
    JSON.stringify({ dir: f.dir, db: f.db, binding: { channelId: f.binding.channelId } }), pidFile],
  { encoding: 'utf8', timeout: CHILD_KILL_MS });
  const gateway = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null;
  let gone = false;
  t.after(() => { if (gateway && !gone) try { process.kill(gateway, 'SIGKILL'); } catch {} });
  assert.equal(standIn.status, 0, standIn.stderr);
  process.kill(gateway, 'SIGCONT');
  await waitForProcessGone(gateway);
  gone = true;
});

for (const [name, spawnChild] of [['Claude channel', spawnChannel], ['Gateway', (t, f) => spawnGateway(t, f, { messageId: '1', content: 'held' })]]) {
  test(`a wait that runs past the ${name}'s kill reports the kill`, { timeout: CHILD_TEST_TIMEOUT_MS }, async t => {
    const f = fixture(t);
    f.state.close();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = spawnChild(t, f);
    t.mock.timers.tick(CHILD_KILL_MS);
    t.mock.timers.reset();
    await assert.rejects(expectWithin(() => false, 'the awaited event', [child]),
      { message: `the awaited event did not happen: ${name} was killed at its ${CHILD_KILL_MS} ms limit` });
  });
}

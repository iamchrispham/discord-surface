const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { main } = require('../src/cli');
const { SurfaceState } = require('../src/state');

test('configure and status set, preserve, and clear the town hall without admitting a session binding', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'discord-804-config-'));
  const argv = process.argv;
  const write = process.stdout.write;
  const commands = ['--state-dir', dir];
  const config = ['--operator-id', '123456789012345678', '--guild-id', '1', '--secret-file', path.join(dir, 'secret')];
  let output;
  async function run(command, ...flags) {
    output = '';
    process.argv = [...argv.slice(0, 2), command, ...commands, ...flags];
    await main();
    return JSON.parse(output);
  }
  try {
    process.stdout.write = chunk => { output += chunk; return true; };
    assert.equal((await run('configure', ...config, '--town-hall-channel-id', '101')).townHallChannelId, '101');
    assert.equal((await run('status')).config.townHallChannelId, '101');
    assert.equal((await run('configure', ...config)).townHallChannelId, '101');
    const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
    const binding = { channelId: '101', guildId: '1', provider: 'codex',
      nativeId: '12345678-1234-4234-8234-123456789012', workspace: dir };
    try {
      assert.throws(() => state.bind(binding, { intakeCutoff: '0' }), /configured as the town hall/);
      assert.equal((await run('configure', ...config, '--town-hall-channel-id', 'none')).townHallChannelId, undefined);
      assert.equal((await run('status')).config.townHallChannelId, undefined);
      state.bind(binding, { intakeCutoff: '0' });
      await assert.rejects(run('configure', ...config, '--town-hall-channel-id', '101'), /already bound to a session/);
      assert.equal((await run('status')).config.townHallChannelId, undefined);
    } finally {
      state.close();
    }
  } finally {
    process.argv = argv;
    process.stdout.write = write;
    rmSync(dir, { recursive: true, force: true });
  }
});

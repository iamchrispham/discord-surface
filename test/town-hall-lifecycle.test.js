'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { MESSAGE_STATES } = require('../src/state');
const { dispatchAndObserve } = require('../src/native');
const { ClaudeProvider } = require('../dist/native/claude-provider');
const { ROOM, bindTarget } = require('./helpers/town-hall-receiving');
const { EXTRA, acceptChild, fixture, pickUpChild, refused, transport } = require('./helpers/town-hall-sending');

const states = result => result.recipients.map(row => row.state);
const channels = discord => discord.calls.map(call => call.channelId);

function townHallStatus(f) {
  const { exit, result } = f.cli('town-hall-status', f.base);
  assert.equal(exit, 0);
  return result;
}

test('restart sends only the known-unsent child until recovery settles the unknown attempt', { timeout: 19_000 }, async t => {
  const f = fixture(t);
  const third = bindTarget(f.store, { ...EXTRA, channelId: '106',
    nativeId: '99999999-9999-4999-8999-999999999999' }, '107');
  fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target, f.extra, third]));
  const sender = spawn(process.execPath, [path.join(__dirname, 'helpers/town-hall-interrupted-send.cjs'),
    'town-hall-send', '--db', f.state.db.location(), ...f.base, ...f.plan, '--no-deadline'], {
    env: { ...process.env, DISCORD_217_MIXED_SEND: [f.target, f.extra, third].map(row => row.channelId).join(',') },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const requests = [];
  const reachedUnknown = new Promise(resolve => sender.on('message', request => {
    requests.push(request);
    if (request.channelId === third.channelId) resolve(request);
  }));
  const exited = once(sender, 'exit');
  let unknownAttempt;
  try {
    unknownAttempt = await Promise.race([reachedUnknown, exited.then(() => assert.fail('sender exited before the unknown post'))]);
    assert.deepEqual(requests.map(request => request.channelId), [f.target.channelId, third.channelId]);
    const [delivered] = requests;
    acceptChild(f.state, delivered, f.target);
    pickUpChild(f.state, delivered.id, f.target);
    assert.deepEqual(states(townHallStatus(f)), ['acknowledged', 'not sent', 'planned']);
  } finally {
    if (sender.connected) sender.disconnect();
    assert.deepEqual(await exited, [0, null]);
  }

  const before = townHallStatus(f);
  assert.deepEqual(states(before), ['acknowledged', 'not sent', 'outcome unknown']);
  const retry = transport(() => null, 8100);
  const rerun = await f.send(retry, []);
  assert.equal(rerun.exit, 1);
  assert.deepEqual(channels(retry), [f.extra.channelId]);
  assert.deepEqual(states(rerun.result), ['acknowledged', 'posted', 'outcome unknown']);
  const recover = rerun.result.recipients[2].recover;
  assert.deepEqual(recover, before.recipients[2].recover);
  assert.equal(recover.sent.at(-1), unknownAttempt.nonce);
  const settlement = f.cli('recover', recover.notSent);
  assert.equal(settlement.exit, 0);
  assert.equal(settlement.result.state, 'not_sent');

  const last = transport(() => null, 8200);
  const finished = await f.send(last, []);
  assert.equal(finished.exit, 0);
  assert.deepEqual(channels(last), [third.channelId]);
  assert.deepEqual(states(finished.result), ['acknowledged', 'posted', 'posted']);
  assert.equal(finished.result.room.anchorMessageId, before.room.anchorMessageId);
});

for (const deadline of [false, true]) {
  const name = deadline ? 'ends at the deadline' : 'waits indefinitely without a deadline';
  test(`a child with no attached listener ${name}`, async t => {
    const f = fixture(t);
    fs.writeFileSync(f.recipientsFile, JSON.stringify([f.target]));
    const expiresAt = Date.now() - 60_000;
    const clock = t.mock.method(Date, 'now', () => expiresAt - 1);
    const discord = transport();
    const flags = [...f.plan, ...(deadline ? ['--deadline', new Date(expiresAt).toISOString()] : ['--no-deadline'])];
    assert.equal((await f.send(discord, flags)).exit, 0);
    const [, post] = discord.accepted;
    assert.deepEqual(channels(discord), [ROOM.channelId, f.target.channelId]);
    acceptChild(f.state, post, f.target);
    const offers = [];
    const listener = new ClaudeProvider({ post: async endpoint => {
      offers.push(endpoint);
      throw Object.assign(new Error('no listener socket'), { code: 'ENOENT' });
    } });
    const dispatch = () => dispatchAndObserve(f.state, post.id, { claude: listener });
    assert.equal((await dispatch()).status, 'not_submitted');
    assert.equal(f.state.getMessage(post.id).state, MESSAGE_STATES.ACCEPTED);
    const waiting = await f.run('town-hall-status');
    assert.deepEqual(states(waiting.result), ['accepted']);
    clock.mock.restore();
    const retry = transport();
    const laterDispatch = await dispatch();
    await f.send(retry, []);
    assert.deepEqual(channels(retry), []);
    const after = townHallStatus(f).recipients[0];
    const pending = f.cli('status').result.townHallBroadcasts;
    if (deadline) {
      assert.equal(laterDispatch.status, 'expired');
      assert.equal(offers.length, 1);
      assert.deepEqual([after.state, after.reason, after.messageId], ['ended', 'expired', post.id]);
      assert.equal(pending, undefined);
    } else {
      assert.equal(laterDispatch.status, 'not_submitted');
      assert.equal(offers.length, 2);
      assert.deepEqual([after.state, after.messageId], ['accepted', post.id]);
      assert.equal(pending[0].counts.accepted, 1);
    }
  });
}

for (const code of [403, 404]) {
  test(`room ${code} leaves children planned until a manual rerun posts each once`, async t => {
    const f = fixture(t);
    const unavailable = transport(call => call.channelId === ROOM.channelId ? refused(code) : null);
    const stopped = await f.send(unavailable);
    assert.equal(stopped.exit, 1);
    assert.equal(stopped.result.stopped, 'room-post-refused');
    assert.deepEqual(channels(unavailable), [ROOM.channelId]);
    assert.deepEqual(unavailable.accepted, []);
    assert.deepEqual(states(townHallStatus(f)), ['planned', 'planned']);

    const available = transport(() => null, 8100);
    assert.equal((await f.send(available, [])).exit, 0);
    assert.deepEqual(available.accepted.map(call => call.channelId), [ROOM.channelId, f.target.channelId, f.extra.channelId]);
    assert.deepEqual(states(townHallStatus(f)), ['posted', 'posted']);
    const again = transport();
    assert.equal((await f.send(again, [])).exit, 0);
    assert.deepEqual(channels(again), []);
  });
}

test('a room deleted after publication leaves its anchor and child delivery intact', async t => {
  const f = fixture(t);
  const firstRun = transport(call => call.channelId === ROOM.channelId ? null : refused(401));
  assert.equal((await f.send(firstRun)).exit, 1);
  const published = townHallStatus(f).room;
  assert.equal(published.complete, true);
  assert.deepEqual(firstRun.accepted.map(call => call.channelId), [ROOM.channelId]);

  const deletedRoom = transport(call => call.channelId === ROOM.channelId ? refused(404) : null, 8100);
  const rerun = await f.send(deletedRoom, []);
  assert.equal(rerun.exit, 0);
  assert.deepEqual(channels(deletedRoom), [f.target.channelId, f.extra.channelId]);
  for (const [post, target] of [[deletedRoom.accepted[0], f.target], [deletedRoom.accepted[1], f.extra]]) {
    const child = acceptChild(f.state, post, target);
    assert.equal(child.roomMessageId, published.anchorMessageId);
    pickUpChild(f.state, post.id, target);
    assert.equal(f.state.hasNativeAcknowledgment(f.state.getMessage(post.id)), true);
  }
  const after = townHallStatus(f);
  assert.deepEqual(after.room, published);
  assert.deepEqual(states(after), ['acknowledged', 'acknowledged']);
  const again = transport();
  assert.equal((await f.send(again, [])).exit, 0);
  assert.deepEqual(channels(again), []);
});

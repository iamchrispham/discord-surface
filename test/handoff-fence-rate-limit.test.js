'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const discord = require('discord.js');
const { createFenceCommand } = require('../src/cli/handoff-fence-command');
const { RECOVERY_LIMITS } = require('../src/state');

const start = Date.parse('2026-01-01T00:00:00Z');
const channelId = '123456789012345678';
const route = `/channels/${channelId}/messages`;
const options = { timeout: 5000 };
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers }
  });
}

function setup(t, responses) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const requested = [];
  class Client extends discord.Client {
    constructor(settings) {
      super(settings);
      this.rest.setToken('disposable-test-token');
      this.rest.options.makeRequest = async () => {
        const epoch = Date.now() - start;
        const response = responses[requested.length];
        requested.push(epoch);
        if (response instanceof Error) throw response;
        assert.ok(response, 'unexpected REST request');
        return response;
      };
    }
  }
  const command = createFenceCommand('parent rebind', 'rebind', {
    requireInstalled: () => ({ ...discord, Client })
  });
  t.after(async () => {
    await command.deleteFence();
    await command.client.destroy();
  });
  const post = () => command.post({
    id: channelId, send: body => command.client.rest.post(route, { body })
  });
  return { requested, post };
}

const rateLimit = seconds => json(429, { retry_after: seconds }, { 'Retry-After': String(seconds) });

test('one Discord rate limit is waited out within the original fence deadline', options, async t => {
  const { requested, post } = setup(t, [rateLimit(1), json(200, { id: '150' })]);
  const result = post();
  result.catch(() => {});
  await yieldTurn();
  t.mock.timers.tick(999);
  await yieldTurn();
  assert.deepEqual(requested, [0]);
  t.mock.timers.tick(1);
  assert.equal((await result).id, '150');
  assert.deepEqual(requested, [0, 1000]);
});

test('a rate-limited Undici body is retired before the retry', options, async t => {
  const { Readable } = require('undici/lib/api/readable');
  let aborted = 0;
  const body = new Readable({ resume() {}, abort() { aborted++; } });
  const limited = { status: 429, headers: rateLimit(1).headers, body };
  const { requested, post } = setup(t, [limited, json(200, { id: '150' })]);
  const result = post();
  result.catch(() => {});
  await yieldTurn();
  await yieldTurn();
  t.mock.timers.tick(1000);
  assert.equal((await result).id, '150');
  assert.equal(aborted, 1);
  assert.deepEqual(requested, [0, 1000]);
});

test('a rate limit longer than the time remaining is refused immediately', options, async t => {
  const { requested, post } = setup(t, [rateLimit(1)]);
  t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs - 999);
  await assert.rejects(post, /rate limit.*(1000 ms|1 second).*Run discord-surface rebind again/i);
  assert.deepEqual(requested, [RECOVERY_LIMITS.timeoutMs - 999]);
});

test('a second rate limit on a fence post is refused immediately', options, async t => {
  const { requested, post } = setup(t, [rateLimit(1), rateLimit(2)]);
  const result = assert.rejects(post, /rate limit.*(2000 ms|2 seconds).*Run discord-surface rebind again/i);
  result.catch(() => {});
  await yieldTurn();
  t.mock.timers.tick(1000);
  await result;
  assert.deepEqual(requested, [0, 1000]);
});

test('a body-only Discord rate limit uses the retry time in the response', options, async t => {
  const { requested, post } = setup(t, [json(429, { retry_after: 0.5 }), json(200, { id: '150' })]);
  const result = post();
  result.catch(() => {});
  await yieldTurn();
  t.mock.timers.tick(500);
  assert.equal((await result).id, '150');
  assert.deepEqual(requested, [0, 500]);
});

test('a delayed timer cannot send a retry after the fence deadline', options, async t => {
  const { requested, post } = setup(t, [rateLimit(1)]);
  const result = assert.rejects(post, /deadline|timed out/i);
  result.catch(() => {});
  await yieldTurn();
  t.mock.timers.tick(RECOVERY_LIMITS.timeoutMs);
  await result;
  await yieldTurn();
  assert.deepEqual(requested, [0]);
});

for (const [fault, reason] of [
  [json(500, {}), /500.*Run discord-surface rebind again/],
  [json(502, {}), /502.*Run discord-surface rebind again/],
  [Object.assign(new Error(''), { code: 'ECONNRESET' }), /ECONNRESET.*Run discord-surface rebind again/]
]) {
  test(`a fence refusal names ${fault.status || fault.code}`, options, async t => {
    const { requested, post } = setup(t, [fault]);
    await assert.rejects(post, reason);
    assert.deepEqual(requested, [0]);
  });
}

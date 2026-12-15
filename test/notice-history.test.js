'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { SnowflakeUtil } = require('discord.js');

const { setup, reconcile, DAY, START } = require('./notice-history-fixture');

for (const route of ['parent', 'dispatch', 'uncertain', 'decision']) {
  test(`${route} notice finds the accepted post after a two-day restart`, { timeout: 5000 }, async t => {
    const h = setup(t, route);
    await h.loseFirstOutcome();
    const [first] = h.history;
    if (route === 'parent') h.state.markSubmitted(h.id);
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 1);
    assert.equal(h.reads.length, 1);
    assert.deepEqual(h.outcomes().map(row => [row.outcome, row.noticeMessageId]), [['sent', first.id]]);
  });

  test(`${route} history cannot settle one source with another source's notice`, { timeout: 5000 }, async t => {
    const h = setup(t, route, undefined, 2);
    const [firstSource, secondSource] = h.sourceIds;
    const gateway = h.gateway();
    h.acceptPost = () => h.posts.length !== 1;
    const loss = t.mock.method(h.state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost outcome write'); });
    await reconcile(gateway);
    loss.mock.restore();
    await gateway.stop();
    assert.equal(h.posts.length, 2);
    assert.equal(h.posts[0].nonce, h.attempts(firstSource)[0].nonce);
    const [second] = h.history;
    if (route === 'uncertain') {
      assert.notEqual(second.content, h.posts[0].content);
      h.readStatus = read => {
        if (h.reads.length === 1) read.snapshot = [{ ...second, content: h.posts[0].content, nonce: h.posts[0].nonce }];
      };
    } else {
      assert.equal(second.content, h.posts[0].content);
    }
    t.mock.timers.setTime(START + 2 * DAY);
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 3);
    assert.equal(h.posts[2].nonce, h.posts[0].nonce);
    assert.deepEqual(h.outcomes(firstSource).map(row => row.noticeMessageId), [h.history[0].id]);
    assert.deepEqual(h.outcomes(secondSource).map(row => row.noticeMessageId), [second.id]);
  });
}

for (const candidate of ['never reached', 'other author', 'before attempt', 'outside 500', 'permission refused', 'edited', 'deleted', 'rewritten', 'saved time in future', 'wrong nonce', 'missing parent nonce']) {
  test(`unresolved notice posts again when history is ${candidate}`, { timeout: 5000 }, async t => {
    const h = candidate === 'rewritten' ? setup(t, 'dispatch', 'listener\0refused') : setup(t, candidate === 'wrong nonce' ? 'dispatch' : 'parent');
    h.accepts = candidate !== 'never reached';
    await h.loseFirstOutcome();
    h.accepts = true;
    if (candidate === 'other author') h.history[0].author.id = 'other';
    if (candidate === 'before attempt') h.history[0].id = SnowflakeUtil.generate({ timestamp: START - 1 }).toString();
    if (candidate === 'outside 500') {
      const noise = Array.from({ length: 500 }, (_, i) => ({
        id: SnowflakeUtil.generate({ timestamp: START + 600 - i }).toString(), author: { id: 'other' }, content: 'noise'
      }));
      h.history.unshift(...noise);
    }
    if (candidate === 'permission refused') {
      h.readStatus = () => 403;
    }
    if (candidate === 'edited') h.history[0].content += ' edited';
    if (candidate === 'wrong nonce') h.history[0].nonce = 'another-notice';
    if (candidate === 'missing parent nonce') delete h.history[0].nonce;
    if (candidate === 'rewritten') h.history[0].content = h.history[0].content.replace('\0', '\uFFFD');
    if (candidate === 'deleted') h.history.pop();
    if (candidate === 'saved time in future') {
      h.state.db.prepare("UPDATE receipts SET created_at=? WHERE kind='dispatch-failed-notice-attempt'")
        .run(new Date(START + 3 * DAY).toISOString());
    }
    await reconcile(h.reopen());
    assert.equal(h.posts.length, 2);
    assert.equal(h.reads.length, candidate === 'outside 500' ? 5 : 1);
    assert.deepEqual(h.outcomes().map(row => [row.outcome, row.noticeMessageId]), [['sent', h.history[0].id]]);
  });
}

test('saved outcome avoids history on both first send and the scheduled retry', { timeout: 5000 }, async t => {
  const h = setup(t);
  const gateway = h.gateway();
  h.accepts = false;
  await reconcile(gateway);
  assert.deepEqual(h.outcomes().map(row => row.outcome), ['unknown']);
  h.accepts = true;
  t.mock.timers.setTime(START + 2 * DAY);
  await reconcile(gateway);
  await reconcile(gateway);
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.reads, []);
  assert.deepEqual(h.outcomes().map(row => row.outcome), ['unknown', 'sent']);
});

test('a returned nonce identifies the original parent post', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  const [first] = h.history;
  first.nonce = h.posts[0].nonce;
  await reconcile(h.reopen());
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [first.id]);
});

test('the 500th history message can settle the retry', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  const [original] = h.history;
  h.history.unshift(...Array.from({ length: 499 }, (_, i) => ({
    id: SnowflakeUtil.generate({ timestamp: START + 600 - i }).toString(), author: { id: 'other' }, content: 'noise'
  })));
  await reconcile(h.reopen());
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.reads.map(read => read.limit), [100, 100, 100, 100, 100]);
  assert.equal(h.outcomes()[0].noticeMessageId, original.id);
});

test('another Gateway respects the reservation across a backward clock step', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.readStatus = () => {
    if (h.reads.length === 1) { entered.resolve(); return release.promise; }
  };
  const first = reconcile(h.reopen());
  await entered.promise;
  t.mock.timers.setTime(START + 2 * DAY - 1);
  await reconcile(h.reopen());
  release.resolve();
  await first;
  assert.equal(h.posts.length, 1);
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [h.history[0].id]);
});

test('an original acceptance that becomes visible while history is in flight settles the attempt', { timeout: 5000 }, async t => {
  const h = setup(t);
  await h.loseFirstOutcome();
  const first = h.history.pop();
  h.readStatus = () => { h.history.push(first); };
  await reconcile(h.reopen());
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [first.id]);
});

test('a failed save of a match leaves the original attempt available to the next read', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  await h.loseFirstOutcome();
  const [original] = h.history;
  const gateway = h.reopen();
  const save = gateway.state.recordNotSubmittedNoticeOutcome.bind(gateway.state);
  const loss = t.mock.method(gateway.state, 'recordNotSubmittedNoticeOutcome', (id, outcome, detail) => {
    if (detail.noticeMessageId === original.id) throw new Error('lost match outcome');
    return save(id, outcome, detail);
  });
  await reconcile(gateway);
  loss.mock.restore();
  assert.deepEqual(h.outcomes(), []);
  t.mock.timers.setTime(START + 2 * DAY + 600_000);
  await reconcile(gateway);
  assert.equal(h.reads.length, 2);
  assert.equal(h.posts.length, 1);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [original.id]);
});

test('a read failure after a lost match outcome tries the post again', { timeout: 5000 }, async t => {
  const h = setup(t, 'dispatch');
  await h.loseFirstOutcome();
  const gateway = h.reopen();
  const loss = t.mock.method(gateway.state, 'recordNotSubmittedNoticeOutcome', () => { throw new Error('lost match outcome'); });
  await reconcile(gateway);
  loss.mock.restore();
  assert.equal(h.posts.length, 1);
  h.readStatus = () => 503;
  t.mock.timers.setTime(START + 2 * DAY + 600_000);
  await reconcile(gateway);
  assert.equal(h.reads.length, 2);
  assert.equal(h.posts.length, 2);
  assert.equal(h.posts[0].nonce, h.posts[1].nonce);
  assert.equal(h.outcomes()[0].noticeMessageId, h.history[0].id);
});

test('a superseded Gateway cannot post after its history response', { timeout: 5000 }, async t => {
  const h = setup(t);
  h.accepts = false;
  await h.loseFirstOutcome();
  h.accepts = true;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  h.readStatus = read => {
    read.snapshot = [];
    if (h.reads.length === 1) { entered.resolve(); return release.promise; }
  };
  const first = reconcile(h.reopen());
  await entered.promise;
  t.mock.timers.setTime(START + 2 * DAY + 600_000);
  await reconcile(h.reopen());
  release.resolve();
  await first;
  assert.equal(h.reads.length, 2);
  assert.equal(h.posts.length, 2);
  assert.deepEqual(h.outcomes().map(row => row.noticeMessageId), [h.history[0].id]);
});

test('all durable notice reservations use the reconciled sender', () => {
  const root = path.join(__dirname, '..', 'src');
  const callers = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && /\.[jt]s$/.test(file.name))
    .flatMap(file => {
      const location = path.join(file.parentPath, file.name);
      const source = fs.readFileSync(location, 'utf8');
      return Array.from(source.matchAll(/\.beginNotSubmittedNotice\(/g), () => path.relative(root, location));
    });
  assert.deepEqual(callers, ['discord/not-submitted-follow-up.js']);
});

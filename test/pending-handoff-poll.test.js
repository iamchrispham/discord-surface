'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const ts = require('typescript');
const { DiscordGateway } = require('../src/discord');
const { READINESS } = require('../src/state');

const schedulePoll = DiscordGateway.prototype.schedulePendingHandoffRecoveryPoll;

const callOrder = [
  ['refused discovery'], ['town hall discovery'], ['read handoffs'], ['list bindings'],
  ['wake', '100'], ['ordinary', '100'], ['wake', '200'], ['ordinary', '200'], ['wake', '300'],
  ['schedule', '90', { pendingGeneration: true }],
  ['schedule', '100', { pendingGeneration: true }],
  ['schedule', '200', { pendingGeneration: true }]
];

function startPoll(t, failAt, failure = () => { throw new Error('injected failure'); }) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const failedJobs = [].concat(failAt);
  const calls = [];
  const lines = [];
  const rearmTimes = [];
  const bindings = [
    { channelId: '100', active: true, readiness: READINESS.PENDING },
    { channelId: '200', active: true, readiness: READINESS.PENDING },
    { channelId: '300', active: false, readiness: READINESS.PENDING }
  ];
  const call = (args, result) => {
    calls.push(args);
    const job = args.slice(0, 2).join(' ');
    if (failedJobs.includes(job)) return failure(gateway, bindings, job);
    return result;
  };
  const gateway = {
    started: true,
    stopping: false,
    pendingHandoffRecoveryPollTimer: null,
    logger: line => lines.push(line),
    refusedThreadRecovery: { discover: () => call(['refused discovery']) },
    townHallHoldRecovery: { discover: () => call(['town hall discovery']) },
    state: {
      listPendingOrdinaryHandoffChannels: () => call(['read handoffs'], ['90', '100', '90']),
      listBindings: () => call(['list bindings'], bindings),
      isOrdinaryBinding: binding => call(['ordinary', binding.channelId], true)
    },
    wakeThreadDiscovery: binding => call(['wake', binding.channelId]),
    scheduleDeferredHandoffRecovery: (id, options) => call(['schedule', id, options]),
    schedulePendingHandoffRecoveryPoll() {
      rearmTimes.push(Date.now());
      return schedulePoll.call(this);
    }
  };
  gateway.schedulePendingHandoffRecoveryPoll();
  return { gateway, bindings, calls, lines, rearmTimes, tick: (ms = 100) => t.mock.timers.tick(ms) };
}

test('the successful poll retains the base call order, options, deduplication and cadence', t => {
  const { calls, lines, tick, rearmTimes } = startPoll(t);
  tick(99);
  assert.deepEqual(calls, []);
  tick(1);
  assert.deepEqual(calls, callOrder);
  assert.deepEqual(lines, []);
  assert.deepEqual(rearmTimes, [0, 100]);
});

const failures = [
  ['read handoffs', 'pending handoff channel read', call => call[1] !== '90'],
  ['refused discovery', 'refused thread discovery'],
  ['town hall discovery', 'town hall hold discovery'],
  ['list bindings', 'pending handoff binding list', call => ['wake', 'ordinary'].includes(call[0]) === false && call[1] !== '200'],
  ['wake 100', 'thread discovery wake 100'],
  ['ordinary 200', 'pending handoff binding check 200', call => call[0] !== 'schedule' || call[1] !== '200'],
  ['schedule 90', 'deferred handoff recovery scheduling 90']
];
for (const [job, label, keep = () => true] of failures) {
  test(`the poll continues independent jobs after ${job} fails`, t => {
    const { calls, lines, tick } = startPoll(t, job);
    tick();
    assert.deepEqual(calls, callOrder.filter(keep));
    assert.deepEqual(lines, [`${label} callback failed: injected failure`]);
  });
}

test('two bindings failing on the same poll each log their wake failure', t => {
  const { calls, lines, tick } = startPoll(t, ['wake 100', 'wake 200'], (_gateway, _bindings, job) => {
    throw new Error(job);
  });
  tick();
  assert.deepEqual(calls, callOrder);
  assert.deepEqual(lines, [
    'thread discovery wake 100 callback failed: wake 100',
    'thread discovery wake 200 callback failed: wake 200'
  ]);
});

// A real store with the poll's own connection and a second one, so data_version moves only for the second.
function startStorePoll(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-845-poll-'));
  const file = path.join(dir, 'store.sqlite');
  const own = new DatabaseSync(file);
  own.exec('CREATE TABLE notes (n INTEGER)');
  const other = new DatabaseSync(file);
  t.after(() => {
    own.close();
    other.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const wakes = [];
  const lines = [];
  let readFails = false;
  const gateway = Object.assign(Object.create(DiscordGateway.prototype), {
    started: true,
    stopping: false,
    pendingHandoffRecoveryPollTimer: null,
    logger: line => lines.push(line),
    refusedThreadRecovery: { discover() {} },
    townHallHoldRecovery: { discover() {} },
    state: { get db() {
      if (readFails) throw new Error('injected version read failure');
      return own;
    } },
    acknowledgments: { wakeBy: () => wakes.push(Date.now()) }
  });
  gateway.schedulePendingHandoffRecoveryPoll();
  return {
    own, other, wakes, lines,
    commit: (db, count = 1) => { for (let n = 0; n < count; n++) db.prepare('INSERT INTO notes VALUES (?)').run(n); },
    failReads: fails => { readFails = fails; },
    tick: () => t.mock.timers.tick(100)
  };
}

test('the poll wakes the pickup watch once a turn for any number of commits from another connection, never on its first look', t => {
  const poll = startStorePoll(t);
  poll.commit(poll.other);
  poll.tick();
  assert.deepEqual(poll.wakes, []);
  poll.commit(poll.other, 3);
  poll.tick();
  assert.deepEqual(poll.wakes, [200]);
  poll.tick();
  assert.deepEqual(poll.wakes, [200]);
  assert.deepEqual(poll.lines, []);
});

test('a commit on the poll\'s own connection does not wake the pickup watch', t => {
  const poll = startStorePoll(t);
  poll.tick();
  poll.commit(poll.own, 3);
  poll.tick();
  poll.tick();
  assert.deepEqual(poll.wakes, []);
  poll.commit(poll.other);
  poll.tick();
  assert.deepEqual(poll.wakes, [400]);
});

test('a failed version read wakes nothing and keeps the version the poll saw before it', t => {
  const poll = startStorePoll(t);
  poll.tick();
  poll.commit(poll.other);
  poll.failReads(true);
  poll.tick();
  assert.deepEqual(poll.wakes, []);
  assert.deepEqual(poll.lines, ['recovery poll store version callback failed: injected version read failure']);
  poll.failReads(false);
  poll.tick();
  assert.deepEqual(poll.wakes, [300]);
});

// Walk explicit invocations in the timer and its inline guards. The walk cannot see
// calls hidden in helpers or getters, or tell whether a branch executes at runtime.
test('every external job in the poll has its own guard', () => {
  const file = ts.createSourceFile('poll.js', `class Gateway { ${schedulePoll} }`, ts.ScriptTarget.Latest, true);
  const method = file.statements[0].members[0];
  const timer = method.body.statements.find(statement => ts.isVariableStatement(statement))
    .declarationList.declarations[0].initializer;
  const localCalls = new Set(['this.schedulePendingHandoffRecoveryPoll', 'Array.isArray', 'pendingHandoffChannels.add']);
  const unguarded = [];
  const invalidGuards = [];
  function visit(node, jobs) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isCallExpression(callee) && callee.expression.getText() === 'guardListener') {
        const [label, callback] = callee.arguments;
        assert.equal(jobs, unguarded, 'jobs must not share an enclosing guard');
        assert.ok(callback && ts.isArrowFunction(callback), 'expected an inline guarded job');
        const guardedJobs = [];
        visit(callback, guardedJobs);
        if (guardedJobs.length !== 1) invalidGuards.push({ label: label.getText(), jobs: guardedJobs });
        for (const argument of [label, ...callee.arguments.slice(2), ...node.arguments]) visit(argument, jobs);
        return;
      }
      if (!localCalls.has(callee.getText())) jobs.push(callee.getText());
    } else if (ts.isNewExpression(node) && node.expression.getText() !== 'Set') {
      jobs.push(`new ${node.expression.getText()}`);
    } else if (ts.isTaggedTemplateExpression(node)) {
      jobs.push(node.tag.getText());
    }
    ts.forEachChild(node, child => visit(child, jobs));
  }
  visit(timer.arguments[1], unguarded);
  assert.deepEqual(unguarded, []);
  assert.deepEqual(invalidGuards, []);
});

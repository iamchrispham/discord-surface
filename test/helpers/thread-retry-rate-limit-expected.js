'use strict';

// The rate-limit section of test/thread-retry-state-table.md, cell for cell.
const D5 = 'delivery 503';
const DL = 'delivery lookup deadline';
const S = '#764 history deadline';
const REFUSED = 'cannot unbind while work is unresolved';
const NOT_QUEUED = [];

// The timed retry still owns the thread after the event and delivers at a later try.
const kept = (count, nextTry, readsAfter, readsToDelivery, history = 4, order = '123') => ({
  after: ['timed retry', NOT_QUEUED, count, nextTry], reads: [readsAfter, readsToDelivery, history], order, final: 'none'
});
// The event itself delivered the thread.
const delivered = (reads, history = 4, order = '123') => ({
  after: ['none', NOT_QUEUED, [], null], reads: [reads, reads, history], order, final: 'none'
});
// The general recovery holds the thread after the event and delivers it once the limit clears.
const handedOff = (queue, readsAfter, readsToDelivery, history) => ({
  after: ['none', [queue], [], null], reads: [readsAfter, readsToDelivery, history], order: '123', final: 'none'
});
// Ten tries are spent: nothing reads the thread until the operator runs the printed command.
const ended = reads => ({
  after: ['ended retry', NOT_QUEUED, [10], null], reads: [reads, reads, 0], order: '', final: 'ended retry'
});
// The parent was unbound with no accepted work, so the timed retry ends at its next due time without a read.
const unboundBeforeTry = (count, nextTry) => ({
  after: ['timed retry', NOT_QUEUED, count, nextTry], reads: [0, 0, 0], order: '', final: 'none', unbind: [true]
});
const refusedUnbind = cell => ({ ...cell, unbind: [REFUSED] });
const byRoute = (delivery, startup, lookupDeadline = delivery) => ({ [D5]: delivery, [DL]: lookupDeadline, [S]: startup });

const waiting = { success: delivered(1), 'tenth try': ended(1), restart: delivered(2) };

const EXPECTED = {
  'first 429': {
    ...waiting,
    '429': kept([1], 119, 1, 2),
    '503': byRoute(kept([1], 119, 1, 2), handedOff('thread recovery follow-up 2000', 2, 4, 4)),
    timeout: kept([1], 89, 0, 1),
    'bind or unbind elsewhere': byRoute(kept([1], 239, 1, 2), handedOff('thread enrollment 2000', 19, 22, 8)),
    unbind: byRoute(refusedUnbind(kept([0], 59, 0, 1)), unboundBeforeTry([0], 59)),
    'newer message': kept([0], 58, 0, 1, 5, '1234'),
    'older message': kept([0], 58, 0, 1)
  },
  'repeated 429': {
    ...waiting,
    '429': kept([2], 239, 1, 2),
    '503': byRoute(kept([2], 239, 1, 2), handedOff('thread recovery follow-up 2000', 2, 4, 4)),
    timeout: kept([2], 209, 0, 1),
    'bind or unbind elsewhere': kept([1], 179, 0, 1),
    unbind: byRoute(refusedUnbind(kept([1], 299, 0, 1)), unboundBeforeTry([1], 299)),
    'newer message': kept([1], 298, 0, 1, 5, '1234'),
    'older message': kept([1], 298, 0, 1)
  }
};

const end = startupNewerReads => ({
  '429': byRoute(handedOff('thread enrollment 2000', 15, 18, 8), handedOff('thread enrollment 2000', 15, 18, 8),
    handedOff('thread enrollment 2000', 15, 17, 8)),
  '503': byRoute(handedOff('ordinary-bind follow-up unresolved', 6, 8, 4), handedOff('ordinary-bind follow-up unresolved', 6, 8, 4),
    handedOff('ordinary-bind follow-up unresolved', 6, 7, 4)),
  timeout: { after: ['timed retry', NOT_QUEUED, [0], 31], reads: [0, 1, 4], order: '123', final: 'none' },
  success: byRoute(delivered(2), delivered(2), delivered(1)),
  'tenth try': ended(0),
  'bind or unbind elsewhere': byRoute(ended(0), handedOff('thread enrollment 2000', 19, 22, 8)),
  unbind: byRoute({ ...delivered(2), unbind: [REFUSED, true] }, { ...ended(0), unbind: [true] },
    { ...delivered(1), unbind: [REFUSED, true] }),
  restart: delivered(2),
  'newer message': byRoute(delivered(2, 5, '1234'), delivered(startupNewerReads, 5, '1234'), delivered(1, 5, '1234')),
  'older message': byRoute(delivered(4), delivered(2), delivered(3))
});
// A rate-limited end accepts a live message, so the recovery that delivers it reads the thread once more.
EXPECTED['ended on a 429'] = end(3);
EXPECTED['ended on ten failures'] = end(2);

function expectedCell(route, state, event) {
  const cell = EXPECTED[state][event];
  return cell.after ? cell : cell[route];
}

module.exports = { expectedCell };

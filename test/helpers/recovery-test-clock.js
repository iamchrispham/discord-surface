'use strict';

// Recovery deadlines run on the test's clock, so machine load cannot decide an outcome.
function useTestClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
}

// Pass the deadline only once recovery is parked in the blocked call, the case each caller asserts.
async function expireWhenBlocked(t, entered, recovery, ms) {
  await Promise.race([entered, recovery]);
  t.mock.timers.tick(ms);
  return recovery;
}

module.exports = { expireWhenBlocked, useTestClock };

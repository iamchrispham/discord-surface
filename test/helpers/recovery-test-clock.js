'use strict';

// Recovery deadlines run on the test's clock, so machine load cannot decide an outcome.
function useTestClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
}

// A deadline then starts whole however long a starved machine takes to reach its wait. Its timer still runs in real time.
// A wait that polls Date.now() never expires on its own under this clock, so the test's own limit bounds it.
function freezeDeadlineClock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
}

// Pass the deadline only once recovery is parked in the blocked call, the case each caller asserts.
async function expireWhenBlocked(t, entered, recovery, ms) {
  await Promise.race([entered, recovery]);
  t.mock.timers.tick(ms);
  return recovery;
}

module.exports = { expireWhenBlocked, freezeDeadlineClock, useTestClock };

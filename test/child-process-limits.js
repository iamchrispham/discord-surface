'use strict';

// About twice the slowest process start measured under load (6.9 s), so a slow start is not read as a hang.
const CHILD_SELF_EXIT_MS = 15000;
// Past the child's own deadline, so the parent still ends a child whose event loop is blocked.
const CHILD_KILL_MS = 20000;
// Past the parent's kill, so a stuck child fails on its kill and not on the test limit.
const CHILD_TEST_TIMEOUT_MS = 30000;

module.exports = { CHILD_SELF_EXIT_MS, CHILD_KILL_MS, CHILD_TEST_TIMEOUT_MS };

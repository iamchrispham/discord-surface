'use strict';
// Preloaded into a compact-store child: ends it at a deadline, and can plant a pipe or a link at its temporary lock file.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { Worker, isMainThread } = require('node:worker_threads');

// A worker loads this preload too, so only the main thread acts.
if (isMainThread) {
  // On its own thread, so it still fires while the main thread is blocked opening a pipe.
  new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), 60000)`, { eval: true, execArgv: [] }).unref();
  const temporary = `${process.env.COMPACT_CHILD_LOCK}.${process.pid}`;
  if (process.env.COMPACT_CHILD_PLANT === 'pipe') execFileSync('mkfifo', [temporary]);
  if (process.env.COMPACT_CHILD_PLANT === 'link') fs.symlinkSync(process.env.COMPACT_CHILD_LINK_TARGET, temporary);
}

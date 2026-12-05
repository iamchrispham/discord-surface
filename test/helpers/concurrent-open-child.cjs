'use strict';

// Child process: opens the store once when the parent writes to stdin, and prints one JSON line with the outcome.
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

const [dbPath, statePath, deadlineMs] = process.argv.slice(2);

// SQLite blocks the main thread while it waits for a lock, so the deadline runs on a worker that can still end the process.
new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), ${Number(deadlineMs)})`, { eval: true }).unref();

// Writes go straight to the pipe: the parent waits for these lines while the open blocks this thread.
const say = line => fs.writeSync(1, `${line}\n`);

const exec = DatabaseSync.prototype.exec;
let atLock = false;
DatabaseSync.prototype.exec = function marked(sql) {
  if (!atLock && /^\s*(?:BEGIN|SAVEPOINT)\b/i.test(sql)) {
    atLock = true;
    say('at-lock');
  }
  return exec.call(this, sql);
};

const { SurfaceState } = require(statePath);
process.stdin.once('data', () => {
  try {
    new SurfaceState(dbPath).close();
    say(JSON.stringify({ opened: true }));
  } catch (error) {
    say(JSON.stringify({ opened: false, error: error.message }));
  }
  process.exit(0);
});
say('loaded');

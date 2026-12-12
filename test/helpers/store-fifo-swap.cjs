'use strict';
const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');
const { Worker, isMainThread } = require('node:worker_threads');

const SWAP_ENV = 'DISCORD_SURFACE_TEST_FIFO_SWAP';
const target = process.env[SWAP_ENV];

// Preloaded into a process whose environment names a store, this turns that store into a FIFO
// just before the process first opens it with SQLite, so every check on the path has already run.
// Workers run the preload too, so only the main thread acts, or each worker would start another.
if (target && isMainThread) {
  const sqlite = require('node:sqlite');
  // A blocked open stops this thread's timers, so the exit deadline runs on a thread of its own.
  new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), 25000);`, { eval: true }).unref();
  const { DatabaseSync } = sqlite;
  let swapped = false;
  sqlite.DatabaseSync = class extends DatabaseSync {
    constructor(file, ...rest) {
      if (!swapped && file === target) {
        swapped = true;
        fs.unlinkSync(target);
        execFileSync('mkfifo', ['-m', '600', target]);
      }
      super(file, ...rest);
    }
  };
}

function fifoSwapEnvironment(db) {
  return { ...process.env, NODE_OPTIONS: `--require ${JSON.stringify(__filename)}`, [SWAP_ENV]: db };
}

// Waits for the swap, holds, then opens the FIFO to write without blocking: success frees a reader that
// was still blocked on it ('freed-reader'), ENXIO means none was ('no-reader'). It exits by itself within 30 s.
const PROBE = `
const fs = require('node:fs');
const [file, hold] = process.argv.slice(1);
setTimeout(() => process.exit(3), 30000).unref();
const finish = word => { fs.writeSync(1, word); process.exit(0); };
const isFifo = () => { try { return fs.lstatSync(file).isFIFO(); } catch { return false; } };
const started = Date.now();
const poll = setInterval(() => {
  if (isFifo()) {
    clearInterval(poll);
    setTimeout(() => {
      let fd;
      try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); }
      catch (error) { finish(error.code === 'ENXIO' ? 'no-reader' : 'error ' + error.code); }
      fs.closeSync(fd);
      finish('freed-reader');
    }, Number(hold));
  } else if (Date.now() - started > 20000) {
    clearInterval(poll);
    finish('no-fifo');
  }
}, 20);
`;

function startFifoProbe(file, holdMs) {
  const probe = spawn(process.execPath, ['-e', PROBE, file, String(holdMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  probe.stdout.on('data', chunk => { output += chunk; });
  return new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.once('close', () => resolve(output));
  });
}

module.exports = { fifoSwapEnvironment, startFifoProbe };

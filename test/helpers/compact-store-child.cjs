'use strict';
// Preloaded into a compact-store child: ends it at a deadline, can plant a pipe or a link at its temporary lock file,
// and can fail one filesystem step the way a full disk or a failing device would.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { Worker, isMainThread } = require('node:worker_threads');

const failure = (code, call) => Object.assign(new Error(`${code}: simulated failure, ${call}`), { code });

function replaceFirstTemporaryCall(temporary, call, replacement) {
  const { openSync } = fs;
  const original = fs[call];
  let target = null;
  fs.openSync = (file, ...rest) => {
    const descriptor = openSync(file, ...rest);
    if (file === temporary) target = descriptor;
    return descriptor;
  };
  fs[call] = (descriptor, ...rest) => {
    if (descriptor !== target) return original(descriptor, ...rest);
    target = null;
    return replacement(original, descriptor, ...rest);
  };
}

const faults = {
  'lock-write': temporary => replaceFirstTemporaryCall(temporary, 'writeSync', () => { throw failure('ENOSPC', 'write'); }),
  'lock-short-write': temporary => replaceFirstTemporaryCall(temporary, 'writeSync', (writeSync, descriptor, text) => writeSync(descriptor, text.slice(0, 1))),
  'lock-sync': temporary => replaceFirstTemporaryCall(temporary, 'fsyncSync', () => { throw failure('EIO', 'fsync'); }),
  'lock-removal': temporary => {
    const { rmSync } = fs;
    fs.rmSync = (file, ...rest) => {
      if (file === temporary) throw failure('EPERM', 'rm');
      return rmSync(file, ...rest);
    };
  },
  'directory-sync': () => {
    const { fsyncSync } = fs;
    fs.fsyncSync = descriptor => {
      if (fs.fstatSync(descriptor).isDirectory()) throw failure('EIO', 'fsync');
      return fsyncSync(descriptor);
    };
  }
};

// A worker loads this preload too, so only the main thread acts.
if (isMainThread) {
  // On its own thread, so it still fires while the main thread is blocked opening a pipe.
  new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), 60000)`, { eval: true, execArgv: [] }).unref();
  const temporary = `${process.env.COMPACT_CHILD_LOCK}.${process.pid}`;
  if (process.env.COMPACT_CHILD_PLANT === 'pipe') execFileSync('mkfifo', [temporary]);
  if (process.env.COMPACT_CHILD_PLANT === 'link') fs.symlinkSync(process.env.COMPACT_CHILD_LINK_TARGET, temporary);
  const fault = process.env.COMPACT_CHILD_FAIL;
  if (fault && !Object.hasOwn(faults, fault)) throw new Error(`unknown COMPACT_CHILD_FAIL: ${fault}`);
  if (fault) faults[fault](temporary);
}

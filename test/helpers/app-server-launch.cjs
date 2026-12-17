'use strict';

// Launch failures of the app server, injected through the child process module the queue calls.
const childProcess = require('node:child_process');
const { getSystemErrorMap } = require('node:util');

const uvErrno = code => [...getSystemErrorMap()].find(([, [name]]) => name === code)[0];

const thrownBySpawn = code => () => {
  throw Object.assign(new Error(`spawn ${code}`), { code, errno: uvErrno(code), syscall: 'spawn' });
};

// Node's own launch code around a system call that answers with this code: no pid, no pipes, the error on the next tick.
const refusedBySystem = code => (file, args) => {
  const child = new childProcess.ChildProcess();
  const { onexit } = child._handle;
  child._handle = { spawn: () => uvErrno(code), close() {}, onexit };
  child.spawn({ file, args: [file, ...args], stdio: 'pipe' });
  return child;
};

function replaceNextAppServerSpawn(t, command, launch) {
  const spawn = childProcess.spawn;
  let replaced = false;
  t.mock.method(childProcess, 'spawn', (file, ...rest) => {
    if (replaced || file !== command) return spawn(file, ...rest);
    replaced = true;
    return launch(file, ...rest);
  });
}

// Whatever reaches the process instead of a caller.
function processEscapes(t) {
  const reached = [];
  const record = error => reached.push(String(error?.stack ?? error));
  process.on('uncaughtExceptionMonitor', record);
  process.on('unhandledRejection', record);
  t.after(() => {
    process.off('uncaughtExceptionMonitor', record);
    process.off('unhandledRejection', record);
  });
  return reached;
}

module.exports = { thrownBySpawn, refusedBySystem, replaceNextAppServerSpawn, processEscapes };

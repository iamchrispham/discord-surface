'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const path = require('node:path');

const trace = process.env.QUESTION_FLUSH_TRACE;
assert.ok(process.env.NODE_TEST_CONTEXT && trace);
const { openSync, closeSync, writeFileSync, renameSync, fsyncSync } = fs;
const paths = new Map();
const record = entry => fs.appendFileSync(trace, entry + '\n');

fs.openSync = (file, ...args) => {
  const fd = openSync(file, ...args);
  paths.set(fd, file);
  return fd;
};
fs.closeSync = fd => {
  paths.delete(fd);
  return closeSync(fd);
};
fs.writeFileSync = (file, ...args) => {
  if (path.basename(file) === 'record.json') record('write');
  return writeFileSync(file, ...args);
};
fs.renameSync = (...args) => {
  renameSync(...args);
  record('rename');
};
fs.fsyncSync = fd => {
  const file = path.basename(paths.get(fd));
  const label = file === 'record.json' ? 'file' : file.startsWith('.pending-') ? 'stage' :
    ['questions', 'answers'].includes(file) ? 'parent' : file;
  record(`flush:${label}`);
  if (label === process.env.QUESTION_FLUSH_FAULT) {
    throw Object.assign(new Error('fixture flush failed'), { code: 'EIO' });
  }
  return fsyncSync(fd);
};
syncBuiltinESMExports();

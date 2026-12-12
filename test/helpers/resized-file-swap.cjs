'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

// The writer the swap starts: it copies the target, resizes the copy to the given size (sparsely when it grows), renames it over the target and exits.
const RESIZED_FILE_WRITER = "const fs = require('node:fs'); setTimeout(() => process.exit(3), 9000).unref(); " +
  "const [target, size] = process.argv.slice(1); fs.copyFileSync(target, target + '.next'); " +
  "fs.truncateSync(target + '.next', Number(size)); fs.renameSync(target + '.next', target);";

// Swaps file for a resized copy just before its next open, after every check on the path, and counts each byte read from that open once.
function withResizedFileSwap(file, size) {
  const swap = { fd: null, bytesRead: 0 };
  const { openSync, readSync, readFileSync } = fs;
  let inReadFile = false;
  fs.openSync = function swapping(target, ...rest) {
    if (swap.fd !== null || path.resolve(String(target)) !== file) return openSync.call(this, target, ...rest);
    const writer = spawnSync(process.execPath, ['-e', RESIZED_FILE_WRITER, file, String(size)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(writer.status, 0, writer.stderr || writer.error?.message);
    swap.fd = openSync.call(this, target, ...rest);
    return swap.fd;
  };
  fs.readSync = function counting(fd, ...rest) {
    const count = readSync.call(this, fd, ...rest);
    if (fd === swap.fd && !inReadFile) swap.bytesRead += count;
    return count;
  };
  // readFileSync reads through fs.readSync, so its own reads are counted here and not again there.
  fs.readFileSync = function counting(target, ...rest) {
    inReadFile = true;
    let value;
    try { value = readFileSync.call(this, target, ...rest); } finally { inReadFile = false; }
    if (target === swap.fd) swap.bytesRead += value.length;
    return value;
  };
  swap.restore = () => Object.assign(fs, { openSync, readSync, readFileSync });
  return swap;
}

// A read that never yields stops every timer on its own thread, so the repeat runs in a worker the caller can terminate at boundMs.
function repeatResizedInWorker(boundMs, repeat) {
  const worker = new Worker(__filename, { workerData: { repeat } });
  return new Promise((resolve, reject) => {
    let report = null;
    const timer = setTimeout(() => {
      reject(new Error(`the repeat worker did not end within ${boundMs} ms`));
      worker.terminate();
    }, boundMs);
    worker.on('message', message => { report = message; });
    worker.once('error', error => { clearTimeout(timer); reject(error); });
    worker.once('exit', code => {
      clearTimeout(timer);
      if (report) resolve(report);
      else reject(new Error(`the repeat worker exited with ${code} before it reported`));
    });
  });
}

async function repeatInThisWorker({ dbPath, nativeId, messageId, text, file, size }) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { SurfaceState } = require('../../src/state');
  const { createDefaultMcp } = require('../../src/claude-channel');
  const state = new SurfaceState(dbPath);
  const server = createDefaultMcp({ nativeId, state });
  const client = new Client({ name: 'reply-files-repeat', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const swap = withResizedFileSwap(file, size);
  let error = null;
  try {
    await client.callTool({ name: 'reply', arguments: { messageId, generation: 1, text, files: [file] } });
  } catch (caught) {
    error = caught.message;
  } finally {
    swap.restore();
  }
  await client.close();
  await server.close();
  state.close();
  parentPort.postMessage({ error, opened: swap.fd !== null, bytesRead: swap.bytesRead });
}

if (!isMainThread && workerData?.repeat) repeatInThisWorker(workerData.repeat);

module.exports = { withResizedFileSwap, repeatResizedInWorker };

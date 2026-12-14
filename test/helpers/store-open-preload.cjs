'use strict';
// Preloaded into each command test/store-open-fifo.test.js runs. Workers run preloads too, so only the main thread acts.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Worker, isMainThread } = require('node:worker_threads');

const TARGET_ENV = 'DISCORD_SURFACE_TEST_FIFO_TARGET';
const MARKER_ENV = 'DISCORD_SURFACE_TEST_CLIENT_MARKER';
const CREATED_ENV = 'DISCORD_SURFACE_TEST_CREATED_LOG';

if (isMainThread) {
  // A blocked open stops this thread's timers, so the exit deadline runs on a thread of its own.
  new Worker(`setTimeout(() => process.kill(${process.pid}, 'SIGKILL'), 25000);`, { eval: true }).unref();

  // Logs each file or folder the command asks Node to create or change, so one it makes and removes again is still seen.
  const createdLog = process.env[CREATED_ENV];
  if (createdLog) {
    const { closeSync, existsSync, openSync, writeSync } = fs;
    const log = (call, file) => {
      const descriptor = openSync(createdLog, 'a');
      try { writeSync(descriptor, `${call} ${file}\n`); } finally { closeSync(descriptor); }
    };
    const { O_CREAT, O_TRUNC } = fs.constants;
    const changes = (flags, file) => (typeof flags === 'number'
      ? (flags & O_TRUNC) !== 0 || ((flags & O_CREAT) !== 0 && !existsSync(file))
      : /w/.test(String(flags)) || (/[ax]/.test(String(flags)) && !existsSync(file)));
    fs.openSync = function (file, flags, ...rest) {
      if (changes(flags ?? 'r', file)) log('openSync', file);
      return openSync.call(this, file, flags, ...rest);
    };
    const wrap = (name, logs) => {
      const original = fs[name];
      fs[name] = function (...args) {
        if (logs(...args)) log(name, typeof args[0] === 'number' ? `fd ${args[0]}` : args[0]);
        return original.apply(this, args);
      };
    };
    wrap('mkdirSync', file => !existsSync(file));
    for (const name of ['writeFileSync', 'appendFileSync', 'linkSync', 'symlinkSync', 'renameSync', 'copyFileSync']) wrap(name, () => true);
  }

  // { target: 'copy' | 'compacted', mode, at: 'check' | 'create', elsewhere? }: a FIFO appears at that compact-store
  // target the first time anything reads the name ('check'), or the first time anything opens it ('create'). With
  // elsewhere, the FIFO goes in that folder and the target becomes a link to it.
  const target = process.env[TARGET_ENV] ? JSON.parse(process.env[TARGET_ENV]) : null;
  if (target) {
    const named = target.target === 'copy' ? /\.compact-copy-[0-9TZ-]+$/ : /\.compact-[0-9TZ-]+$/;
    let placed = false;
    const place = file => {
      if (placed || !named.test(String(file))) return;
      placed = true;
      const fifo = target.elsewhere ? path.join(target.elsewhere, path.basename(String(file))) : String(file);
      execFileSync('mkfifo', ['-m', target.mode, fifo]);
      if (target.elsewhere) fs.symlinkSync(fifo, String(file));
    };
    const hook = (owner, name) => {
      const original = owner[name];
      owner[name] = function (file, ...rest) { place(file); return original.call(this, file, ...rest); };
    };
    if (target.at === 'check') { hook(fs, 'readlinkSync'); hook(fs, 'statSync'); }
    hook(fs, 'openSync');
    const sqlite = require('node:sqlite');
    hook(sqlite, 'backup');
    const { run } = sqlite.StatementSync.prototype;
    sqlite.StatementSync.prototype.run = function (...args) {
      if (/vacuum\s+into/i.test(this.sourceSQL)) place(args[0]);
      return run.apply(this, args);
    };
  }

  // Records any step toward Discord, so a refused start can be shown to have taken none.
  const marker = process.env[MARKER_ENV];
  if (marker) {
    const { DiscordGateway } = require('../../src/discord');
    DiscordGateway.prototype.createClient = () => {
      fs.writeFileSync(marker, 'client');
      throw new Error('the fixture stops before Discord');
    };
    globalThis.fetch = async () => {
      fs.writeFileSync(marker, 'fetch');
      throw new Error('the fixture stops before Discord');
    };
  }
}

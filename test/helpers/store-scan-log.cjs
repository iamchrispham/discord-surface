'use strict';
// Preloaded into every process a start test runs, the runtime that start launches included: one line per whole-store scan.
const fs = require('node:fs');
const { isMainThread } = require('node:worker_threads');

const log = process.env.DISCORD_SURFACE_TEST_SCAN_LOG;
if (log && isMainThread) {
  const { prototype } = require('node:sqlite').DatabaseSync;
  const { prepare } = prototype;
  prototype.prepare = function (sql, ...rest) {
    if (/^PRAGMA (?:integrity_check|foreign_key_check)$/.test(String(sql))) fs.appendFileSync(log, `${process.pid} ${sql}\n`);
    return prepare.call(this, sql, ...rest);
  };
}

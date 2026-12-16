'use strict';

const versions = new WeakMap();

function readStoreVersion(db) {
  if (!db) return undefined;
  let version = versions.get(db);
  if (!version) {
    // data_version omits writes made by this connection.
    const statement = db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version');
    version = { statement };
    versions.set(db, version);
  }
  const { local, external } = version.statement.get();
  if (version.local !== local || version.external !== external) {
    version.local = local;
    version.external = external;
    version.token = Symbol();
  }
  return version.token;
}

module.exports = { readStoreVersion };

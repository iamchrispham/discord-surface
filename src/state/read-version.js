'use strict';

const versions = new WeakMap();

function versionEntry(db) {
  let version = versions.get(db);
  if (!version) {
    version = {};
    versions.set(db, version);
  }
  return version;
}

function storeVersionToken(db, local, external) {
  const version = versionEntry(db);
  if (version.local !== local || version.external !== external) {
    version.local = local;
    version.external = external;
    version.token = Symbol();
  }
  return version.token;
}

function readStoreVersion(db) {
  if (!db) return undefined;
  const version = versionEntry(db);
  // data_version omits writes made by this connection.
  version.statement ??= db.prepare('SELECT total_changes() AS local, data_version AS external FROM pragma_data_version');
  const { local, external } = version.statement.get();
  return storeVersionToken(db, local, external);
}

// What the last read saw, without reading again.
function lastExternalStoreVersion(db) {
  return versions.get(db)?.external;
}

module.exports = { lastExternalStoreVersion, readStoreVersion, storeVersionToken };

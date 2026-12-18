// Read-only, but the Gateway cannot commit a write until the two scans end, and their time grows with the store.
function createVerifyStoreCommand({ openState, print }) {
  return function verifyStore(args) {
    const { paths, state } = openState(args, { readOnly: true, fullCheck: true, readDeadline: { command: 'verify-store' } });
    state.close();
    print({ db: paths.db, integrityCheck: 'ok', foreignKeyCheck: 'ok' });
  };
}

module.exports = { createVerifyStoreCommand };

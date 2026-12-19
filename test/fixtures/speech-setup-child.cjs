'use strict';

// Runs the setup command line against the parent test's loopback host, so the test can stop it with a real signal.
// usage: speech-setup-child.cjs SOURCES_JSON [setup flags]
const { main } = require('../../scripts/speech-setup');

setTimeout(() => process.exit(9), 30000).unref();
const [sources, ...argv] = process.argv.slice(2);
main(argv, { sources: JSON.parse(sources) }).then(code => { process.exitCode = code; });

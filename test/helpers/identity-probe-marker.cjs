'use strict';

// Preloaded into a CLI child so a test can see its startup reach the identity probe.
const http = require('node:http');

const request = http.request;
http.request = function markIdentityProbe(options, ...rest) {
  if (options && options.path === '/identity') process.stderr.write('identity probe\n');
  return request.call(this, options, ...rest);
};

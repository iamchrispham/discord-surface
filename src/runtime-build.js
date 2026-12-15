'use strict';

const path = require('node:path');

const dist = path.join(__dirname, '..', 'dist');
const incompleteBuild = 'discord-surface build is out of date or incomplete; run npm run build before starting';

function inDist(filename) {
  const relative = path.relative(dist, filename);
  return relative !== '' && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function loadRuntimeBuild(load, filename, request, missingBuild = incompleteBuild) {
  try {
    return load(request);
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND' || typeof error.message !== 'string' ||
        !Array.isArray(error.requireStack)) throw error;

    const missing = /^Cannot find module '([^\r\n]+)'(?:\r?\n|$)/.exec(error.message)?.[1];
    const issuer = error.requireStack[0];
    if (!missing || typeof issuer !== 'string' || !path.isAbsolute(issuer)) throw error;
    if (!path.isAbsolute(missing) && !missing.startsWith('./') && !missing.startsWith('../')) throw error;
    if (!inDist(path.resolve(path.dirname(issuer), missing))) throw error;

    if (issuer === filename && missing === request) throw new Error(missingBuild, { cause: error });
    if (inDist(issuer)) throw new Error(incompleteBuild, { cause: error });
    throw error;
  }
}

module.exports = { loadRuntimeBuild };

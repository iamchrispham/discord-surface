'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SPEECH_ENGINE_DEFAULTS = Object.freeze({ timeLimitSecs: 45, maxRecordingSecs: 300 });
const PATHS = Object.freeze({ decoder: 'speech-decoder', program: 'speech-program', model: 'speech-model', prompt: 'speech-prompt-file',
  vadModel: 'speech-vad-model' });
const OPTIONAL = Object.freeze(['prompt', 'vadModel']);
const SECONDS = Object.freeze({ timeLimitSecs: 'speech-time-limit', maxRecordingSecs: 'speech-max-seconds' });

// The configure flags as a section to save: undefined when none is given, 'none' to remove the section.
function speechEngineFlags(args, BindingError) {
  if (args['speech-engine'] === 'none') return 'none';
  if (args['speech-engine'] !== undefined) throw new BindingError('--speech-engine accepts only none, which removes the speech section');
  if (![...Object.values(PATHS), ...Object.values(SECONDS)].some(flag => args[flag] !== undefined)) return undefined;
  const section = {};
  for (const [key, flag] of Object.entries(PATHS)) {
    if (args[flag] !== undefined) section[key] = typeof args[flag] === 'string' && args[flag] !== '' ? path.resolve(args[flag]) : null;
  }
  for (const [key, flag] of Object.entries(SECONDS)) {
    if (args[flag] !== undefined) section[key] = typeof args[flag] === 'string' && args[flag] !== '' ? Number(args[flag]) : NaN;
  }
  return section;
}

// Paths are checked when the Gateway starts, so a section can name files installed later.
function speechEngineSection(values, BindingError) {
  const section = { ...SPEECH_ENGINE_DEFAULTS };
  for (const key of Object.keys(PATHS)) {
    if (OPTIONAL.includes(key) && values[key] === undefined) continue;
    if (typeof values[key] !== 'string' || !path.isAbsolute(values[key]) || values[key].length > 4096) {
      throw new BindingError(`--${PATHS[key]} must name a file by its absolute path`);
    }
    section[key] = values[key];
  }
  for (const key of Object.keys(SECONDS)) {
    if (values[key] === undefined) continue;
    if (!Number.isInteger(values[key]) || values[key] < 1 || values[key] > 3600) {
      throw new BindingError(`--${SECONDS[key]} must be a whole number of seconds from 1 to 3600`);
    }
    section[key] = values[key];
  }
  return JSON.stringify(section);
}

const isFile = file => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

// The engine a Gateway runs with, or null: no section, or one that names a file that does not exist, sets up none.
function readySpeechEngine(saved, logger = () => {}) {
  if (!saved) return null;
  let section;
  try { section = JSON.parse(saved); } catch { section = null; }
  const missing = Object.keys(PATHS).find(key => (!OPTIONAL.includes(key) || section?.[key]) && !isFile(section?.[key]));
  if (missing) {
    logger(`Speech engine is not set up: its ${PATHS[missing].replace('speech-', '')} file does not exist`);
    return null;
  }
  return Object.freeze(section);
}

module.exports = { SPEECH_ENGINE_DEFAULTS, readySpeechEngine, speechEngineFlags, speechEngineSection };

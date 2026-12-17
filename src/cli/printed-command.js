'use strict';

function printedCommand(command) {
  return `discord-surface ${command}`;
}

function printedFlag(flag, value) {
  return `--${flag}='${value.replaceAll("'", "'\\''")}'`;
}

function printedStoreFlags(args) {
  return ['state-dir', 'db'].filter(flag => typeof args[flag] === 'string')
    .map(flag => ` ${printedFlag(flag, args[flag])}`).join('');
}

module.exports = { printedCommand, printedFlag, printedStoreFlags };

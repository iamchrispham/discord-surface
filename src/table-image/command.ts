import { linkSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readRegularFile } from '../direct-post-file';
import { renderTable } from './render';

const maxInputBytes = 512 * 1024;

function readInput(inputFile: string): unknown {
  const bytes = readRegularFile(inputFile, 'input file', maxInputBytes);
  if (bytes.length > maxInputBytes) throw new Error('input exceeds 512 KiB');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error('input must be valid UTF-8 JSON with header and rows');
  }
}

export function writeTableImage(inputFile: string, outputFile: string) {
  const { bytes, ...details } = renderTable(readInput(inputFile));
  const name = basename(outputFile);
  if (outputFile.endsWith('/') || !name || name === '.' || name === '..') {
    throw new Error('output file must name a file without a trailing slash');
  }
  // Native realpath follows symlinks before interpreting ".." in the parent.
  const directory = realpathSync.native(dirname(outputFile));
  const output = join(directory, name);
  const staging = mkdtempDisposableSync(join(directory, '.table-image-'));
  try {
    const temporary = join(staging.path, 'image.png');
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    linkSync(temporary, output);
  } finally {
    staging.remove();
  }
  return { outputFile: output, bytes: bytes.length, ...details };
}

import { linkSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readRegularFile } from '../direct-post-file';
import { parseTheme, renderTable } from './render';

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

export function writeTableImage(inputFile: string, outputFile: string, theme?: unknown) {
  const selectedTheme = parseTheme(theme);
  const { bytes, ...details } = renderTable(readInput(inputFile), selectedTheme);
  const name = basename(outputFile);
  if (outputFile.endsWith('/') || !name || name === '.' || name === '..') {
    throw new Error('output file must name a file without a trailing slash');
  }
  // Native realpath follows symlinks before interpreting ".." in the parent.
  const directory = realpathSync.native(dirname(outputFile));
  const output = join(directory, name);
  const staging = mkdtempDisposableSync(join(directory, '.table-image-'));
  let cleanupWarning: string | undefined;
  try {
    const temporary = join(staging.path, 'image.png');
    writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    linkSync(temporary, output);
  } finally {
    try {
      staging.remove();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      cleanupWarning = `Could not remove private staging directory ${staging.path} (${reason})`;
    }
  }
  return { outputFile: output, bytes: bytes.length, ...details, ...(cleanupWarning && { cleanupWarning }) };
}

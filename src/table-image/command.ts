import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  const output = resolve(outputFile);
  const { bytes, ...details } = renderTable(readInput(inputFile));
  writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
  return { outputFile: output, bytes: bytes.length, ...details };
}

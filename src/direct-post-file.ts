import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentProvider } from './agent-message';

export const DIRECT_POST_FILE_LIMITS = Object.freeze({
  maxBytes: 20 * 1024 * 1024,
  maxFiles: 10,
  maxReservations: 8,
  contentType: 'application/octet-stream'
});

export const DIRECT_POST_FILE_PHASES = Object.freeze({
  PREPARING: 'preparing',
  ADMITTED: 'admitted',
  RELEASED: 'released'
} as const);

export type DirectPostFilePhase = typeof DIRECT_POST_FILE_PHASES[keyof typeof DIRECT_POST_FILE_PHASES];

export interface DirectPostFileEntry {
  sourcePath: string;
  stagedPath: string;
  filename: string;
  size: number;
  sha256: string;
}

// The top-level file fields describe the first file; `files` is present only when a message carries more than one.
export interface DirectPostFileManifest extends DirectPostFileEntry {
  preparationId: string;
  caption: string;
  captionHash: string;
  files?: DirectPostFileEntry[];
}

export interface DirectPostFilePreparation extends DirectPostFileManifest {
  requestId: string;
  custodyRoot: string;
  phase: DirectPostFilePhase;
  channelId: string;
  guildId: string;
  provider: AgentProvider;
  nativeId: string;
  generation: number;
  operatorId: string;
  inReplyTo: string | null;
  page?: true;
  threadId?: string;
  conductorId?: string | null;
  repoKey?: string | null;
  ownerPid: number;
  ownerStartTime: string | null;
  ownerCommand: string | null;
}

export class DirectPostFileSnapshotError extends Error {
  readonly outcome = 'not_sent' as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DirectPostFileSnapshotError';
  }
}

function preparationPath(stateDir: string, preparationId: string): string {
  if (!/^[0-9a-f-]{16,80}$/i.test(preparationId)) throw new Error('direct post preparation id is invalid');
  return path.join(path.resolve(stateDir), '.direct-post-files', `${preparationId}.bin`);
}

function fileStagingId(preparationId: string, index: number): string {
  return index === 0 ? preparationId : `${preparationId}-${index}`;
}

function sourceList(sourcePaths: unknown): unknown[] {
  return Array.isArray(sourcePaths) ? sourcePaths : [sourcePaths];
}

export function manifestFiles(manifest: DirectPostFileManifest): DirectPostFileEntry[] {
  if (manifest.files !== undefined) return manifest.files;
  const { sourcePath, stagedPath, filename, size, sha256 } = manifest;
  return [{ sourcePath, stagedPath, filename, size, sha256 }];
}

// A released row keeps its admitted fields, so a repeat after a sent outcome is still checked against what was sent.
export function admittedFileView<T extends { phase: string; sha256?: string }>(preparation: T | null): T | null {
  if (preparation?.phase !== DIRECT_POST_FILE_PHASES.RELEASED || !preparation.sha256) return preparation;
  const { releasedAt: _releasedAt, ...admitted } = preparation as T & { releasedAt?: unknown };
  return { ...admitted, phase: DIRECT_POST_FILE_PHASES.ADMITTED } as unknown as T;
}

export function sameManifestFiles(left: DirectPostFileManifest, right: DirectPostFileManifest): boolean {
  return JSON.stringify(manifestFiles(left)) === JSON.stringify(manifestFiles(right));
}

function assertPrivateStagedPath(stateDir: string, preparationId: string, stagedPath: string): string {
  const expected = preparationPath(stateDir, preparationId);
  if (path.resolve(stagedPath) !== expected) throw new Error('direct post staged path is outside the private custody directory');
  return expected;
}

function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// A stat cannot vouch for what a later open finds: O_NONBLOCK keeps a swapped-in FIFO from blocking the open, and fstat refuses it.
export function openRegularFile(filePath: string, label = 'attachment file'): number {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${label} must be a regular file`);
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return fd;
}

// Returns at most maxBytes + 1 bytes, so a caller can refuse a file over its limit without reading it whole.
export function readRegularFile(filePath: string, label: string, maxBytes: number): Buffer {
  const buffer = Buffer.alloc(maxBytes + 1);
  const fd = openRegularFile(filePath, label);
  let used = 0;
  try {
    while (used < buffer.length) {
      const count = fs.readSync(fd, buffer, used, buffer.length - used, null);
      if (count === 0) break;
      used += count;
    }
  } finally {
    fs.closeSync(fd);
  }
  return buffer.subarray(0, used);
}

export function inspectDirectPostFile(sourcePath: unknown): { sourcePath: string; filename: string; size: number } {
  if (typeof sourcePath !== 'string' || sourcePath.length === 0 || /[\u0000\u0001-\u001f\u007f]/.test(sourcePath)) {
    throw new Error('attachment-file must be a non-empty path');
  }
  const resolved = path.resolve(sourcePath);
  let stat: fs.Stats;
  try { stat = fs.statSync(resolved); }
  catch (error) { throw new Error(`attachment file is unavailable: ${(error as Error).message}`); }
  if (!stat.isFile()) throw new Error('attachment file must be a regular file');
  if (stat.size > DIRECT_POST_FILE_LIMITS.maxBytes) throw new Error('attachment file exceeds the 20 MiB limit');
  try { fs.accessSync(resolved, fs.constants.R_OK); }
  catch (error) { throw new Error(`attachment file is unreadable: ${(error as Error).message}`); }
  return { sourcePath: resolved, filename: path.basename(resolved), size: stat.size };
}

export function inspectDirectPostFiles(sourcePaths: unknown): { sourcePath: string; filename: string; size: number }[] {
  const sources = sourceList(sourcePaths);
  if (sources.length === 0) throw new Error('attachment-file must be a non-empty path');
  if (sources.length > DIRECT_POST_FILE_LIMITS.maxFiles) throw new Error('a message carries at most 10 files');
  const inspected = sources.map(inspectDirectPostFile);
  if (inspected.reduce((total, file) => total + file.size, 0) > DIRECT_POST_FILE_LIMITS.maxBytes) {
    throw new Error('attachment files exceed the 20 MiB limit together');
  }
  return inspected;
}

// A source that is gone still matches when the same path was admitted, so a retry can rely on the staged copy.
export function sourcesMatchManifest(sourcePaths: unknown, manifest: DirectPostFileManifest): boolean {
  const sources = sourceList(sourcePaths);
  const files = manifestFiles(manifest);
  return sources.length === files.length && sources.every((source, index) => {
    let current;
    try { current = hashDirectPostFile(source); }
    catch { return typeof source === 'string' && path.resolve(source) === files[index].sourcePath; }
    return current.filename === files[index].filename && current.size === files[index].size && current.sha256 === files[index].sha256;
  });
}

export function stagedDirectPostFilePath(stateDir: string, preparationId: string): string {
  return preparationPath(stateDir, preparationId);
}

export function stageDirectPostFile({ sourcePath, stateDir, preparationId, caption, captionHash }:
  { sourcePath: unknown; stateDir: string; preparationId: string; caption: string; captionHash: string }): DirectPostFileManifest {
  const inspected = inspectDirectPostFile(sourcePath);
  const stagedPath = preparationPath(stateDir, preparationId);
  const spool = path.dirname(stagedPath);
  fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(spool, 0o700); } catch {}
  const partialPath = `${stagedPath}.partial`;
  let sourceFd: number | null = null;
  let partialFd: number | null = null;
  let copied = 0;
  const digest = crypto.createHash('sha256');
  try { syncDirectory(path.dirname(spool)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    sourceFd = openRegularFile(inspected.sourcePath);
    partialFd = fs.openSync(partialPath, 'wx', 0o600);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (copied < inspected.size) {
      const count = fs.readSync(sourceFd, buffer, 0, Math.min(buffer.length, inspected.size - copied), copied);
      if (count === 0) throw new Error('attachment file changed while it was being copied');
      digest.update(buffer.subarray(0, count));
      let written = 0;
      while (written < count) written += fs.writeSync(partialFd as number, buffer, written, count - written);
      copied += count;
    }
    const finalSize = fs.fstatSync(sourceFd).size;
    if (finalSize !== inspected.size || copied !== inspected.size) throw new Error('attachment file changed while it was being copied');
    fs.fsyncSync(partialFd);
    fs.closeSync(partialFd); partialFd = null;
    fs.closeSync(sourceFd); sourceFd = null;
    fs.renameSync(partialPath, stagedPath);
    try { fs.chmodSync(stagedPath, 0o600); } catch {}
    syncDirectory(spool);
    return { preparationId, sourcePath: inspected.sourcePath, stagedPath, filename: inspected.filename,
      size: copied, sha256: digest.digest('hex'), caption, captionHash };
  } catch (error) {
    if (partialFd !== null) try { fs.closeSync(partialFd); } catch {}
    if (sourceFd !== null) try { fs.closeSync(sourceFd); } catch {}
    throw error;
  }
}

export function stageDirectPostFiles({ sourcePaths, stateDir, preparationId, caption, captionHash }:
  { sourcePaths: unknown; stateDir: string; preparationId: string; caption: string; captionHash: string }): DirectPostFileManifest {
  inspectDirectPostFiles(sourcePaths);
  const staged = sourceList(sourcePaths).map((sourcePath, index) =>
    stageDirectPostFile({ sourcePath, stateDir, preparationId: fileStagingId(preparationId, index), caption, captionHash }));
  // A later file can grow while an earlier one is copied, so the total is checked again on the copies.
  if (staged.reduce((total, file) => total + file.size, 0) > DIRECT_POST_FILE_LIMITS.maxBytes) {
    removeDirectPostFile({ stateDir, preparationId, stagedPath: staged[0].stagedPath });
    throw new Error('attachment files exceed the 20 MiB limit together');
  }
  const manifest = { ...staged[0], preparationId };
  if (staged.length === 1) return manifest;
  return { ...manifest, files: staged.map(({ sourcePath, stagedPath, filename, size, sha256 }) => ({ sourcePath, stagedPath, filename, size, sha256 })) };
}

export function readDirectPostFileSnapshots(manifest: DirectPostFileManifest): { bytes: Buffer; filename: string }[] {
  return manifestFiles(manifest).map(file => ({ bytes: readDirectPostFileSnapshot({ ...manifest, ...file }), filename: file.filename }));
}

export function readDirectPostFileSnapshot(manifest: DirectPostFileManifest): Buffer {
  let bytes: Buffer;
  try { bytes = fs.readFileSync(manifest.stagedPath); }
  catch (error) {
    throw new DirectPostFileSnapshotError('direct post staged file is unavailable', { cause: error });
  }
  if (bytes.length !== manifest.size || crypto.createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) {
    throw new DirectPostFileSnapshotError('direct post staged file does not match its admitted manifest');
  }
  return bytes;
}

export function hashDirectPostFile(sourcePath: unknown): { sourcePath: string; filename: string; size: number; sha256: string } {
  const inspected = inspectDirectPostFile(sourcePath);
  const fd = openRegularFile(inspected.sourcePath);
  const digest = crypto.createHash('sha256');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let read = 0; read < inspected.size;) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, inspected.size - read), read);
      if (count === 0) break;
      digest.update(buffer.subarray(0, count));
      read += count;
    }
    // Reads stop at the checked size, so only the open file's own size tells a grown file from its unchanged first bytes.
    return { ...inspected, size: fs.fstatSync(fd).size, sha256: digest.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

export function removeDirectPostFile({ stateDir, preparationId, stagedPath }:
  { stateDir: string; preparationId: string; stagedPath: string }): void {
  const expected = assertPrivateStagedPath(stateDir, preparationId, stagedPath);
  // Every file path follows from the preparation id, so a crash before admission still has nothing left behind.
  for (let index = 0; index < DIRECT_POST_FILE_LIMITS.maxFiles; index += 1) {
    const file = preparationPath(stateDir, fileStagingId(preparationId, index));
    for (const candidate of [file, `${file}.partial`]) {
      try { fs.unlinkSync(candidate); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  try { syncDirectory(path.dirname(expected)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

'use strict';

const fs = require('node:fs');
const { attachmentUrlAllowed } = require('../../dist/agent-attachment');

const AUDIO_MAX_BYTES = 8 * 1024 * 1024;

function cancel(body) {
  try { Promise.resolve(body?.cancel?.()).catch(() => {}); } catch {}
}

// Reads the recording from Discord's two file hosts into a new file: no redirect, the declared size checked against
// the bytes read, at most 8 MiB. The job's signal carries its deadline and the Gateway's stop.
async function downloadVoiceAudio(audio, file, { fetchImpl = globalThis.fetch, signal }) {
  if (!attachmentUrlAllowed(audio?.url)) throw new Error('the recording link is not a Discord attachment link');
  const size = audio.size;
  if (!Number.isSafeInteger(size) || size <= 0 || size > AUDIO_MAX_BYTES) throw new Error('the recording size is invalid or over 8 MiB');
  const response = await fetchImpl(audio.url, { method: 'GET', redirect: 'manual', signal });
  if ((response.url && !attachmentUrlAllowed(response.url)) || !response.ok) {
    cancel(response.body);
    throw new Error(`the recording download answered HTTP ${response.status || 'error'}`);
  }
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error('the recording download has no body');
  const chunks = [];
  let bytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    bytes += next.value.length;
    if (bytes > size) {
      cancel(reader);
      throw new Error('the recording is larger than its declared size');
    }
    chunks.push(Buffer.from(next.value));
  }
  if (bytes !== size) throw new Error(`the recording has ${bytes} bytes, not the declared ${size}`);
  fs.writeFileSync(file, Buffer.concat(chunks, bytes), { flag: 'wx', mode: 0o600 });
}

module.exports = { AUDIO_MAX_BYTES, downloadVoiceAudio };

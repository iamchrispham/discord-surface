'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

// The REST library waits only what Retry-After names, so a 429 without a usable one would be asked again at once.
const UNNAMED_WAIT_SECONDS = 5;
const MAX_BODY_BYTES = 64 * 1024;
const transports = new WeakMap();
const requestSignals = new AsyncLocalStorage();
const positive = value => Number.isFinite(value) && value > 0;

// discord.js drops a request signal, so the transport reads the signal of the library call that made the request.
const withRequestSignal = (signal, call) => (signal ? requestSignals.run(signal, call) : call());

async function readBounded(body) {
  const chunks = [];
  let size = 0;
  const source = body?.[Symbol.asyncIterator]();
  while (source && size <= MAX_BODY_BYTES) {
    const { done, value } = await source.next();
    if (done) return { bytes: Buffer.concat(chunks) };
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = Buffer.concat(chunks);
  return { bytes, rest: source && (async function* () {
    yield bytes;
    for (let next = await source.next(); !next.done; next = await source.next()) yield next.value;
  })() };
}

async function nameTheWait(response, signal) {
  let body = null;
  let text = '';
  try {
    const { bytes, rest } = await readBounded(response.body);
    body = rest ?? bytes;
    if (!rest) text = bytes.toString('utf8');
  } catch (error) {
    if (signal?.aborted) throw error;
  }
  let named;
  try { named = JSON.parse(text)?.retry_after; } catch {}
  const headers = new Headers(response.headers);
  headers.set('Retry-After', String(positive(named) ? named : UNNAMED_WAIT_SECONDS));
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function withRateLimitWait(client) {
  const options = client?.rest?.options;
  const makeRequest = options?.makeRequest;
  if (typeof makeRequest !== 'function') return client;
  options.makeRequest = async function rateLimitWaitTransport(url, init) {
    const signal = requestSignals.getStore();
    if (signal) {
      signal.throwIfAborted();
      init = { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal };
    }
    const response = await makeRequest.call(this, url, init);
    if (response?.status !== 429 || positive(Number(response.headers.get('Retry-After')))) return response;
    return nameTheWait(response, init?.signal);
  };
  transports.set(options.makeRequest, makeRequest);
  return client;
}

const wrappedTransport = makeRequest => transports.get(makeRequest);

module.exports = { withRateLimitWait, withRequestSignal, wrappedTransport };

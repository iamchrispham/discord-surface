'use strict';

const { finished } = require('node:stream/promises');
const { guardListener, scheduleTimeout } = require('../scheduled-callback');

async function retryDelay(response) {
  const header = response.headers.get('Retry-After');
  let seconds = header;
  if (header === null) {
    const body = await response.json().catch(() => null);
    seconds = body?.retry_after;
  } else if (typeof response.body?.destroy === 'function') {
    const retired = finished(response.body, { cleanup: true }).catch(() => {});
    response.body.destroy();
    await retired;
  } else {
    response.body?.cancel?.()?.catch(() => {});
  }
  if (seconds === undefined || seconds === null || seconds === '') return null;
  const milliseconds = Math.ceil(Number(seconds) * 1000);
  return Number.isSafeInteger(milliseconds) && milliseconds >= 0 ? milliseconds : null;
}

function waitForRateLimit(milliseconds, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = guardListener('Discord fence rate limit abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
    const timer = scheduleTimeout('Discord fence rate limit wait', () => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function refuseRateLimit(milliseconds) {
  const reason = milliseconds === null ? 'no valid retry time' : `retry after ${milliseconds} ms`;
  return new Error(`Discord rate limit (${reason})`);
}

function installFenceRequest(options, getRequestScope) {
  const makeRequest = options?.makeRequest;
  if (typeof makeRequest !== 'function') return;
  options.makeRequest = async (url, init) => {
    const scope = getRequestScope();
    const signal = init.signal ? AbortSignal.any([init.signal, scope.signal]) : scope.signal;
    const send = () => {
      signal.throwIfAborted();
      if (Date.now() >= scope.deadline || (scope.cleanup && init.method !== 'DELETE')) {
        throw new Error('Discord fence request deadline exceeded');
      }
      return makeRequest(url, { ...init, signal });
    };
    let response = await send();
    if (response.status === 429) {
      const milliseconds = await retryDelay(response);
      if (milliseconds === null || Date.now() + milliseconds >= scope.deadline) throw refuseRateLimit(milliseconds);
      await waitForRateLimit(milliseconds, signal);
      response = await send();
      if (response.status === 429) throw refuseRateLimit(await retryDelay(response));
    }
    // The short-lived client owns its 429 wait before the SDK can start a bucket timer.
    response.headers.delete('X-RateLimit-Remaining');
    response.headers.delete('X-RateLimit-Reset-After');
    return response;
  };
}

module.exports = { installFenceRequest };

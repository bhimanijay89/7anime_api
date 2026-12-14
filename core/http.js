const DEFAULT_TIMEOUT_MS = 6000;

let dispatcherPromise = null;

/**
 * Initializes a persistent HTTP keep-alive undici Agent as the global dispatcher
 * on Node.js runtimes so all fetch() calls reuse TLS/TCP connections.
 * Safe no-op on Edge runtimes where Node modules are unavailable.
 */
export function initHttpKeepAlive() {
  if (dispatcherPromise) return dispatcherPromise;
  const isNode =
    typeof process !== "undefined" &&
    typeof process.versions?.node === "string";
  if (!isNode) {
    dispatcherPromise = Promise.resolve(false);
    return dispatcherPromise;
  }

  dispatcherPromise = import("undici")
    .then(({ Agent, setGlobalDispatcher }) => {
      const agent = new Agent({
        connections: 128,
        pipelining: 1,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
        connect: { timeout: 7_000 },
        headersTimeout: 8_000,
        bodyTimeout: 10_000,
      });
      setGlobalDispatcher(agent);
      return true;
    })
    .catch(() => false);

  return dispatcherPromise;
}

/**
 * Runs fetch() with a strict per-request timeout while preserving any caller AbortSignal.
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  await initHttpKeepAlive();

  let signal = options.signal ?? null;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" && timeoutMs > 0) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    signal = signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, timeoutSignal])
      : signal ?? timeoutSignal;
  }

  return fetch(url, {
    ...options,
    ...(signal ? { signal } : {}),
  });
}

/**
 * Runs fetchWithTimeout with 1 quick retry on network errors, timeouts, or 5xx responses.
 */
export async function fetchWithRetry(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS, retries = 1) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(url, options, timeoutMs);
      if (res.status >= 500 && attempt < retries) continue;
      return res;
    } catch (err) {
      lastError = err;
      if (options.signal?.aborted || attempt >= retries) throw err;
    }
  }
  throw lastError;
}

/**
 * Coalesces concurrent in-flight promises for the same key into a single upstream operation.
 */
export function dedupeInflight(map, key, fn) {
  if (map.has(key)) return map.get(key);
  const promise = Promise.resolve()
    .then(fn)
    .finally(() => {
      map.delete(key);
    });
  map.set(key, promise);
  return promise;
}

/**
 * Guards an async operation with a hard timeout so slow upstream mirrors cannot stall callers.
 */
export function withTimeout(promiseOrFn, timeoutMs = DEFAULT_TIMEOUT_MS, label = "Upstream request") {
  const target = typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn;
  if (!timeoutMs || timeoutMs <= 0) return target;

  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.status = 504;
      reject(err);
    }, timeoutMs);
  });

  return Promise.race([target, timeoutPromise]).finally(() => clearTimeout(timer));
}

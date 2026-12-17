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
        connections: 64,
        pipelining: 1,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
        connect: { timeout: 5_000 },
        headersTimeout: 25_000,
        bodyTimeout: 60_000,
      });
      const fastAgent = new Agent({
        connections: 64,
        pipelining: 1,
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 60_000,
        connect: { timeout: 4_500 },
        headersTimeout: 8_000,
        bodyTimeout: 15_000,
      });
      globalThis.__sevenFastHttpAgent = fastAgent;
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

const HTTPS_PROXY_SUFFIXES = [
  ".up.railway.app",
  ".onrender.com",
  ".workers.dev",
  ".vercel.app",
  ".pages.dev",
];

function readHeader(req, name) {
  if (!req) return "";
  if (typeof req.get === "function") {
    return String(req.get(name) || "");
  }
  const headers = req.headers;
  if (!headers) return "";
  if (typeof headers.get === "function") {
    return String(headers.get(name) || "");
  }
  return String(headers[name] || headers[name.toLowerCase()] || "");
}

/**
 * Resolves the canonical public origin (`https://domain`) from Node IncomingMessage,
 * Express Request, or Web Fetch Request behind reverse proxies (Railway, Render, Cloudflare).
 */
export function getPublicBaseUrl(req, fallbackPort = 4000) {
  const configured = String(process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (configured) {
    if (/^https?:\/\//i.test(configured)) return configured;
    return `https://${configured}`;
  }

  let urlProto = "";
  let urlHost = "";
  if (req && typeof req.url === "string" && /^https?:\/\//i.test(req.url)) {
    try {
      const parsed = new URL(req.url);
      urlProto = parsed.protocol.replace(/:$/, "").toLowerCase();
      urlHost = parsed.host;
    } catch {
      // Ignore malformed request URL
    }
  }

  const forwardedHost = readHeader(req, "x-forwarded-host").split(",")[0].trim();
  const host = forwardedHost || readHeader(req, "host").split(",")[0].trim() || urlHost || `localhost:${fallbackPort}`;

  let proto = readHeader(req, "x-forwarded-proto").split(",")[0].trim().toLowerCase();
  if (proto !== "https" && proto !== "http") {
    const cfVisitor = readHeader(req, "cf-visitor");
    if (cfVisitor.includes('"https"')) {
      proto = "https";
    } else if (readHeader(req, "x-forwarded-ssl").trim().toLowerCase() === "on") {
      proto = "https";
    } else {
      const forwarded = readHeader(req, "forwarded");
      const protoMatch = forwarded.match(/proto=(https?)/i);
      proto = protoMatch ? protoMatch[1].toLowerCase() : (urlProto || "http");
    }
  }

  const hostname = host.split(":")[0].toLowerCase();
  if (proto === "http" && HTTPS_PROXY_SUFFIXES.some((suffix) => hostname.endsWith(suffix))) {
    proto = "https";
  }

  return `${proto}://${host}`;
}

export function getFastDispatcher() {
  initHttpKeepAlive();
  return globalThis.__sevenFastHttpAgent || null;
}

/**
 * Fast fail fetch wrapper using the shared persistent keep-alive fast dispatcher
 * (headersTimeout: 8s, connections: 64) and AbortSignal.timeout composition.
 */
export async function fetchFast(url, options = {}, timeoutMs = 8_000) {
  const dispatcher = getFastDispatcher();
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  return fetch(url, {
    ...options,
    signal,
    ...(dispatcher && !options.dispatcher ? { dispatcher } : {}),
  });
}

/**
 * Singleflight coalescing that tells callers whether they joined an existing in-flight promise.
 */
export async function singleflightWithStatus(map, key, fn) {
  if (map.has(key)) {
    const value = await map.get(key);
    return { value, coalesced: true };
  }
  const promise = (async () => {
    try {
      return await fn();
    } finally {
      map.delete(key);
    }
  })();
  map.set(key, promise);
  const value = await promise;
  return { value, coalesced: false };
}

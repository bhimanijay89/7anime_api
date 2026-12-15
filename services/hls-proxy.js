import { fetchWithRetry } from "../core/http.js";
import { wreqFetch } from "../core/wreq.js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const BLOCKED_ASSET_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|html?)(?:$|\?)/i;

function isObfuscatedMediaCdnUrl(urlObj) {
  const host = urlObj.hostname.toLowerCase();
  const path = urlObj.pathname.toLowerCase();
  return (
    (/^as-cdn\d*\.[a-z0-9-]+$/i.test(host) && path.startsWith("/p/"))
    || (host.includes("ravok") && path.includes("/hls/"))
  );
}

export function isBlockedAssetUrl(urlObj, fromPlaylist = false) {
  if (isObfuscatedMediaCdnUrl(urlObj)) return false;
  if (fromPlaylist) {
    return /\.html?(?:$|\?)/i.test(urlObj.pathname);
  }
  return BLOCKED_ASSET_RE.test(urlObj.pathname);
}

function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, Origin, Accept",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type, Accept-Ranges",
    ...extra,
  };
}

function jsonError(message, status = 400) {
  return new Response(JSON.stringify({ success: false, error: message }), {
    status,
    headers: corsHeaders({
      "Content-Type": "application/json",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    }),
  });
}

/**
 * Safely decodes single- or double-encoded URLs (e.g. "https%253A%252F%252F..." -> "https://...")
 * and validates that the result is an http/https URL.
 */
export function normalizeTargetUrl(rawUrl) {
  let value = String(rawUrl ?? "").trim();
  if (!value) return "";

  for (let i = 0; i < 3; i++) {
    if (/^https?:\/\//i.test(value) && !/^https?%25/i.test(value)) break;
    if (!/%[0-9a-f]{2}/i.test(value)) break;
    try {
      const decoded = decodeURIComponent(value);
      if (decoded === value) break;
      value = decoded.trim();
    } catch {
      break;
    }
  }

  // Handle cases like "https%3A//..." or leading slash before encoded URL
  value = value.replace(/^\/+(?=https?(?::|%3A))/i, "");
  if (/^https?%3A/i.test(value)) {
    try { value = decodeURIComponent(value); } catch {}
  }

  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.href;
  } catch {
    return "";
  }
}

export function buildHlsProxyUrl(origin, targetUrl, referer = "", ua = "") {
  const normalizedTarget = normalizeTargetUrl(targetUrl);
  if (!normalizedTarget) return "";
  const url = new URL("/proxy/hls", origin);
  url.searchParams.set("url", normalizedTarget);
  const normRef = normalizeTargetUrl(referer);
  if (normRef) url.searchParams.set("ref", normRef);
  if (ua) url.searchParams.set("ua", ua);
  return url.href;
}

function rewritePlaylist(text, parentUrl, requestOrigin, referer, ua) {
  let seenHeader = false;
  const out = [];

  const proxyUri = (rawUri) => {
    try {
      const abs = new URL(rawUri, parentUrl);
      if (abs.protocol !== "http:" && abs.protocol !== "https:") return rawUri;
      if (isBlockedAssetUrl(abs, true)) return rawUri;
      const proxied = buildHlsProxyUrl(requestOrigin, abs.href, referer, ua);
      if (!proxied) return rawUri;
      const u = new URL(proxied);
      u.searchParams.set("seg", "1");
      return u.href;
    } catch {
      return rawUri;
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#EXTM3U$/i.test(line)) {
      if (seenHeader) continue;
      seenHeader = true;
      out.push("#EXTM3U");
      continue;
    }
    if (!line || line === "#") {
      out.push(rawLine);
      continue;
    }
    if (line.startsWith("#")) {
      out.push(rawLine.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${proxyUri(uri)}"`));
      continue;
    }
    out.push(proxyUri(line));
  }

  return out.join("\n");
}

function isTransportStream(buf) {
  if (buf.length < 188 * 3) return false;
  for (let offset = 0; offset + 188 <= buf.length; offset += 188) {
    if (buf[offset] !== 0x47) return false;
  }
  return true;
}

function isIsoBmffSegment(buf) {
  if (buf.length < 8) return false;
  const box = buf.subarray(4, 8).toString("ascii");
  return /^(?:ftyp|styp|sidx|moof|moov)$/.test(box);
}

const REFERERLESS_HOSTS = [/\.googleusercontent\.com$/i, /googleapis\.com$/i];

function shouldDropReferer(targetUrl) {
  return REFERERLESS_HOSTS.some((re) => re.test(targetUrl.hostname));
}

function stripFakePngPrefix(buf) {
  if (buf.length < 380) return buf;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return buf;
  const limit = Math.min(buf.length - 376, 8192);
  for (let start = 4; start < limit; start++) {
    if (buf[start] === 0x47 && buf[start + 188] === 0x47 && buf[start + 376] === 0x47) {
      return buf.subarray(start);
    }
  }
  return buf;
}

export async function handleHlsProxy(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonError("Method not allowed", 405);
  }

  const reqUrl = new URL(request.url);
  const rawTarget = reqUrl.searchParams.get("url") || "";
  const targetHref = normalizeTargetUrl(rawTarget);
  if (!targetHref) {
    return jsonError("Missing or invalid 'url' query parameter", 400);
  }

  let target;
  try {
    target = new URL(targetHref);
  } catch {
    return jsonError("Invalid target URL", 400);
  }

  const fromPlaylist = reqUrl.searchParams.get("seg") === "1";
  if (isBlockedAssetUrl(target, fromPlaylist)) {
    return jsonError("Non-media static web assets cannot be proxied", 400);
  }

  const rawRef = reqUrl.searchParams.get("ref") || reqUrl.searchParams.get("referer") || "";
  const referer = normalizeTargetUrl(rawRef) || `${target.origin}/`;
  const customUa = (reqUrl.searchParams.get("ua") || "").trim();
  const userAgent = customUa || DEFAULT_UA;
  const isAsCdn = /^as-cdn\d*\.[a-z0-9-]+$/i.test(target.hostname);
  const dropRef = shouldDropReferer(target);
  const ravokOrigin = rawRef && /ravok/i.test(rawRef) ? new URL(referer).origin : "https://ravok.buzz";

  const headers = dropRef
    ? {
        "User-Agent": userAgent,
        Accept: "*/*",
      }
    : isAsCdn
      ? {
          "User-Agent": userAgent,
          Accept: "*/*",
          Origin: ravokOrigin,
        }
      : {
          "User-Agent": userAgent,
          Accept: "*/*",
          Referer: referer,
          Origin: new URL(referer).origin,
        };
  const range = request.headers.get("range");
  if (range && !dropRef) headers.Range = range;

  try {
    const needsWreq = target.hostname.includes("settlar.io") || target.hostname.includes("anipm");
    const upstream = needsWreq
      ? await wreqFetch(target.href, {
          session: "anipm",
          browser: "chrome_149",
          os: "windows",
          method: request.method,
          headers,
        })
      : await fetchWithRetry(target.href, { method: request.method, headers, redirect: "follow" }, 8000, 1);

    if (!upstream.ok) {
      return jsonError(`Upstream CDN returned HTTP ${upstream.status}`, upstream.status >= 400 ? upstream.status : 502);
    }

    const isObfuscatedSegment = isObfuscatedMediaCdnUrl(target) || (fromPlaylist && !target.pathname.toLowerCase().endsWith(".m3u8"));
    if (request.method === "HEAD") {
      const headType = target.pathname.toLowerCase().endsWith(".m3u8")
        ? "application/vnd.apple.mpegurl; charset=utf-8"
        : isObfuscatedSegment
          ? "video/mp2t"
          : upstream.headers.get("content-type") ?? "application/octet-stream";
      return new Response(null, {
        status: upstream.status,
        headers: corsHeaders({ "Content-Type": headType }),
      });
    }

    const rawBuf = Buffer.from(await upstream.arrayBuffer());
    const buf = stripFakePngPrefix(rawBuf);
    const text = buf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    const upstreamType = upstream.headers.get("content-type") ?? "";
    const looksLikeM3u8 = text.startsWith("#EXTM3U");

    if (looksLikeM3u8) {
      const rewritten = rewritePlaylist(text, upstream.url || target.href, reqUrl.origin, referer, customUa);
      return new Response(rewritten, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "private, max-age=30",
        }),
      });
    }

    const looksLikeTs = isTransportStream(buf)
      || buf[0] === 0x47
      || (isObfuscatedSegment && buf.length > 0 && !text.startsWith("<") && !text.startsWith("{"));
    const contentType = looksLikeTs
      ? "video/mp2t"
      : /\.m4s(?:$|\?)/i.test(target.pathname) || isIsoBmffSegment(buf)
        ? "video/iso.segment"
        : /\.mp4(?:$|\?)/i.test(target.pathname)
          ? "video/mp4"
          : /\.aac(?:$|\?)/i.test(target.pathname)
            ? "audio/aac"
            : /\.vtt(?:$|\?)/i.test(target.pathname)
              ? "text/vtt; charset=utf-8"
              : upstreamType || "application/octet-stream";

    const outHeaders = corsHeaders({
      "Content-Type": contentType,
      "Cache-Control": "private, max-age=60",
    });
    for (const h of ["content-range", "accept-ranges", "etag", "last-modified"]) {
      const v = upstream.headers.get(h);
      if (v) outHeaders[h] = v;
    }

    return new Response(buf, { status: upstream.status, headers: outHeaders });
  } catch (err) {
    return jsonError(`HLS proxy failed: ${err.message}`, err.status ?? 502);
  }
}

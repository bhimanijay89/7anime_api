import { dedupeInflight, fetchWithRetry, getPublicBaseUrl } from "../core/http.js";
import { wreqFetch } from "../core/wreq.js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const BLOCKED_ASSET_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|html?)(?:$|\?)/i;
const manifestInflight = new Map();
const manifestCache = new Map();
const MANIFEST_TTL_MS = 20_000;

function setBoundedManifest(key, entry) {
  if (manifestCache.size >= 250) manifestCache.delete(manifestCache.keys().next().value);
  manifestCache.set(key, entry);
}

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

export function buildHlsProxyUrl(origin, targetUrl, referer = "", ua = "", lang = "") {
  const normalizedTarget = normalizeTargetUrl(targetUrl);
  if (!normalizedTarget) return "";
  const url = new URL("/proxy/hls", origin);
  url.searchParams.set("url", normalizedTarget);
  const normRef = normalizeTargetUrl(referer);
  if (normRef) url.searchParams.set("ref", normRef);
  if (ua) url.searchParams.set("ua", ua);
  if (lang) url.searchParams.set("lang", String(lang).trim().toLowerCase());
  return url.href;
}

const HLS_LANG_REGEX = {
  hi: /\b(?:hi|hin|hindi|hi-in)\b/i,
  hin: /\b(?:hi|hin|hindi|hi-in)\b/i,
  en: /\b(?:en|eng|english)\b/i,
  eng: /\b(?:en|eng|english)\b/i,
  ja: /\b(?:ja|jpn|jp|japanese|original)\b/i,
  jpn: /\b(?:ja|jpn|jp|japanese|original)\b/i,
  ta: /\b(?:ta|tam|tamil)\b/i,
  tam: /\b(?:ta|tam|tamil)\b/i,
  te: /\b(?:te|tel|telugu)\b/i,
  tel: /\b(?:te|tel|telugu)\b/i,
  kn: /\b(?:kn|kan|kannada)\b/i,
  kan: /\b(?:kn|kan|kannada)\b/i,
  ml: /\b(?:ml|mal|malayalam)\b/i,
  mal: /\b(?:ml|mal|malayalam)\b/i,
  bn: /\b(?:bn|ben|bengali|bangla)\b/i,
  ben: /\b(?:bn|ben|bengali|bangla)\b/i,
  mr: /\b(?:mr|mar|marathi)\b/i,
  mar: /\b(?:mr|mar|marathi)\b/i,
  ko: /\b(?:ko|kor|korean)\b/i,
  fr: /\b(?:fr|fra|fre|french)\b/i,
  es: /\b(?:es|spa|spanish)\b/i,
};

function normalizeTagLang(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (/^(?:hi|hin|hindi|hi-in)$/i.test(s)) return "hi";
  if (/^(?:en|eng|english)$/i.test(s)) return "en";
  if (/^(?:ja|jpn|jp|japanese)$/i.test(s)) return "ja";
  if (/^(?:ta|tam|tamil)$/i.test(s)) return "ta";
  if (/^(?:te|tel|telugu)$/i.test(s)) return "te";
  if (/^(?:kn|kan|kannada)$/i.test(s)) return "kn";
  if (/^(?:ml|mal|malayalam)$/i.test(s)) return "ml";
  return s;
}

function matchesAudioTagLang(line, langCode) {
  const code = normalizeTagLang(langCode);
  if (!code) return false;
  const re = HLS_LANG_REGEX[code] || new RegExp(`\\b${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  const langAttr = line.match(/\bLANGUAGE="([^"]*)"/i)?.[1] || "";
  const nameAttr = line.match(/\bNAME="([^"]*)"/i)?.[1] || "";
  return re.test(langAttr) || re.test(nameAttr);
}

function setAudioLineDefault(line, isDefault) {
  const flag = isDefault ? "YES" : "NO";
  let updated = /\bDEFAULT=(?:YES|NO)\b/i.test(line)
    ? line.replace(/\bDEFAULT=(?:YES|NO)\b/i, `DEFAULT=${flag}`)
    : `${line},DEFAULT=${flag}`;
  if (isDefault) {
    updated = /\bAUTOSELECT=(?:YES|NO)\b/i.test(updated)
      ? updated.replace(/\bAUTOSELECT=(?:YES|NO)\b/i, "AUTOSELECT=YES")
      : `${updated},AUTOSELECT=YES`;
  }
  return updated;
}

function rewritePlaylist(text, parentUrl, requestOrigin, referer, ua, preferredLang = "") {
  let seenHeader = false;
  const out = [];
  const rawLines = text.split(/\r?\n/);
  const hasMatchingAudio = preferredLang
    && rawLines.some((l) => /^#EXT-X-MEDIA:/i.test(l.trim()) && /\bTYPE=AUDIO\b/i.test(l) && matchesAudioTagLang(l, preferredLang));
  let matchedDefaultSet = false;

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

  for (const rawLine of rawLines) {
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
      let processed = rawLine;
      if (hasMatchingAudio && /^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line)) {
        const isMatch = !matchedDefaultSet && matchesAudioTagLang(line, preferredLang);
        if (isMatch) matchedDefaultSet = true;
        processed = setAudioLineDefault(processed, isMatch);
      }
      out.push(processed.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${proxyUri(uri)}"`));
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

  const publicOrigin = getPublicBaseUrl(request);
  const reqUrl = new URL(request.url, publicOrigin);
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
  const preferredLang = (reqUrl.searchParams.get("lang") || "").trim().toLowerCase();
  const userAgent = customUa || DEFAULT_UA;
  const isAsCdn = /^as-cdn\d*\.[a-z0-9-]+$/i.test(target.hostname);
  const isNitrox = /itsnitrox\.tech/i.test(target.hostname);
  const dropRef = shouldDropReferer(target);
  const ravokOrigin = rawRef && /ravok/i.test(rawRef) ? new URL(referer).origin : "https://ravok.buzz";
  const nitroxReferer = rawRef && /nxsha/i.test(rawRef) ? referer : "https://nxsha.space/";
  const nitroxOrigin = new URL(nitroxReferer).origin;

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
      : isNitrox
        ? {
            "User-Agent": userAgent,
            Accept: "*/*",
            Referer: nitroxReferer,
            Origin: nitroxOrigin,
          }
        : {
            "User-Agent": userAgent,
            Accept: "*/*",
            Referer: referer,
            Origin: new URL(referer).origin,
          };
  const range = request.headers.get("range");
  if (range && !dropRef) headers.Range = range;

  const manifestCacheKey = `${publicOrigin}:${target.href}:${referer}:${customUa}:${preferredLang}`;
  if (request.method === "GET" && !range) {
    const cached = manifestCache.get(manifestCacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return new Response(cached.body, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Proxy-Cache": "HIT",
        }),
      });
    }
  }

  const performFetch = async () => {
    const needsWreq = target.hostname.includes("settlar.io") || target.hostname.includes("anipm");
    const fetchTimeoutMs = fromPlaylist ? 25_000 : 8000;
    const upstream = needsWreq
      ? await wreqFetch(target.href, {
          session: "anipm",
          browser: "chrome_149",
          os: "windows",
          timeoutMs: fetchTimeoutMs,
          method: request.method,
          headers,
        })
      : await fetchWithRetry(target.href, { method: request.method, headers, redirect: "follow" }, fetchTimeoutMs, 1);

    if (!upstream.ok) {
      return { errorStatus: upstream.status >= 400 ? upstream.status : 502 };
    }

    const isObfuscatedSegment = isObfuscatedMediaCdnUrl(target) || (fromPlaylist && !target.pathname.toLowerCase().endsWith(".m3u8"));
    if (request.method === "HEAD") {
      const isHeadManifest = target.pathname.toLowerCase().endsWith(".m3u8");
      const headType = isHeadManifest
        ? "application/vnd.apple.mpegurl; charset=utf-8"
        : isObfuscatedSegment
          ? "video/mp2t"
          : upstream.headers.get("content-type") ?? "application/octet-stream";
      const upAcceptRanges = upstream.headers.get("accept-ranges") || "";
      const headHeaders = {
        "Content-Type": headType,
        "Cache-Control": isHeadManifest ? "no-store" : "public, max-age=86400, immutable",
        ...(!isHeadManifest ? { "Accept-Ranges": upAcceptRanges && upAcceptRanges !== "none" ? upAcceptRanges : "bytes" } : {}),
      };
      const cl = upstream.headers.get("content-length");
      if (cl && !isHeadManifest) headHeaders["Content-Length"] = cl;
      return { isHead: true, status: upstream.status, headHeaders };
    }

    const passthroughHeaders = {};
    let upstreamAcceptRanges = "";
    for (const h of ["content-range", "etag", "last-modified", "content-length"]) {
      const v = upstream.headers.get(h);
      if (v) passthroughHeaders[h] = v;
    }
    upstreamAcceptRanges = upstream.headers.get("accept-ranges") || "";
    const upstreamType = upstream.headers.get("content-type") ?? "";
    const mayBeManifest = !fromPlaylist || /\.m3u8(?:$|\?)/i.test(target.pathname) || /mpegurl/i.test(upstreamType);

    if (!mayBeManifest && upstream.body && typeof upstream.body.getReader === "function") {
      const reader = upstream.body.getReader();
      const firstRead = await reader.read();
      if (firstRead.done || !firstRead.value) {
        return {
          isStream: true,
          status: upstream.status,
          stream: new ReadableStream({ start(c) { c.close(); } }),
          firstBuf: Buffer.alloc(0),
          firstText: "",
          upstreamType,
          isObfuscatedSegment,
          passthroughHeaders,
        };
      }

      const rawFirst = Buffer.from(firstRead.value);
      const cleanFirst = stripFakePngPrefix(rawFirst);
      const firstText = cleanFirst.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart();

      if (firstText.startsWith("#EXTM3U")) {
        const chunks = [cleanFirst];
        while (true) {
          const next = await reader.read();
          if (next.done || !next.value) break;
          chunks.push(Buffer.from(next.value));
        }
        const fullText = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "").trimStart();
        const rewritten = rewritePlaylist(fullText, upstream.url || target.href, publicOrigin, referer, customUa, preferredLang);
        return { isManifest: true, body: rewritten };
      }

      // If fake-PNG header was stripped, dropped bytes invalidate upstream content-length
      if (cleanFirst.length !== rawFirst.length) {
        delete passthroughHeaders["content-length"];
      }

      const bodyStream = new ReadableStream({
        start(controller) {
          if (cleanFirst.length > 0) controller.enqueue(cleanFirst);
        },
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done || !value) {
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          return reader.cancel().catch(() => {});
        },
      });

      return {
        isStream: true,
        status: upstream.status,
        stream: bodyStream,
        firstBuf: cleanFirst,
        firstText,
        upstreamType,
        isObfuscatedSegment,
        passthroughHeaders,
        upstreamAcceptRanges,
      };
    }

    const rawBuf = Buffer.from(await upstream.arrayBuffer());
    const buf = stripFakePngPrefix(rawBuf);
    const text = buf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    const looksLikeM3u8 = text.startsWith("#EXTM3U");

    if (looksLikeM3u8) {
      const rewritten = rewritePlaylist(text, upstream.url || target.href, publicOrigin, referer, customUa, preferredLang);
      if (request.method === "GET" && !range) {
        setBoundedManifest(manifestCacheKey, { body: rewritten, expiresAt: Date.now() + MANIFEST_TTL_MS });
      }
      return { isManifest: true, body: rewritten };
    }

    return {
      isManifest: false,
      status: upstream.status,
      buf,
      text,
      upstreamType,
      isObfuscatedSegment,
      passthroughHeaders,
      upstreamAcceptRanges,
    };
  };

  try {
    const isLikelyManifest = request.method === "GET" && !range && !fromPlaylist;
    const result = isLikelyManifest
      ? await dedupeInflight(manifestInflight, `hls:${manifestCacheKey}`, performFetch)
      : await performFetch();

    if (result.errorStatus) {
      return jsonError(`Upstream CDN returned HTTP ${result.errorStatus}`, result.errorStatus);
    }
    if (result.isHead) {
      return new Response(null, {
        status: result.status,
        headers: corsHeaders(result.headHeaders),
      });
    }
    if (result.isManifest) {
      return new Response(result.body, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
          "Cache-Control": "no-store",
        }),
      });
    }

    if (result.isStream) {
      const { stream, firstBuf, firstText, upstreamType, isObfuscatedSegment, passthroughHeaders } = result;
      const looksLikeTs = isTransportStream(firstBuf)
        || firstBuf[0] === 0x47
        || (isObfuscatedSegment && firstBuf.length > 0 && !firstText.startsWith("<") && !firstText.startsWith("{"));
      const contentType = looksLikeTs
        ? "video/mp2t"
        : /\.m4s(?:$|\?)/i.test(target.pathname) || isIsoBmffSegment(firstBuf)
          ? "video/iso.segment"
          : /\.mp4(?:$|\?)/i.test(target.pathname)
            ? "video/mp4"
            : /\.aac(?:$|\?)/i.test(target.pathname)
              ? "audio/aac"
              : /\.vtt(?:$|\?)/i.test(target.pathname)
                ? "text/vtt; charset=utf-8"
                : upstreamType || "application/octet-stream";

      const isImmutableSegment = looksLikeTs
        || isObfuscatedSegment
        || /\.(?:ts|m4s|mp4|aac|key)(?:$|\?)/i.test(target.pathname);

      const outHeaders = corsHeaders({
        "Content-Type": contentType,
        "Accept-Ranges": (result.upstreamAcceptRanges && result.upstreamAcceptRanges !== "none") ? result.upstreamAcceptRanges : "bytes",
        "Cache-Control": isImmutableSegment ? "public, max-age=86400, immutable" : "private, max-age=60",
        ...passthroughHeaders,
      });
      return new Response(stream, { status: result.status, headers: outHeaders });
    }

    const { buf, text, upstreamType, isObfuscatedSegment, passthroughHeaders } = result;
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

    const isImmutableSegment = looksLikeTs
      || isObfuscatedSegment
      || /\.(?:ts|m4s|mp4|aac|key)(?:$|\?)/i.test(target.pathname);

    const outHeaders = corsHeaders({
      "Content-Type": contentType,
      "Accept-Ranges": (result.upstreamAcceptRanges && result.upstreamAcceptRanges !== "none") ? result.upstreamAcceptRanges : "bytes",
      "Cache-Control": isImmutableSegment ? "public, max-age=86400, immutable" : "private, max-age=60",
      ...passthroughHeaders,
    });

    return new Response(buf, { status: result.status, headers: outHeaders });
  } catch (err) {
    return jsonError(`HLS proxy failed: ${err.message}`, err.status ?? 502);
  }
}

/**
 * Non-blocking background pre-warmer for an already built `/proxy/hls?...` URL.
 */
export function prewarmHlsProxyUrl(proxyUrl) {
  if (!proxyUrl || typeof proxyUrl !== "string") return;
  setImmediate(() => {
    try {
      const req = new Request(proxyUrl, { method: "GET" });
      handleHlsProxy(req).catch(() => {});
    } catch {
      // Ignore invalid proxy URLs during background prewarm
    }
  });
}

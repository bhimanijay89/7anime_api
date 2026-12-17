import crypto from "node:crypto";
import { dedupeInflight, fetchWithRetry, fetchWithTimeout, getPublicBaseUrl } from "../core/http.js";
import { episodeMeta } from "../core/new-provider-utils.js";
import { getAsync, isFresh, setAsync } from "../core/smartcache.js";
import { buildHlsProxyUrl, handleHlsProxy, prewarmHlsProxyUrl } from "../services/hls-proxy.js";

export const NXSHA_STATIC_TTL = 4 * 24 * 60 * 60 * 1000; // 345,600s (4 days)
const NXSHA_SOURCE_TTL = 120_000; // 120s for upstream server/source links

const API_BASES = ["https://nxsha.space", "https://web.nxsha.app"];
const DEFAULT_KEY = "38c8cd65d781936f4b9fe1fd985234fd7335699855051abf76ea3493bcfc0120";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const LANGUAGE_INFO = {
  hi: { code: "hi", label: "Hindi", name: "Hindi" },
  hin: { code: "hi", label: "Hindi", name: "Hindi" },
  en: { code: "en", label: "English", name: "English" },
  eng: { code: "en", label: "English", name: "English" },
  ja: { code: "ja", label: "Japanese", name: "Japanese" },
  jpn: { code: "ja", label: "Japanese", name: "Japanese" },
  ta: { code: "ta", label: "Tamil", name: "Tamil" },
  tam: { code: "ta", label: "Tamil", name: "Tamil" },
  te: { code: "te", label: "Telugu", name: "Telugu" },
  tel: { code: "te", label: "Telugu", name: "Telugu" },
  kn: { code: "kn", label: "Kannada", name: "Kannada" },
  kan: { code: "kn", label: "Kannada", name: "Kannada" },
  ml: { code: "ml", label: "Malayalam", name: "Malayalam" },
  mal: { code: "ml", label: "Malayalam", name: "Malayalam" },
  bn: { code: "bn", label: "Bengali", name: "Bengali" },
  ben: { code: "bn", label: "Bengali", name: "Bengali" },
  mr: { code: "mr", label: "Marathi", name: "Marathi" },
  mar: { code: "mr", label: "Marathi", name: "Marathi" },
  ko: { code: "ko", label: "Korean", name: "Korean" },
  kor: { code: "ko", label: "Korean", name: "Korean" },
  fr: { code: "fr", label: "French", name: "French" },
  fra: { code: "fr", label: "French", name: "French" },
  es: { code: "es", label: "Spanish", name: "Spanish" },
  spa: { code: "es", label: "Spanish", name: "Spanish" },
  multi: { code: "multi", label: "Multi-Audio", name: "Multi-Audio" },
};

const LANGUAGE_PATTERNS = [
  [/\b(?:hindi|hin|hi-in|hi)\b/i, "hi"],
  [/\b(?:english|eng|en)\b/i, "en"],
  [/\b(?:japanese|jpn|ja|jp|original\s*audio|vo)\b/i, "ja"],
  [/\b(?:tamil|tam|ta)\b/i, "ta"],
  [/\b(?:telugu|tel|te)\b/i, "te"],
  [/\b(?:kannada|kan|kn)\b/i, "kn"],
  [/\b(?:malayalam|mal|ml)\b/i, "ml"],
  [/\b(?:bengali|bangla|ben|bn)\b/i, "bn"],
  [/\b(?:marathi|mar|mr)\b/i, "mr"],
  [/\b(?:korean|kor|ko)\b/i, "ko"],
  [/\b(?:french|fra|fre|fr)\b/i, "fr"],
  [/\b(?:spanish|spa|es)\b/i, "es"],
];

let activeKey = DEFAULT_KEY;
const sourceMemCache = new Map();
const sourceInflight = new Map();

function nxshaJson(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": status >= 400 ? "no-store, no-cache, must-revalidate" : "public, max-age=300",
    },
  });
}

function setBounded(map, key, value, maxSize = 256) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) map.delete(map.keys().next().value);
}

// OpenSSL EVP_BytesToKey (MD5) key derivation matching CryptoJS.AES.encrypt/decrypt(text, passphrase)
function evpBytesToKey(passBuf, saltBuf, keyLen = 32, ivLen = 16) {
  let derived = Buffer.alloc(0);
  let prev = Buffer.alloc(0);
  while (derived.length < keyLen + ivLen) {
    prev = crypto.createHash("md5").update(Buffer.concat([prev, passBuf, saltBuf])).digest();
    derived = Buffer.concat([derived, prev]);
  }
  return {
    key: derived.subarray(0, keyLen),
    iv: derived.subarray(keyLen, keyLen + ivLen),
  };
}

function base64ToB64url(b64) {
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlToBase64(str) {
  let b64 = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4) b64 += "=";
  return b64;
}

export function encodeNxshaData(obj, key = activeKey) {
  const payload = JSON.stringify({
    ...obj,
    _req_ts: Date.now(),
    _req_salt: Math.random().toString(36).slice(2, 12),
  });
  const salt = crypto.randomBytes(8);
  const { key: aesKey, iv } = evpBytesToKey(Buffer.from(key, "utf8"), salt);
  const cipher = crypto.createCipheriv("aes-256-cbc", aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  return base64ToB64url(Buffer.concat([Buffer.from("Salted__"), salt, encrypted]).toString("base64"));
}

export function decodeNxshaData(str, key = activeKey) {
  if (!str) return null;
  try {
    const raw = Buffer.from(b64urlToBase64(str), "base64");
    if (raw.length < 16 || raw.subarray(0, 8).toString("ascii") !== "Salted__") return null;
    const salt = raw.subarray(8, 16);
    const ciphertext = raw.subarray(16);
    const { key: aesKey, iv } = evpBytesToKey(Buffer.from(key, "utf8"), salt);
    const decipher = crypto.createDecipheriv("aes-256-cbc", aesKey, iv);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    if (!plain) return null;
    const obj = JSON.parse(plain);
    delete obj._req_ts;
    delete obj._req_salt;
    return obj;
  } catch {
    return null;
  }
}

async function discoverKey(base, sampleHash) {
  try {
    const res = await fetchWithTimeout(`${base}/embed/movie/550`, {
      headers: { "User-Agent": UA },
    }, 8000);
    if (!res.ok) return null;
    const html = await res.text();
    const queue = [...new Set([...html.matchAll(/\/_next\/static\/chunks\/[a-zA-Z0-9_-]+\.js/g)].map((m) => m[0]))];
    const seen = new Set(queue);
    while (queue.length && seen.size <= 25) {
      const chunkPath = queue.shift();
      const cRes = await fetchWithTimeout(base + chunkPath, {
        headers: { "User-Agent": UA },
      }, 6000);
      if (!cRes.ok) continue;
      const txt = await cRes.text();
      for (const m of txt.matchAll(/chunks\/([a-zA-Z0-9_-]+\.js)/g)) {
        const nextPath = `/_next/static/chunks/${m[1]}`;
        if (!seen.has(nextPath)) {
          seen.add(nextPath);
          queue.push(nextPath);
        }
      }
      for (const m of txt.matchAll(/let\s+\w+="([^"]{16,128})"[\s\S]{0,400}AES\.decrypt/g)) {
        const candidate = m[1];
        if (decodeNxshaData(sampleHash, candidate)) {
          activeKey = candidate;
          return candidate;
        }
      }
    }
  } catch {}
  return null;
}

async function apiGet(base, path, payload, timeoutMs = 8000, retries = 1) {
  const query = encodeNxshaData(payload);
  const url = `${base}${path}?q=${encodeURIComponent(query)}`;
  const res = await fetchWithRetry(url, {
    headers: {
      "User-Agent": UA,
      Accept: "*/*",
      Referer: `${base}/`,
    },
  }, timeoutMs, retries);
  if (!res.ok) throw new Error(`nxsha API ${path} -> HTTP ${res.status}`);
  const body = await res.json();
  let decoded = decodeNxshaData(body._hash);
  if (!decoded && body._hash) {
    const newKey = await discoverKey(base, body._hash);
    if (newKey) {
      const retryUrl = `${base}${path}?q=${encodeURIComponent(encodeNxshaData(payload, newKey))}`;
      const retryRes = await fetchWithTimeout(retryUrl, {
        headers: { "User-Agent": UA, Accept: "*/*", Referer: `${base}/` },
      }, timeoutMs);
      if (!retryRes.ok) throw new Error(`nxsha API ${path} -> HTTP ${retryRes.status}`);
      const retryBody = await retryRes.json();
      decoded = decodeNxshaData(retryBody._hash, newKey);
    }
  }
  return decoded;
}

function normalizeLangCode(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  for (const [re, code] of LANGUAGE_PATTERNS) {
    if (re.test(text)) return code;
  }
  return "";
}

function detectLanguageInfo(source, server) {
  const explicitRaw = [source.lang, source.language].filter((v) => typeof v === "string" && v.trim()).join(" ");
  const fields = [source.lang, source.language, source.label, source.quality, server?.name]
    .filter(Boolean)
    .join(" ");
  const code = normalizeLangCode(fields);
  if (code && LANGUAGE_INFO[code]) return LANGUAGE_INFO[code];
  if (/multi/i.test(fields)) return LANGUAGE_INFO.multi;
  if (explicitRaw && !/^\d+p?$/i.test(explicitRaw.trim())) {
    const clean = explicitRaw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "");
    if (clean && clean !== "sub" && clean !== "dub" && clean !== "auto" && clean !== "default") {
      const label = explicitRaw.trim().replace(/\b\w/g, (c) => c.toUpperCase());
      return { code: clean, label, name: label };
    }
  }
  return null;
}

function inferQualityScore(label) {
  const text = String(label || "");
  if (/2160|4k/i.test(text)) return 2160;
  if (/1080/i.test(text)) return 1080;
  if (/720/i.test(text)) return 720;
  if (/480/i.test(text)) return 480;
  if (/360/i.test(text)) return 360;
  return 500;
}

function serverReliabilityScore(serverName = "") {
  const n = serverName.toLowerCase();
  if (n.includes("castvid")) return 60;
  if (n.includes("awsply")) return 50;
  if (n.includes("purewave")) return 40;
  if (n.includes("vixo")) return 30;
  if (n.includes("stremfx")) return 25;
  if (n.includes("mahalala")) return 20;
  if (n.includes("nitro")) return 10; // Frequently Cloudflare-gated
  if (n.includes("multi-bill")) return 5;
  return 15;
}

async function fetchServers(params) {
  let lastErr = null;
  for (const base of API_BASES) {
    try {
      const res = await apiGet(base, "/api/servers", params, 8000, 1);
      const servers = Array.isArray(res?.servers)
        ? res.servers.filter(
            (s) =>
              s
              && s.enabled !== false
              && s.disabled !== true
              && s.isDisable !== true
              && s.web_support !== false
              && s.scraper !== "showbox-online"
          )
        : [];
      if (servers.length) return { base, servers };
      lastErr = new Error("nxsha returned no active servers");
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("nxsha returned no active servers");
}

async function pool(items, limit, worker) {
  const out = new Array(items.length);
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await worker(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return out;
}

async function probeHlsManifest(url, referer, originHeader) {
  try {
    const isNitrox = /itsnitrox\.tech/i.test(url);
    const effRef = isNitrox ? "https://nxsha.space/" : referer;
    const effOrigin = isNitrox ? "https://nxsha.space" : originHeader;
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": UA,
        Accept: "application/vnd.apple.mpegurl,*/*",
        ...(effRef ? { Referer: effRef } : {}),
        ...(effOrigin ? { Origin: effOrigin } : {}),
      },
    }, 4500);
    if (res.status === 404 || res.status === 410) return "dead";
    if (!res.ok) return res.status === 403 ? "blocked" : "unknown";
    const txt = (await res.text()).replace(/^\uFEFF/, "").trimStart();
    if (txt.startsWith("#EXTM3U")) return "ok";
    return txt.startsWith("<") || txt.startsWith("{") ? "dead" : "unknown";
  } catch {
    return "unknown";
  }
}

async function extractNxshaSources(tmdbId, type, season, episode, imdbId = "") {
  const key = `nxsha:src:v1:${tmdbId}:${type}:${season}:${episode}`;
  const mem = sourceMemCache.get(key);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(key);
  if (cached && isFresh(cached) && Array.isArray(cached.data?.items) && cached.data.items.length) {
    setBounded(sourceMemCache, key, { data: cached.data, expiresAt: Date.now() + NXSHA_SOURCE_TTL });
    return cached.data;
  }

  return dedupeInflight(sourceInflight, key, async () => {
    const { base: apiBase, servers } = await fetchServers({
      tmdbId: String(tmdbId),
      type,
      imdb_id: imdbId,
      season: String(season),
      episode: String(episode),
    });

    const orderedServers = [...servers]
      .sort((a, b) => serverReliabilityScore(b.name || b.scraper) - serverReliabilityScore(a.name || a.scraper))
      .slice(0, 16);

    const fetched = await pool(orderedServers, 10, async (server) => {
      try {
        const srcRes = await apiGet(
          apiBase,
          "/api/sources",
          {
            ex_lang: false,
            provider: server.scraper || server.id,
            tmdbId: String(tmdbId),
            imdb_id: imdbId,
            type,
            season: String(season),
            episode: String(episode),
          },
          6000,
          0
        );
        const list = Array.isArray(srcRes?.sources) ? srcRes.sources : [];
        return list
          .filter((s) => s && !s.isEmbed && typeof s.url === "string" && /^https?:\/\//i.test(s.url))
          .map((s) => {
            const hdrs = s.headers || {};
            const isWorker = /workers\.dev/i.test(s.url);
            const isNitrox = /itsnitrox\.tech/i.test(s.url);
            const rawRef = hdrs.Referer || hdrs.referer || "";
            const referer = isNitrox ? "https://nxsha.space/" : (isWorker ? `${apiBase}/` : (rawRef || `${apiBase}/`));
            const originHeader = isNitrox ? "https://nxsha.space" : (isWorker ? apiBase : (hdrs.Origin || hdrs.origin || apiBase));
            const langInfo = detectLanguageInfo(s, server);
            const isHls = s.type === "m3u8" || s.type === "hls" || /\.m3u8(?:$|\?)/i.test(s.url);
            return {
              url: s.url,
              type: isHls ? "hls" : "mp4",
              server: server.name || server.scraper || "Nxsha",
              quality: s.quality || s.label || "",
              qualityScore: inferQualityScore(s.quality || s.label),
              serverScore: serverReliabilityScore(server.name || server.scraper),
              language: langInfo?.name ?? null,
              languageCode: langInfo?.code ?? null,
              referer,
              originHeader,
              headers: hdrs,
            };
          });
      } catch {
        return [];
      }
    });

    const flat = fetched.flat();
    if (!flat.length) {
      throw Object.assign(new Error(`nxsha returned no playable sources for TMDB ${tmdbId} S${season}E${episode}`), { status: 404 });
    }

    // Quickly verify top HLS candidates per distinct server/language so 404/CF-blocked manifests don't become active
    const hlsCandidates = flat
      .filter((item) => item.type === "hls")
      .sort((a, b) => {
        const aHin = a.languageCode === "hi" ? 1 : 0;
        const bHin = b.languageCode === "hi" ? 1 : 0;
        return (bHin - aHin) || (b.serverScore - a.serverScore) || (b.qualityScore - a.qualityScore);
      });

    const toProbe = [];
    const seenProbeUrls = new Set();
    for (const c of hlsCandidates) {
      if (seenProbeUrls.has(c.url)) continue;
      seenProbeUrls.add(c.url);
      toProbe.push(c);
      if (toProbe.length >= 6) break;
    }

    const probeResults = await Promise.all(
      toProbe.map(async (item) => ({
        url: item.url,
        status: await probeHlsManifest(item.url, item.referer, item.originHeader),
      }))
    );
    const deadUrls = new Set(probeResults.filter((r) => r.status === "dead" || r.status === "blocked").map((r) => r.url));
    const okUrls = new Set(probeResults.filter((r) => r.status === "ok").map((r) => r.url));
    const healthy = flat.filter((item) => !deadUrls.has(item.url));
    // Never silently drop all Hindi sources if flat returned Hindi and non-404 probe failed
    const hadHindi = flat.some((item) => item.languageCode === "hi");
    const hasHealthyHindi = healthy.some((item) => item.languageCode === "hi");
    const items = healthy.length
      ? (hadHindi && !hasHealthyHindi
          ? [...flat.filter((i) => i.languageCode === "hi" && !probeResults.some((r) => r.url === i.url && r.status === "dead")), ...healthy]
          : healthy)
      : flat;
    items.sort((a, b) => Number(okUrls.has(b.url)) - Number(okUrls.has(a.url)));

    const payload = { apiBase, items };
    setBounded(sourceMemCache, key, { data: payload, expiresAt: Date.now() + NXSHA_SOURCE_TTL });
    await setAsync(key, payload, NXSHA_SOURCE_TTL);
    return payload;
  });
}

const LANG_PRIORITY = {
  hi: 0,
  hin: 0,
  en: 1,
  eng: 1,
  ja: 2,
  jpn: 2,
  ta: 3,
  tam: 3,
  te: 4,
  tel: 4,
  kn: 5,
  kan: 5,
  ml: 6,
  mal: 6,
  bn: 7,
  ben: 7,
  mr: 8,
  mar: 8,
  ko: 9,
  kor: 9,
  fr: 10,
  fra: 10,
  es: 11,
  spa: 11,
  multi: 90,
};

function langPriorityScore(code) {
  return LANG_PRIORITY[String(code || "").toLowerCase()] ?? 50;
}

function buildAvailableLanguages(items) {
  const seen = new Set();
  const list = [];
  for (const item of items) {
    if (!item.languageCode || item.languageCode === "multi" || seen.has(item.languageCode)) continue;
    seen.add(item.languageCode);
    const label = LANGUAGE_INFO[item.languageCode]?.label || item.language || item.languageCode.toUpperCase();
    list.push({ code: item.languageCode, label, name: label });
  }
  // Always prioritize Hindi ('hi') first at index 0, followed by English ('en'), Japanese ('ja'), Tamil ('ta'), Telugu ('te'), etc.
  list.sort((a, b) => langPriorityScore(a.code) - langPriorityScore(b.code));
  return list;
}

function pickDefaultLangCode(availableLanguages, requestedLang = "", audio = "sub") {
  if (requestedLang) {
    const cleanReq = String(requestedLang).trim().toLowerCase();
    const normReq = normalizeLangCode(cleanReq) || cleanReq;
    const matched = availableLanguages.find(
      (l) => l.code === normReq || l.code === cleanReq || l.name.toLowerCase() === cleanReq
    );
    if (matched) return matched.code;
  }
  if (availableLanguages.some((l) => l.code === "hi")) return "hi";
  if (audio === "dub") {
    return (availableLanguages.find((l) => l.code === "en") ?? availableLanguages.find((l) => l.code === "ja") ?? availableLanguages[0])?.code ?? null;
  }
  return (availableLanguages.find((l) => l.code === "en") ?? availableLanguages.find((l) => l.code === "ja") ?? availableLanguages[0])?.code ?? null;
}

function parseWatchToken(rawToken, queryEp = "") {
  const qEp = Number(queryEp);
  if (queryEp && Number.isFinite(qEp) && qEp > 0) return { episode: qEp, tmdbFromToken: null, seasonFromToken: null };
  const cleaned = decodeURIComponent(String(rawToken || "").trim()).replace(/^nxsha-/i, "");
  const mFull = cleaned.match(/^(\d+)-(\d+)x(\d+(?:\.\d+)?)$/i);
  if (mFull) {
    return { tmdbFromToken: mFull[1], seasonFromToken: Number(mFull[2]), episode: Number(mFull[3]) };
  }
  const epNum = Number(cleaned);
  return { episode: Number.isFinite(epNum) && epNum > 0 ? epNum : 1, tmdbFromToken: null, seasonFromToken: null };
}

const imdbLookupMem = new Map();
const imdbLookupInflight = new Map();

async function lookupTmdbFromImdb(imdbId, mediaType = "tv") {
  const cleanImdb = String(imdbId || "").trim().toLowerCase();
  if (!/^tt\d+$/.test(cleanImdb)) return null;

  const cacheKey = `nxsha:imdb:${mediaType}:${cleanImdb}`;
  const mem = imdbLookupMem.get(cacheKey);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached) && cached.data?.tmdbId) {
    setBounded(imdbLookupMem, cacheKey, cached.data, NXSHA_STATIC_TTL);
    return cached.data;
  }

  return dedupeInflight(imdbLookupInflight, cacheKey, async () => {
    const cinType = mediaType === "movie" ? "movie" : "series";
    const cinUrl = `https://v3-cinemeta.strem.io/meta/${cinType}/${cleanImdb}.json`;
    const res = await fetchWithTimeout(cinUrl, { headers: { Accept: "application/json" } }, 4000).catch(() => null);
    if (!res?.ok) return null;
    const json = await res.json().catch(() => null);
    const rawTmdb = json?.meta?.moviedb_id ?? json?.meta?.tmdb_id ?? null;
    if (!rawTmdb || !/^\d+$/.test(String(rawTmdb))) return null;
    const info = { tmdbId: String(rawTmdb), title: json?.meta?.name || null };
    setBounded(imdbLookupMem, cacheKey, info, NXSHA_STATIC_TTL);
    await setAsync(cacheKey, info, NXSHA_STATIC_TTL);
    return info;
  });
}

async function resolveDirectTarget(rawRouteId = "", query = {}, epToken = "") {
  const { episode: tokenEp, tmdbFromToken, seasonFromToken } = parseWatchToken(epToken, query.ep);
  const rawId = decodeURIComponent(String(rawRouteId || "").trim());
  const routeImdb = /^tt\d+$/i.test(rawId) ? rawId.toLowerCase() : "";
  const routeTmdb = /^\d+$/.test(rawId) && Number(rawId) > 0 ? rawId : "";

  let tmdbId = String(query.tmdbId || tmdbFromToken || routeTmdb || "").trim();
  if (!/^\d+$/.test(tmdbId) || Number(tmdbId) <= 0) tmdbId = "";
  const imdbId = String(query.imdbId || routeImdb || "").trim().toLowerCase();
  const validImdb = /^tt\d+$/i.test(imdbId) ? imdbId : "";

  if (!tmdbId && !validImdb) {
    throw Object.assign(new Error("Nxsha (server=3) requires tmdbId or imdbId"), { status: 400 });
  }

  const rawType = String(query.type || "").trim().toLowerCase();
  const mediaType = rawType === "movie" ? "movie" : "tv";
  const parsedSeason = Number(query.season || seasonFromToken || 1);
  const season = mediaType === "movie" ? 1 : (Number.isFinite(parsedSeason) && parsedSeason > 0 ? Math.floor(parsedSeason) : 1);
  const episode = Number.isFinite(tokenEp) && tokenEp > 0 ? Math.floor(tokenEp) : 1;

  let title = null;
  if (!tmdbId && validImdb) {
    const looked = await lookupTmdbFromImdb(validImdb, mediaType);
    if (looked?.tmdbId) {
      tmdbId = looked.tmdbId;
      title = looked.title;
    }
  }

  return { tmdbId, imdbId: validImdb, mediaType, season, episode, title };
}

export async function getEpisodes(rawId, ctx = {}) {
  const target = await resolveDirectTarget(rawId, {
    tmdbId: ctx.tmdbId,
    imdbId: ctx.imdbId,
    season: ctx.season,
    type: ctx.type,
    ep: ctx.ep,
  });

  const requestedEp = Number(ctx.ep) || 0;
  const count = Math.max(1, requestedEp || 24);
  const sub = [];
  const dub = [];
  const idTarget = target.tmdbId || target.imdbId;

  for (let n = 1; n <= count; n++) {
    const meta = episodeMeta(n, ctx);
    const base = {
      number: n,
      sourceNumber: `${target.season}x${n}`,
      title: meta.title ?? `Episode ${n}`,
      duration: meta.duration,
      filler: meta.filler,
      uncensored: false,
      description: meta.description,
      image: meta.image ?? null,
      airDate: meta.airDate,
    };
    const epSlug = target.tmdbId ? `nxsha-${target.tmdbId}-${target.season}x${n}` : `${n}`;
    sub.push({ id: `watch/nxsha/${idTarget}/sub/${epSlug}?season=${target.season}&type=${target.mediaType}`, ...base, audio: "sub" });
    dub.push({ id: `watch/nxsha/${idTarget}/dub/${epSlug}?season=${target.season}&type=${target.mediaType}`, ...base, audio: "dub" });
  }

  return {
    meta: {
      id: idTarget,
      tmdbId: target.tmdbId ? Number(target.tmdbId) : null,
      imdbId: target.imdbId || null,
      mediaType: target.mediaType,
      season: target.season,
      title: target.title || `TMDB ${idTarget}`,
      source: "nxsha",
      numbering: "direct-tmdb",
      defaultLanguage: "hi",
    },
    episodes: { sub, dub },
  };
}

async function handleWatch(request, rawId, rawAudio, rawEpToken) {
  const audio = String(rawAudio || "sub").toLowerCase();
  if (audio !== "sub" && audio !== "dub") {
    return nxshaJson({ ok: false, success: false, error: "audio must be sub or dub" }, 400);
  }

  const origin = getPublicBaseUrl(request);
  const reqUrl = new URL(request.url, origin);
  const qTmdbId = (reqUrl.searchParams.get("tmdbId") || "").trim();
  const qImdbId = (reqUrl.searchParams.get("imdbId") || reqUrl.searchParams.get("imdb_id") || "").trim();
  const qSeason = (reqUrl.searchParams.get("season") || "").trim();
  const qEp = (reqUrl.searchParams.get("ep") || reqUrl.searchParams.get("episode") || "").trim();
  const qType = (reqUrl.searchParams.get("type") || "").trim();
  const requestedLang = (reqUrl.searchParams.get("lang") || "hi").trim();

  const target = await resolveDirectTarget(rawId, {
    tmdbId: qTmdbId,
    imdbId: qImdbId,
    season: qSeason,
    ep: qEp,
    type: qType,
  }, rawEpToken);

  const resolved = await extractNxshaSources(
    target.tmdbId || "",
    target.mediaType,
    target.season,
    target.episode,
    target.imdbId || ""
  );
  const items = resolved.items || [];

  const availableLanguages = buildAvailableLanguages(items);
  const defaultLanguage = pickDefaultLangCode(availableLanguages, requestedLang, audio) || "hi";
  const defaultLanguageInfo = availableLanguages.find((l) => l.code === defaultLanguage)
    ?? LANGUAGE_INFO[defaultLanguage]
    ?? availableLanguages[0]
    ?? { code: "hi", label: "Hindi", name: "Hindi" };

  // Build stream entries with proxied HLS URLs and always prioritize Hindi ('hi', then defaultLanguage & secondary order)
  const enriched = items
    .map((item) => {
      const targetTrackLang = item.languageCode && item.languageCode !== "multi" ? item.languageCode : defaultLanguage;
      const proxiedUrl = item.type === "hls"
        ? buildHlsProxyUrl(origin, item.url, item.referer, "", targetTrackLang)
        : item.url;
      return {
        ...item,
        proxiedUrl,
      };
    })
    .sort((a, b) => {
      const aHls = a.type === "hls" ? 1 : 0;
      const bHls = b.type === "hls" ? 1 : 0;
      const aDef = a.languageCode === defaultLanguage ? 1 : 0;
      const bDef = b.languageCode === defaultLanguage ? 1 : 0;
      const aLangRank = langPriorityScore(a.languageCode);
      const bLangRank = langPriorityScore(b.languageCode);
      return (bHls - aHls) || (bDef - aDef) || (aLangRank - bLangRank) || (b.serverScore - a.serverScore) || (b.qualityScore - a.qualityScore);
    });

  // Build streamsByLanguage mapping each language code (ordered with Hindi 'hi' first) -> top proxied stream URL
  const streamsByLanguage = {};
  for (const langObj of availableLanguages) {
    const bestForLang = enriched.find((x) => x.languageCode === langObj.code && x.type === "hls")
      ?? enriched.find((x) => x.languageCode === langObj.code);
    if (bestForLang) {
      streamsByLanguage[langObj.code] = bestForLang.proxiedUrl;
    }
  }

  const activeItem = enriched.find((x) => x.type === "hls" && x.languageCode === defaultLanguage)
    ?? enriched.find((x) => x.type === "hls" && x.languageCode === "hi")
    ?? enriched.find((x) => x.type === "hls")
    ?? enriched[0];

  if (activeItem?.type === "hls" && activeItem.proxiedUrl) {
    prewarmHlsProxyUrl(activeItem.proxiedUrl);
  }

  const streams = enriched.map((item) => {
    const isCurrentActive = item === activeItem;
    const streamLang = item.languageCode || defaultLanguage || null;
    const streamLabel = item.language || LANGUAGE_INFO[streamLang]?.label || (streamLang ? streamLang.toUpperCase() : "Default");
    return {
      url: item.proxiedUrl,
      proxiedUrl: item.proxiedUrl,
      upstreamUrl: item.url,
      type: item.type,
      provider: "nxsha",
      server: 3,
      serverName: item.server,
      audio,
      lang: streamLang,
      label: streamLabel,
      selectedLanguage: defaultLanguage,
      isDefaultAudio: isCurrentActive,
      quality: item.quality,
      referer: item.referer,
      isM3U8: item.type === "hls",
      priority: isCurrentActive ? 5 : (item.type === "hls" ? 4 : 3),
      isActive: isCurrentActive,
      ...(item.language ? { language: item.language, languageCode: item.languageCode } : {}),
      ...(isCurrentActive
        ? { defaultLanguage, selectedLanguage: defaultLanguage, defaultLanguageInfo, availableLanguages, streamsByLanguage }
        : { availableLanguages }),
    };
  });

  return nxshaJson({
    ok: true,
    success: true,
    server: 3,
    provider: "nxsha",
    tmdbId: target.tmdbId ? Number(target.tmdbId) : null,
    imdbId: target.imdbId || null,
    episode: target.episode,
    providerEpisode: target.episode,
    audio,
    ...(target.title ? { title: target.title } : {}),
    url: activeItem?.proxiedUrl || "",
    isM3U8: activeItem?.type === "hls",
    tmdb: {
      id: target.tmdbId ? Number(target.tmdbId) : null,
      ...(target.imdbId ? { imdbId: target.imdbId } : {}),
      type: target.mediaType,
      season: target.season,
      episode: target.episode,
    },
    selectedLanguage: defaultLanguage,
    defaultLanguage,
    defaultLanguageInfo,
    availableLanguages,
    streamsByLanguage,
    streams,
  });
}

const nxshaStreamInflight = new Map();

async function handleStream(request, rawId, rawAudio, rawEpToken) {
  const origin = getPublicBaseUrl(request);
  const reqUrl = new URL(request.url, origin);
  const requestedLang = (reqUrl.searchParams.get("lang") || "").trim();
  const qTmdbId = (reqUrl.searchParams.get("tmdbId") || "").trim();
  const qImdbId = (reqUrl.searchParams.get("imdbId") || reqUrl.searchParams.get("imdb_id") || "").trim();
  const qSeason = (reqUrl.searchParams.get("season") || "").trim();
  const qEp = (reqUrl.searchParams.get("ep") || reqUrl.searchParams.get("episode") || "").trim();
  const qType = (reqUrl.searchParams.get("type") || "").trim();

  const target = await resolveDirectTarget(rawId, {
    tmdbId: qTmdbId,
    imdbId: qImdbId,
    season: qSeason,
    ep: qEp,
    type: qType,
  }, rawEpToken);

  const dedupeKey = `${origin}:${target.tmdbId}:${target.imdbId}:${rawAudio}:${target.mediaType}:${target.season}:${target.episode}:${requestedLang}`;

  const proxyTarget = await dedupeInflight(nxshaStreamInflight, dedupeKey, async () => {
    const resolved = await extractNxshaSources(
      target.tmdbId || "",
      target.mediaType,
      target.season,
      target.episode,
      target.imdbId || ""
    );
    const items = resolved.items || [];
    const availableLanguages = buildAvailableLanguages(items);
    const defaultLang = pickDefaultLangCode(availableLanguages, requestedLang, String(rawAudio || "sub").toLowerCase()) || "hi";
    const hlsItems = items.filter((x) => x.type === "hls");
    const chosen = hlsItems.find((x) => x.languageCode === defaultLang) ?? hlsItems[0];
    if (!chosen) return null;
    return buildHlsProxyUrl(origin, chosen.url, chosen.referer, "", defaultLang);
  });

  if (!proxyTarget) {
    return nxshaJson({ ok: false, success: false, error: "No playable Nxsha HLS stream found" }, 404);
  }
  return handleHlsProxy(new Request(proxyTarget, { method: request.method, headers: request.headers }));
}

export default {
  async fetch(request) {
    const url = new URL(request.url, getPublicBaseUrl(request));
    try {
      const streamMatch = url.pathname.match(/^\/stream\/nxsha\/([^/]+)\/(sub|dub)\/([^/]+)\/?$/i);
      if (streamMatch) {
        return await handleStream(request, streamMatch[1], streamMatch[2], streamMatch[3]);
      }

      const watchMatch = url.pathname.match(/^\/watch\/nxsha\/([^/]+)\/(sub|dub)\/([^/]+)\/?$/i);
      if (watchMatch) {
        return await handleWatch(request, watchMatch[1], watchMatch[2], watchMatch[3]);
      }

      return nxshaJson({ ok: false, success: false, error: "Not found" }, 404);
    } catch (error) {
      return nxshaJson({ ok: false, success: false, error: error.message }, error.status ?? 502);
    }
  },
};

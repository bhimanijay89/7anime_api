import crypto from "node:crypto";
import { dedupeInflight, fetchWithRetry, fetchWithTimeout, getPublicBaseUrl, withTimeout } from "../core/http.js";
import { episodeMeta } from "../core/new-provider-utils.js";
import { getAsync, isFresh, setAsync } from "../core/smartcache.js";
import { buildHlsProxyUrl, handleHlsProxy, prewarmHlsProxyUrl } from "../services/hls-proxy.js";
import { resolveTmdbMapping, TMDB_MAP_TTL } from "../services/tmdb-mapper.js";

export const NXSHA_STATIC_TTL = TMDB_MAP_TTL; // 345,600s (4 days)
const NXSHA_SOURCE_TTL = 120_000; // 120s for upstream server/source links

const API_BASES = ["https://nxsha.space", "https://web.nxsha.app"];
const DEFAULT_KEY = "38c8cd65d781936f4b9fe1fd985234fd7335699855051abf76ea3493bcfc0120";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

const LANGUAGE_INFO = {
  hin: { code: "hin", label: "Hindi", name: "Hindi" },
  jpn: { code: "jpn", label: "Japanese", name: "Japanese" },
  eng: { code: "eng", label: "English", name: "English" },
  tam: { code: "tam", label: "Tamil", name: "Tamil" },
  tel: { code: "tel", label: "Telugu", name: "Telugu" },
  ben: { code: "ben", label: "Bengali", name: "Bengali" },
  mal: { code: "mal", label: "Malayalam", name: "Malayalam" },
  kan: { code: "kan", label: "Kannada", name: "Kannada" },
  mar: { code: "mar", label: "Marathi", name: "Marathi" },
  kor: { code: "kor", label: "Korean", name: "Korean" },
  fra: { code: "fra", label: "French", name: "French" },
  spa: { code: "spa", label: "Spanish", name: "Spanish" },
  multi: { code: "multi", label: "Multi-Audio", name: "Multi-Audio" },
};

const LANGUAGE_PATTERNS = [
  [/\b(?:hindi|hin|hi)\b/i, "hin"],
  [/\b(?:japanese|jpn|ja|jp|original\s*audio|vo)\b/i, "jpn"],
  [/\b(?:english|eng|en)\b/i, "eng"],
  [/\b(?:tamil|tam|ta)\b/i, "tam"],
  [/\b(?:telugu|tel|te)\b/i, "tel"],
  [/\b(?:bengali|bangla|ben|bn)\b/i, "ben"],
  [/\b(?:malayalam|mal|ml)\b/i, "mal"],
  [/\b(?:kannada|kan|kn)\b/i, "kan"],
  [/\b(?:marathi|mar|mr)\b/i, "mar"],
  [/\b(?:korean|kor|ko)\b/i, "kor"],
  [/\b(?:french|fra|fre|fr)\b/i, "fra"],
  [/\b(?:spanish|spa|es)\b/i, "spa"],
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
  const fields = [source.lang, source.language, source.label, source.quality, server?.name]
    .filter(Boolean)
    .join(" ");
  const code = normalizeLangCode(fields);
  if (code && LANGUAGE_INFO[code]) return LANGUAGE_INFO[code];
  if (/multi/i.test(fields)) return LANGUAGE_INFO.multi;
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
      const res = await apiGet(base, "/api/servers", params, 9000);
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

async function isPlayableHlsManifest(url, referer, originHeader) {
  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": UA,
        Accept: "application/vnd.apple.mpegurl,*/*",
        ...(referer ? { Referer: referer } : {}),
        ...(originHeader ? { Origin: originHeader } : {}),
      },
    }, 3500);
    if (!res.ok) return false;
    const txt = (await res.text()).replace(/^\uFEFF/, "").trimStart();
    return txt.startsWith("#EXTM3U");
  } catch {
    return false;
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
      .slice(0, 10);

    const fetched = await pool(orderedServers, 8, async (server) => {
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
            const rawRef = hdrs.Referer || hdrs.referer || "";
            const referer = isWorker ? `${apiBase}/` : (rawRef || `${apiBase}/`);
            const originHeader = isWorker ? apiBase : (hdrs.Origin || hdrs.origin || apiBase);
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
        const aHin = a.languageCode === "hin" ? 1 : 0;
        const bHin = b.languageCode === "hin" ? 1 : 0;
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
        ok: await isPlayableHlsManifest(item.url, item.referer, item.originHeader),
      }))
    );
    const deadUrls = new Set(probeResults.filter((r) => !r.ok).map((r) => r.url));
    const healthy = flat.filter((item) => !deadUrls.has(item.url));
    const items = healthy.length ? healthy : flat;

    const payload = { apiBase, items };
    setBounded(sourceMemCache, key, { data: payload, expiresAt: Date.now() + NXSHA_SOURCE_TTL });
    await setAsync(key, payload, NXSHA_SOURCE_TTL);
    return payload;
  });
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
  // Prefer Hindi first, then Japanese, Tamil, Telugu, English
  const order = { hin: 0, jpn: 1, tam: 2, tel: 3, eng: 4 };
  list.sort((a, b) => (order[a.code] ?? 99) - (order[b.code] ?? 99));
  return list;
}

function pickDefaultLangCode(availableLanguages, requestedLang = "", audio = "sub") {
  if (requestedLang) {
    const normReq = normalizeLangCode(requestedLang) || requestedLang.toLowerCase();
    const matched = availableLanguages.find((l) => l.code === normReq || l.name.toLowerCase() === requestedLang.toLowerCase());
    if (matched) return matched.code;
  }
  if (availableLanguages.some((l) => l.code === "hin")) return "hin";
  if (audio === "dub") {
    return (availableLanguages.find((l) => l.code === "eng") ?? availableLanguages.find((l) => l.code === "jpn") ?? availableLanguages[0])?.code ?? null;
  }
  return (availableLanguages.find((l) => l.code === "jpn") ?? availableLanguages.find((l) => l.code === "eng") ?? availableLanguages[0])?.code ?? null;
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

export async function getEpisodes(anilistId, ctx = {}) {
  const mapping = await resolveTmdbMapping(anilistId, {
    media: ctx.media,
    tmdbId: ctx.tmdbId,
    season: ctx.season,
    type: ctx.type,
  });

  const requestedEp = Number(ctx.ep) || 0;
  const count = Math.max(1, mapping.episodeCount || requestedEp || 24);
  const sub = [];
  const dub = [];

  for (let n = 1; n <= count; n++) {
    const meta = episodeMeta(n, ctx);
    const base = {
      number: n,
      sourceNumber: `${mapping.season}x${n}`,
      title: meta.title ?? `Episode ${n}`,
      duration: meta.duration,
      filler: meta.filler,
      uncensored: false,
      description: meta.description,
      image: meta.image ?? null,
      airDate: meta.airDate,
    };
    const epSlug = `nxsha-${mapping.tmdbId}-${mapping.season}x${n}`;
    const idTarget = mapping.anilistId || Number(mapping.tmdbId);
    sub.push({ id: `watch/nxsha/${idTarget}/sub/${epSlug}`, ...base, audio: "sub" });
    dub.push({ id: `watch/nxsha/${idTarget}/dub/${epSlug}`, ...base, audio: "dub" });
  }

  return {
    meta: {
      id: mapping.tmdbId,
      tmdbId: Number(mapping.tmdbId),
      mediaType: mapping.type,
      season: mapping.season,
      title: mapping.title,
      source: "nxsha",
      numbering: mapping.source === "direct-query" ? "direct-tmdb" : "tmdb-mapped",
      defaultLanguage: "hin",
    },
    episodes: { sub, dub },
  };
}

async function extractWithSeasonFallback(mapping, episode) {
  const targetEp = mapping.episode ?? episode;
  if (!mapping.fallbackTarget) {
    const res = await extractNxshaSources(mapping.tmdbId, mapping.type, mapping.season, targetEp, mapping.imdbId);
    return res.items || [];
  }

  const [primaryRes, fallbackRes] = await Promise.allSettled([
    extractNxshaSources(mapping.tmdbId, mapping.type, mapping.season, targetEp, mapping.imdbId),
    withTimeout(
      () => extractNxshaSources(
        mapping.tmdbId,
        mapping.type,
        mapping.fallbackTarget.season,
        mapping.fallbackTarget.episode,
        mapping.imdbId
      ),
      10_000,
      "nxsha fallback season"
    ),
  ]);

  const items = primaryRes.status === "fulfilled" ? [...(primaryRes.value?.items || [])] : [];
  if (fallbackRes.status === "fulfilled") {
    const seenUrls = new Set(items.map((x) => x.url));
    for (const it of fallbackRes.value?.items || []) {
      if (it?.url && !seenUrls.has(it.url)) {
        seenUrls.add(it.url);
        items.push(it);
      }
    }
  }
  if (!items.length && primaryRes.status === "rejected") {
    throw primaryRes.reason;
  }
  return items;
}

async function handleWatch(request, rawAnilistId, rawAudio, rawEpToken) {
  const audio = String(rawAudio || "sub").toLowerCase();
  if (audio !== "sub" && audio !== "dub") {
    return nxshaJson({ success: false, error: "audio must be sub or dub" }, 400);
  }

  const origin = getPublicBaseUrl(request);
  const reqUrl = new URL(request.url, origin);
  const qTmdbId = (reqUrl.searchParams.get("tmdbId") || "").trim();
  const qSeason = (reqUrl.searchParams.get("season") || "").trim();
  const qEp = (reqUrl.searchParams.get("ep") || reqUrl.searchParams.get("episode") || "").trim();
  const qType = (reqUrl.searchParams.get("type") || "").trim();
  const requestedLang = (reqUrl.searchParams.get("lang") || "").trim();

  const { episode, tmdbFromToken, seasonFromToken } = parseWatchToken(rawEpToken, qEp);
  const effectiveTmdb = qTmdbId || tmdbFromToken || "";
  const effectiveSeason = qSeason || (seasonFromToken ? String(seasonFromToken) : "");

  const mapping = await resolveTmdbMapping(rawAnilistId, {
    absoluteEpisode: episode,
    tmdbId: effectiveTmdb,
    season: effectiveSeason,
    type: qType,
  });

  const items = await extractWithSeasonFallback(mapping, episode);

  const availableLanguages = buildAvailableLanguages(items);
  const defaultLanguage = pickDefaultLangCode(availableLanguages, requestedLang, audio) || "hin";
  const defaultLanguageInfo = availableLanguages.find((l) => l.code === defaultLanguage)
    ?? LANGUAGE_INFO[defaultLanguage]
    ?? availableLanguages[0]
    ?? { code: "hin", label: "Hindi", name: "Hindi" };

  // Build stream entries with proxied HLS URLs and pick the best active stream
  const enriched = items
    .map((item) => {
      const proxiedUrl = item.type === "hls"
        ? buildHlsProxyUrl(origin, item.url, item.referer)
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
      return (bHls - aHls) || (bDef - aDef) || (b.serverScore - a.serverScore) || (b.qualityScore - a.qualityScore);
    });

  // Build streamsByLanguage mapping each language code -> top proxied HLS (or fallback MP4) stream URL
  const streamsByLanguage = {};
  for (const langObj of availableLanguages) {
    const bestForLang = enriched.find((x) => x.languageCode === langObj.code && x.type === "hls")
      ?? enriched.find((x) => x.languageCode === langObj.code);
    if (bestForLang) {
      streamsByLanguage[langObj.code] = bestForLang.proxiedUrl;
    }
  }

  const activeItem = enriched.find((x) => x.type === "hls" && x.languageCode === defaultLanguage)
    ?? enriched.find((x) => x.type === "hls")
    ?? enriched[0];

  if (activeItem?.type === "hls" && activeItem.proxiedUrl) {
    prewarmHlsProxyUrl(activeItem.proxiedUrl);
  }

  const streams = enriched.map((item) => {
    const isCurrentActive = item === activeItem;
    return {
      url: item.proxiedUrl,
      proxiedUrl: item.proxiedUrl,
      upstreamUrl: item.url,
      type: item.type,
      server: item.server,
      quality: item.quality,
      referer: item.referer,
      priority: item === activeItem ? 5 : (item.type === "hls" ? 4 : 3),
      isActive: isCurrentActive,
      ...(item.language ? { language: item.language, languageCode: item.languageCode } : {}),
      ...(isCurrentActive
        ? { defaultLanguage, defaultLanguageInfo, availableLanguages, streamsByLanguage }
        : { availableLanguages }),
    };
  });

  return nxshaJson({
    anilistId: mapping.anilistId ?? Number(mapping.tmdbId),
    episode: mapping.absoluteEpisode ?? episode,
    providerEpisode: mapping.episode ?? episode,
    audio,
    tmdb: {
      id: Number(mapping.tmdbId),
      type: mapping.type,
      season: mapping.season,
      episode: mapping.episode ?? episode,
      ...(mapping.fallbackTarget ? { fallback: mapping.fallbackTarget } : {}),
    },
    defaultLanguage,
    defaultLanguageInfo,
    availableLanguages,
    streamsByLanguage,
    streams,
  });
}

const nxshaStreamInflight = new Map();

async function handleStream(request, rawAnilistId, rawAudio, rawEpToken) {
  const origin = getPublicBaseUrl(request);
  const reqUrl = new URL(request.url, origin);
  const requestedLang = (reqUrl.searchParams.get("lang") || "").trim();
  const qTmdbId = (reqUrl.searchParams.get("tmdbId") || "").trim();
  const qSeason = (reqUrl.searchParams.get("season") || "").trim();
  const qEp = (reqUrl.searchParams.get("ep") || reqUrl.searchParams.get("episode") || "").trim();
  const qType = (reqUrl.searchParams.get("type") || "").trim();

  const { episode, tmdbFromToken, seasonFromToken } = parseWatchToken(rawEpToken, qEp);
  const effectiveTmdb = qTmdbId || tmdbFromToken || "";
  const effectiveSeason = qSeason || (seasonFromToken ? String(seasonFromToken) : "");
  const dedupeKey = `${origin}:${rawAnilistId}:${rawAudio}:${episode}:${effectiveTmdb}:${effectiveSeason}:${requestedLang}`;

  const target = await dedupeInflight(nxshaStreamInflight, dedupeKey, async () => {
    const mapping = await resolveTmdbMapping(rawAnilistId, {
      absoluteEpisode: episode,
      tmdbId: effectiveTmdb,
      season: effectiveSeason,
      type: qType,
    });
    const items = await extractWithSeasonFallback(mapping, episode);
    const availableLanguages = buildAvailableLanguages(items);
    const defaultLang = pickDefaultLangCode(availableLanguages, requestedLang, String(rawAudio || "sub").toLowerCase()) || "hin";
    const hlsItems = items.filter((x) => x.type === "hls");
    const chosen = hlsItems.find((x) => x.languageCode === defaultLang) ?? hlsItems[0];
    if (!chosen) return null;
    return buildHlsProxyUrl(origin, chosen.url, chosen.referer);
  });

  if (!target) {
    return nxshaJson({ success: false, error: "No playable Nxsha HLS stream found" }, 404);
  }
  return handleHlsProxy(new Request(target, { method: request.method, headers: request.headers }));
}

export default {
  async fetch(request) {
    const url = new URL(request.url, getPublicBaseUrl(request));
    try {
      const streamMatch = url.pathname.match(/^\/stream\/nxsha\/(\d+)\/(sub|dub)\/([^/]+)\/?$/i);
      if (streamMatch) {
        return await handleStream(request, streamMatch[1], streamMatch[2], streamMatch[3]);
      }

      const watchMatch = url.pathname.match(/^\/watch\/nxsha\/(\d+)\/(sub|dub)\/([^/]+)\/?$/i);
      if (watchMatch) {
        return await handleWatch(request, watchMatch[1], watchMatch[2], watchMatch[3]);
      }

      return nxshaJson({ success: false, error: "Not found" }, 404);
    } catch (error) {
      return nxshaJson({ success: false, error: error.message }, error.status ?? 502);
    }
  },
};

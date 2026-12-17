import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchFast, fetchWithTimeout, getPublicBaseUrl, withTimeout } from "../core/http.js";
import {
  getAsync,
  isFresh,
  setAsync,
  STREAM_FRESH_TTL,
  STREAM_SWR_TTL,
  swrGetOrSet,
} from "../core/smartcache.js";
import {
  buildFilteredEpisodesWithCache,
  ENABLE_SERVER_3,
  SERVER1_PROVIDERS,
  SERVER2_PROVIDER,
  SERVER3_PROVIDER,
} from "../core/episode-strategy.js";
import { buildHlsProxyUrl, handleHlsProxy, prewarmHlsProxyUrl } from "./hls-proxy.js";
import anihqHandler from "../providers/anihq.js";
import anikotoHandler from "../providers/anikoto.js";
import pahenimeHandler from "../providers/pahenime.js";
import anipmHandler from "../providers/anipm.js";
import animesaltHandler, { getEpisodes as getAnimesaltEpisodes } from "../providers/animesalt.js";
import nxshaHandler from "../providers/nxsha.js";

const WINNER_TTL = 4 * 24 * 60 * 60 * 1000; // 345,600s (4 days)
const STEP_TIMEOUT_MS = 20_000;
const HEDGE_DELAY_MS = 650;
const SERVER2_TIMEOUT_MS = 25_000;
const SERVER3_TIMEOUT_MS = 25_000;
const winnerMemCache = new Map();
const resolveInflight = new Map();

const CACHE_STATUS_SYM = Symbol("cacheStatus");
const UTF8_DECODER = new TextDecoder();

export function getStreamCacheStatus(result) {
  return result?.[CACHE_STATUS_SYM] || "MISS";
}

function attachStreamCacheStatus(obj, status) {
  if (obj && typeof obj === "object") {
    const out = { ...obj };
    Object.defineProperty(out, CACHE_STATUS_SYM, {
      value: status,
      enumerable: false,
      configurable: true,
    });
    return out;
  }
  return obj;
}

const HANDLERS = {
  anipm: anipmHandler,
  pahenime: pahenimeHandler,
  anikoto: anikotoHandler,
  anihq: anihqHandler,
  animesalt: animesaltHandler,
  nxsha: nxshaHandler,
};

function normalizeStreamList(streams, origin, { provider = "", serverNum = 1, audio = "sub" } = {}) {
  return (Array.isArray(streams) ? streams : []).map((s) => {
    if (!s || typeof s.url !== "string" || s.type === "embed") return s;
    const isAlreadyLocal =
      s.url.startsWith(`${origin}/stream/`)
      || s.url.startsWith(`${origin}/proxy/hls`)
      || s.url.startsWith("/stream/")
      || s.url.startsWith("/proxy/hls");
    const isHls = s.type === "hls" || /\.m3u8(?:$|\?)/i.test(s.url) || /\/stream\/|\/proxy\/hls/i.test(s.url);
    const resolvedUrl = isAlreadyLocal
      ? (s.url.startsWith("/") ? `${origin}${s.url}` : s.url)
      : isHls
        ? buildHlsProxyUrl(origin, s.url, s.referer || "")
        : s.url;
    return {
      ...s,
      provider: s.provider || provider,
      server: serverNum,
      audio,
      lang: s.languageCode || s.lang || null,
      url: resolvedUrl,
      proxiedUrl: resolvedUrl,
      isM3U8: Boolean(isHls),
    };
  });
}

async function readManifestHead(res, maxBytes = 512) {
  if (!res.body || typeof res.body.getReader !== "function") {
    return (await res.text()).slice(0, maxBytes).replace(/^\uFEFF/, "").trimStart();
  }
  const reader = res.body.getReader();
  try {
    let text = "";
    let total = 0;
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      total += value.byteLength;
      text += UTF8_DECODER.decode(value, { stream: true });
      if (text.replace(/^\uFEFF/, "").trimStart().length >= 16) break;
    }
    return text.replace(/^\uFEFF/, "").trimStart();
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function verifyServer1Playable(stream, provider, signal) {
  if (!stream?.isM3U8) return true;
  if (signal?.aborted) return false;
  const target = stream.proxiedUrl || stream.url || "";
  if (!target) return false;
  try {
    if (/\/stream\/pahenime/i.test(target)) {
      const res = await withTimeout(
        () => pahenimeHandler.fetch(new Request(target, { method: "GET", signal })),
        4500,
        "pahenime manifest verify"
      );
      if (!res.ok) return false;
      const txt = await readManifestHead(res);
      return txt.startsWith("#EXTM3U");
    }
    if (/\/proxy\/hls/i.test(target) || provider === "anipm") {
      const proxyTarget = /\/proxy\/hls/i.test(target) ? target : buildHlsProxyUrl("http://localhost", target, stream.referer || "");
      const res = await withTimeout(
        () => handleHlsProxy(new Request(proxyTarget, { method: "GET", signal })),
        5000,
        `${provider} manifest verify`
      );
      if (!res.ok) return false;
      const txt = await readManifestHead(res);
      return txt.startsWith("#EXTM3U");
    }
    const res = await fetchFast(stream.url || target, {
      signal,
      headers: {
        Accept: "application/vnd.apple.mpegurl,*/*",
        Range: "bytes=0-511",
        ...(stream.referer ? { Referer: stream.referer } : {}),
      },
    }, 3500);
    if (!res.ok) return false;
    const txt = await readManifestHead(res);
    return txt.startsWith("#EXTM3U");
  } catch {
    return false;
  }
}

const MERGED_LANG_LABELS = {
  hi: "Hindi", hin: "Hindi", en: "English", eng: "English", ja: "Japanese", jpn: "Japanese",
  ta: "Tamil", tam: "Tamil", te: "Telugu", tel: "Telugu", kn: "Kannada", kan: "Kannada",
  ml: "Malayalam", mal: "Malayalam", bn: "Bengali", ben: "Bengali", mr: "Marathi", mar: "Marathi",
  ko: "Korean", kor: "Korean", fr: "French", fra: "French", es: "Spanish", spa: "Spanish",
  zh: "Chinese", zho: "Chinese", de: "German", deu: "German", pt: "Portuguese", por: "Portuguese",
};

function mergeAvailableLanguages(...sources) {
  const seen = new Map();
  for (const src of sources) {
    for (const item of src?.availableLanguages ?? []) {
      const code = String(item?.code || "").trim().toLowerCase();
      if (!code || code === "multi") continue;
      if (!seen.has(code)) {
        const label = item.label || item.name || MERGED_LANG_LABELS[code] || code.toUpperCase();
        seen.set(code, { code, label, name: label });
      }
    }
  }
  const order = { hin: 0, jpn: 1, tam: 2, tel: 3, eng: 4 };
  return [...seen.values()].sort((a, b) => (order[a.code] ?? 99) - (order[b.code] ?? 99));
}

async function getWinningProvider(anilistId, category) {
  const key = `winner:v1:${anilistId}:${category}`;
  const mem = winnerMemCache.get(key);
  if (mem && mem.expiresAt > Date.now()) return mem.provider;
  const cached = await getAsync(key);
  if (cached && isFresh(cached) && typeof cached.data === "string") {
    winnerMemCache.set(key, { provider: cached.data, expiresAt: Date.now() + WINNER_TTL });
    return cached.data;
  }
  return null;
}

async function setWinningProvider(anilistId, category, provider) {
  const key = `winner:v1:${anilistId}:${category}`;
  winnerMemCache.set(key, { provider, expiresAt: Date.now() + WINNER_TTL });
  while (winnerMemCache.size > 500) winnerMemCache.delete(winnerMemCache.keys().next().value);
  await setAsync(key, provider, WINNER_TTL);
}

async function trySingleProvider(provider, anilistId, epNum, category, origin, media, lang = "", stepTimeoutMs = STEP_TIMEOUT_MS, extraOpts = {}) {
  const handler = HANDLERS[provider];
  if (!handler) throw new Error(`Unknown provider: ${provider}`);

  const serverNum = provider === SERVER3_PROVIDER ? 3 : provider === SERVER2_PROVIDER ? 2 : 1;
  let targetEpisodeId = "";
  let watchPath = "";

  if (provider === SERVER3_PROVIDER) {
    watchPath = `/watch/nxsha/${anilistId}/${category}/${epNum}`;
    targetEpisodeId = watchPath.slice(1);
  } else if (provider === SERVER2_PROVIDER) {
    watchPath = `/watch/animesalt/${anilistId}/${category}/${epNum}`;
    targetEpisodeId = watchPath.slice(1);
  } else {
    const pData = (await withTimeout(
      () => buildFilteredEpisodesWithCache(anilistId, new Set([provider]), media, null),
      stepTimeoutMs,
      `${provider} episodes`
    ))?.[provider];
    if (!pData || pData.error) {
      throw new Error(pData?.error || `${provider} returned no episode data`);
    }

    const list = pData.episodes?.[category] ?? [];
    const targetEp = list.find((item) => Number(item.number) === Number(epNum));
    if (!targetEp?.id) {
      throw new Error(`${provider} has no ${category} episode ${epNum}`);
    }
    targetEpisodeId = targetEp.id;
    watchPath = targetEp.id.startsWith("/") ? targetEp.id : `/${targetEp.id}`;
  }

  const watchUrl = new URL(watchPath, origin);
  if (lang && (provider === SERVER2_PROVIDER || provider === SERVER3_PROVIDER)) {
    watchUrl.searchParams.set("lang", lang);
  }
  if (provider === SERVER3_PROVIDER) {
    if (extraOpts.tmdbId) watchUrl.searchParams.set("tmdbId", extraOpts.tmdbId);
    if (extraOpts.imdbId) watchUrl.searchParams.set("imdbId", extraOpts.imdbId);
    if (extraOpts.season) watchUrl.searchParams.set("season", extraOpts.season);
    if (extraOpts.type) watchUrl.searchParams.set("type", extraOpts.type);
    if (extraOpts.ep) watchUrl.searchParams.set("ep", extraOpts.ep);
  }

  const watchRes = await withTimeout(
    () => handler.fetch(new Request(watchUrl.toString(), { method: "GET", headers: extraOpts.headers, signal: extraOpts.signal })),
    stepTimeoutMs,
    `${provider} watch`
  );
  const watchData = await watchRes.json().catch(() => null);
  if (!watchRes.ok || !watchData) {
    throw new Error(watchData?.error || `${provider} watch HTTP ${watchRes.status}`);
  }

  const streams = normalizeStreamList(watchData.streams, origin, { provider, serverNum, audio: category });
  const playable = streams.filter((s) => s && s.type !== "embed" && typeof s.url === "string" && /^https?:\/\//i.test(s.url));
  if (!playable.length) {
    throw new Error(`${provider} returned 0 playable direct streams`);
  }

  let active = playable.find((s) => s.isActive) ?? playable[0];
  if (serverNum === 1) {
    let verified = null;
    for (const candidate of playable.slice(0, 3)) {
      if (extraOpts.signal?.aborted) {
        throw new Error(`${provider} aborted`);
      }
      if (await verifyServer1Playable(candidate, provider, extraOpts.signal)) {
        verified = candidate;
        break;
      }
    }
    if (!verified) {
      throw new Error(`${provider} returned unplayable manifest or failed probe`);
    }
    active = verified;
  }

  if (active?.url && active.url.includes("/proxy/hls")) {
    prewarmHlsProxyUrl(active.url);
  }

  const normalizedLangs = (watchData.availableLanguages ?? [])
    .map((l) => ({
      code: l.code,
      label: l.label || l.name || MERGED_LANG_LABELS[l.code] || l.code?.toUpperCase(),
      name: l.name || l.label || MERGED_LANG_LABELS[l.code] || l.code?.toUpperCase(),
    }))
    .sort((a, b) => {
      const order = {
        hi: 0, hin: 0, en: 1, eng: 1, ja: 2, jpn: 2, ta: 3, tam: 3, te: 4, tel: 4,
        kn: 5, kan: 5, ml: 6, mal: 6, bn: 7, ben: 7, mr: 8, mar: 8, ko: 9, kor: 9,
        fr: 10, fra: 10, es: 11, spa: 11,
      };
      return (order[a.code] ?? 99) - (order[b.code] ?? 99);
    });

  const normalizedStreamsByLang = {};
  for (const l of normalizedLangs) {
    const v = watchData.streamsByLanguage?.[l.code];
    if (typeof v === "string" && v) {
      normalizedStreamsByLang[l.code] = v.startsWith("/") ? `${origin}${v}` : v;
    }
  }
  for (const [k, v] of Object.entries(watchData.streamsByLanguage ?? {})) {
    if (typeof v === "string" && v && !normalizedStreamsByLang[k]) {
      normalizedStreamsByLang[k] = v.startsWith("/") ? `${origin}${v}` : v;
    }
  }

  return {
    provider,
    server: serverNum,
    audio: category,
    episodeId: targetEpisodeId,
    stream: active,
    streams: playable,
    allStreams: streams,
    subtitles: watchData.subtitles ?? active.subtitles ?? [],
    downloads: watchData.downloads ?? [],
    selectedLanguage: watchData.selectedLanguage ?? watchData.defaultLanguage ?? null,
    defaultLanguage: watchData.defaultLanguage ?? null,
    defaultLanguageInfo: watchData.defaultLanguageInfo ?? null,
    availableLanguages: normalizedLangs,
    streamsByLanguage: normalizedStreamsByLang,
    ...(watchData.tmdb ? { tmdb: watchData.tmdb } : {}),
  };
}

/**
 * Resolves exactly one isolated server based on `server=1|2|3` (defaulting to `server=1`):
 * - server=1 -> Japanese/English waterfall (anipm -> pahenime -> anikoto -> anihq)
 * - server=2 -> AnimeSalt ONLY (Hindi default / multi-language via AniList ID)
 * - server=3 -> Nxsha ONLY (direct tmdbId or imdbId, zero AniList overhead)
 */
export async function resolveAutoStream(request, params = {}) {
  const origin = getPublicBaseUrl(request);
  const url = new URL(request.url, origin);

  const rawAnilistId = String(params.anilistId || url.searchParams.get("anilistId") || url.searchParams.get("id") || "").trim();
  const rawEp = params.episode || url.searchParams.get("episode") || url.searchParams.get("ep") || "1";
  const category = String(params.category || url.searchParams.get("category") || url.searchParams.get("audio") || "sub")
    .trim()
    .toLowerCase();
  const preferred = String(url.searchParams.get("provider") || "").trim().toLowerCase();
  const rawServer = String(params.server ?? url.searchParams.get("server") ?? "").trim();
  const serverNum = rawServer === "2" ? 2 : rawServer === "3" ? 3 : rawServer === "1" || rawServer === "" ? 1 : 0;
  const rawLang = String(url.searchParams.get("lang") || "").trim().toLowerCase();
  const normNxshaLang = (code) => {
    if (!code) return "hi";
    if (/^(?:hi|hin|hindi|hi-in)$/i.test(code)) return "hi";
    if (/^(?:en|eng|english)$/i.test(code)) return "en";
    if (/^(?:ja|jpn|jp|japanese)$/i.test(code)) return "ja";
    if (/^(?:ta|tam|tamil)$/i.test(code)) return "ta";
    if (/^(?:te|tel|telugu)$/i.test(code)) return "te";
    if (/^(?:kn|kan|kannada)$/i.test(code)) return "kn";
    if (/^(?:ml|mal|malayalam)$/i.test(code)) return "ml";
    if (/^(?:bn|ben|bengali|bangla)$/i.test(code)) return "bn";
    if (/^(?:mr|mar|marathi)$/i.test(code)) return "mr";
    if (/^(?:ko|kor|korean)$/i.test(code)) return "ko";
    if (/^(?:fr|fra|fre|french)$/i.test(code)) return "fr";
    if (/^(?:es|spa|spanish)$/i.test(code)) return "es";
    return code;
  };
  const lang = serverNum === 3
    ? normNxshaLang(rawLang)
    : (rawLang || (serverNum === 2 ? "hin" : ""));
  const routeImdb = /^tt\d+$/i.test(rawAnilistId) ? rawAnilistId.toLowerCase() : "";
  const tmdbId = String(url.searchParams.get("tmdbId") || "").trim();
  const imdbId = String(url.searchParams.get("imdbId") || url.searchParams.get("imdb_id") || routeImdb || "").trim();
  const season = String(url.searchParams.get("season") || "").trim();
  const mediaType = String(url.searchParams.get("type") || "").trim().toLowerCase();
  const qEp = String(url.searchParams.get("ep") || "").trim();
  const excludeSet = new Set(
    String(url.searchParams.get("exclude") || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const epNum = Number(rawEp);
  if (!Number.isFinite(epNum) || epNum <= 0) {
    throw Object.assign(new Error("Invalid or missing episode number"), { status: 400 });
  }
  if (category !== "sub" && category !== "dub") {
    throw Object.assign(new Error("category must be 'sub' or 'dub'"), { status: 400 });
  }
  if (![1, 2, 3].includes(serverNum)) {
    throw Object.assign(new Error(`Invalid server '${rawServer}'. Must be 1, 2, or 3`), { status: 400 });
  }

  const forceFresh = ["1", "true", "yes"].includes(String(url.searchParams.get("fresh") || url.searchParams.get("refresh") || "").trim().toLowerCase());

  // Server 3 (Nxsha) feature gate + direct tmdbId/imdbId handling
  if (serverNum === 3) {
    if (!ENABLE_SERVER_3) {
      throw Object.assign(
        new Error("Server 3 (Nxsha) is temporarily disabled"),
        { status: 503, server: 3, provider: "nxsha", disabled: true }
      );
    }
    const validTmdb = /^\d+$/.test(tmdbId) && Number(tmdbId) > 0 ? tmdbId : "";
    const validImdb = /^tt\d+$/i.test(imdbId) ? imdbId.toLowerCase() : "";
    if (!validTmdb && !validImdb) {
      throw Object.assign(new Error("Nxsha (server=3) requires tmdbId or imdbId"), { status: 400 });
    }
    const directTargetId = validTmdb || validImdb;
    const cacheKey = `auto:s3:${origin}:${directTargetId}:${validImdb}:${mediaType}:${season}:${epNum}:${qEp}:${category}:${lang}`;

    const { value, cacheStatus } = await swrGetOrSet(
      cacheKey,
      async () => {
        const resolved = await withTimeout(
          () => trySingleProvider(SERVER3_PROVIDER, directTargetId, epNum, category, origin, null, lang || "hi", SERVER3_TIMEOUT_MS, {
            tmdbId: validTmdb,
            imdbId: validImdb,
            season,
            type: mediaType,
            ep: qEp,
            headers: request.headers,
          }),
          SERVER3_TIMEOUT_MS,
          "Server 3 (nxsha)"
        ).catch((err) => {
          throw Object.assign(new Error(`Server 3 (Nxsha) failed: ${err.message}`), { status: err.status ?? 404 });
        });

        const server3 = {
          label: "Server 3 (Nxsha Multi-Lang)",
          ...resolved,
          fallbackProviders: [],
        };

        return {
          ok: true,
          success: true,
          server: 3,
          source: "nxsha",
          provider: "nxsha",
          audio: category,
          ...(validTmdb ? { tmdbId: Number(validTmdb) } : {}),
          ...(validImdb ? { imdbId: validImdb } : {}),
          episode: server3.tmdb?.episode ?? epNum,
          category,
          ...(server3.tmdb ? { tmdb: server3.tmdb } : {}),
          url: server3.stream.url,
          isM3U8: server3.stream.isM3U8,
          selectedLanguage: server3.selectedLanguage || server3.defaultLanguage || lang || "hi",
          defaultLanguage: server3.defaultLanguage || lang || "hi",
          defaultLanguageInfo: server3.defaultLanguageInfo || null,
          availableLanguages: server3.availableLanguages || [],
          streamsByLanguage: server3.streamsByLanguage || {},
          streams: server3.streams,
          server1: null,
          server2: null,
          server3,
        };
      },
      {
        freshMs: STREAM_FRESH_TTL,
        staleMs: STREAM_SWR_TTL,
        forceFresh,
        shouldCache: (v) => Boolean(v?.success && v?.url),
      }
    );
    return attachStreamCacheStatus(value, cacheStatus);
  }

  const anilistId = Number(rawAnilistId);
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    throw Object.assign(new Error("Invalid or missing anilistId"), { status: 400 });
  }

  const cacheKey = `auto:s${serverNum}:${origin}:${anilistId}:${category}:${epNum}:${preferred}:${lang}:${[...excludeSet].sort().join(",")}`;

  const { value, cacheStatus } = await swrGetOrSet(
    cacheKey,
    async () => {
      const media = await getMedia(anilistId).catch(() => null);
      const animeTitle = media?.title?.english || media?.title?.romaji || null;

      if (serverNum === 1) {
        const cachedWinner = await getWinningProvider(anilistId, category);
        const ordered = [];
        for (const candidate of [preferred, cachedWinner, ...SERVER1_PROVIDERS]) {
          if (!candidate || !SERVER1_PROVIDERS.includes(candidate)) continue;
          if (excludeSet.has(candidate) || ordered.includes(candidate)) continue;
          ordered.push(candidate);
        }

        const tried = [];
        const controllers = ordered.map(() => new AbortController());
        const launchAttempt = (idx) => {
          const provider = ordered[idx];
          return trySingleProvider(provider, anilistId, epNum, category, origin, media, "", STEP_TIMEOUT_MS, {
            headers: request.headers,
            signal: controllers[idx].signal,
          }).then(
            (resolved) => ({ idx, provider, resolved }),
            (err) => {
              tried.push({ provider, error: err?.message || String(err) });
              throw err;
            }
          );
        };

        let winner = null;
        if (ordered.length > 0) {
          const p0 = launchAttempt(0);
          if (ordered.length === 1) {
            winner = await p0.catch(() => null);
          } else {
            let timerId = null;
            const earlyResult = await Promise.race([
              p0.then(
                (res) => ({ status: "fulfilled", res }),
                (err) => ({ status: "rejected", err })
              ),
              new Promise((resolve) => {
                timerId = setTimeout(() => resolve({ status: "timeout" }), HEDGE_DELAY_MS);
              }),
            ]);
            if (timerId) clearTimeout(timerId);

            if (earlyResult.status === "fulfilled") {
              winner = earlyResult.res;
            } else {
              // Start remaining Server 1 providers concurrently (hedged race)
              const racers = ordered.slice(1).map((_, offset) => launchAttempt(offset + 1));
              const pool = earlyResult.status === "timeout" ? [p0, ...racers] : racers;
              winner = await Promise.any(pool).catch(() => null);
            }
          }
        }

        controllers.forEach((ctrl, idx) => {
          if (!winner || idx !== winner.idx) ctrl.abort();
        });

        if (!winner) {
          throw Object.assign(
            new Error(`Server 1 found no playable stream for AniList ${anilistId} Ep ${epNum} (${category})`),
            { status: 404, details: tried }
          );
        }

        if (winner.provider !== cachedWinner) {
          setWinningProvider(anilistId, category, winner.provider).catch(() => {});
        }

        const server1 = {
          ...winner.resolved,
          cachedWinner: Boolean(cachedWinner && winner.provider === cachedWinner && winner.idx === 0),
          fallbackProviders: ordered.filter((_, idx) => idx !== winner.idx),
        };

        return {
          success: true,
          server: 1,
          source: "7anime-server1",
          provider: server1.provider,
          audio: category,
          anilistId,
          episode: epNum,
          category,
          title: animeTitle,
          url: server1.stream.url,
          isM3U8: server1.stream.isM3U8,
          availableLanguages: [],
          streamsByLanguage: {},
          streams: server1.streams,
          server1,
          server2: null,
          server3: null,
          ...(tried.length ? { failedAttempts: tried } : {}),
        };
      }

      // server === 2: AnimeSalt ONLY (Hindi default / multi-lang via AniList ID)
      const resolved = await withTimeout(
        () => trySingleProvider(SERVER2_PROVIDER, anilistId, epNum, category, origin, media, lang || "hin", SERVER2_TIMEOUT_MS, {
          headers: request.headers,
        }),
        SERVER2_TIMEOUT_MS,
        "Server 2 (animesalt)"
      ).catch((err) => {
        throw Object.assign(new Error(`Server 2 (AnimeSalt) failed: ${err.message}`), { status: err.status ?? 404 });
      });

      const server2 = {
        label: "Server 2 (AnimeSalt Multi-Lang)",
        ...resolved,
        fallbackProviders: [],
      };

      return {
        success: true,
        server: 2,
        source: "animesalt",
        provider: "animesalt",
        audio: category,
        anilistId,
        episode: epNum,
        category,
        title: animeTitle,
        url: server2.stream.url,
        isM3U8: server2.stream.isM3U8,
        defaultLanguage: server2.defaultLanguage || lang || "hin",
        defaultLanguageInfo: server2.defaultLanguageInfo || null,
        availableLanguages: server2.availableLanguages || [],
        streamsByLanguage: server2.streamsByLanguage || {},
        streams: server2.streams,
        server1: null,
        server2,
        server3: null,
      };
    },
    {
      freshMs: STREAM_FRESH_TTL,
      staleMs: STREAM_SWR_TTL,
      forceFresh,
      shouldCache: (v) => Boolean(v?.success && v?.url),
    }
  );
  return attachStreamCacheStatus(value, cacheStatus);
}

/**
 * Directly proxies the active playable HLS/media stream for `/stream/auto/:anilistId/:audio/:episode?server=1|2|3`.
 */
export async function handleAutoStreamRequest(request, params = {}) {
  const result = await resolveAutoStream(request, params);
  const targetUrl = result.url;
  if (!targetUrl) {
    throw Object.assign(new Error("No playable stream URL found"), { status: 404 });
  }
  if (/\/stream\/animesalt\//i.test(targetUrl)) {
    return animesaltHandler.fetch(new Request(targetUrl, { method: request.method, headers: request.headers }));
  }
  if (/\/stream\/nxsha\//i.test(targetUrl)) {
    return nxshaHandler.fetch(new Request(targetUrl, { method: request.method, headers: request.headers }));
  }
  if (/\/stream\/(?:pahenime|paheanime)/i.test(targetUrl)) {
    return pahenimeHandler.fetch(new Request(targetUrl, { method: request.method, headers: request.headers }));
  }
  if (/\/proxy\/hls/i.test(targetUrl)) {
    return handleHlsProxy(new Request(targetUrl, { method: request.method, headers: request.headers }));
  }
  const proxied = buildHlsProxyUrl(getPublicBaseUrl(request), targetUrl, result.streams?.[0]?.referer || "");
  return handleHlsProxy(new Request(proxied, { method: request.method, headers: request.headers }));
}

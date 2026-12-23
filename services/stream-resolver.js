import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchWithTimeout, getPublicBaseUrl, withTimeout } from "../core/http.js";
import { getAsync, isFresh, setAsync } from "../core/smartcache.js";
import {
  buildFilteredEpisodesWithCache,
  SERVER1_PROVIDERS,
  SERVER2_PROVIDER,
  SERVER2_PROVIDERS,
} from "../core/episode-strategy.js";
import { buildHlsProxyUrl, handleHlsProxy, prewarmHlsProxyUrl } from "./hls-proxy.js";
import anihqHandler from "../providers/anihq.js";
import anikotoHandler from "../providers/anikoto.js";
import pahenimeHandler from "../providers/pahenime.js";
import anipmHandler from "../providers/anipm.js";
import animesaltHandler, { getEpisodes as getAnimesaltEpisodes } from "../providers/animesalt.js";
import nxshaHandler from "../providers/nxsha.js";

const WINNER_TTL = 4 * 24 * 60 * 60 * 1000; // 345,600s (4 days)
const STEP_TIMEOUT_MS = 22_000;
const SERVER2_TIMEOUT_MS = 25_000;
const winnerMemCache = new Map();
const resolveInflight = new Map();

const HANDLERS = {
  anipm: anipmHandler,
  pahenime: pahenimeHandler,
  anikoto: anikotoHandler,
  anihq: anihqHandler,
  animesalt: animesaltHandler,
  nxsha: nxshaHandler,
};

function attachProxiedUrls(streams, origin, { provider = "", serverNum = 1, audio = "sub" } = {}) {
  return (Array.isArray(streams) ? streams : []).map((s) => {
    if (!s || typeof s.url !== "string" || s.type === "embed") return s;
    const isAlreadyLocal =
      s.url.startsWith(`${origin}/stream/`)
      || s.url.startsWith(`${origin}/proxy/hls`)
      || s.url.startsWith("/stream/")
      || s.url.startsWith("/proxy/hls");
    const isHls = s.type === "hls" || /\.m3u8(?:$|\?)/i.test(s.url) || /\/stream\/|\/proxy\/hls/i.test(s.url);
    const proxiedUrl = isAlreadyLocal
      ? (s.url.startsWith("/") ? `${origin}${s.url}` : s.url)
      : isHls
        ? buildHlsProxyUrl(origin, s.url, s.referer || "")
        : s.url;
    return {
      ...s,
      provider: s.provider || provider,
      server: serverNum,
      audio,
      isM3U8: Boolean(isHls),
      proxiedUrl,
    };
  });
}

async function verifyServer1Playable(stream, provider) {
  if (!stream?.isM3U8) return true;
  const target = stream.proxiedUrl || stream.url || "";
  if (!target) return false;
  try {
    if (/\/stream\/pahenime/i.test(target)) {
      const res = await withTimeout(
        () => pahenimeHandler.fetch(new Request(target, { method: "GET" })),
        4500,
        "pahenime manifest verify"
      );
      if (!res.ok) return false;
      const txt = (await res.text()).replace(/^\uFEFF/, "").trimStart();
      return txt.startsWith("#EXTM3U");
    }
    if (/\/proxy\/hls/i.test(target) || provider === "anipm") {
      const proxyTarget = /\/proxy\/hls/i.test(target) ? target : buildHlsProxyUrl("http://localhost", target, stream.referer || "");
      const res = await withTimeout(
        () => handleHlsProxy(new Request(proxyTarget, { method: "GET" })),
        5000,
        `${provider} manifest verify`
      );
      if (!res.ok) return false;
      const txt = (await res.text()).replace(/^\uFEFF/, "").trimStart();
      return txt.startsWith("#EXTM3U");
    }
    const res = await fetchWithTimeout(stream.url || target, {
      headers: {
        Accept: "application/vnd.apple.mpegurl,*/*",
        ...(stream.referer ? { Referer: stream.referer } : {}),
      },
    }, 3500);
    if (!res.ok) return false;
    const txt = (await res.text()).replace(/^\uFEFF/, "").trimStart();
    return txt.startsWith("#EXTM3U");
  } catch {
    return false;
  }
}

const MERGED_LANG_LABELS = {
  hin: "Hindi", jpn: "Japanese", tam: "Tamil", tel: "Telugu", eng: "English",
  mal: "Malayalam", kan: "Kannada", ben: "Bengali", mar: "Marathi", kor: "Korean",
  fra: "French", spa: "Spanish", zho: "Chinese", deu: "German", por: "Portuguese",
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

  let targetEpisodeId = "";
  let watchPath = "";

  if (provider === "nxsha") {
    watchPath = `/watch/nxsha/${anilistId}/${category}/${epNum}`;
    targetEpisodeId = watchPath.slice(1);
  } else {
    const pData = provider === "animesalt"
      ? await withTimeout(
          () => getAnimesaltEpisodes(anilistId, { media, skipAudioProbe: true }),
          stepTimeoutMs,
          `${provider} episodes`
        )
      : (await withTimeout(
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
  if (lang && (provider === "animesalt" || provider === "nxsha")) watchUrl.searchParams.set("lang", lang);
  if (provider === "nxsha") {
    if (extraOpts.tmdbId) watchUrl.searchParams.set("tmdbId", extraOpts.tmdbId);
    if (extraOpts.season) watchUrl.searchParams.set("season", extraOpts.season);
    if (extraOpts.ep) watchUrl.searchParams.set("ep", extraOpts.ep);
  }

  const watchRes = await withTimeout(
    () => handler.fetch(new Request(watchUrl.toString(), { method: "GET", headers: extraOpts.headers })),
    stepTimeoutMs,
    `${provider} watch`
  );
  const watchData = await watchRes.json().catch(() => null);
  if (!watchRes.ok || !watchData) {
    throw new Error(watchData?.error || `${provider} watch HTTP ${watchRes.status}`);
  }

  const serverNum = SERVER2_PROVIDERS.includes(provider) ? 2 : 1;
  const streams = attachProxiedUrls(watchData.streams, origin, { provider, serverNum, audio: category });
  const playable = streams.filter((s) => s && s.type !== "embed" && typeof s.url === "string" && /^https?:\/\//i.test(s.url));
  if (!playable.length) {
    throw new Error(`${provider} returned 0 playable direct streams`);
  }

  let active = playable.find((s) => s.isActive) ?? playable[0];
  if (serverNum === 1) {
    let verified = null;
    for (const candidate of playable.slice(0, 3)) {
      if (await verifyServer1Playable(candidate, provider)) {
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
  return {
    provider,
    server: serverNum,
    audio: category,
    episodeId: targetEpisodeId,
    stream: active,
    streams,
    subtitles: watchData.subtitles ?? active.subtitles ?? [],
    downloads: watchData.downloads ?? [],
    defaultLanguage: watchData.defaultLanguage ?? null,
    defaultLanguageInfo: watchData.defaultLanguageInfo ?? null,
    availableLanguages: (watchData.availableLanguages ?? []).map((l) => ({
      code: l.code,
      label: l.label || l.name || MERGED_LANG_LABELS[l.code] || l.code?.toUpperCase(),
      name: l.name || l.label || MERGED_LANG_LABELS[l.code] || l.code?.toUpperCase(),
    })),
    streamsByLanguage: watchData.streamsByLanguage ?? null,
    ...(watchData.tmdb ? { tmdb: watchData.tmdb } : {}),
  };
}

/**
 * Resolves Server 1 (strict sequential one-by-one waterfall across anipm -> pahenime -> anikoto -> anihq)
 * and Server 2 (AnimeSalt multi-language) for unified playback & automatic stall failover.
 */
export async function resolveAutoStream(request, params = {}) {
  const origin = getPublicBaseUrl(request);
  const url = new URL(request.url, origin);

  const rawAnilistId = params.anilistId || url.searchParams.get("anilistId") || url.searchParams.get("id") || "";
  const rawEp = params.episode || url.searchParams.get("episode") || url.searchParams.get("ep") || "1";
  const category = String(params.category || url.searchParams.get("category") || url.searchParams.get("audio") || "sub")
    .trim()
    .toLowerCase();
  const preferred = String(url.searchParams.get("provider") || "").trim().toLowerCase();
  const s2Preferred = String(url.searchParams.get("s2Provider") || url.searchParams.get("server2") || "").trim().toLowerCase();
  const lang = String(url.searchParams.get("lang") || "").trim();
  const tmdbId = String(url.searchParams.get("tmdbId") || "").trim();
  const season = String(url.searchParams.get("season") || "").trim();
  const qEp = String(url.searchParams.get("ep") || "").trim();
  const serverMode = String(url.searchParams.get("server") || "").trim();
  const excludeSet = new Set(
    String(url.searchParams.get("exclude") || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const anilistId = Number(rawAnilistId);
  const epNum = Number(rawEp);
  if (!Number.isInteger(anilistId) || anilistId <= 0) {
    throw Object.assign(new Error("Invalid or missing anilistId"), { status: 400 });
  }
  if (!Number.isFinite(epNum) || epNum <= 0) {
    throw Object.assign(new Error("Invalid or missing episode number"), { status: 400 });
  }
  if (category !== "sub" && category !== "dub") {
    throw Object.assign(new Error("category must be 'sub' or 'dub'"), { status: 400 });
  }

  const dedupeKey = `auto:${origin}:${anilistId}:${category}:${epNum}:${preferred}:${s2Preferred}:${lang}:${tmdbId}:${season}:${qEp}:${serverMode}:${[...excludeSet].sort().join(",")}`;

  const media = await getMedia(anilistId).catch(() => null);

  return dedupeInflight(resolveInflight, dedupeKey, async () => {
    const runServer1 = async () => {
      if (serverMode === "2") return { server1: null, tried: [] };
      const cachedWinner = await getWinningProvider(anilistId, category);
      const baseOrder = [...SERVER1_PROVIDERS];
      const ordered = [];
      for (const candidate of [preferred, cachedWinner, ...baseOrder]) {
        if (!candidate || !SERVER1_PROVIDERS.includes(candidate)) continue;
        if (excludeSet.has(candidate) || ordered.includes(candidate)) continue;
        ordered.push(candidate);
      }

      const tried = [];
      for (let i = 0; i < ordered.length; i++) {
        const provider = ordered[i];
        try {
          const resolved = await trySingleProvider(provider, anilistId, epNum, category, origin, media, "", STEP_TIMEOUT_MS, { headers: request.headers });
          if (provider !== cachedWinner) {
            await setWinningProvider(anilistId, category, provider);
          }
          return {
            server1: {
              ...resolved,
              cachedWinner: Boolean(cachedWinner && provider === cachedWinner && i === 0),
              fallbackProviders: ordered.slice(i + 1),
            },
            tried,
          };
        } catch (err) {
          tried.push({ provider, error: err.message });
        }
      }
      return { server1: null, tried };
    };

    const runServer2 = async () => {
      if (serverMode === "1") return { server2: null, server2Providers: null };

      const entries = await Promise.all(
        SERVER2_PROVIDERS.map(async (provName) => {
          try {
            const res = await withTimeout(
              () => trySingleProvider(provName, anilistId, epNum, category, origin, media, lang, SERVER2_TIMEOUT_MS, {
                tmdbId,
                season,
                ep: qEp,
                headers: request.headers,
              }),
              SERVER2_TIMEOUT_MS,
              `Server 2 (${provName})`
            );
            return [provName, {
              label: provName === "nxsha" ? "Server 2 (Nxsha Multi-Lang)" : "Server 2 (AnimeSalt Multi-Lang)",
              ...res,
            }];
          } catch (err) {
            return [provName, {
              provider: provName,
              label: provName === "nxsha" ? "Server 2 (Nxsha Multi-Lang)" : "Server 2 (AnimeSalt Multi-Lang)",
              error: err.message,
            }];
          }
        })
      );

      const server2Providers = Object.fromEntries(entries);
      const salt = server2Providers.animesalt;
      const nxsha = server2Providers.nxsha;

      const hasHindi = (s2) => Boolean(s2?.stream && (s2.defaultLanguage === "hin" || s2.availableLanguages?.some((l) => l.code === "hin")));
      let primary = null;
      if (s2Preferred === "nxsha" && nxsha?.stream) {
        primary = nxsha;
      } else if (salt?.stream && (!nxsha?.stream || hasHindi(salt) || !hasHindi(nxsha))) {
        primary = salt;
      } else if (nxsha?.stream) {
        primary = nxsha;
      } else if (salt?.stream) {
        primary = salt;
      } else {
        primary = salt || nxsha || {
          provider: SERVER2_PROVIDER,
          label: "Server 2 (Multi-Language)",
          error: "All Server 2 providers failed",
        };
      }

      const mergedAvailableLanguages = mergeAvailableLanguages(salt, nxsha);
      const mergedStreamsByLanguage = {
        ...(nxsha?.streamsByLanguage || {}),
        ...(salt?.streamsByLanguage || {}),
        ...(primary?.streamsByLanguage || {}),
      };

      const server2 = primary?.stream
        ? {
            ...primary,
            label: "Server 2 (Multi-Language)",
            availableLanguages: mergedAvailableLanguages,
            streamsByLanguage: mergedStreamsByLanguage,
            fallbackProviders: SERVER2_PROVIDERS.filter((p) => p !== primary.provider && server2Providers[p]?.stream),
          }
        : primary;

      return { server2, server2Providers, mergedAvailableLanguages, mergedStreamsByLanguage };
    };

    // Run Server 1 (strictly sequential internally) concurrently with Server 2 (AnimeSalt + Nxsha)
    const [s1Res, s2Res] = await Promise.all([runServer1(), runServer2()]);
    let { server1, tried } = s1Res;
    const { server2, server2Providers, mergedAvailableLanguages, mergedStreamsByLanguage } = s2Res;

    // Final fallback: if all Server 1 providers failed, promote working Server 2 into server1 slot
    if (!server1 && server2?.stream && serverMode !== "2") {
      server1 = {
        ...server2,
        cachedWinner: false,
        fallbackProviders: [],
        promotedFromServer2: true,
      };
    }

    if (!server1 && (!server2 || server2.error)) {
      throw Object.assign(
        new Error(`No playable stream found for AniList ${anilistId} Ep ${epNum} (${category})`),
        { status: 404, details: tried }
      );
    }

    return {
      success: true,
      anilistId,
      episode: epNum,
      category,
      title: media?.title?.english || media?.title?.romaji || null,
      ...(mergedAvailableLanguages?.length ? {
        defaultLanguage: server2?.defaultLanguage || "hin",
        defaultLanguageInfo: server2?.defaultLanguageInfo || mergedAvailableLanguages[0],
        availableLanguages: mergedAvailableLanguages,
        streamsByLanguage: mergedStreamsByLanguage,
      } : {
        availableLanguages: [],
      }),
      server1,
      server2,
      ...(server2Providers ? { server2Providers } : {}),
      ...(tried.length ? { failedAttempts: tried } : {}),
    };
  });
}

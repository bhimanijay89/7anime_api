import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchWithTimeout, getPublicBaseUrl, withTimeout } from "../core/http.js";
import { getAsync, setAsync, isFresh } from "../core/smartcache.js";
import { wreqFetch } from "../core/wreq.js";
import { findVideoExtractor } from "../extractors/index.js";
import anihqHandler from "../providers/anihq.js";
import anikotoHandler from "../providers/anikoto.js";
import pahenimeHandler from "../providers/pahenime.js";
import anipmHandler from "../providers/anipm.js";
import animesaltHandler, { getEpisodes as getAnimesaltEpisodes } from "../providers/animesalt.js";
import nxshaHandler from "../providers/nxsha.js";

import { ENABLE_SERVER_3 } from "../core/episode-strategy.js";
import { resolveLangDisplayLabel, sanitizeCleanTitle } from "./download-service.js";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export const ACTIVE_PROVIDERS = ENABLE_SERVER_3
  ? ["anipm", "anihq", "anikoto", "pahenime", "animesalt", "nxsha"]
  : ["anipm", "anihq", "anikoto", "pahenime", "animesalt"];

const PROVIDER_ALIASES = {
  paheanime: "pahenime",
};

function normalizeProviderName(name) {
  const lower = String(name || "").trim().toLowerCase();
  return PROVIDER_ALIASES[lower] ?? lower;
}

const PROVIDER_HANDLERS = {
  anihq: anihqHandler,
  anikoto: anikotoHandler,
  pahenime: pahenimeHandler,
  anipm: anipmHandler,
  animesalt: animesaltHandler,
  nxsha: nxshaHandler,
};

const DOWNLOAD_CACHE_TTL = 60_000;
const MASTER_FETCH_TIMEOUT_MS = 8000;
const PROVIDER_FETCH_TIMEOUT_MS = 18_000;
const downloadInflight = new Map();

function buildFilename(animeTitle, epNumber, quality, isM3U8 = true, langCode = "") {
  void quality;
  void isM3U8;
  const titlePart = sanitizeCleanTitle(animeTitle, "Anime");
  const epPart = epNumber !== null && epNumber !== undefined ? String(epNumber) : "1";
  const langLabel = resolveLangDisplayLabel(langCode);
  return langLabel
    ? `${titlePart} - Episode ${epPart} (${langLabel}).mp4`
    : `${titlePart} - Episode ${epPart}.mp4`;
}

function qualityRank(quality) {
  const q = String(quality || "").toLowerCase();
  const match = q.match(/(\d{3,4})p/);
  if (match) return Number(match[1]);
  if (q === "4k" || q === "2160p") return 2160;
  if (q === "hd") return 720;
  if (q === "sd") return 480;
  if (q === "auto" || q === "default") return 1;
  return 0;
}

function inferQualityFromLabel(label, fallback = "auto") {
  const text = String(label || "");
  const match = text.match(/(\d{3,4})p/i);
  if (match) return `${match[1]}p`;
  if (/4k/i.test(text)) return "2160p";
  if (/1080/i.test(text)) return "1080p";
  if (/720/i.test(text)) return "720p";
  if (/480/i.test(text)) return "480p";
  if (/360/i.test(text)) return "360p";
  return fallback;
}

/**
 * Parses episodeId + query parameters into normalized resolution parameters.
 * Supports:
 *  - watch/:provider/:anilistId/:audio/:provider-:ep
 *  - :anilistId/:audio/:provider-:ep
 *  - :anilistId/:ep or :anilistId::audio::ep
 *  - :provider-:ep (with ?anilistId=...)
 *  - numeric/slug episodeId (with ?anilistId=...)
 */
export function parseDownloadParams(url, routeProvider = null) {
  const params = url.searchParams;
  const rawEpisodeId = (params.get("episodeId") || params.get("epId") || "").trim();
  const rawProvider = normalizeProviderName(routeProvider || params.get("provider") || "");
  const rawCategory = (params.get("category") || params.get("audio") || "").trim().toLowerCase();
  const rawServer = (params.get("server") || "").trim();
  const rawLang = (params.get("lang") || "").trim();
  const rawAnilistId = (params.get("anilistId") || params.get("id") || "").trim();
  const rawEp = (params.get("episode") || params.get("ep") || "").trim();

  if (rawCategory && rawCategory !== "sub" && rawCategory !== "dub") {
    throw Object.assign(new Error("category must be 'sub' or 'dub'"), { status: 400 });
  }

  if (rawProvider && !ACTIVE_PROVIDERS.includes(rawProvider)) {
    throw Object.assign(
      new Error(`Unsupported provider '${rawProvider}'. Active providers: ${ACTIVE_PROVIDERS.join(", ")}`),
      { status: 400 }
    );
  }

  let parsedProvider = "";
  let anilistId = /^\d+$/.test(rawAnilistId) ? Number(rawAnilistId) : null;
  let parsedCategory = "";
  let episodeToken = rawEp;

  if (rawEpisodeId) {
    const provGroup = [...ACTIVE_PROVIDERS, ...Object.keys(PROVIDER_ALIASES)].join("|");
    let m = rawEpisodeId.match(/^\/?watch\/([a-z0-9_-]+)\/(\d+)\/(sub|dub)\/([a-z0-9._-]+)\/?$/i);
    if (m) {
      parsedProvider = normalizeProviderName(m[1]);
      anilistId = Number(m[2]);
      parsedCategory = m[3].toLowerCase();
      const rawTail = m[4];
      const prefix = `${m[1].toLowerCase()}-`;
      const canonicalPrefix = `${parsedProvider}-`;
      episodeToken = rawTail.toLowerCase().startsWith(prefix)
        ? rawTail.slice(prefix.length)
        : rawTail.toLowerCase().startsWith(canonicalPrefix)
          ? rawTail.slice(canonicalPrefix.length)
          : rawTail;
    } else if ((m = rawEpisodeId.match(new RegExp(`^\\/?(\\d+)\\/(sub|dub)\\/(?:(${provGroup})-)?([a-z0-9._-]+)\\/?$`, "i")))) {
      anilistId = Number(m[1]);
      parsedCategory = m[2].toLowerCase();
      if (m[3]) parsedProvider = normalizeProviderName(m[3]);
      episodeToken = m[4];
    } else if ((m = rawEpisodeId.match(/^(\d+):(?:(sub|dub):)?([a-z0-9._-]+)$/i))) {
      anilistId = Number(m[1]);
      if (m[2]) parsedCategory = m[2].toLowerCase();
      episodeToken = m[3];
    } else if ((m = rawEpisodeId.match(new RegExp(`^(${provGroup})-([a-z0-9._-]+)$`, "i")))) {
      parsedProvider = normalizeProviderName(m[1]);
      episodeToken = m[2];
    } else if (/^[a-z0-9._-]+$/i.test(rawEpisodeId)) {
      episodeToken = rawEpisodeId;
    } else {
      throw Object.assign(new Error(`Invalid episodeId format: '${rawEpisodeId}'`), { status: 400 });
    }
  }

  if (routeProvider && parsedProvider && normalizeProviderName(routeProvider) !== parsedProvider) {
    throw Object.assign(
      new Error(`episodeId belongs to provider '${parsedProvider}', not '${routeProvider}'`),
      { status: 400 }
    );
  }

  const provider = rawProvider || parsedProvider || "";
  if (provider && !ACTIVE_PROVIDERS.includes(provider)) {
    throw Object.assign(
      new Error(`Unsupported provider '${provider}'. Active providers: ${ACTIVE_PROVIDERS.join(", ")}`),
      { status: 400 }
    );
  }

  if (!anilistId || !Number.isInteger(anilistId) || anilistId <= 0 || !episodeToken) {
    throw Object.assign(
      new Error(
        "Missing or invalid episodeId. Pass e.g. ?episodeId=watch/animesalt/16498/sub/animesalt-attack-on-titan-1x1 or ?anilistId=16498&episodeId=1"
      ),
      { status: 400 }
    );
  }

  const category = rawCategory || parsedCategory || "sub";

  return {
    anilistId,
    provider,
    category,
    episodeToken,
    server: rawServer,
    lang: rawLang,
    episodeId: rawEpisodeId || (provider ? `watch/${provider}/${anilistId}/${category}/${provider}-${episodeToken}` : `${anilistId}:${category}:${episodeToken}`),
  };
}

function buildProviderWatchRequest(origin, provider, anilistId, category, episodeToken, lang = "") {
  const path = `/watch/${provider}/${anilistId}/${category}/${provider}-${episodeToken}`;
  const reqUrl = new URL(path, origin);
  if (lang && (provider === "animesalt" || provider === "nxsha")) reqUrl.searchParams.set("lang", lang);
  return new Request(reqUrl.toString(), { method: "GET" });
}

async function resolveAnimesaltToken(anilistId, episodeToken) {
  if (!/^\d+(?:\.\d+)?$/.test(episodeToken)) return episodeToken;
  const epNum = Number(episodeToken);
  const data = await withTimeout(
    () => getAnimesaltEpisodes(anilistId, { skipAudioProbe: true }),
    PROVIDER_FETCH_TIMEOUT_MS,
    "AnimeSalt episodes lookup"
  );
  const list = [...(data?.episodes?.sub ?? []), ...(data?.episodes?.dub ?? [])];
  const found = list.find((ep) => Number(ep.number) === epNum);
  if (!found?.id) return null;
  const m = found.id.match(/animesalt-([a-z0-9-]+)$/i);
  return m ? m[1] : null;
}

async function fetchManifestText(targetUrl, origin, headers = {}, provider = "") {
  const parsed = new URL(targetUrl, origin);

  if (parsed.origin === origin && /^\/stream\/pahenime\/?$/i.test(parsed.pathname)) {
    const internalReq = new Request(parsed.toString(), { method: "GET" });
    const res = await withTimeout(() => pahenimeHandler.fetch(internalReq), MASTER_FETCH_TIMEOUT_MS, "Pahenime manifest");
    if (!res.ok) return null;
    return res.text();
  }

  if (parsed.origin === origin && /^\/stream\/animesalt\//i.test(parsed.pathname)) {
    const internalReq = new Request(parsed.toString(), { method: "GET" });
    const res = await withTimeout(() => animesaltHandler.fetch(internalReq), MASTER_FETCH_TIMEOUT_MS, "AnimeSalt manifest");
    if (!res.ok) return null;
    return res.text();
  }

  const reqHeaders = {
    "User-Agent": DEFAULT_UA,
    Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*",
    ...headers,
  };

  if (provider === "anipm" || parsed.hostname.includes("settlar.io")) {
    const res = await withTimeout(
      () => wreqFetch(parsed.href, {
        session: "anipm",
        browser: "chrome_149",
        os: "windows",
        headers: {
          ...reqHeaders,
          Origin: headers.Referer ? new URL(headers.Referer).origin : parsed.origin,
        },
      }),
      MASTER_FETCH_TIMEOUT_MS,
      "Settlar manifest"
    );
    if (!res?.ok) return null;
    return res.text();
  }

  const res = await fetchWithTimeout(parsed.href, { headers: reqHeaders }, MASTER_FETCH_TIMEOUT_MS).catch(() => null);
  if (!res?.ok) return null;
  return res.text();
}

function parseHlsMasterVariants(manifestText, masterUrl) {
  if (!manifestText || !manifestText.includes("#EXT-X-STREAM-INF")) return [];
  const lines = manifestText.split(/\r?\n/);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const height = resMatch ? Number(resMatch[2]) : null;
    const bandwidth = bwMatch ? Number(bwMatch[1]) : null;
    const quality = height ? `${height}p` : "auto";

    let nextLine = "";
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (candidate.startsWith("#")) continue;
      nextLine = candidate;
      break;
    }
    if (!nextLine) continue;

    try {
      const variantUrl = new URL(nextLine, masterUrl).href;
      variants.push({ quality, height, bandwidth, url: variantUrl });
    } catch {}
  }

  return variants;
}

async function resolveProviderDownloads(provider, anilistId, category, episodeToken, origin, serverFilter = "", animeTitle = "Anime", lang = "") {
  const handler = PROVIDER_HANDLERS[provider];
  if (!handler) throw Object.assign(new Error(`Unknown provider: ${provider}`), { status: 400 });

  let token = episodeToken;
  if (provider === "animesalt") {
    token = await resolveAnimesaltToken(anilistId, episodeToken);
    if (!token) {
      throw Object.assign(new Error(`AnimeSalt ${category} episode ${episodeToken} not found`), { status: 404 });
    }
  } else if (episodeToken.includes("x")) {
    // Allow fallback from AnimeSalt-style slug (e.g. foo-1x5) to numeric episode number
    const xMatch = episodeToken.match(/(\d+)x(\d+(?:\.\d+)?)$/i);
    if (xMatch) token = xMatch[2];
  }

  const req = buildProviderWatchRequest(origin, provider, anilistId, category, token, lang);
  const res = await withTimeout(
    () => handler.fetch(req),
    PROVIDER_FETCH_TIMEOUT_MS,
    `Provider ${provider} watch`
  );
  const watchData = await res.json().catch(() => null);
  if (!res.ok || !watchData) {
    throw Object.assign(
      new Error(watchData?.error || `${provider} returned HTTP ${res.status}`),
      { status: res.status >= 400 ? res.status : 502 }
    );
  }

  const resolvedTitle = watchData.anime || animeTitle || "Anime";
  const epNum = Number.isFinite(Number(watchData.episode ?? watchData.ep))
    ? Number(watchData.episode ?? watchData.ep)
    : (/^\d+(?:\.\d+)?$/.test(token) ? Number(token) : 1);

  const serverFilterLower = serverFilter.toLowerCase();
  const matchesServer = (name) => !serverFilterLower || String(name || "").toLowerCase().includes(serverFilterLower);

  const rawDownloads = [];
  const seenUrls = new Set();

  // 1. Direct download items reported by provider (e.g., AniKoto downloads)
  if (Array.isArray(watchData.downloads)) {
    for (const dl of watchData.downloads) {
      if (!dl?.url || !/^https?:\/\//i.test(dl.url)) continue;
      if (serverFilterLower && !matchesServer(dl.label)) continue;
      const isM3U8 = dl.url.toLowerCase().includes(".m3u8");
      const quality = inferQualityFromLabel(dl.label, "direct");
      if (seenUrls.has(dl.url)) continue;
      seenUrls.add(dl.url);
      rawDownloads.push({
        quality,
        url: dl.url,
        isM3U8,
        server: dl.label || provider,
        category,
        headers: {
          "User-Agent": DEFAULT_UA,
          ...(watchData.headers?.Referer ? { Referer: watchData.headers.Referer } : {}),
        },
        filename: buildFilename(resolvedTitle, epNum, quality, isM3U8),
      });
    }
  }

  // 2. Direct playable streams (mp4 / hls)
  let streams = Array.isArray(watchData.streams) ? watchData.streams : [];
  if (serverFilterLower) {
    streams = streams.filter((s) => matchesServer(s?.server));
  }

  let directStreams = streams.filter(
    (s) => s && s.type !== "embed" && typeof s.url === "string" && /^https?:\/\//i.test(s.url)
  );
  const resolvedLangCode = (provider === "animesalt" || provider === "nxsha")
    ? String(lang || watchData.defaultLanguage || "hin").trim().toLowerCase()
    : "";
  if ((provider === "animesalt" || provider === "nxsha") && directStreams.length > 1) {
    const byCode = directStreams.filter(
      (s) => String(s.languageCode || "").toLowerCase() === resolvedLangCode
    );
    const matched = byCode.length ? byCode : directStreams.filter((s) => s.isActive);
    if (matched.length) directStreams = matched;
  }

  // 3. If provider only returned embed URLs, attempt supported extractor resolution in parallel
  if (directStreams.length === 0) {
    const embeds = streams.filter((s) => s?.type === "embed" && typeof s.url === "string");
    const extractedSettled = await Promise.allSettled(
      embeds.slice(0, 3).map(async (emb) => {
        const extractor = findVideoExtractor(emb.url);
        if (!extractor) return [];
        const items = await withTimeout(
          () => extractor.extract(emb.url, { userAgent: DEFAULT_UA, referer: emb.referer }),
          MASTER_FETCH_TIMEOUT_MS,
          `Extractor ${extractor.name}`
        );
        return (Array.isArray(items) ? items : []).map((item) => {
          const obj = typeof item === "string" ? { url: item, type: "hls" } : item;
          return {
            ...obj,
            server: obj.server || emb.server || extractor.name,
            referer: obj.referer || emb.referer,
          };
        });
      })
    );
    for (const r of extractedSettled) {
      if (r.status === "fulfilled") directStreams.push(...r.value.filter((x) => x?.url));
    }
  }

  // Expand HLS master playlists into quality variants (1080p, 720p, 480p, 360p) in parallel
  const expandedSettled = await Promise.allSettled(
    directStreams.slice(0, 6).map(async (s) => {
      const headers = {
        "User-Agent": DEFAULT_UA,
        ...(s.referer ? { Referer: s.referer } : {}),
      };
      const isMp4 = s.type === "mp4" || /\.mp4(?:$|\?)/i.test(s.url);
      const itemLangCode = s.languageCode || resolvedLangCode || "";
      if (isMp4) {
        const quality = inferQualityFromLabel(s.quality || s.label, "auto");
        return [{
          quality,
          url: s.url,
          isM3U8: false,
          server: s.server || provider,
          category,
          ...(s.language ? { language: s.language } : {}),
          ...(itemLangCode ? { languageCode: itemLangCode } : {}),
          headers,
          filename: buildFilename(resolvedTitle, epNum, quality, false, itemLangCode),
        }];
      }

      const manifestText = await fetchManifestText(s.url, origin, headers, provider).catch(() => null);
      const variants = parseHlsMasterVariants(manifestText, s.url);
      if (variants.length > 0) {
        return variants.map((v) => ({
          quality: v.quality,
          url: v.url,
          isM3U8: true,
          server: s.server || provider,
          category,
          ...(s.language ? { language: s.language } : {}),
          ...(itemLangCode ? { languageCode: itemLangCode } : {}),
          ...(v.bandwidth ? { bandwidth: v.bandwidth } : {}),
          headers,
          filename: buildFilename(resolvedTitle, epNum, v.quality, true, itemLangCode),
        }));
      }

      const fallbackQuality = inferQualityFromLabel(s.quality || s.label, "auto");
      return [{
        quality: fallbackQuality,
        url: s.url,
        isM3U8: true,
        server: s.server || provider,
        category,
        ...(s.language ? { language: s.language } : {}),
        ...(itemLangCode ? { languageCode: itemLangCode } : {}),
        ...(s.wrappedFormat ? { wrappedFormat: s.wrappedFormat, wrapperOffsets: s.wrapperOffsets } : {}),
        headers,
        filename: buildFilename(resolvedTitle, epNum, fallbackQuality, true, itemLangCode),
      }];
    })
  );

  for (const r of expandedSettled) {
    if (r.status !== "fulfilled") continue;
    for (const item of r.value) {
      if (!item?.url || seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      rawDownloads.push(item);
    }
  }

  rawDownloads.sort((a, b) => {
    if (a.isM3U8 !== b.isM3U8) return a.isM3U8 ? 1 : -1;
    return qualityRank(b.quality) - qualityRank(a.quality);
  });

  if (rawDownloads.length === 0) {
    throw Object.assign(
      new Error(`No downloadable streams found for ${provider} AniList ${anilistId} ep ${epNum} (${category})`),
      { status: 404 }
    );
  }

  return {
    anilistId,
    episode: epNum,
    episodeId: `watch/${provider}/${anilistId}/${category}/${provider}-${token}`,
    provider,
    category,
    ...(resolvedLangCode ? { defaultLanguage: watchData.defaultLanguage || resolvedLangCode, language: resolvedLangCode } : {}),
    title: resolvedTitle,
    downloads: rawDownloads,
    subtitles: Array.isArray(watchData.subtitles) ? watchData.subtitles : [],
  };
}

/**
 * Resolves downloadable episode video links and qualities for either:
 * - GET /api/:provider/download
 * - GET /api/download (unified fallback)
 */
export async function resolveEpisodeDownloads(request, routeProvider = null) {
  const origin = getPublicBaseUrl(request);
  const url = new URL(request.url, origin);
  const parsed = parseDownloadParams(url, routeProvider);
  const { anilistId, provider, category, episodeToken, server, lang } = parsed;
  if (!ENABLE_SERVER_3 && (provider === "nxsha" || server === "3" || normalizeProviderName(routeProvider) === "nxsha")) {
    throw Object.assign(
      new Error("Server 3 (Nxsha) is temporarily disabled"),
      { status: 503, server: 3, provider: "nxsha", disabled: true }
    );
  }

  const cacheKey = `dl:v1:${origin}:${provider || "unified"}:${anilistId}:${category}:${episodeToken}:${server.toLowerCase() || "all"}:${lang.toLowerCase() || "default"}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) return cached.data;

  return dedupeInflight(downloadInflight, cacheKey, async () => {
    const explicitTitle = (url.searchParams.get("title") || "").trim();
    const media = explicitTitle ? null : await getMedia(anilistId).catch(() => null);
    const animeTitle = explicitTitle || media?.title?.english || media?.title?.romaji || "Anime";

    let result = null;
    let lastError = null;

    if (routeProvider) {
      // Provider-scoped endpoint: only resolve from the requested provider
      result = await resolveProviderDownloads(
        normalizeProviderName(routeProvider),
        anilistId,
        category,
        episodeToken,
        origin,
        server,
        animeTitle,
        lang
      );
    } else {
      // Unified /api/download endpoint: try preferred provider first, then parallel fallback across active providers
      if (provider) {
        try {
          result = await resolveProviderDownloads(
            provider,
            anilistId,
            category,
            episodeToken,
            origin,
            server,
            animeTitle,
            lang
          );
        } catch (err) {
          lastError = err;
        }
      }

      if (!result) {
        const remaining = ACTIVE_PROVIDERS.filter((p) => p !== provider);
        const settled = await Promise.allSettled(
          remaining.map((p) =>
            resolveProviderDownloads(p, anilistId, category, episodeToken, origin, server, animeTitle, lang)
          )
        );
        for (const entry of settled) {
          if (entry.status === "fulfilled" && entry.value?.downloads?.length) {
            result = entry.value;
            break;
          } else if (entry.status === "rejected" && !lastError) {
            lastError = entry.reason;
          }
        }
      }
    }

    if (!result) {
      throw lastError ?? Object.assign(new Error("No downloadable sources found across active providers"), { status: 404 });
    }

    const payload = {
      success: true,
      data: result,
    };

    await setAsync(cacheKey, payload, DOWNLOAD_CACHE_TTL);
    return payload;
  });
}

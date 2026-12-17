import { getMedia }                from "./core/anilist.js";
import { mapAnimeIds }             from "./core/mapper.js";
import { dedupeInflight, getPublicBaseUrl, initHttpKeepAlive } from "./core/http.js";
import anihqHandler                from "./providers/anihq.js";
import anikotoHandler              from "./providers/anikoto.js";
import pahenimeHandler             from "./providers/pahenime.js";
import anipmHandler                from "./providers/anipm.js";
import animesaltHandler            from "./providers/animesalt.js";
import nxshaHandler                from "./providers/nxsha.js";
import { getEpisodesResponse, getFilteredEpisodesResponse } from "./core/episode-cache.js";
import { ENABLE_SERVER_3, resolveProviders } from "./core/episode-strategy.js";
import { resolveEpisodeDownloads }  from "./services/download-resolver.js";
import { handleHlsProxy }           from "./services/hls-proxy.js";
import { handleAutoStreamRequest, resolveAutoStream, getStreamCacheStatus } from "./services/stream-resolver.js";
import {
  getAsync,
  setAsync,
  isFresh,
  mapTTL,
  WATCH_TTL,
  EPISODES_FRESH_TTL,
  EPISODES_SWR_TTL,
  swrGetOrSet,
  _CACHE_ENABLED,
} from "./core/smartcache.js";

initHttpKeepAlive();

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "X-Cache, X-Response-Time-Ms, ETag",
      "Cache-Control": status >= 400 ? "no-store, no-cache, must-revalidate" : "public, max-age=300",
      ...extraHeaders,
    },
  });
}

const watchInflight = new Map();
const mapInflight = new Map();
const SIGNED_STREAM_WATCH_TTL = 60_000;

const SERVER_3_DISABLED_RESPONSE = {
  ok: false,
  server: 3,
  provider: "nxsha",
  disabled: true,
  error: "Server 3 (Nxsha) is temporarily disabled",
};

async function cachedWatch(cacheKey, handlerFn, ttl = WATCH_TTL) {
  const entry = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(entry.data);

  if (watchInflight.has(cacheKey)) {
    const shared = await watchInflight.get(cacheKey);
    return new Response(shared.body, {
      status: shared.status,
      headers: shared.headers,
    });
  }

  const promise = (async () => {
    const response = await handlerFn();
    const body = await response.text();
    const headers = new Headers(response.headers);
    if (response.status === 200) {
      try {
        const data = JSON.parse(body);
        await setAsync(cacheKey, data, ttl);
      } catch {}
    }
    return { status: response.status, headers, body };
  })();

  watchInflight.set(cacheKey, promise);
  try {
    const res = await promise;
    return new Response(res.body, { status: res.status, headers: res.headers });
  } finally {
    watchInflight.delete(cacheKey);
  }
}

export default {
  async fetch(request, env) {
    await initHttpKeepAlive();
    const url  = new URL(request.url);
    const path = url.pathname;

    // Guard against malformed/double-encoded URLs sent directly as request path (e.g. /https%253A...)
    if (/^\/+https?(?::|%3A|%253A)/i.test(path)) {
      return json({
        success: false,
        error: "Malformed stream path. Pass upstream URL via /proxy/hls?url=...",
      }, 400);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin":  "*",
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "*",
        },
      });
    }

    let m = path.match(/^\/map\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      const cacheKey  = `map:${anilistId}`;
      const entry     = await getAsync(cacheKey);
      if (entry && isFresh(entry)) return json(entry.data);

      try {
        const data = await dedupeInflight(mapInflight, cacheKey, async () => {
          const [mapRes, mediaRes] = await Promise.allSettled([
            mapAnimeIds(anilistId),
            getMedia(anilistId),
          ]);
          if (mapRes.status !== "fulfilled") throw mapRes.reason;
          const resolved = mapRes.value;
          const media = mediaRes.status === "fulfilled" ? mediaRes.value : null;
          await setAsync(cacheKey, resolved, mapTTL(media?.status ?? "RELEASING"));
          return resolved;
        });
        return json(data);
      } catch (e) {
        if (entry) return json(entry.data);
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/((?:[\w-]+\/)+)(\d+)\/?$/i);
    if (m) {
      const rawNames  = m[1].replace(/\/$/, "").split("/");
      if (!ENABLE_SERVER_3 && rawNames.length === 1 && rawNames[0].toLowerCase() === "nxsha") {
        return json(SERVER_3_DISABLED_RESPONSE, 503);
      }
      const anilistId = m[2];
      const includeMap = url.searchParams.get("map") !== "false";
      const { resolved, unknown } = resolveProviders(rawNames);

      if (resolved.size === 0) {
        return json({ error: "No valid providers specified", unknown }, 400);
      }

      try {
        const tmdbId = (url.searchParams.get("tmdbId") || "").trim();
        const season = (url.searchParams.get("season") || "").trim();
        const ep = (url.searchParams.get("ep") || "").trim();
        const type = (url.searchParams.get("type") || "").trim();
        const forceFresh = ["1", "true", "yes"].includes(String(url.searchParams.get("fresh") || url.searchParams.get("refresh") || "").trim().toLowerCase());
        const epCacheKey = `ep-filtered:${[...resolved].sort().join(",")}:${anilistId}:${includeMap}:${tmdbId}:${season}:${ep}:${type}`;
        const { value: data, cacheStatus } = await swrGetOrSet(
          epCacheKey,
          () => getFilteredEpisodesResponse(anilistId, resolved, includeMap, { tmdbId, season, ep, type }),
          {
            freshMs: EPISODES_FRESH_TTL,
            staleMs: EPISODES_SWR_TTL,
            forceFresh,
            shouldCache: (v) => Boolean(v && typeof v === "object"),
          }
        );
        const payload = unknown.length ? { ...data, _unknownProviders: unknown } : data;
        return json(payload, 200, {
          "X-Cache": cacheStatus,
          "Cache-Control": "public, max-age=1200, stale-while-revalidate=3600",
        });
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      try {
        const forceFresh = ["1", "true", "yes"].includes(String(url.searchParams.get("fresh") || url.searchParams.get("refresh") || "").trim().toLowerCase());
        const { value: data, cacheStatus } = await swrGetOrSet(
          `ep-all:${anilistId}`,
          () => getEpisodesResponse(anilistId, env),
          {
            freshMs: EPISODES_FRESH_TTL,
            staleMs: EPISODES_SWR_TTL,
            forceFresh,
            shouldCache: (v) => Boolean(v && typeof v === "object"),
          }
        );
        return json(data, 200, {
          "X-Cache": cacheStatus,
          "Cache-Control": "public, max-age=1200, stale-while-revalidate=3600",
        });
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    if (/^\/proxy\/hls\/?$/i.test(path)) {
      return handleHlsProxy(request);
    }

    m = path.match(/^\/watch\/auto\/([a-z0-9_-]+)\/(sub|dub)\/(\d+(?:\.\d+)?)\/?$/i);
    if (m) {
      try {
        const result = await resolveAutoStream(request, { anilistId: m[1], category: m[2], episode: m[3] });
        return json(result, 200, {
          "X-Cache": getStreamCacheStatus(result),
          "Cache-Control": "public, max-age=300, stale-while-revalidate=1800",
        });
      } catch (e) {
        if (e.disabled) return json(SERVER_3_DISABLED_RESPONSE, e.status ?? 503);
        return json({ ok: false, success: false, error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status ?? 500);
      }
    }

    m = path.match(/^\/stream\/auto\/([a-z0-9_-]+)\/(sub|dub)\/(\d+(?:\.\d+)?)\/?$/i);
    if (m) {
      try {
        return await handleAutoStreamRequest(request, { anilistId: m[1], category: m[2], episode: m[3] });
      } catch (e) {
        if (e.disabled) return json(SERVER_3_DISABLED_RESPONSE, e.status ?? 503);
        return json({ ok: false, success: false, error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status ?? 500);
      }
    }

    if (/^\/api\/stream\/resolve\/?$/i.test(path)) {
      try {
        const result = await resolveAutoStream(request);
        return json(result, 200, {
          "X-Cache": getStreamCacheStatus(result),
          "Cache-Control": "public, max-age=300, stale-while-revalidate=1800",
        });
      } catch (e) {
        if (e.disabled) return json(SERVER_3_DISABLED_RESPONSE, e.status ?? 503);
        return json({ ok: false, success: false, error: e.message, ...(e.details ? { details: e.details } : {}) }, e.status ?? 500);
      }
    }

    if (/^\/api\/animesalt\/languages(?:\/.*)?$/i.test(path)) {
      return animesaltHandler.fetch(request);
    }

    m = path.match(/^\/api\/([a-z0-9_-]+)\/download\/?$/i);
    if (m) {
      if (!ENABLE_SERVER_3 && m[1].toLowerCase() === "nxsha") {
        return json(SERVER_3_DISABLED_RESPONSE, 503);
      }
      try {
        const result = await resolveEpisodeDownloads(request, m[1]);
        return json(result, 200);
      } catch (e) {
        if (e.disabled) return json(SERVER_3_DISABLED_RESPONSE, e.status ?? 503);
        return json({ success: false, error: e.message }, e.status ?? 500);
      }
    }

    if (/^\/api\/download\/?$/i.test(path)) {
      try {
        const result = await resolveEpisodeDownloads(request, null);
        return json(result, 200);
      } catch (e) {
        if (e.disabled) return json(SERVER_3_DISABLED_RESPONSE, e.status ?? 503);
        return json({ success: false, error: e.message }, e.status ?? 500);
      }
    }

    m = path.match(/^\/watch\/anihq\/(\d+)\/(sub|dub)\/anihq-(\d+(?:\.\d+)?)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anihq:${id}:${audio}:${ep}`,
        () => anihqHandler.fetch(request)
      );
    }

    m = path.match(/^\/watch\/anikoto\/(\d+)\/(sub|dub)\/anikoto-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anikoto:${id}:${audio}:${ep}`,
        () => anikotoHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/(?:pahenime|paheanime)\/(\d+)\/(sub|dub)\/(?:pahenime|paheanime)-(\d+(?:\.\d+)?)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      const origin = getPublicBaseUrl(request);
      return cachedWatch(
        `watch:pahenime:${origin}:${id}:${audio}:${ep}`,
        () => pahenimeHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (path === "/stream/pahenime" || path === "/stream/paheanime") {
      return pahenimeHandler.fetch(request);
    }

    m = path.match(/^\/watch\/anipm\/(\d+)\/(sub|dub)\/anipm-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:anipm:${id}:${audio}:${ep}`,
        () => anipmHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    m = path.match(/^\/watch\/animesalt\/(\d+)\/(sub|dub)\/(?:animesalt-)?([a-z0-9-]+)\/?$/i);
    if (m) {
      const [, id, audio, ep] = m;
      const origin = getPublicBaseUrl(request);
      const lang = (url.searchParams.get("lang") ?? "").trim().toLowerCase() || "default";
      return cachedWatch(
        `watch:animesalt:${origin}:${id}:${audio}:${ep}:${lang}`,
        () => animesaltHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (/^\/stream\/animesalt\//i.test(path)) {
      return animesaltHandler.fetch(request);
    }

    m = path.match(/^\/watch\/nxsha\/([^/]+)\/(sub|dub)\/([^/]+)\/?$/i);
    if (m) {
      if (!ENABLE_SERVER_3) {
        return json(SERVER_3_DISABLED_RESPONSE, 503);
      }
      const [, id, audio, ep] = m;
      const origin = getPublicBaseUrl(request);
      const lang = (url.searchParams.get("lang") ?? "").trim().toLowerCase() || "default";
      const tmdbId = (url.searchParams.get("tmdbId") ?? "").trim();
      const imdbId = (url.searchParams.get("imdbId") ?? url.searchParams.get("imdb_id") ?? "").trim();
      const season = (url.searchParams.get("season") ?? "").trim();
      const qEp = (url.searchParams.get("ep") ?? "").trim();
      const mediaType = (url.searchParams.get("type") ?? "").trim();
      return cachedWatch(
        `watch:nxsha:${origin}:${id}:${audio}:${ep}:${lang}:${tmdbId}:${imdbId}:${season}:${qEp}:${mediaType}`,
        () => nxshaHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (/^\/stream\/nxsha\//i.test(path)) {
      if (!ENABLE_SERVER_3) {
        return json(SERVER_3_DISABLED_RESPONSE, 503);
      }
      return nxshaHandler.fetch(request);
    }

    if (path.startsWith("/watch/") || path.startsWith("/stream/")) return json({ error: "Not found" }, 404);

    const apiInfoPayload = {
      name: `7Anime API ${env?.API_VERSION ?? "unknown"}`,
      cache: _CACHE_ENABLED,
      server3Enabled: ENABLE_SERVER_3,
      providers: ENABLE_SERVER_3
        ? ["anihq", "anikoto", "pahenime", "anipm", "animesalt", "nxsha"]
        : ["anihq", "anikoto", "pahenime", "anipm", "animesalt"],
      server1Providers: ["anipm", "pahenime", "anikoto", "anihq"],
      server2Providers: ["animesalt"],
      server3Providers: ENABLE_SERVER_3 ? ["nxsha"] : [],
      routes: [
        "/api-info",
        "/map/:anilistId",
        "/episodes/:anilistId",
        "/episodes/:provider[/:provider...]/:anilistId?map=true|false&tmdbId=...&season=...",
        "/watch/auto/:anilistId/sub|dub/:episode?server=1|2|3&lang=hin&tmdbId=...&season=...",
        "/stream/auto/:anilistId/sub|dub/:episode?server=1|2|3&lang=hin",
        "/api/stream/resolve?anilistId=...&episode=...&category=sub|dub&server=1|2|3&tmdbId=...&season=...",
        "/proxy/hls?url=...&ref=...",
        "/api/animesalt/languages/:episodeId",
        "/api/:provider/download?episodeId=...&server=...&category=sub|dub",
        "/api/download?episodeId=...&provider=...&category=sub|dub",
        "/watch/anihq/:id/sub|dub/anihq-:ep",
        "/watch/anikoto/:id/sub|dub/anikoto-:ep",
        "/watch/pahenime/:id/sub|dub/pahenime-:ep",
        "/stream/pahenime",
        "/watch/anipm/:id/sub|dub/anipm-:ep",
        "/watch/animesalt/:id/sub|dub/animesalt-:ep",
        "/stream/animesalt/:episodeSlug/sub|dub?lang=hin|jpn|eng|tam|tel",
        "/watch/nxsha/:id/sub|dub/:ep?tmdbId=...&season=...&lang=hin|jpn|eng|tam|tel",
      ],
    };

    if (path === "/api-info" || path === "/api-info/") {
      return json(apiInfoPayload);
    }

    return json(apiInfoPayload);
  },
};

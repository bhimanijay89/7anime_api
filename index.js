import { getMedia }                from "./core/anilist.js";
import { mapAnimeIds }             from "./core/mapper.js";
import { dedupeInflight, initHttpKeepAlive } from "./core/http.js";
import anihqHandler                from "./providers/anihq.js";
import reanimeHandler              from "./providers/reanime.js";
import anikotoHandler              from "./providers/anikoto.js";
import pahenimeHandler             from "./providers/pahenime.js";
import anipmHandler                from "./providers/anipm.js";
import animesaltHandler            from "./providers/animesalt.js";
import { getEpisodesResponse, getFilteredEpisodesResponse } from "./core/episode-cache.js";
import { resolveProviders }         from "./core/episode-strategy.js";
import { resolveEpisodeDownloads }  from "./services/download-resolver.js";
import { getAsync, setAsync, isFresh, mapTTL, WATCH_TTL, _CACHE_ENABLED } from "./core/smartcache.js";

initHttpKeepAlive();

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
    },
  });
}

function rewriteRequest(request, newPath) {
  const u = new URL(request.url);
  u.pathname = newPath;
  return new Request(u.toString(), { method: request.method, headers: request.headers });
}

const watchInflight = new Map();
const mapInflight = new Map();
const SIGNED_STREAM_WATCH_TTL = 60_000;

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

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin":  "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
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
      const anilistId = m[2];
      const includeMap = url.searchParams.get("map") !== "false";
      const { resolved, unknown } = resolveProviders(rawNames);

      if (resolved.size === 0) {
        return json({ error: "No valid providers specified", unknown }, 400);
      }

      try {
        const data = await getFilteredEpisodesResponse(anilistId, resolved, includeMap);
        if (unknown.length) data._unknownProviders = unknown;
        return json(data);
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/episodes\/(\d+)\/?$/);
    if (m) {
      const anilistId = m[1];
      try {
        return json(await getEpisodesResponse(anilistId, env));
      } catch (e) {
        return json({ error: e.message }, 500);
      }
    }

    m = path.match(/^\/api\/([a-z0-9_-]+)\/download\/?$/i);
    if (m) {
      try {
        const result = await resolveEpisodeDownloads(request, m[1]);
        return json(result, 200);
      } catch (e) {
        return json({ success: false, error: e.message }, e.status ?? 500);
      }
    }

    if (/^\/api\/download\/?$/i.test(path)) {
      try {
        const result = await resolveEpisodeDownloads(request, null);
        return json(result, 200);
      } catch (e) {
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

    m = path.match(/^\/watch\/reanime\/(\d+)\/(sub|dub)\/reanime-(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:reanime:${id}:${audio}:${ep}`,
        () => reanimeHandler.fetch(rewriteRequest(request, `/watch/${id}/${audio}/${ep}`))
      );
    }

    m = path.match(/^\/stream\/reanime\/(\d+)\/(sub|dub)\/(\d+)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return reanimeHandler.fetch(rewriteRequest(request, `/stream/${id}/${audio}/${ep}`));
    }

    if (path === "/reanime/manifest") {
      return reanimeHandler.fetch(rewriteRequest(request, "/manifest"));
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

    m = path.match(/^\/watch\/pahenime\/(\d+)\/(sub|dub)\/pahenime-(\d+(?:\.\d+)?)\/?$/);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:pahenime:${id}:${audio}:${ep}`,
        () => pahenimeHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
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

    m = path.match(/^\/watch\/animesalt\/(\d+)\/(sub|dub)\/animesalt-([a-z0-9-]+)\/?$/i);
    if (m) {
      const [, id, audio, ep] = m;
      return cachedWatch(
        `watch:animesalt:${id}:${audio}:${ep}`,
        () => animesaltHandler.fetch(request),
        SIGNED_STREAM_WATCH_TTL
      );
    }

    if (/^\/stream\/animesalt\//i.test(path)) {
      return animesaltHandler.fetch(request);
    }

    if (path.startsWith("/watch/")) return json({ error: "Not found" }, 404);

    return json({
      name: `7Anime API ${env?.API_VERSION ?? "unknown"}`,
      cache: _CACHE_ENABLED,
      providers: [
        "anihq",
        "reanime",
        "anikoto",
        "pahenime",
        "anipm",
        "animesalt",
      ],
      routes: [
        "/map/:anilistId",
        "/episodes/:anilistId",
        "/episodes/:provider[/:provider...]/:anilistId?map=true|false",
        "/api/:provider/download?episodeId=...&server=...&category=sub|dub",
        "/api/download?episodeId=...&provider=...&category=sub|dub",
        "/watch/anihq/:id/sub|dub/anihq-:ep",
        "/watch/reanime/:id/sub|dub/reanime-:ep",
        "/stream/reanime/:id/sub|dub/:ep",
        "/reanime/manifest",
        "/watch/anikoto/:id/sub|dub/anikoto-:ep",
        "/watch/pahenime/:id/sub|dub/pahenime-:ep",
        "/watch/anipm/:id/sub|dub/anipm-:ep",
        "/watch/animesalt/:id/sub|dub/animesalt-:ep",
        "/stream/animesalt/:episodeSlug/sub|dub",
      ],
    });
  },
};

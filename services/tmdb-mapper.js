import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchWithTimeout } from "../core/http.js";
import { getAsync, isFresh, setAsync } from "../core/smartcache.js";

export const TMDB_MAP_TTL = 4 * 24 * 60 * 60 * 1000; // 345,600s (4 days)

const ARM_URL = "https://arm.haglund.dev/api/v2/ids";
const ANIZIP_URL = "https://api.ani.zip/mappings";
const ANILIST_GQL = "https://graphql.anilist.co";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const memCache = new Map();
const inflight = new Map();

function setBounded(key, value, max = 512) {
  memCache.delete(key);
  memCache.set(key, { data: value, expiresAt: Date.now() + TMDB_MAP_TTL });
  while (memCache.size > max) memCache.delete(memCache.keys().next().value);
}

function extractSeasonFromTitles(media) {
  const titles = [
    media?.title?.english,
    media?.title?.romaji,
    media?.title?.native,
    ...(media?.synonyms ?? []),
  ].filter(Boolean);

  for (const t of titles) {
    const m = String(t).match(/\b(?:season|s)\s*(\d+)\b|\b(\d+)(?:st|nd|rd|th)\s+season\b/i);
    if (m) {
      const n = Number(m[1] || m[2]);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

async function computePrequelSeason(anilistId) {
  const visited = new Set([Number(anilistId)]);
  let currentId = Number(anilistId);
  let tvSteps = 1;

  for (let depth = 0; depth < 8; depth++) {
    const res = await fetchWithTimeout(ANILIST_GQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: "query($id:Int){Media(id:$id,type:ANIME){relations{edges{relationType node{id type format episodes}}}}}",
        variables: { id: currentId },
      }),
    }, 4500).catch(() => null);
    if (!res?.ok) break;
    const json = await res.json().catch(() => null);
    const edges = json?.data?.Media?.relations?.edges ?? [];
    const prequel = edges.find((e) =>
      e?.relationType === "PREQUEL"
      && e?.node?.type === "ANIME"
      && ["TV", "ONA"].includes(String(e.node.format || "").toUpperCase())
      && (Number(e.node.episodes) || 0) >= 4
    )?.node;
    if (!prequel || visited.has(Number(prequel.id))) break;
    visited.add(Number(prequel.id));
    tvSteps += 1;
    currentId = Number(prequel.id);
  }

  return tvSteps;
}

/**
 * Resolves AniList ID -> { tmdbId, type, season, episodeCount, media, title } with 4-day caching.
 * When direct `options.tmdbId` is supplied, bypasses remote lookups immediately.
 */
export async function resolveTmdbMapping(anilistId, options = {}) {
  if (options.tmdbId && /^\d+$/.test(String(options.tmdbId).trim())) {
    const tmdbId = String(options.tmdbId).trim();
    const media = options.media ?? (anilistId ? await getMedia(anilistId).catch(() => null) : null);
    const fmt = String(media?.format || "").toUpperCase();
    const type = options.type === "movie" || (fmt === "MOVIE" && options.type !== "tv") ? "movie" : "tv";
    const season = type === "movie" ? 1 : (Number(options.season) > 0 ? Number(options.season) : 1);
    return {
      anilistId: anilistId ? Number(anilistId) : null,
      tmdbId,
      imdbId: "",
      type,
      season,
      episodeCount: media?.episodes ?? null,
      title: options.title || media?.title?.english || media?.title?.romaji || `TMDB ${tmdbId}`,
      media,
      source: "direct-query",
    };
  }

  const idNum = Number(anilistId);
  if (!Number.isInteger(idNum) || idNum <= 0) {
    throw Object.assign(new Error("Invalid or missing anilistId / tmdbId"), { status: 400 });
  }

  const cacheKey = `tmdb:map:v1:${idNum}`;
  const mem = memCache.get(cacheKey);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached) && cached.data?.tmdbId) {
    setBounded(cacheKey, cached.data);
    return cached.data;
  }

  return dedupeInflight(inflight, String(idNum), async () => {
    const [mediaRes, armRes, anizipRes] = await Promise.allSettled([
      options.media ? Promise.resolve(options.media) : getMedia(idNum),
      fetchWithTimeout(`${ARM_URL}?source=anilist&id=${idNum}`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
      }, 4500).then((r) => (r.ok ? r.json() : null)),
      fetchWithTimeout(`${ANIZIP_URL}?anilist_id=${idNum}`, {
        headers: { "User-Agent": UA, Accept: "application/json" },
      }, 4500).then((r) => (r.ok ? r.json() : null)),
    ]);

    const media = mediaRes.status === "fulfilled" ? mediaRes.value : null;
    const arm = armRes.status === "fulfilled" ? armRes.value : null;
    const anizip = anizipRes.status === "fulfilled" ? anizipRes.value : null;

    const rawTmdb = arm?.themoviedb ?? anizip?.mappings?.themoviedb_id ?? null;
    if (!rawTmdb || !/^\d+$/.test(String(rawTmdb))) {
      throw Object.assign(new Error(`Could not resolve TMDB ID for AniList ${idNum}`), { status: 404 });
    }

    const tmdbId = String(rawTmdb);
    const fmt = String(media?.format || arm?.media || "").toUpperCase();
    const type = fmt === "MOVIE" ? "movie" : "tv";

    let season = 1;
    if (type === "tv") {
      const armSeason = Number(arm?.["themoviedb-season"]);
      const zipSeason = Number(anizip?.episodes?.["1"]?.seasonNumber);
      if (Number.isInteger(armSeason) && armSeason > 0) {
        season = armSeason;
      } else if (Number.isInteger(zipSeason) && zipSeason > 0) {
        season = zipSeason;
      } else {
        const titleSeason = extractSeasonFromTitles(media);
        season = titleSeason ?? await computePrequelSeason(idNum).catch(() => 1);
      }
    }

    const epKeys = Object.keys(anizip?.episodes ?? {}).filter((k) => /^\d+$/.test(k));
    const episodeCount = media?.episodes ?? (epKeys.length ? epKeys.length : null);

    const mapped = {
      anilistId: idNum,
      tmdbId,
      imdbId: String(arm?.imdb ?? anizip?.mappings?.imdb_id ?? ""),
      type,
      season,
      episodeCount,
      title: media?.title?.english || media?.title?.romaji || `AniList ${idNum}`,
      media,
      source: arm?.themoviedb ? "arm" : "ani.zip",
    };

    setBounded(cacheKey, mapped);
    await setAsync(cacheKey, mapped, TMDB_MAP_TTL);
    return mapped;
  });
}

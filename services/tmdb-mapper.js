import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchWithTimeout } from "../core/http.js";
import { getAsync, isFresh, setAsync } from "../core/smartcache.js";

export const TMDB_MAP_TTL = 7 * 24 * 60 * 60 * 1000; // 604,800s (7 days)

const ARM_URL = "https://arm.haglund.dev/api/v2/ids";
const ANIZIP_URL = "https://api.ani.zip/mappings";
const ANILIST_GQL = "https://graphql.anilist.co";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const memCache = new Map();
const inflight = new Map();
const seasonMemCache = new Map();
const seasonInflight = new Map();

// Verified TMDB season episode counts for multi-season continuous series when TMDB web/API is unreachable
const KNOWN_TMDB_SEASONS = {
  // One Piece (TMDB 37854): S1 East Blue=61, S2 Grand Line=16 (ep 62 = S2E1), S3..S21
  "37854": [
    { season: 1, episodes: 61 },
    { season: 2, episodes: 16 },
    { season: 3, episodes: 15 },
    { season: 4, episodes: 39 },
    { season: 5, episodes: 13 },
    { season: 6, episodes: 52 },
    { season: 7, episodes: 33 },
    { season: 8, episodes: 35 },
    { season: 9, episodes: 73 },
    { season: 10, episodes: 45 },
    { season: 11, episodes: 26 },
    { season: 12, episodes: 14 },
    { season: 13, episodes: 35 },
    { season: 14, episodes: 60 },
    { season: 15, episodes: 62 },
    { season: 16, episodes: 50 },
    { season: 17, episodes: 118 },
    { season: 18, episodes: 55 },
    { season: 19, episodes: 109 },
    { season: 20, episodes: 197 },
    { season: 21, episodes: 80 },
  ],
};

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

async function getTmdbSeasonCounts(tmdbId) {
  const idStr = String(tmdbId || "").trim();
  if (!idStr) return null;

  const cacheKey = `tmdb:seasons:v1:${idStr}`;
  const mem = seasonMemCache.get(cacheKey);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached) && Array.isArray(cached.data) && cached.data.length) {
    seasonMemCache.set(cacheKey, { data: cached.data, expiresAt: Date.now() + TMDB_MAP_TTL });
    return cached.data;
  }

  return dedupeInflight(seasonInflight, idStr, async () => {
    let seasons = null;

    const apiKey = String(process.env.TMDB_API_KEY || "").trim();
    if (apiKey) {
      const res = await fetchWithTimeout(`https://api.themoviedb.org/3/tv/${idStr}?api_key=${encodeURIComponent(apiKey)}`, {
        headers: { Accept: "application/json" },
      }, 3000).catch(() => null);
      if (res?.ok) {
        const json = await res.json().catch(() => null);
        const parsed = (json?.seasons || [])
          .filter((s) => Number(s.season_number) > 0 && Number(s.episode_count) > 0)
          .map((s) => ({ season: Number(s.season_number), episodes: Number(s.episode_count) }))
          .sort((a, b) => a.season - b.season);
        if (parsed.length) seasons = parsed;
      }
    }

    if (!seasons) {
      const htmlRes = await fetchWithTimeout(`https://www.themoviedb.org/tv/${idStr}/seasons`, {
        headers: { "User-Agent": UA, Accept: "text/html" },
      }, 2500).catch(() => null);
      if (htmlRes?.ok) {
        const html = await htmlRes.text().catch(() => "");
        const re = new RegExp(`/tv/${idStr}/season/(\\d+)[^>]*>[\\s\\S]{0,450}?(\\d+)\\s+Episodes`, "gi");
        const parsed = [];
        const seen = new Set();
        for (const m of html.matchAll(re)) {
          const sNum = Number(m[1]);
          const epCnt = Number(m[2]);
          if (sNum > 0 && epCnt > 0 && !seen.has(sNum)) {
            seen.add(sNum);
            parsed.push({ season: sNum, episodes: epCnt });
          }
        }
        if (parsed.length) {
          parsed.sort((a, b) => a.season - b.season);
          seasons = parsed;
        }
      }
    }

    if (!seasons && KNOWN_TMDB_SEASONS[idStr]) {
      seasons = KNOWN_TMDB_SEASONS[idStr];
    }

    if (seasons?.length) {
      if (seasonMemCache.size >= 256) seasonMemCache.delete(seasonMemCache.keys().next().value);
      seasonMemCache.set(cacheKey, { data: seasons, expiresAt: Date.now() + TMDB_MAP_TTL });
      await setAsync(cacheKey, seasons, TMDB_MAP_TTL);
    }
    return seasons;
  });
}

function mapAbsoluteEpisodeToSeason(seasons, absoluteEpisode) {
  const abs = Math.max(1, Math.floor(Number(absoluteEpisode) || 1));
  if (!Array.isArray(seasons) || !seasons.length) return null;
  let remaining = abs;
  for (const s of seasons) {
    if (remaining <= s.episodes) {
      return { season: s.season, episode: remaining };
    }
    remaining -= s.episodes;
  }
  const last = seasons[seasons.length - 1];
  return { season: last.season, episode: last.episodes + remaining };
}

/**
 * Resolves AniList ID (+ optional absoluteEpisode) -> { tmdbId, type, mediaType, season, episode, fallbackTarget, ... }
 * with 7-day smartcache persistence.
 */
export async function resolveTmdbMapping(anilistId, absoluteEpisodeOrOptions = {}) {
  const options = typeof absoluteEpisodeOrOptions === "number" || typeof absoluteEpisodeOrOptions === "string"
    ? { absoluteEpisode: Number(absoluteEpisodeOrOptions) }
    : (absoluteEpisodeOrOptions || {});

  const requestedAbs = Number(options.absoluteEpisode ?? options.ep ?? 0);
  const absEp = Number.isFinite(requestedAbs) && requestedAbs > 0 ? Math.floor(requestedAbs) : 1;

  if (options.tmdbId && /^\d+$/.test(String(options.tmdbId).trim())) {
    const tmdbId = String(options.tmdbId).trim();
    const media = options.media ?? (anilistId ? await getMedia(anilistId).catch(() => null) : null);
    const fmt = String(media?.format || "").toUpperCase();
    const type = options.type === "movie" || (fmt === "MOVIE" && options.type !== "tv") ? "movie" : "tv";
    let season = type === "movie" ? 1 : (Number(options.season) > 0 ? Number(options.season) : 1);
    let episode = absEp;
    let fallbackTarget = null;

    if (type === "tv" && !options.season && absEp > 1) {
      const seasons = await getTmdbSeasonCounts(tmdbId).catch(() => null);
      const split = mapAbsoluteEpisodeToSeason(seasons, absEp);
      if (split) {
        season = split.season;
        episode = split.episode;
        if (season !== 1 || episode !== absEp) {
          fallbackTarget = { season: 1, episode: absEp };
        }
      }
    }

    return {
      anilistId: anilistId ? Number(anilistId) : null,
      tmdbId,
      imdbId: "",
      type,
      mediaType: type,
      season,
      episode,
      absoluteEpisode: absEp,
      fallbackTarget,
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

  const cacheKey = `tmdb:map:v2:${idNum}`;
  const mem = memCache.get(cacheKey);
  let base = mem && mem.expiresAt > Date.now() ? mem.data : null;

  if (!base) {
    const cached = await getAsync(cacheKey);
    if (cached && isFresh(cached) && cached.data?.tmdbId) {
      setBounded(cacheKey, cached.data);
      base = cached.data;
    }
  }

  if (!base) {
    base = await dedupeInflight(inflight, String(idNum), async () => {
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
        } else if (Number.isInteger(zipSeason) && zipSeason > 0 && zipSeason <= 10) {
          // Only trust AniZip season when <= 10 and media has prequel/explicit season cues
          const titleSeason = extractSeasonFromTitles(media);
          season = titleSeason ?? await computePrequelSeason(idNum).catch(() => zipSeason);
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
        mediaType: type,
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

  let mappedSeason = base.season;
  let mappedEpisode = absEp;
  let fallbackTarget = null;

  if (options.season && Number(options.season) > 0) {
    mappedSeason = Number(options.season);
  } else if (base.type === "tv" && base.season === 1 && absEp > 1) {
    const seasons = await getTmdbSeasonCounts(base.tmdbId).catch(() => null);
    const split = mapAbsoluteEpisodeToSeason(seasons, absEp);
    if (split) {
      mappedSeason = split.season;
      mappedEpisode = split.episode;
      if (mappedSeason !== 1 || mappedEpisode !== absEp) {
        fallbackTarget = { season: 1, episode: absEp };
      }
    }
  }

  return {
    ...base,
    mediaType: base.type,
    season: mappedSeason,
    episode: mappedEpisode,
    absoluteEpisode: absEp,
    fallbackTarget,
  };
}

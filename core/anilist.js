import { dedupeInflight, fetchWithRetry } from "./http.js";
import { getAsync, isFresh, setAsync } from "./smartcache.js";

const __name = (fn, _) => fn;

const ANILIST_STATIC_TTL = 4 * 24 * 60 * 60 * 1000; // 345,600s
const resolved = new Map();
const inflight = new Map();
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ARM = "https://arm.haglund.dev/api/v2/ids";
const JIKAN = "https://api.jikan.moe/v4/anime";
const ANILIST_WEB = "https://anilist.co";

const AL_STATUS_MAP = {
  RELEASING: "RELEASING",
  FINISHED: "FINISHED",
  NOT_YET_RELEASED: "NOT_YET_RELEASED",
  CANCELLED: "FINISHED",
  HIATUS: "HIATUS",
};

const JIKAN_STATUS_MAP = {
  "Currently Airing": "RELEASING",
  "Finished Airing": "FINISHED",
  "Not yet aired": "NOT_YET_RELEASED",
};

const JIKAN_FORMAT_MAP = {
  TV: "TV",
  Movie: "MOVIE",
  OVA: "OVA",
  ONA: "ONA",
  Special: "SPECIAL",
  "TV Special": "SPECIAL",
};

function cookiesFromHeaders(headers) {
  const values = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [headers.get("set-cookie")].filter(Boolean);
  return values.map((value) => String(value).split(";")[0]).join("; ");
}

async function mediaFromResponse(res) {
  if (!res?.ok) return null;
  try {
    const json = await res.json();
    return json.data?.Media ?? null;
  } catch {
    return null;
  }
}

async function fetchFromAniListWeb(body) {
  const home = await fetchWithRetry(`${ANILIST_WEB}/`, {
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  }, 6000, 1).catch(() => null);
  if (!home?.ok) return null;
  const html = await home.text();
  const token = html.match(/window\.al_token\s*=\s*"([^"]+)"/)?.[1];
  const cookie = cookiesFromHeaders(home.headers);
  if (!token || !cookie) return null;
  const res = await fetchWithRetry(`${ANILIST_WEB}/graphql`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": UA,
      Referer: `${ANILIST_WEB}/home`,
      "x-csrf-token": token,
      schema: "default",
      Cookie: cookie,
    },
    body,
  }, 6000, 1).catch(() => null);
  return mediaFromResponse(res);
}

async function fetchFromAniList(id) {
  const fullQuery = `query($id:Int){Media(id:$id,type:ANIME){id idMal title{english romaji native} status format episodes seasonYear startDate{year} genres synonyms nextAiringEpisode{episode airingAt timeUntilAiring}}}`;
  const body = JSON.stringify({ query: fullQuery, variables: { id } });
  const res = await fetchWithRetry("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json", "User-Agent": UA },
    body,
  }, 6000, 1).catch(() => null);
  return await mediaFromResponse(res) ?? fetchFromAniListWeb(body);
}

async function fetchFromJikan(malId, anilistId) {
  if (!malId) return null;
  const res = await fetchWithRetry(`${JIKAN}/${encodeURIComponent(malId)}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
  }, 6000, 1).catch(() => null);
  if (!res?.ok) return null;
  try {
    const payload = await res.json();
    const d = payload?.data;
    if (!d) return null;
    const titleEn = d.title_english || null;
    const titleRom = d.title || null;
    const titleNat = d.title_japanese || null;
    const synonyms = [
      ...(Array.isArray(d.title_synonyms) ? d.title_synonyms : []),
      ...(Array.isArray(d.titles) ? d.titles.map((t) => t?.title).filter(Boolean) : []),
    ];
    return {
      id: Number(anilistId),
      idMal: Number(malId),
      title: { english: titleEn, romaji: titleRom, native: titleNat },
      status: JIKAN_STATUS_MAP[d.status] ?? (d.airing ? "RELEASING" : "FINISHED"),
      format: JIKAN_FORMAT_MAP[d.type] ?? (d.type ? String(d.type).toUpperCase() : null),
      episodes: d.episodes ?? null,
      seasonYear: d.year ?? d.aired?.prop?.from?.year ?? null,
      startDate: d.aired?.prop?.from?.year ? { year: d.aired.prop.from.year } : null,
      genres: Array.isArray(d.genres) ? d.genres.map((g) => g?.name).filter(Boolean) : [],
      nextAiringEpisode: null,
      synonyms: [...new Set(synonyms.filter(Boolean))],
    };
  } catch {
    return null;
  }
}

async function getMedia(anilistId) {
  const id = Number(anilistId);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`Invalid AniList ID ${anilistId}`);

  const mem = resolved.get(id);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cacheKey = `media:v1:${id}`;
  const cached = await getAsync(cacheKey);
  if (cached && isFresh(cached)) {
    resolved.set(id, { data: cached.data, expiresAt: Date.now() + ANILIST_STATIC_TTL });
    return cached.data;
  }

  return dedupeInflight(inflight, String(id), async () => {
    const [armRes, alRes] = await Promise.allSettled([
      fetchWithRetry(`${ARM}?source=anilist&id=${id}`, {
        headers: { "User-Agent": UA, "Accept": "application/json" }
      }, 6000, 1).then((r) => (r.ok ? r.json() : null)),
      fetchFromAniList(id),
    ]);

    const arm = armRes.status === "fulfilled" ? armRes.value : null;
    const al = alRes.status === "fulfilled" ? alRes.value : null;

    let media;
    if (al) {
      media = {
        id,
        idMal: al.idMal ?? arm?.myanimelist ?? null,
        title: {
          english: al.title?.english ?? null,
          romaji: al.title?.romaji ?? null,
          native: al.title?.native ?? null,
        },
        status: AL_STATUS_MAP[al.status] ?? "RELEASING",
        format: al.format ?? null,
        episodes: al.episodes ?? null,
        seasonYear: al.seasonYear ?? null,
        startDate: al.startDate ?? null,
        genres: Array.isArray(al.genres) ? al.genres : [],
        nextAiringEpisode: al.nextAiringEpisode ?? null,
        synonyms: Array.isArray(al.synonyms) ? al.synonyms : [],
      };
    } else {
      media = await fetchFromJikan(arm?.myanimelist, id);
      if (!media) throw new Error(`No data found for AniList ID ${id}`);
    }

    const ttl = media.status === "FINISHED" ? ANILIST_STATIC_TTL : 12 * 60 * 60 * 1000;
    resolved.set(id, { data: media, expiresAt: Date.now() + ttl });
    while (resolved.size > 500) resolved.delete(resolved.keys().next().value);
    await setAsync(cacheKey, media, ttl);
    return media;
  });
}
__name(getMedia, "getMedia");

function forgetMedia(anilistId) {
  resolved.delete(Number(anilistId));
}

export { getMedia, forgetMedia };

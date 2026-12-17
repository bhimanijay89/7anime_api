import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchWithRetry, fetchWithTimeout, getPublicBaseUrl, withTimeout } from "../core/http.js";
import { findVideoExtractor } from "../extractors/index.js";
import {
  attr,
  buildTitles,
  buildTitleSearchQueries,
  decodeEntities,
  episodeMeta,
  expectedCount,
  fetchHtml,
  json,
  stripTags,
  titleIdentityScore,
  titleMarkersConflict,
} from "../core/new-provider-utils.js";
import { getAsync, setAsync, isFresh } from "../core/smartcache.js";

const SITE = "https://animesalt.cx";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

// 4-day (345,600s) TTL for static metadata/episodes; short TTL for ephemeral stream links
export const ANIMESALT_STATIC_TTL = 4 * 24 * 60 * 60 * 1000;
const SOURCE_TTL = 60_000;
const PAGE_TTL = 30_000;
const SEARCH_TTL = 120_000;
const FAST_HTTP_TIMEOUT_MS = 9000;

const searchCache = new Map();
const searchInflight = new Map();
const seriesMemCache = new Map();
const seriesInflight = new Map();
const offsetMemCache = new Map();
const offsetInflight = new Map();
const pageCache = new Map();
const pageInflight = new Map();
const sourceCache = new Map();
const sourceInflight = new Map();
const langMemCache = new Map();
const scriptApiCache = new Map();
const streamInflight = new Map();
const manifestCache = new Map();
const MANIFEST_CACHE_TTL = 20_000;

const BLOCKED_MEDIA_ASSET_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|html?)(?:$|\?)/i;

const LANGUAGE_INFO = {
  hin: { code: "hin", label: "Hindi", name: "Hindi" },
  jpn: { code: "jpn", label: "Japanese", name: "Japanese" },
  eng: { code: "eng", label: "English", name: "English" },
  tam: { code: "tam", label: "Tamil", name: "Tamil" },
  tel: { code: "tel", label: "Telugu", name: "Telugu" },
  mal: { code: "mal", label: "Malayalam", name: "Malayalam" },
  kan: { code: "kan", label: "Kannada", name: "Kannada" },
  ben: { code: "ben", label: "Bengali", name: "Bengali" },
  mar: { code: "mar", label: "Marathi", name: "Marathi" },
  kor: { code: "kor", label: "Korean", name: "Korean" },
  zho: { code: "zho", label: "Chinese", name: "Chinese" },
  spa: { code: "spa", label: "Spanish", name: "Spanish" },
  fre: { code: "fra", label: "French", name: "French" },
  fra: { code: "fra", label: "French", name: "French" },
  deu: { code: "deu", label: "German", name: "German" },
  por: { code: "por", label: "Portuguese", name: "Portuguese" },
  ita: { code: "ita", label: "Italian", name: "Italian" },
  rus: { code: "rus", label: "Russian", name: "Russian" },
  ara: { code: "ara", label: "Arabic", name: "Arabic" },
  ind: { code: "ind", label: "Indonesian", name: "Indonesian" },
};

const LANGUAGE_ALIASES = {
  hi: "hin", hin: "hin", hindi: "hin",
  ja: "jpn", jp: "jpn", jpn: "jpn", japanese: "jpn",
  en: "eng", eng: "eng", english: "eng",
  ta: "tam", tam: "tam", tamil: "tam",
  te: "tel", tel: "tel", telugu: "tel",
  ml: "mal", mal: "mal", malayalam: "mal",
  kn: "kan", kan: "kan", kannada: "kan",
  bn: "ben", ben: "ben", bengali: "ben",
  mr: "mar", mar: "mar", marathi: "mar",
  ko: "kor", kor: "kor", korean: "kor",
  zh: "zho", chi: "zho", zho: "zho", chinese: "zho",
  es: "spa", spa: "spa", spanish: "spa",
  fr: "fra", fre: "fra", fra: "fra", french: "fra",
  de: "deu", ger: "deu", deu: "deu", german: "deu",
  pt: "por", por: "por", portuguese: "por",
  it: "ita", ita: "ita", italian: "ita",
  ru: "rus", rus: "rus", russian: "rus",
  ar: "ara", ara: "ara", arabic: "ara",
  id: "ind", ind: "ind", indonesian: "ind",
};

function setBounded(map, key, value, maxSize = 128) {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) map.delete(map.keys().next().value);
}

function normalizeLanguageCode(raw) {
  const cleaned = String(raw ?? "").trim().toLowerCase().split(/[-_\s(]/)[0];
  if (!cleaned) return "";
  return LANGUAGE_ALIASES[cleaned] ?? cleaned;
}

function normalizeLanguageEntry(rawCode, rawName) {
  const fromCode = normalizeLanguageCode(rawCode);
  const fromName = normalizeLanguageCode(rawName);
  const code = fromCode || fromName || null;
  const known = code ? LANGUAGE_INFO[code] : null;
  const cleanName = String(rawName ?? "").trim();
  const label = cleanName && cleanName.toLowerCase() !== code
    ? cleanName
    : known?.label ?? known?.name ?? (cleanName || (code ? code.toUpperCase() : "Unknown"));
  return {
    code: code || label.toLowerCase().replace(/[^a-z0-9]+/g, ""),
    label,
    name: label,
  };
}

function extractSlugFromInput(raw) {
  const value = decodeURIComponent(String(raw ?? "").trim());
  if (!value) return "";
  let m = value.match(/^\/?watch\/animesalt\/\d+\/(?:sub|dub)\/animesalt-([a-z0-9-]+)\/?$/i);
  if (m) return m[1];
  m = value.match(/^animesalt-([a-z0-9-]+)$/i);
  if (m) return m[1];
  if (/^[a-z0-9-]+$/i.test(value)) return value;
  return "";
}

async function requestText(url, headers = {}, options = {}, timeoutMs = FAST_HTTP_TIMEOUT_MS) {
  const response = await fetchWithRetry(url, {
    ...options,
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/json,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      ...headers,
    },
  }, timeoutMs, 1);
  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`AnimeSalt HTTP ${response.status}: ${url}`);
    error.status = response.status;
    error.rawBody = body.slice(0, 1500);
    throw error;
  }
  return body;
}

function absoluteUrl(value, base = SITE) {
  try {
    const url = new URL(decodeEntities(value), base);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function isObfuscatedMediaCdnUrl(urlObj) {
  const host = urlObj.hostname.toLowerCase();
  const path = urlObj.pathname.toLowerCase();
  return (
    (/^as-cdn\d*\.[a-z0-9-]+$/i.test(host) && path.startsWith("/p/"))
    || (host.includes("ravok") && path.includes("/hls/"))
  );
}

function isBlockedWebAssetUrl(urlObj, fromPlaylist = false) {
  if (isObfuscatedMediaCdnUrl(urlObj)) return false;
  if (fromPlaylist) {
    return /\.html?(?:$|\?)/i.test(urlObj.pathname);
  }
  return BLOCKED_MEDIA_ASSET_RE.test(urlObj.pathname);
}

function parseSearchResults(html) {
  const results = [];
  for (const match of html.matchAll(/<article\b[^>]*>[\s\S]*?<\/article>/gi)) {
    const block = match[0];
    const linkTag = block.match(/<a\b[^>]*href=["'][^"']*\/series\/[^"']+["'][^>]*>/i)?.[0];
    if (!linkTag) continue;
    const href = absoluteUrl(attr(linkTag, "href"));
    const slug = new URL(href).pathname.match(/\/series\/([^/]+)/)?.[1];
    if (!slug) continue;
    const heading = block.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1];
    const title = stripTags(heading ?? attr(linkTag, "title") ?? "") || slug.replace(/-/g, " ");
    results.push({ slug, title });
  }
  return results;
}

async function search(query) {
  const key = String(query).trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.results.map((item) => ({ ...item }));

  return dedupeInflight(searchInflight, key, async () => {
    const url = new URL("/", SITE);
    url.searchParams.set("s", query);
    const results = parseSearchResults(await requestText(url.href));
    setBounded(searchCache, key, { results, expiresAt: Date.now() + SEARCH_TTL }, 160);
    return results.map((item) => ({ ...item }));
  });
}

function toCandidateSlug(title) {
  return String(title ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function candidateSlugsFromTitles(titles) {
  const slugs = new Set();
  for (const t of titles.slice(0, 8)) {
    const full = toCandidateSlug(t);
    if (full && full.length >= 2) slugs.add(full);
    const base = toCandidateSlug(baseSearchTitle(t));
    if (base && base.length >= 2) slugs.add(base);
  }
  return [...slugs].slice(0, 6);
}

function extractNumberMarker(titles, marker) {
  const words = { one: 1, first: 1, two: 2, second: 2, three: 3, third: 3, four: 4, fourth: 4, five: 5, fifth: 5, six: 6, sixth: 6, seven: 7, seventh: 7, eight: 8, eighth: 8, nine: 9, ninth: 9, ten: 10, tenth: 10 };
  const token = "(\\d+(?:st|nd|rd|th)?|one|first|two|second|three|third|four|fourth|five|fifth|six|sixth|seven|seventh|eight|eighth|nine|ninth|ten|tenth|[ivxlcdm]+)";
  const expressions = [
    new RegExp(`\\b${marker}\\s*${token}\\b`, "i"),
    new RegExp(`\\b${token}\\s+${marker}\\b`, "i"),
  ];
  for (const title of titles) {
    for (const expression of expressions) {
      const value = title.match(expression)?.[1]?.toLowerCase();
      if (!value) continue;
      if (words[value]) return words[value];
      const number = value.replace(/(?:st|nd|rd|th)$/i, "");
      if (/^\d+$/.test(number)) return Number(number);
      const romanValues = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
      if (romanValues[value]) return romanValues[value];
    }
  }
  return null;
}

function baseSearchTitle(title) {
  const token = "(?:\\d+(?:st|nd|rd|th)?|one|first|two|second|three|third|four|fourth|five|fifth|six|sixth|seven|seventh|eight|eighth|nine|ninth|ten|tenth|[ivxlcdm]+)";
  return String(title ?? "")
    .replace(/\bthe\s+final\s+season\b/gi, " ")
    .replace(/\bfinal\s+season\b/gi, " ")
    .replace(/\b(?:the\s+)?final\s+chapters?\b/gi, " ")
    .replace(new RegExp(`\\b(?:season|part|cour|stage)\\s*${token}\\b`, "gi"), " ")
    .replace(new RegExp(`\\b${token}\\s+(?:season|part|cour|stage)\\b`, "gi"), " ")
    .replace(/\b(?:special|ova|ona)\s*(?:\d+|one|two|three|four|five)?\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fullPrequelOffset(anilistId, media) {
  const cacheKey = `np:animesalt-offset:${anilistId}`;
  const mem = offsetMemCache.get(cacheKey);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(cacheKey);
  if (isFresh(cached)) {
    setBounded(offsetMemCache, cacheKey, { data: cached.data, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
    return cached.data;
  }

  return dedupeInflight(offsetInflight, String(anilistId), async () => {
    const includeShort = String(media?.format ?? "").toUpperCase() === "SPECIAL";
    const visited = new Set([Number(anilistId)]);
    let currentId = Number(anilistId);
    let offset = 0;
    for (let depth = 0; depth < 12; depth++) {
      const response = await fetchWithTimeout("https://graphql.anilist.co", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          query: "query($id:Int){Media(id:$id,type:ANIME){relations{edges{relationType node{id type format episodes}}}}}",
          variables: { id: currentId },
        }),
      }, 4500);
      if (!response.ok) throw new Error(`AniList HTTP ${response.status} loading episode relations`);
      const data = await response.json();
      if (data.errors?.length) throw new Error(data.errors[0].message);
      const prequel = data.data?.Media?.relations?.edges?.find((edge) =>
        edge.relationType === "PREQUEL" && edge.node?.type === "ANIME" && Number(edge.node.episodes) > 0
      )?.node;
      if (!prequel || visited.has(Number(prequel.id))) break;
      const count = Number(prequel.episodes) || 0;
      if (count >= 5 || includeShort && prequel.format === "SPECIAL") offset += count;
      currentId = Number(prequel.id);
      visited.add(currentId);
    }
    setBounded(offsetMemCache, cacheKey, { data: offset, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
    await setAsync(cacheKey, offset, ANIMESALT_STATIC_TTL);
    return offset;
  });
}

function parseSeasonOptions(html) {
  const options = [];
  for (const match of html.matchAll(/<a\b[^>]*class=["'][^"']*\bseason-btn\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const tag = match[0].match(/<a\b[^>]*>/i)?.[0] ?? "";
    const season = Number(attr(tag, "data-season"));
    const post = attr(tag, "data-post");
    const label = stripTags(match[1]);
    const count = Number(label.match(/\((\d+)\)/)?.[1]) || 0;
    const rangeMatch = label.match(/(\d+)\s*[-–]\s*(\d+)/);
    const rangeStart = rangeMatch ? Number(rangeMatch[1]) : null;
    const rangeEnd = rangeMatch ? Number(rangeMatch[2]) : null;
    const isActive = /\bactive\b/i.test(attr(tag, "class"));
    if (!post || !Number.isInteger(season) || season < 0) continue;
    options.push({ season, post, label, count, rangeStart, rangeEnd, isActive });
  }
  return options;
}

function parseEpisodeLinks(html) {
  const episodes = new Map();
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const tag = match[0];
    const href = absoluteUrl(attr(tag, "href"));
    const slug = new URL(href || SITE).pathname.match(/\/episode\/([^/]+)/)?.[1];
    if (!slug || episodes.has(slug)) continue;
    const articleStart = html.lastIndexOf("<article", match.index);
    const articleEnd = html.indexOf("</article>", match.index);
    const article = articleStart >= 0 && articleEnd >= 0 ? html.slice(articleStart, articleEnd) : "";
    const coordinates = slug.match(/(?:^|[-/])(\d+)x(\d+(?:\.\d+)?)(?:$|[-/])/i);
    const number = coordinates ? Number(coordinates[2]) : null;
    const title = stripTags(article.match(/<h[1-6]\b[^>]*class=["'][^"']*\bentry-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h[1-6]>/i)?.[1] ?? attr(tag, "title"));
    const imageTag = article.match(/<img\b[^>]*>/i)?.[0] ?? "";
    episodes.set(slug, {
      slug,
      url: href,
      season: coordinates ? Number(coordinates[1]) : null,
      sourceNumber: number,
      title,
      image: absoluteUrl(attr(imageTag, "src") || attr(imageTag, "data-src")),
    });
  }
  return [...episodes.values()];
}

function ajaxDetails(html) {
  const action = html.match(/\?action=([a-z0-9_]+)&season=/i)?.[1];
  const configured = html.match(/["']url["']\s*:\s*["']([^"']*admin-ajax\.php[^"']*)/i)?.[1];
  return {
    action: action || "action_select_season",
    url: absoluteUrl(configured || "/wp-admin/admin-ajax.php"),
  };
}

async function fetchSeasonEpisodes(option, ajax, pageUrl, fallbackHtml) {
  if (option.season === 0 || !option.post) return parseEpisodeLinks(fallbackHtml);
  const url = new URL(ajax.url);
  url.search = new URLSearchParams({
    action: ajax.action,
    season: String(option.season),
    post: option.post,
  });
  const html = await requestText(url.href, {
    Referer: pageUrl,
    "X-Requested-With": "XMLHttpRequest",
  });
  return parseEpisodeLinks(html);
}

function synthesizeSeasonRange(seriesSlug, option) {
  if (!Number.isInteger(option.rangeStart) || !Number.isInteger(option.rangeEnd) || option.rangeEnd < option.rangeStart) {
    return null;
  }
  if (option.rangeEnd - option.rangeStart > 500) return null;
  const list = [];
  for (let n = option.rangeStart; n <= option.rangeEnd; n++) {
    const epSlug = `${seriesSlug}-${option.season}x${n}`;
    list.push({
      slug: epSlug,
      url: absoluteUrl(`/episode/${encodeURIComponent(epSlug)}/`),
      season: option.season,
      sourceNumber: n,
      title: `Episode ${n}`,
      image: null,
    });
  }
  return list;
}

async function loadSeries(candidate, preloadedHtml = null) {
  const pageUrl = absoluteUrl(`/series/${encodeURIComponent(candidate.slug)}/`);
  const html = preloadedHtml ?? await requestText(pageUrl);
  const pageTitle = stripTags(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "")
    || candidate.title;
  let options = parseSeasonOptions(html);
  if (!options.length) options = [{ season: 0, post: "", label: pageTitle, count: 0, isActive: true }];
  const ajax = ajaxDetails(html);
  const inlineEpisodes = parseEpisodeLinks(html);

  let lists;
  if (options.length > 3) {
    // Fast-path for multi-season / long-running series (e.g. One Piece 21 seasons, Naruto 5 seasons):
    // reuse active inline season + deterministic range slugs instead of firing 20+ admin-ajax calls upfront
    lists = await Promise.all(options.map(async (option) => {
      if (option.isActive || option.season === 0) {
        const matched = inlineEpisodes.filter((e) => option.season === 0 || e.season === option.season);
        if (matched.length) return { ...option, episodes: matched };
      }
      const synthesized = synthesizeSeasonRange(candidate.slug, option);
      if (synthesized) return { ...option, episodes: synthesized };
      try {
        return { ...option, episodes: await fetchSeasonEpisodes(option, ajax, pageUrl, html) };
      } catch {
        return { ...option, episodes: [] };
      }
    }));
  } else {
    const settled = await Promise.allSettled(options.map(async (option) => {
      if (option.isActive) {
        const matched = inlineEpisodes.filter((e) => option.season === 0 || e.season === option.season);
        if (matched.length) return { ...option, episodes: matched };
      }
      return { ...option, episodes: await fetchSeasonEpisodes(option, ajax, pageUrl, html) };
    }));
    lists = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
  }

  for (const season of lists) season.episodes.sort((left, right) => (left.sourceNumber ?? 0) - (right.sourceNumber ?? 0));
  return { slug: candidate.slug, title: pageTitle, pageUrl, seasons: lists };
}

function mapAniListInstallment(series, media, titles, expected, relationOffset) {
  const seasonMarker = extractNumberMarker(titles, "season");
  const partMarker = extractNumberMarker(titles, "part") ?? extractNumberMarker(titles, "cour");
  const sorted = series.seasons.map((season) => ({ ...season, count: season.episodes.length || season.count }))
    .filter((season) => season.count > 0);
  let total = 0;
  for (const season of sorted) {
    season.globalStart = total + 1;
    season.globalEnd = total + season.count;
    total = season.globalEnd;
  }

  // Long-running / continuous AniList series (e.g. One Piece, Naruto) span multiple AnimeSalt season tabs
  const isContinuousSeries = seasonMarker === null
    && partMarker === null
    && (!relationOffset || relationOffset === 0)
    && sorted.length > 1
    && String(media?.format ?? "").toUpperCase() !== "SPECIAL"
    && (!expected || total <= expected * 1.15);

  if (isContinuousSeries) {
    const merged = [];
    for (const season of sorted) {
      season.episodes.forEach((episode, index) => {
        const number = season.globalStart + index;
        if (!expected || number <= expected) {
          merged.push({ ...episode, number, globalNumber: number, providerSeason: season.season });
        }
      });
    }
    return merged.sort((left, right) => left.number - right.number);
  }

  let selected = seasonMarker === null ? null : sorted.find((season) => season.season === seasonMarker);
  let offset = Number.isFinite(relationOffset) ? relationOffset : null;
  if (!selected && offset !== null) {
    selected = sorted.find((season) => offset + 1 >= season.globalStart && offset + 1 <= season.globalEnd);
  }
  if (!selected && /\bfinal\s+season\b/i.test(titles.join(" "))) selected = sorted.at(-1) ?? null;
  if (!selected && expected) {
    selected = [...sorted].sort((left, right) =>
      Math.abs(left.count - expected) - Math.abs(right.count - expected)
    )[0] ?? null;
  }
  selected ??= sorted[0] ?? null;
  if (!selected) return [];
  if (relationOffset === null && partMarker && expected && selected.count > expected) return [];
  if (relationOffset === null && String(media?.format ?? "").toUpperCase() === "SPECIAL" && sorted.length > 1) return [];
  if (offset === null || offset === 0 && selected.globalStart > 1) offset = selected.globalStart - 1;
  const count = expected > 0 ? expected : selected.count;
  return selected.episodes.map((episode, index) => {
    const globalNumber = selected.globalStart + index;
    const number = globalNumber - offset;
    return { ...episode, number, globalNumber, providerSeason: selected.season };
  }).filter((episode) => episode.number >= 1 && episode.number <= count)
    .sort((left, right) => left.number - right.number);
}

async function probeDirectSlugs(titles, media, expected, relationOffset) {
  const directSlugs = candidateSlugsFromTitles(titles);
  if (!directSlugs.length) return null;

  try {
    return await Promise.any(directSlugs.map(async (slug) => {
      const pageUrl = absoluteUrl(`/series/${encodeURIComponent(slug)}/`);
      const html = await requestText(pageUrl);
      const pageTitle = stripTags(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "");
      if (!pageTitle || /page not found|404/i.test(pageTitle)) {
        throw new Error(`Slug ${slug} not found`);
      }
      const candidateTitles = [pageTitle, slug.replace(/-/g, " ")];
      if (titleMarkersConflict(titles, candidateTitles, media.format, { allowMissing: true })) {
        throw new Error(`Slug ${slug} marker conflict`);
      }
      const score = titleIdentityScore(titles, candidateTitles);
      const baseScore = titleIdentityScore(titles.map(baseSearchTitle).filter(Boolean), candidateTitles);
      if (score < 0.65 || baseScore < 0.75) {
        throw new Error(`Slug ${slug} low title score`);
      }
      const series = await loadSeries({ slug, title: pageTitle }, html);
      const episodes = mapAniListInstallment(series, media, titles, expected, relationOffset);
      if (!episodes.length) throw new Error(`Slug ${slug} mapped 0 episodes`);
      return {
        ...series,
        episodes,
        mediaTitle: media.title?.english ?? media.title?.romaji ?? pageTitle,
      };
    }));
  } catch {
    return null;
  }
}

async function resolveSeries(anilistId, ctx = {}) {
  const cacheKey = `np:match4:animesalt:${anilistId}`;
  const mem = seriesMemCache.get(cacheKey);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(cacheKey);
  if (isFresh(cached)) {
    setBounded(seriesMemCache, cacheKey, { data: cached.data, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
    return cached.data;
  }

  return dedupeInflight(seriesInflight, String(anilistId), async () => {
    const media = ctx.media ?? await getMedia(anilistId);
    if (!media) throw new Error(`Could not resolve AniList ID ${anilistId}`);
    const titles = buildTitles(media, ctx.anizip);
    const expected = expectedCount(media, ctx.anizip);

    // Fast path: probe direct slugs in parallel with prequel offset + primary search
    const broadQueries = titles.slice(0, 6).map(baseSearchTitle).filter(Boolean);
    const queries = [...new Set([...broadQueries, ...buildTitleSearchQueries(titles, 14)])].slice(0, 16);

    const offsetPromise = fullPrequelOffset(anilistId, media).catch(() => null);
    const directPromise = probeDirectSlugs(titles, media, expected, null);
    const topSearchPromise = queries[0] ? search(queries[0]).catch(() => []) : Promise.resolve([]);

    const direct = await directPromise;
    if (direct) {
      const needsOffset = extractNumberMarker(titles, "part") !== null || extractNumberMarker(titles, "cour") !== null;
      const relationOffset = needsOffset ? await offsetPromise : null;
      let finalSeries = direct;
      if (relationOffset) {
        const remapped = mapAniListInstallment(direct, media, titles, expected, relationOffset);
        if (remapped.length) finalSeries = { ...direct, episodes: remapped };
      }
      setBounded(seriesMemCache, cacheKey, { data: finalSeries, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
      await setAsync(cacheKey, finalSeries, ANIMESALT_STATIC_TTL);
      return finalSeries;
    }

    const [offsetRes, topSearchRes] = await Promise.allSettled([offsetPromise, topSearchPromise]);
    const relationOffset = offsetRes.status === "fulfilled" ? offsetRes.value : null;

    const candidates = new Map();
    if (topSearchRes.status === "fulfilled") {
      for (const item of topSearchRes.value) {
        if (!candidates.has(item.slug)) candidates.set(item.slug, item);
      }
    }

    const hasExactInTop = [...candidates.values()].some((c) => {
      const ct = [c.title, c.slug.replace(/-/g, " ")];
      return !titleMarkersConflict(titles, ct, media.format, { allowMissing: true })
        && titleIdentityScore(titles, ct) >= 0.85;
    });

    if (!hasExactInTop) {
      for (let index = 1; index < queries.length; index += 6) {
        const groups = await Promise.allSettled(queries.slice(index, index + 6).map((query) => search(query)));
        for (const res of groups) {
          if (res.status !== "fulfilled") continue;
          for (const item of res.value) {
            if (!candidates.has(item.slug)) candidates.set(item.slug, item);
          }
        }
        const hasExact = [...candidates.values()].some((c) => {
          const ct = [c.title, c.slug.replace(/-/g, " ")];
          return !titleMarkersConflict(titles, ct, media.format, { allowMissing: true })
            && titleIdentityScore(titles, ct) >= 0.90;
        });
        if (hasExact || (candidates.size >= 8 && index >= 5)) break;
      }
    }

    const ranked = [...candidates.values()].map((candidate) => {
      const candidateTitles = [candidate.title, candidate.slug.replace(/-/g, " ")];
      if (titleMarkersConflict(titles, candidateTitles, media.format, { allowMissing: true })) return null;
      const score = titleIdentityScore(titles, candidateTitles);
      const baseScore = titleIdentityScore(titles.map(baseSearchTitle).filter(Boolean), candidateTitles);
      return { candidate, score, baseScore };
    }).filter((item) => item && item.score >= 0.52 && item.baseScore >= 0.75)
      .sort((left, right) => right.baseScore - left.baseScore || right.score - left.score);

    const topBatch = ranked.slice(0, 3);
    const topSettled = await Promise.allSettled(topBatch.map(async ({ candidate }) => {
      const series = await loadSeries(candidate);
      const episodes = mapAniListInstallment(series, media, titles, expected, relationOffset);
      return { candidate, series, episodes };
    }));
    for (const item of topSettled) {
      if (item.status === "fulfilled" && item.value.episodes.length) {
        const { candidate, series, episodes } = item.value;
        const resolved = { ...series, episodes, mediaTitle: media.title?.english ?? media.title?.romaji ?? candidate.title };
        setBounded(seriesMemCache, cacheKey, { data: resolved, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
        await setAsync(cacheKey, resolved, ANIMESALT_STATIC_TTL);
        return resolved;
      }
    }

    for (const { candidate } of ranked.slice(3)) {
      try {
        const series = await loadSeries(candidate);
        const episodes = mapAniListInstallment(series, media, titles, expected, relationOffset);
        if (!episodes.length) continue;
        const resolved = { ...series, episodes, mediaTitle: media.title?.english ?? media.title?.romaji ?? candidate.title };
        setBounded(seriesMemCache, cacheKey, { data: resolved, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
        await setAsync(cacheKey, resolved, ANIMESALT_STATIC_TTL);
        return resolved;
      } catch {}
    }
    throw new Error(`AnimeSalt could not confidently map AniList ${anilistId}`);
  });
}

function parseServerFrames(html) {
  const serverNames = new Map();
  for (const match of html.matchAll(/<div\b[^>]*class=["'][^"']*\bserver-btn\b[^"']*["'][^>]*>/gi)) {
    const index = Number(match[0].match(/changeServer\((\d+)\)/i)?.[1]);
    const nextIndex = html.indexOf('class="server-btn', match.index + match[0].length);
    const block = html.slice(match.index, nextIndex < 0 ? match.index + 1500 : nextIndex);
    const name = stripTags(block.match(/<div\b[^>]*class=["'][^"']*\bserver-info\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? "");
    if (Number.isInteger(index)) serverNames.set(index, name || `Server ${index + 1}`);
  }
  const options = [...html.matchAll(/<div\b[^>]*id=["']options-(\d+)["'][^>]*>/gi)];
  return options.flatMap((match, position) => {
    const index = Number(match[1]);
    const start = match.index + match[0].length;
    const end = options[position + 1]?.index ?? html.length;
    const block = html.slice(start, end);
    const iframe = block.match(/<iframe\b[^>]*>/i)?.[0];
    if (!iframe) return [];
    const url = absoluteUrl(attr(iframe, "data-src") || attr(iframe, "src"));
    if (!url) return [];
    return [{ index, server: serverNames.get(index) ?? `Server ${index + 1}`, url, languages: parseEmbedLanguages(url) }];
  });
}

function parseEmbedLanguages(embedUrl) {
  let data;
  try {
    const encoded = new URL(embedUrl).searchParams.get("data");
    if (!encoded) return [];
    data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8").replace(/\\\//g, "/"));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.map((item) => ({
    language: String(item?.language ?? "").trim(),
    url: absoluteUrl(item?.link, embedUrl),
  })).filter((item) => item.language && item.url);
}

function parseScriptRequest(js, embedUrl) {
  const endpoint = [...js.matchAll(/url\s*:\s*["']([^"']+)["']\s*\+\s*ID\s*\+\s*["']([^"']+)["']/gi)]
    .find((match) => /getVideo/i.test(match[2]));
  const endpointCode = endpoint ? js.slice(endpoint.index) : "";
  const fieldsBlock = endpointCode.match(/data\s*:\s*\{([^}]+)\}\s*,\s*success\s*:/i)?.[1] ?? "";
  const fields = [...fieldsBlock.matchAll(/(?:^|,)\s*([\w$]+)\s*\:\s*(ID|document\.referrer)/g)]
    .map((match) => [match[1], match[2]]);
  if (!endpoint || !fields.some(([, value]) => value === "ID")) return null;
  return {
    url: (id) => new URL(`${endpoint[1]}${encodeURIComponent(id)}${endpoint[2]}`, embedUrl).href,
    fields,
  };
}

function parseHlsAudioTracks(manifest, manifestUrl) {
  const tracks = [];
  for (const line of manifest.split(/\r?\n/)) {
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/\bTYPE=AUDIO\b/i.test(line)) continue;
    const attrs = {};
    const body = line.slice(line.indexOf(":") + 1);
    for (const match of body.matchAll(/([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/gi)) {
      attrs[match[1].toLowerCase()] = match[2].replace(/^"|"$/g, "");
    }
    const language = String(attrs.language ?? "").trim();
    const name = String(attrs.name ?? language).trim();
    const url = attrs.uri ? absoluteUrl(attrs.uri, manifestUrl) : "";
    if (!language && !name) continue;
    tracks.push({ language, name, url, group: attrs["group-id"] ?? null });
  }
  return tracks;
}

function isJapanese(language) {
  return /^(?:ja|jpn|jp|japanese)(?:[-_].*)?$/i.test(String(language ?? "").trim())
    || /japanese/i.test(String(language ?? ""));
}

function findMatchingTrack(tracks, requested) {
  const raw = String(requested ?? "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const norm = normalizeLanguageCode(raw);

  return tracks.find((track) => {
    const tLang = String(track.language ?? "").trim().toLowerCase();
    const tName = String(track.name ?? "").trim().toLowerCase();
    const tNorm = normalizeLanguageCode(tLang) || normalizeLanguageCode(tName);
    return tLang === lower || tName === lower || (norm && tNorm === norm);
  }) ?? null;
}

/**
 * Always prefers Hindi ('hin') by default when no explicit ?lang= is provided,
 * falling back to Japanese -> English -> first available language.
 */
function preferredLanguage(languages, audio, requestedLang = "") {
  if (requestedLang) {
    const matched = findMatchingTrack(languages, requestedLang);
    if (matched) return matched;
  }
  const hindi = findMatchingTrack(languages, "hin");
  if (hindi) return hindi;
  const jpn = findMatchingTrack(languages, "jpn");
  const eng = findMatchingTrack(languages, "eng");
  if (audio === "dub") return eng ?? jpn ?? languages[0] ?? null;
  return jpn ?? eng ?? languages[0] ?? null;
}

function pickDefaultLanguageCode(availableLanguages, requestedLang = "", audio = "sub") {
  if (requestedLang) {
    const normReq = normalizeLanguageCode(requestedLang);
    const matched = availableLanguages.find((l) => l.code === normReq || l.name.toLowerCase() === requestedLang.toLowerCase());
    if (matched) return matched.code;
  }
  if (availableLanguages.some((l) => l.code === "hin")) return "hin";
  if (audio === "dub") {
    return (availableLanguages.find((l) => l.code === "eng") ?? availableLanguages.find((l) => l.code === "jpn") ?? availableLanguages[0])?.code ?? null;
  }
  return (availableLanguages.find((l) => l.code === "jpn") ?? availableLanguages.find((l) => l.code === "eng") ?? availableLanguages[0])?.code ?? null;
}

function buildAvailableLanguages(ravokTracks, frames = []) {
  const seen = new Set();
  const list = [];
  for (const track of ravokTracks) {
    const entry = normalizeLanguageEntry(track.language, track.name);
    if (seen.has(entry.code)) continue;
    seen.add(entry.code);
    list.push(entry);
  }
  if (list.length > 0) {
    // Place Hindi first when available so UI pills & default match consistently
    list.sort((a, b) => (a.code === "hin" ? -1 : b.code === "hin" ? 1 : 0));
    return list;
  }

  for (const frame of frames) {
    for (const item of frame.languages ?? []) {
      const entry = normalizeLanguageEntry("", item.language);
      if (seen.has(entry.code)) continue;
      seen.add(entry.code);
      list.push(entry);
    }
  }
  list.sort((a, b) => (a.code === "hin" ? -1 : b.code === "hin" ? 1 : 0));
  return list;
}

async function episodePage(slug) {
  const cached = pageCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  return dedupeInflight(pageInflight, slug, async () => {
    const url = absoluteUrl(`/episode/${encodeURIComponent(slug)}/`);
    const data = { url, html: await requestText(url) };
    setBounded(pageCache, slug, { data, expiresAt: Date.now() + PAGE_TTL });
    return data;
  });
}

function isNonEmptyManifest(manifestText) {
  if (!manifestText || !manifestText.trimStart().startsWith("#EXTM3U")) return false;
  return manifestText.split(/\r?\n/).some((line) => {
    const t = line.trim();
    return t && !t.startsWith("#");
  });
}

async function tryResolvePlayerFrame(frame, pageUrl) {
  const embedHtml = await requestText(frame.url, { Referer: pageUrl });
  const scriptUrls = [...embedHtml.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)]
    .map((match) => absoluteUrl(match[1], frame.url))
    .filter((url) => url && new URL(url).origin === new URL(frame.url).origin)
    .filter((url) => !/\/(?:ro_redirect|remodal|jquery|devtools|gtag|ads)[^/]*\.js/i.test(url));

  let api = parseScriptRequest(embedHtml, frame.url);
  if (!api) {
    for (const sUrl of scriptUrls) {
      const cached = scriptApiCache.get(sUrl);
      if (cached && cached.expiresAt > Date.now()) {
        api = cached.api;
        break;
      }
    }
  }
  if (!api && scriptUrls.length) {
    // Prioritize scripts like scripts.php / player.js first
    const orderedScripts = [...scriptUrls].sort((a, b) =>
      (/scripts\.php|player/i.test(b) ? 1 : 0) - (/scripts\.php|player/i.test(a) ? 1 : 0)
    );
    const scriptTexts = await Promise.allSettled(
      orderedScripts.map(async (scriptUrl) => ({ scriptUrl, text: await requestText(scriptUrl, { Referer: frame.url }) }))
    );
    for (const res of scriptTexts) {
      if (res.status !== "fulfilled") continue;
      const parsed = parseScriptRequest(res.value.text, frame.url);
      if (parsed) {
        api = parsed;
        setBounded(scriptApiCache, res.value.scriptUrl, { api: parsed, expiresAt: Date.now() + 3600_000 });
        break;
      }
    }
  }
  if (!api) throw new Error(`${frame.server || "Player"} request could not be parsed`);

  const videoId = new URL(frame.url).pathname.split("/").filter(Boolean).at(-1);
  const body = new URLSearchParams();
  for (const [key, value] of api.fields) body.set(key, value === "ID" ? videoId : pageUrl);
  const raw = await requestText(api.url(videoId), {
    Referer: frame.url,
    Origin: new URL(frame.url).origin,
    Accept: "application/json, text/javascript, */*; q=0.01",
    "X-Requested-With": "XMLHttpRequest",
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
  }, { method: "POST", body });
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error(`${frame.server || "Player"} returned invalid source data`); }
  const manifestUrl = absoluteUrl(data?.videoSource ?? data?.securedLink, frame.url);
  if (!manifestUrl || data?.hls === false) throw new Error(`${frame.server || "Player"} did not return HLS`);

  const manifestResponse = await fetchWithRetry(manifestUrl, {
    headers: { "User-Agent": UA, Accept: "application/vnd.apple.mpegurl,*/*", Referer: frame.url },
  }, FAST_HTTP_TIMEOUT_MS, 1);
  const manifest = await manifestResponse.text();
  if (!manifestResponse.ok || !isNonEmptyManifest(manifest)) {
    throw new Error(`${frame.server || "Player"} manifest is invalid or empty (HTTP ${manifestResponse.status})`);
  }
  return { frame, manifestUrl, manifest };
}

async function resolveRavokSource(slug, preloadedPage = null) {
  const cached = sourceCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  return dedupeInflight(sourceInflight, slug, async () => {
    const page = preloadedPage ?? await episodePage(slug);
    const frames = parseServerFrames(page.html);
    const ravokFrames = frames.filter((item) => /ravok/i.test(new URL(item.url).hostname));
    const candidateFrames = [
      ...ravokFrames,
      ...frames.filter((item) => !/ravok/i.test(new URL(item.url).hostname) && !/player\.php/i.test(item.url)),
      ...ravokFrames.slice(0, 1),
    ];
    if (!candidateFrames.length) throw new Error("AnimeSalt episode has no playable HLS server");

    let resolvedFrame = null;
    let lastError = null;
    for (const frame of candidateFrames) {
      try {
        resolvedFrame = await tryResolvePlayerFrame(frame, page.url);
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!resolvedFrame) throw lastError ?? new Error("All AnimeSalt HLS mirrors failed");

    const { frame, manifestUrl, manifest } = resolvedFrame;
    const audioTracks = parseHlsAudioTracks(manifest, manifestUrl);
    const expires = Number(new URL(manifestUrl).searchParams.get("expires")) * 1000;
    const dataResult = {
      episodeUrl: page.url,
      embedUrl: frame.url,
      serverName: frame.server || "Ravok",
      manifestUrl,
      manifest,
      audioTracks,
      frames,
      allowedOrigins: new Set([new URL(manifestUrl).origin]),
      allowedResources: new Set(),
    };
    setBounded(sourceCache, slug, {
      data: dataResult,
      expiresAt: expires > Date.now() ? expires - 15_000 : Date.now() + SOURCE_TTL,
    });
    return dataResult;
  });
}

function streamUrl(baseOrReq, slug, audio, language, resource = "") {
  const base = typeof baseOrReq === "string" ? baseOrReq : getPublicBaseUrl(baseOrReq);
  const url = new URL(`/stream/animesalt/${encodeURIComponent(slug)}/${audio}`, base);
  if (language) url.searchParams.set("lang", language);
  if (resource) url.searchParams.set("resource", Buffer.from(resource).toString("base64url"));
  return url.href;
}

function rewriteManifest(manifest, source, baseUrl, publicBase, slug, audio, language) {
  const chosen = findMatchingTrack(source.audioTracks, language)
    ?? source.audioTracks.find((track) => track.language === language || track.name === language);
  const rewriteResource = (uri, trackLang = language) => {
    const target = new URL(uri, baseUrl);
    if (target.protocol !== "https:" || target.username || target.password || isBlockedWebAssetUrl(target, true)) {
      throw new Error("AnimeSalt returned an invalid media URL");
    }
    source.allowedOrigins.add(target.origin);
    source.allowedResources?.add(target.href);
    return streamUrl(publicBase, slug, audio, trackLang, target.href);
  };

  let seenHeader = false;
  const out = [];
  for (let line of manifest.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^#EXTM3U$/i.test(trimmed)) {
      if (seenHeader) continue;
      seenHeader = true;
      out.push("#EXTM3U");
      continue;
    }
    if (trimmed === "#") continue;

    if (/^#EXT-X-MEDIA:/i.test(line) && /\bTYPE=AUDIO\b/i.test(line)) {
      const attrs = {};
      for (const match of line.slice(line.indexOf(":") + 1).matchAll(/([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/gi)) {
        attrs[match[1].toLowerCase()] = match[2].replace(/^"|"$/g, "");
      }
      const chosenNorm = chosen ? normalizeLanguageCode(chosen.language || chosen.name) : "";
      const attrNorm = normalizeLanguageCode(attrs.language || attrs.name);
      const selected = chosen && (
        (chosenNorm && attrNorm && chosenNorm === attrNorm)
        || ((attrs.language || attrs.name) === (chosen.language || chosen.name) && (!attrs.name || attrs.name === chosen.name))
      );
      const defaultFlag = selected ? "YES" : "NO";
      line = /\bDEFAULT=(?:YES|NO)/i.test(line)
        ? line.replace(/\bDEFAULT=(?:YES|NO)/i, `DEFAULT=${defaultFlag}`)
        : `${line},DEFAULT=${defaultFlag}`;
      line = /\bAUTOSELECT=(?:YES|NO)/i.test(line)
        ? line.replace(/\bAUTOSELECT=(?:YES|NO)/i, "AUTOSELECT=YES")
        : `${line},AUTOSELECT=YES`;
      const trackLang = attrs.language || attrNorm || language;
      out.push(line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewriteResource(uri, trackLang)}"`));
      continue;
    }
    if (line.startsWith("#")) {
      out.push(line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${rewriteResource(uri)}"`));
      continue;
    }
    out.push(trimmed ? rewriteResource(trimmed) : line);
  }
  return out.join("\n");
}

function mediaResponse(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Range, Origin, Accept",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type, Accept-Ranges",
      "Cache-Control": status >= 400 ? "no-store, no-cache, must-revalidate" : "no-store",
      ...headers,
    },
  });
}

function isTransportStream(data) {
  const packetSize = 188;
  if (data.length < packetSize * 3) return false;
  for (let offset = 0; offset + packetSize <= data.length; offset += packetSize) {
    if (data[offset] !== 0x47) return false;
  }
  return true;
}

async function handleStream(request, rawSlug, rawAudio) {
  const slug = String(rawSlug ?? "").trim();
  const audio = String(rawAudio ?? "").trim().toLowerCase();
  if (!/^[a-z0-9-]+$/i.test(slug) || slug.length > 200) {
    return json({ success: false, error: "Invalid AnimeSalt episode slug" }, 400);
  }
  if (audio !== "sub" && audio !== "dub") {
    return json({ success: false, error: "Category must be 'sub' or 'dub'" }, 400);
  }

  const publicBase = getPublicBaseUrl(request);
  const requestUrl = new URL(request.url, publicBase);
  const rawLang = (requestUrl.searchParams.get("lang") ?? "").trim();
  if (rawLang && !/^[a-z0-9_-]{1,32}$/i.test(rawLang)) {
    return json({ success: false, error: "Invalid lang parameter" }, 400);
  }

  const resourceParam = requestUrl.searchParams.get("resource") ?? "";
  try {
    const streamMeta = await dedupeInflight(
      streamInflight,
      `meta:${slug}:${audio}:${rawLang || "default"}`,
      async () => {
        const resolved = await resolveRavokSource(slug);
        const availableLanguages = buildAvailableLanguages(resolved.audioTracks, resolved.frames);
        const track = rawLang
          ? findMatchingTrack(resolved.audioTracks, rawLang)
          : preferredLanguage(resolved.audioTracks, audio);
        if (!track) {
          const errMsg = rawLang
            ? `Requested AnimeSalt audio track '${rawLang}' is unavailable`
            : "Requested AnimeSalt audio track is unavailable";
          const err = new Error(errMsg);
          err.status = 404;
          err.availableLanguages = availableLanguages;
          throw err;
        }
        const code = normalizeLanguageCode(track.language || track.name) || track.language || track.name;
        return { source: resolved, selected: track, selectedCode: code };
      }
    ).catch((err) => {
      if (err?.status === 404) {
        return { earlyResponse: json({ success: false, error: err.message, availableLanguages: err.availableLanguages ?? [] }, 404) };
      }
      throw err;
    });
    if (streamMeta.earlyResponse) return streamMeta.earlyResponse;
    const { source, selectedCode } = streamMeta;

    const manifestCacheKey = `${publicBase}:${slug}:${audio}:${selectedCode}:${resourceParam || "master"}`;
    const cachedManifest = !request.headers.get("range") && request.method === "GET"
      ? manifestCache.get(manifestCacheKey)
      : null;
    if (cachedManifest && cachedManifest.expiresAt > Date.now()) {
      return mediaResponse(cachedManifest.body, 200, {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "X-Stream-Cache": "HIT",
      });
    }

    // Master manifest is already fetched inside resolveRavokSource — rewrite and serve immediately
    if (!resourceParam && source.manifest && request.method === "GET") {
      const rewritten = rewriteManifest(source.manifest, source, source.manifestUrl, publicBase, slug, audio, selectedCode);
      setBounded(manifestCache, manifestCacheKey, { body: rewritten, expiresAt: Date.now() + MANIFEST_CACHE_TTL });
      return mediaResponse(rewritten, 200, {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "X-Stream-Cache": "SOURCE",
      });
    }

    let upstreamUrl = source.manifestUrl;
    let targetObj = new URL(upstreamUrl);
    if (resourceParam) {
      let target;
      try { target = new URL(Buffer.from(resourceParam, "base64url").toString("utf8")); }
      catch { return json({ success: false, error: "Invalid media URL" }, 400); }
      const isAllowedFromManifest = Boolean(source.allowedResources?.has(target.href));
      if (
        target.protocol !== "https:"
        || (!source.allowedOrigins.has(target.origin) && !isObfuscatedMediaCdnUrl(target) && !isAllowedFromManifest)
        || target.username
        || target.password
        || isBlockedWebAssetUrl(target, isAllowedFromManifest)
      ) {
        return json({ success: false, error: "Invalid or non-media resource URL" }, 400);
      }
      upstreamUrl = target.href;
      targetObj = target;
    }

    const isAsCdn = /^as-cdn\d*\.[a-z0-9-]+$/i.test(targetObj.hostname);
    let embedOrigin = "https://ravok.buzz";
    try { embedOrigin = new URL(source.embedUrl).origin; } catch {}
    const headers = isAsCdn
      ? { "User-Agent": UA, Accept: "*/*", Origin: embedOrigin }
      : { "User-Agent": UA, Accept: "*/*", Referer: source.embedUrl };
    const range = request.headers.get("range");
    if (range) headers.Range = range;

    // Deduplicate concurrent manifest / cold upstream requests so hls.js retries share one fetch
    const isLikelyManifest = request.method === "GET" && !range && (!resourceParam || /\.m3u8(?:$|\?)/i.test(upstreamUrl));
    if (isLikelyManifest) {
      const result = await dedupeInflight(streamInflight, `fetch:${manifestCacheKey}`, async () => {
        const up = await fetchWithRetry(upstreamUrl, { method: "GET", headers }, 6000, 1);
        if (!up.ok) {
          return { errorStatus: up.status >= 400 ? up.status : 502 };
        }
        const rawBuf = Buffer.from(await up.arrayBuffer());
        const txt = rawBuf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
        if (txt.startsWith("#EXTM3U")) {
          const rewritten = rewriteManifest(txt, source, upstreamUrl, publicBase, slug, audio, selectedCode);
          setBounded(manifestCache, manifestCacheKey, { body: rewritten, expiresAt: Date.now() + MANIFEST_CACHE_TTL });
          return { isManifest: true, body: rewritten };
        }
        return { isManifest: false, raw: rawBuf, txt, up };
      });
      if (result.errorStatus) {
        return json({ success: false, error: `AnimeSalt media request failed (HTTP ${result.errorStatus})` }, result.errorStatus);
      }
      if (result.isManifest) {
        return mediaResponse(result.body, 200, { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8" });
      }
      const { raw, txt, up } = result;
      const upstreamType = up.headers.get("content-type");
      const isObfuscatedSegment = isObfuscatedMediaCdnUrl(targetObj);
      const looksLikeTs = isTransportStream(raw)
        || raw[0] === 0x47
        || (isObfuscatedSegment && raw.length > 0 && !txt.startsWith("<") && !txt.startsWith("{"));
      const upAcceptRanges = up.headers.get("accept-ranges") || "";
      const responseHeaders = {
        "Content-Type": looksLikeTs
          ? "video/mp2t"
          : /\.aac(?:$|\?)/i.test(upstreamUrl)
            ? "audio/aac"
            : upstreamType ?? "application/octet-stream",
        "Accept-Ranges": upAcceptRanges && upAcceptRanges !== "none" ? upAcceptRanges : "bytes",
        "Cache-Control": (looksLikeTs || isObfuscatedSegment || /\.(?:ts|m4s|aac)(?:$|\?)/i.test(upstreamUrl))
          ? "public, max-age=86400, immutable"
          : "private, max-age=60",
      };
      for (const name of ["content-range", "content-length", "etag", "last-modified"]) {
        const value = up.headers.get(name);
        if (value) responseHeaders[name] = value;
      }
      return mediaResponse(raw, up.status, responseHeaders);
    }

    const upstream = await fetchWithRetry(upstreamUrl, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
    }, resourceParam ? 25_000 : 6000, 1);
    if (!upstream.ok) {
      return json({ success: false, error: `AnimeSalt media request failed (HTTP ${upstream.status})` }, upstream.status >= 400 ? upstream.status : 502);
    }

    const isObfuscatedSegment = isObfuscatedMediaCdnUrl(targetObj);
    if (request.method === "HEAD") {
      const isHeadManifest = upstreamUrl.toLowerCase().includes(".m3u8");
      const headType = isHeadManifest
        ? "application/vnd.apple.mpegurl; charset=utf-8"
        : isObfuscatedSegment
          ? "video/mp2t"
          : upstream.headers.get("content-type") ?? "application/octet-stream";
      const upAcceptRanges = upstream.headers.get("accept-ranges") || "";
      const headHeaders = {
        "Content-Type": headType,
        "Cache-Control": isHeadManifest ? "no-store" : "public, max-age=86400, immutable",
        ...(!isHeadManifest ? { "Accept-Ranges": upAcceptRanges && upAcceptRanges !== "none" ? upAcceptRanges : "bytes" } : {}),
      };
      const cl = upstream.headers.get("content-length");
      if (cl && !isHeadManifest) headHeaders["Content-Length"] = cl;
      return mediaResponse(null, upstream.status, headHeaders);
    }

    if (resourceParam && !upstreamUrl.toLowerCase().includes(".m3u8") && upstream.body && typeof upstream.body.getReader === "function") {
      const reader = upstream.body.getReader();
      const firstRead = await reader.read();
      const firstBuf = firstRead.done || !firstRead.value ? Buffer.alloc(0) : Buffer.from(firstRead.value);
      const firstText = firstBuf.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart();

      if (firstText.startsWith("#EXTM3U")) {
        const chunks = [firstBuf];
        while (true) {
          const next = await reader.read();
          if (next.done || !next.value) break;
          chunks.push(Buffer.from(next.value));
        }
        const fullText = Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "").trimStart();
        const rewritten = rewriteManifest(fullText, source, upstreamUrl, publicBase, slug, audio, selectedCode);
        setBounded(manifestCache, manifestCacheKey, { body: rewritten, expiresAt: Date.now() + MANIFEST_CACHE_TTL });
        return mediaResponse(rewritten, 200, { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8" });
      }

      const upstreamType = upstream.headers.get("content-type");
      const looksLikeTs = isTransportStream(firstBuf)
        || firstBuf[0] === 0x47
        || (isObfuscatedSegment && firstBuf.length > 0 && !firstText.startsWith("<") && !firstText.startsWith("{"));
      const upAcceptRanges = upstream.headers.get("accept-ranges") || "";
      const responseHeaders = {
        "Content-Type": looksLikeTs
          ? "video/mp2t"
          : /\.aac(?:$|\?)/i.test(upstreamUrl)
            ? "audio/aac"
            : upstreamType ?? "application/octet-stream",
        "Accept-Ranges": upAcceptRanges && upAcceptRanges !== "none" ? upAcceptRanges : "bytes",
        "Cache-Control": (looksLikeTs || isObfuscatedSegment || /\.(?:ts|m4s|aac)(?:$|\?)/i.test(upstreamUrl))
          ? "public, max-age=86400, immutable"
          : "private, max-age=60",
      };
      for (const name of ["content-range", "etag", "last-modified", "content-length"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders[name] = value;
      }

      const bodyStream = new ReadableStream({
        start(controller) {
          if (firstBuf.length > 0) controller.enqueue(firstBuf);
        },
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done || !value) {
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          return reader.cancel().catch(() => {});
        },
      });
      return mediaResponse(bodyStream, upstream.status, responseHeaders);
    }

    const raw = Buffer.from(await upstream.arrayBuffer());
    const text = raw.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (text.startsWith("#EXTM3U")) {
      const rewritten = rewriteManifest(text, source, upstreamUrl, publicBase, slug, audio, selectedCode);
      setBounded(manifestCache, manifestCacheKey, { body: rewritten, expiresAt: Date.now() + MANIFEST_CACHE_TTL });
      return mediaResponse(rewritten, 200, { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8" });
    }

    const upstreamType = upstream.headers.get("content-type");
    const looksLikeTs = isTransportStream(raw)
      || raw[0] === 0x47
      || (isObfuscatedSegment && raw.length > 0 && !text.startsWith("<") && !text.startsWith("{"));
    const responseHeaders = {
      "Content-Type": looksLikeTs
        ? "video/mp2t"
        : /\.aac(?:$|\?)/i.test(upstreamUrl)
          ? "audio/aac"
          : upstreamType ?? "application/octet-stream",
      "Cache-Control": (looksLikeTs || isObfuscatedSegment || /\.(?:ts|m4s|aac)(?:$|\?)/i.test(upstreamUrl))
        ? "public, max-age=86400, immutable"
        : "private, max-age=60",
    };
    for (const name of ["content-range", "accept-ranges", "etag", "last-modified"]) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders[name] = value;
    }
    return mediaResponse(raw, upstream.status, responseHeaders);
  } catch (error) {
    return json({ success: false, error: error.message }, error.status ?? 502);
  }
}

async function supportsAudio(episode) {
  try {
    const page = await episodePage(episode.slug);
    const frames = parseServerFrames(page.html);
    let source = null;
    try {
      source = await resolveRavokSource(episode.slug, page);
    } catch {}
    const availableLanguages = buildAvailableLanguages(source?.audioTracks ?? [], frames);
    if (source?.audioTracks?.length) {
      return {
        sub: true,
        dub: source.audioTracks.some((track) => !isJapanese(track.language) && !isJapanese(track.name)),
        availableLanguages,
      };
    }
    const languages = frames.flatMap((frame) => frame.languages.map((item) => item.language));
    if (languages.length) {
      return {
        sub: true,
        dub: languages.some((language) => !isJapanese(language)),
        availableLanguages,
      };
    }
    return { sub: true, dub: true, availableLanguages: [] };
  } catch {
    return { sub: true, dub: true, availableLanguages: [] };
  }
}

export async function getEpisodes(anilistId, ctx = {}) {
  const media = ctx.media ?? await getMedia(anilistId);
  const series = await resolveSeries(anilistId, { ...ctx, media });
  const firstEpisode = series.episodes[0];
  // Only inspect first episode audio when not doing fast-single-episode lookup
  const availability = ctx.skipAudioProbe
    ? { sub: true, dub: true, availableLanguages: [] }
    : firstEpisode
      ? await supportsAudio(firstEpisode)
      : { sub: false, dub: false, availableLanguages: [] };
  const sub = [];
  const dub = [];
  for (const episode of series.episodes) {
    const meta = episodeMeta(episode.number, ctx);
    const base = {
      number: episode.number,
      sourceNumber: episode.sourceNumber ? `${episode.providerSeason}x${episode.sourceNumber}` : episode.slug,
      title: meta.title ?? episode.title ?? `Episode ${episode.number}`,
      duration: meta.duration,
      filler: meta.filler,
      uncensored: false,
      description: meta.description,
      image: meta.image ?? episode.image ?? null,
      airDate: meta.airDate,
    };
    if (availability.sub) sub.push({
      id: `watch/animesalt/${anilistId}/sub/animesalt-${episode.slug}`,
      ...base,
      audio: "sub",
    });
    if (availability.dub) dub.push({
      id: `watch/animesalt/${anilistId}/dub/animesalt-${episode.slug}`,
      ...base,
      audio: "dub",
    });
  }
  return {
    meta: {
      id: series.slug,
      title: series.title,
      source: "animesalt",
      numbering: "aniList-installment",
      defaultLanguage: pickDefaultLanguageCode(availability.availableLanguages ?? []),
      availableLanguages: availability.availableLanguages ?? [],
    },
    episodes: { sub, dub },
  };
}

function buildStreamsByLanguage(requestUrl, slug, audio, availableLanguages) {
  const map = {};
  for (const lang of availableLanguages) {
    map[lang.code] = streamUrl(requestUrl, slug, audio, lang.code);
  }
  return map;
}

async function resolveEpisodeLanguages(slug) {
  const cacheKey = `np:animesalt-langs:${slug}`;
  const mem = langMemCache.get(cacheKey);
  if (mem && mem.expiresAt > Date.now()) return mem.data;

  const cached = await getAsync(cacheKey);
  if (isFresh(cached)) {
    setBounded(langMemCache, cacheKey, { data: cached.data, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
    return cached.data;
  }

  const page = await episodePage(slug);
  const frames = parseServerFrames(page.html);
  let ravok = null;
  try { ravok = await resolveRavokSource(slug, page); } catch {}
  const availableLanguages = buildAvailableLanguages(ravok?.audioTracks ?? [], frames);
  const result = { availableLanguages, hasRavok: Boolean(ravok?.audioTracks?.length) };
  if (availableLanguages.length > 0) {
    setBounded(langMemCache, cacheKey, { data: result, expiresAt: Date.now() + ANIMESALT_STATIC_TTL });
    await setAsync(cacheKey, result, ANIMESALT_STATIC_TTL);
  }
  return result;
}

export async function getLanguages(rawEpisodeId, requestUrl, category = "sub") {
  const slug = extractSlugFromInput(rawEpisodeId);
  if (!slug) {
    throw Object.assign(
      new Error("Invalid or missing AnimeSalt episodeId. Expected e.g. 'watch/animesalt/151807/sub/animesalt-solo-leveling-1x1' or 'solo-leveling-1x1'"),
      { status: 400 }
    );
  }
  const audio = String(category || "sub").toLowerCase();
  if (audio !== "sub" && audio !== "dub") {
    throw Object.assign(new Error("category must be 'sub' or 'dub'"), { status: 400 });
  }

  const { availableLanguages } = await resolveEpisodeLanguages(slug);
  if (!availableLanguages.length) {
    throw Object.assign(new Error(`No audio languages found for AnimeSalt episode '${slug}'`), { status: 404 });
  }

  const defaultLangCode = pickDefaultLanguageCode(availableLanguages, "", audio);
  const defaultLanguageInfo = availableLanguages.find((l) => l.code === defaultLangCode) ?? availableLanguages[0];

  return {
    success: true,
    data: {
      episodeId: `animesalt-${slug}`,
      slug,
      defaultLanguage: defaultLangCode,
      defaultLanguageInfo,
      availableLanguages,
      streamsByLanguage: buildStreamsByLanguage(requestUrl, slug, audio, availableLanguages),
    },
  };
}

async function tryExtractSecondaryMirrors(frames, pageUrl, audio, preferredCode) {
  const candidates = [];
  for (const frame of frames) {
    if (/ravok/i.test(new URL(frame.url).hostname)) continue;
    for (const v of frame.languages ?? []) {
      const norm = normalizeLanguageEntry("", v.language);
      candidates.push({ url: v.url, server: frame.server, norm, frame });
    }
    if (!frame.languages?.length) {
      candidates.push({ url: frame.url, server: frame.server, norm: null, frame });
    }
  }
  // Prefer Hindi or requested language first, then other matching extractors
  candidates.sort((a, b) => {
    const aScore = a.norm?.code === preferredCode ? 2 : a.norm?.code === "hin" ? 1 : 0;
    const bScore = b.norm?.code === preferredCode ? 2 : b.norm?.code === "hin" ? 1 : 0;
    return bScore - aScore;
  });

  const extractable = candidates.filter((c) => findVideoExtractor(c.url)).slice(0, 4);
  if (!extractable.length) return [];

  const settled = await Promise.allSettled(extractable.map(async (item) => {
    const extractor = findVideoExtractor(item.url);
    const extracted = await withTimeout(
      () => extractor.extract(item.url, { userAgent: UA, referer: pageUrl }),
      FAST_HTTP_TIMEOUT_MS,
      `AnimeSalt mirror ${extractor.name}`
    );
    return (Array.isArray(extracted) ? extracted : []).map((src) => {
      const obj = typeof src === "string" ? { url: src, type: "hls" } : src;
      return {
        ...obj,
        server: obj.server || item.server || extractor.name,
        referer: obj.referer || `${new URL(item.url).origin}/`,
        language: item.norm?.name || null,
        languageCode: item.norm?.code || null,
      };
    });
  }));

  const results = [];
  for (const r of settled) {
    if (r.status === "fulfilled") results.push(...r.value.filter((x) => x?.url));
  }
  return results;
}

async function handleWatch(request, anilistId, audio, slugOrNumber) {
  if (audio !== "sub" && audio !== "dub") return json({ error: "audio must be sub or dub" }, 400);
  const publicBase = getPublicBaseUrl(request);
  const requestUrl = new URL(request.url, publicBase);
  const requestedLang = (requestUrl.searchParams.get("lang") ?? "").trim();

  const media = await getMedia(anilistId);
  const series = await resolveSeries(anilistId, { media });
  const rawToken = String(slugOrNumber ?? "").trim().replace(/^animesalt-/i, "");
  const episode = /^\d+(?:\.\d+)?$/.test(rawToken)
    ? series.episodes.find((item) => Number(item.number) === Number(rawToken))
    : series.episodes.find((item) => item.slug === rawToken);
  if (!episode) return json({ error: `AnimeSalt episode ${slugOrNumber} does not match AniList ${anilistId}` }, 404);
  const slug = episode.slug;
  const page = await episodePage(slug);
  const frames = parseServerFrames(page.html);
  let ravok;
  try { ravok = await resolveRavokSource(slug, page); } catch {}

  const ravokTracks = ravok?.audioTracks ?? [];
  const availableLanguages = buildAvailableLanguages(ravokTracks, frames);
  const streamsByLanguage = buildStreamsByLanguage(publicBase, slug, audio, availableLanguages);

  const activeRavok = preferredLanguage(
    ravokTracks.map((track) => ({ ...track, language: track.language || track.name })),
    audio,
    requestedLang
  );
  const defaultLanguage = activeRavok
    ? normalizeLanguageEntry(activeRavok.language, activeRavok.name).code
    : pickDefaultLanguageCode(availableLanguages, requestedLang, audio);
  const defaultLanguageInfo = availableLanguages.find((l) => l.code === defaultLanguage) ?? availableLanguages[0] ?? null;

  const hlsTrackPool = [];
  if (activeRavok) hlsTrackPool.push(activeRavok);
  for (const t of ravokTracks) {
    const norm = normalizeLanguageEntry(t.language, t.name);
    if (!hlsTrackPool.some((x) => normalizeLanguageEntry(x.language, x.name).code === norm.code)) {
      hlsTrackPool.push(t);
    }
  }

  const streams = [];
  for (const track of hlsTrackPool) {
    const norm = normalizeLanguageEntry(track.language, track.name);
    const isCurrentActive = Boolean(defaultLanguage && defaultLanguage === norm.code);
    streams.push({
      url: streamUrl(publicBase, slug, audio, norm.code),
      type: "hls",
      isM3U8: true,
      server: ravok?.serverName || "MyStream",
      referer: `${publicBase}/`,
      priority: 5,
      isActive: isCurrentActive,
      language: norm.name,
      languageCode: norm.code,
      ...(isCurrentActive ? { defaultLanguage, defaultLanguageInfo, availableLanguages, streamsByLanguage } : { availableLanguages }),
    });
  }

  // Secondary mirror extractor fallback when Ravok fails or returns 0 HLS tracks
  if (streams.length === 0) {
    const mirrorStreams = await tryExtractSecondaryMirrors(frames, page.url, audio, defaultLanguage);
    for (const ms of mirrorStreams) {
      if (ms.type === "embed") continue;
      const isHls = ms.type === "hls" || /\.m3u8(?:$|\?)/i.test(ms.url || "");
      if (!isHls) continue;
      const isFirst = streams.length === 0;
      streams.push({
        url: ms.url,
        type: "hls",
        isM3U8: true,
        server: ms.server,
        referer: ms.referer,
        subtitles: ms.subtitles ?? [],
        priority: 4,
        isActive: isFirst,
        ...(ms.language ? { language: ms.language, languageCode: ms.languageCode } : {}),
        ...(isFirst ? { defaultLanguage, defaultLanguageInfo, availableLanguages, streamsByLanguage } : { availableLanguages }),
      });
    }
  }

  // Keep embed iframes strictly out of `streams` so primary playback always receives direct HLS (.m3u8)
  const embeds = [];
  const ravokFrame = frames.find((frame) => /ravok/i.test(new URL(frame.url).hostname));
  if (ravokFrame && ravokTracks.length) {
    embeds.push({
      url: ravokFrame.url,
      type: "embed",
      server: ravokFrame.server || "Ravok",
      referer: page.url,
      priority: 2,
      ...(defaultLanguageInfo ? { language: defaultLanguageInfo.name, languageCode: defaultLanguageInfo.code } : {}),
      availableLanguages,
    });
  }

  for (const frame of frames) {
    if (frame === ravokFrame) continue;
    const variants = frame.languages;
    if (variants.length) {
      for (const variant of variants) {
        const norm = normalizeLanguageEntry("", variant.language);
        embeds.push({
          url: variant.url,
          type: "embed",
          server: frame.server,
          referer: page.url,
          priority: 1,
          language: norm.name,
          languageCode: norm.code,
          availableLanguages,
        });
      }
    } else {
      embeds.push({
        url: frame.url,
        type: "embed",
        server: frame.server,
        referer: page.url,
        priority: 1,
      });
    }
  }

  if (streams.length === 0) {
    return json({
      anilistId: Number(anilistId),
      episode: Number(episode.number),
      providerEpisode: episode.number,
      audio,
      error: `AnimeSalt returned no direct HLS (.m3u8) streams for AniList ${anilistId} ep ${episode.number}`,
      embeds,
    }, 404);
  }

  streams.sort((a, b) => Number(Boolean(b.isActive)) - Number(Boolean(a.isActive)) || (b.priority - a.priority));
  const primaryHls = streams.find((s) => s.isActive) ?? streams[0];

  // Pre-warm rewritten master manifest (plus default variant in background) so player avoids cold latency
  if (ravok?.manifest && defaultLanguage) {
    try {
      const masterCacheKey = `${publicBase}:${slug}:${audio}:${defaultLanguage}:master`;
      const rewrittenMaster = rewriteManifest(ravok.manifest, ravok, ravok.manifestUrl, publicBase, slug, audio, defaultLanguage);
      setBounded(manifestCache, masterCacheKey, { body: rewrittenMaster, expiresAt: Date.now() + MANIFEST_CACHE_TTL });
      // Background pre-warm first variant playlist URI if any
      const firstVariantLine = ravok.manifest.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith("#"));
      if (firstVariantLine) {
        const variantTarget = new URL(firstVariantLine.trim(), ravok.manifestUrl);
        const variantResource = Buffer.from(variantTarget.href).toString("base64url");
        const variantKey = `${publicBase}:${slug}:${audio}:${defaultLanguage}:${variantResource}`;
        if (!manifestCache.get(variantKey)) {
          setImmediate(() => {
            dedupeInflight(streamInflight, `fetch:${variantKey}`, async () => {
              const isAsCdn = /^as-cdn\d*\.[a-z0-9-]+$/i.test(variantTarget.hostname);
              let embedOrigin = "https://ravok.buzz";
              try { embedOrigin = new URL(ravok.embedUrl).origin; } catch {}
              const headers = isAsCdn
                ? { "User-Agent": UA, Accept: "*/*", Origin: embedOrigin }
                : { "User-Agent": UA, Accept: "*/*", Referer: ravok.embedUrl };
              const up = await fetchWithRetry(variantTarget.href, { method: "GET", headers }, 9000, 0);
              if (!up.ok) return { errorStatus: up.status };
              const txt = (await up.text()).replace(/^\uFEFF/, "").trimStart();
              if (!txt.startsWith("#EXTM3U")) return { isManifest: false };
              const rewritten = rewriteManifest(txt, ravok, variantTarget.href, publicBase, slug, audio, defaultLanguage);
              setBounded(manifestCache, variantKey, { body: rewritten, expiresAt: Date.now() + MANIFEST_CACHE_TTL });
              return { isManifest: true, body: rewritten };
            }).catch(() => {});
          });
        }
      }
    } catch {
      // Non-fatal background warm failure
    }
  }

  return json({
    anilistId: Number(anilistId),
    episode: Number(episode.number),
    providerEpisode: episode.number,
    audio,
    url: primaryHls?.url || "",
    isM3U8: true,
    defaultLanguage,
    defaultLanguageInfo,
    availableLanguages,
    streamsByLanguage,
    streams,
    embeds,
  });
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
          "Access-Control-Allow-Headers": "Range, Origin, Accept",
        },
      });
    }
    const url = new URL(request.url);
    const streamMatch = url.pathname.match(/^\/stream\/animesalt\/([^/]+)\/([^/]+)\/?$/i);
    if (streamMatch) return handleStream(request, streamMatch[1], streamMatch[2]);

    const langMatch = url.pathname.match(/^\/api\/animesalt\/languages(?:\/(.+))?\/?$/i);
    if (langMatch) {
      try {
        const epParam = langMatch[1] || url.searchParams.get("episodeId") || "";
        const category = url.searchParams.get("category") || url.searchParams.get("audio") || "sub";
        return json(await getLanguages(epParam, getPublicBaseUrl(request), category));
      } catch (error) {
        return json({ success: false, error: error.message }, error.status ?? 500);
      }
    }

    const watchMatch = url.pathname.match(/^\/watch\/animesalt\/(\d+)\/(sub|dub)\/(?:animesalt-)?([a-z0-9-]+)\/?$/i);
    try {
      if (watchMatch) return await handleWatch(request, watchMatch[1], watchMatch[2], watchMatch[3]);
      const episodesMatch = url.pathname.match(/^\/episodes\/animesalt\/(\d+)\/?$/i);
      if (episodesMatch) return json(await getEpisodes(Number(episodesMatch[1])));
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error.message, "Raw-ERROR": error.rawBody ?? null, stack: error.stack }, error.status ?? 500);
    }
  },
};

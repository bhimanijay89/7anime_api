import { getMedia } from "../core/anilist.js";
import { dedupeInflight, fetchWithRetry, fetchWithTimeout } from "../core/http.js";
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

const LANGUAGE_INFO = {
  jpn: { code: "jpn", name: "Japanese" },
  eng: { code: "eng", name: "English" },
  hin: { code: "hin", name: "Hindi" },
  tam: { code: "tam", name: "Tamil" },
  tel: { code: "tel", name: "Telugu" },
  mal: { code: "mal", name: "Malayalam" },
  kan: { code: "kan", name: "Kannada" },
  ben: { code: "ben", name: "Bengali" },
  mar: { code: "mar", name: "Marathi" },
  kor: { code: "kor", name: "Korean" },
  zho: { code: "zho", name: "Chinese" },
  spa: { code: "spa", name: "Spanish" },
  fre: { code: "fra", name: "French" },
  fra: { code: "fra", name: "French" },
  deu: { code: "deu", name: "German" },
  por: { code: "por", name: "Portuguese" },
  ita: { code: "ita", name: "Italian" },
  rus: { code: "rus", name: "Russian" },
  ara: { code: "ara", name: "Arabic" },
  ind: { code: "ind", name: "Indonesian" },
};

const LANGUAGE_ALIASES = {
  ja: "jpn", jp: "jpn", jpn: "jpn", japanese: "jpn",
  en: "eng", eng: "eng", english: "eng",
  hi: "hin", hin: "hin", hindi: "hin",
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
  const name = cleanName && cleanName.toLowerCase() !== code
    ? cleanName
    : known?.name ?? (cleanName || (code ? code.toUpperCase() : "Unknown"));
  return {
    name,
    code: code || name.toLowerCase().replace(/[^a-z0-9]+/g, ""),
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

async function requestText(url, headers = {}, options = {}) {
  const response = await fetchWithRetry(url, {
    ...options,
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/json,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      ...headers,
    },
  }, 6000, 1);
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
    const results = parseSearchResults(await fetchHtml(url.href));
    setBounded(searchCache, key, { results, expiresAt: Date.now() + SEARCH_TTL }, 160);
    return results.map((item) => ({ ...item }));
  });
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
      }, 6000);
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
    if (!post || !Number.isInteger(season) || season < 0) continue;
    options.push({ season, post, label, count });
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

async function loadSeries(candidate) {
  const pageUrl = absoluteUrl(`/series/${encodeURIComponent(candidate.slug)}/`);
  const html = await fetchHtml(pageUrl);
  const pageTitle = stripTags(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "")
    || candidate.title;
  let options = parseSeasonOptions(html);
  if (!options.length) options = [{ season: 0, post: "", label: pageTitle, count: 0 }];
  const ajax = ajaxDetails(html);
  const settled = await Promise.allSettled(options.map(async (option) => ({
    ...option,
    episodes: await fetchSeasonEpisodes(option, ajax, pageUrl, html),
  })));
  const lists = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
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
    const broadQueries = titles.slice(0, 6).map(baseSearchTitle).filter(Boolean);
    const queries = [...new Set([...broadQueries, ...buildTitleSearchQueries(titles, 18)])].slice(0, 24);
    const candidates = new Map();
    for (let index = 0; index < queries.length; index += 6) {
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
          && titleIdentityScore(titles, ct) >= 0.92;
      });
      if (hasExact || (candidates.size >= 8 && index >= 5)) break;
    }
    const ranked = [...candidates.values()].map((candidate) => {
      const candidateTitles = [candidate.title, candidate.slug.replace(/-/g, " ")];
      if (titleMarkersConflict(titles, candidateTitles, media.format, { allowMissing: true })) return null;
      const score = titleIdentityScore(titles, candidateTitles);
      const baseScore = titleIdentityScore(titles.map(baseSearchTitle).filter(Boolean), candidateTitles);
      return { candidate, score, baseScore };
    }).filter((item) => item && item.score >= 0.52 && item.baseScore >= 0.75)
      .sort((left, right) => right.baseScore - left.baseScore || right.score - left.score);
    const expected = expectedCount(media, ctx.anizip);
    let relationOffset = null;
    try { relationOffset = await fullPrequelOffset(anilistId, media); } catch {}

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
  const fields = [...fieldsBlock.matchAll(/(?:^|,)\s*([\w$]+)\s*:\s*(ID|document\.referrer)/g)]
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

function filterLanguages(languages, audio) {
  return languages.filter((item) => {
    const japanese = isJapanese(item.language) || isJapanese(item.name);
    return audio === "sub" ? japanese : !japanese;
  });
}

function preferredLanguage(languages, audio, requestedLang = "") {
  if (requestedLang) {
    const matched = findMatchingTrack(languages, requestedLang);
    if (matched) return matched;
  }
  const eligible = filterLanguages(languages, audio);
  if (audio === "sub") return eligible.find((item) => isJapanese(item.language) || isJapanese(item.name)) ?? languages[0] ?? null;
  return eligible.find((item) => /^(?:en|eng|english)(?:[-_].*)?$/i.test(`${item.language} ${item.name}`))
    ?? eligible[0]
    ?? languages[0]
    ?? null;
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

function buildAvailableLanguages(ravokTracks, frames = []) {
  const seen = new Set();
  const list = [];
  for (const track of ravokTracks) {
    const entry = normalizeLanguageEntry(track.language, track.name);
    if (seen.has(entry.code)) continue;
    seen.add(entry.code);
    list.push(entry);
  }
  if (list.length > 0) return list;

  for (const frame of frames) {
    for (const item of frame.languages ?? []) {
      const entry = normalizeLanguageEntry("", item.language);
      if (seen.has(entry.code)) continue;
      seen.add(entry.code);
      list.push(entry);
    }
  }
  return list;
}

async function episodePage(slug) {
  const cached = pageCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  return dedupeInflight(pageInflight, slug, async () => {
    const url = absoluteUrl(`/episode/${encodeURIComponent(slug)}/`);
    const data = { url, html: await fetchHtml(url) };
    setBounded(pageCache, slug, { data, expiresAt: Date.now() + PAGE_TTL });
    return data;
  });
}

async function resolveRavokSource(slug, preloadedPage = null) {
  const cached = sourceCache.get(slug);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  return dedupeInflight(sourceInflight, slug, async () => {
    const page = preloadedPage ?? await episodePage(slug);
    const frames = parseServerFrames(page.html);
    const frame = frames.find((item) => /ravok/i.test(new URL(item.url).hostname));
    if (!frame) throw new Error("AnimeSalt episode has no Ravok server");
    const embedHtml = await requestText(frame.url, { Referer: page.url });
    const scriptUrls = [...embedHtml.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)]
      .map((match) => absoluteUrl(match[1], frame.url))
      .filter((url) => url && new URL(url).origin === new URL(frame.url).origin);

    const scriptTexts = await Promise.allSettled(
      scriptUrls.map((scriptUrl) => requestText(scriptUrl, { Referer: frame.url }))
    );
    let api = null;
    for (const res of scriptTexts) {
      if (res.status !== "fulfilled") continue;
      api = parseScriptRequest(res.value, frame.url);
      if (api) break;
    }
    if (!api) throw new Error("AnimeSalt Ravok player request could not be parsed");

    const videoId = new URL(frame.url).pathname.split("/").filter(Boolean).at(-1);
    const body = new URLSearchParams();
    for (const [key, value] of api.fields) body.set(key, value === "ID" ? videoId : page.url);
    const raw = await requestText(api.url(videoId), {
      Referer: frame.url,
      Origin: new URL(frame.url).origin,
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    }, { method: "POST", body });
    let data;
    try { data = JSON.parse(raw); } catch { throw new Error("AnimeSalt Ravok returned invalid source data"); }
    const manifestUrl = absoluteUrl(data?.videoSource ?? data?.securedLink, frame.url);
    if (!manifestUrl || data?.hls === false) throw new Error("AnimeSalt Ravok did not return HLS");
    const manifestResponse = await fetchWithTimeout(manifestUrl, {
      headers: { "User-Agent": UA, Accept: "application/vnd.apple.mpegurl,*/*", Referer: frame.url },
    }, 8000);
    const manifest = await manifestResponse.text();
    if (!manifestResponse.ok || !manifest.trimStart().startsWith("#EXTM3U")) {
      throw new Error(`AnimeSalt Ravok manifest is invalid (HTTP ${manifestResponse.status})`);
    }
    const audioTracks = parseHlsAudioTracks(manifest, manifestUrl);
    const expires = Number(new URL(manifestUrl).searchParams.get("expires")) * 1000;
    const dataResult = {
      episodeUrl: page.url,
      embedUrl: frame.url,
      manifestUrl,
      manifest,
      audioTracks,
      frames,
      allowedOrigins: new Set([new URL(manifestUrl).origin]),
    };
    setBounded(sourceCache, slug, {
      data: dataResult,
      expiresAt: expires > Date.now() ? expires - 15_000 : Date.now() + SOURCE_TTL,
    });
    return dataResult;
  });
}

function streamUrl(requestUrl, slug, audio, language, resource = "") {
  const url = new URL(`/stream/animesalt/${encodeURIComponent(slug)}/${audio}`, requestUrl);
  if (language) url.searchParams.set("lang", language);
  if (resource) url.searchParams.set("resource", Buffer.from(resource).toString("base64url"));
  return url.href;
}

const BLOCKED_MEDIA_ASSET_RE = /\.(?:js|mjs|css|woff2?|ttf|otf|eot|svg|html?)(?:$|\?)/i;

function isBlockedWebAssetUrl(urlObj) {
  return BLOCKED_MEDIA_ASSET_RE.test(urlObj.pathname);
}

function rewriteManifest(manifest, source, baseUrl, requestUrl, slug, audio, language) {
  const chosen = findMatchingTrack(source.audioTracks, language)
    ?? source.audioTracks.find((track) => track.language === language || track.name === language);
  const rewriteResource = (uri, trackLang = language) => {
    const target = new URL(uri, baseUrl);
    if (target.protocol !== "https:" || target.username || target.password || isBlockedWebAssetUrl(target)) {
      throw new Error("AnimeSalt returned an invalid media URL");
    }
    source.allowedOrigins.add(target.origin);
    return streamUrl(requestUrl, slug, audio, trackLang, target.href);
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
      "Cache-Control": "private, max-age=30",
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

  const requestUrl = new URL(request.url);
  const rawLang = (requestUrl.searchParams.get("lang") ?? "").trim();
  if (rawLang && !/^[a-z0-9_-]{1,32}$/i.test(rawLang)) {
    return json({ success: false, error: "Invalid lang parameter" }, 400);
  }

  const resourceParam = requestUrl.searchParams.get("resource") ?? "";
  try {
    const source = await resolveRavokSource(slug);
    const availableLanguages = buildAvailableLanguages(source.audioTracks, source.frames);
    let selected = null;
    if (rawLang) {
      selected = findMatchingTrack(source.audioTracks, rawLang);
      if (!selected) {
        return json({
          success: false,
          error: `Requested AnimeSalt audio track '${rawLang}' is unavailable`,
          availableLanguages,
        }, 404);
      }
    } else {
      selected = preferredLanguage(source.audioTracks, audio);
      if (!selected) {
        return json({
          success: false,
          error: "Requested AnimeSalt audio track is unavailable",
          availableLanguages,
        }, 404);
      }
    }

    let upstreamUrl = source.manifestUrl;
    if (resourceParam) {
      let target;
      try { target = new URL(Buffer.from(resourceParam, "base64url").toString("utf8")); }
      catch { return json({ success: false, error: "Invalid media URL" }, 400); }
      if (
        target.protocol !== "https:"
        || !source.allowedOrigins.has(target.origin)
        || target.username
        || target.password
        || isBlockedWebAssetUrl(target)
      ) {
        return json({ success: false, error: "Invalid or non-media resource URL" }, 400);
      }
      upstreamUrl = target.href;
    }

    const headers = { "User-Agent": UA, Accept: "*/*", Referer: source.embedUrl };
    const range = request.headers.get("range");
    if (range) headers.Range = range;
    const upstream = await fetchWithTimeout(upstreamUrl, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
    }, 8000);
    if (!upstream.ok) {
      return json({ success: false, error: `AnimeSalt media request failed (HTTP ${upstream.status})` }, upstream.status >= 400 ? upstream.status : 502);
    }

    if (request.method === "HEAD") {
      const headType = upstreamUrl.toLowerCase().includes(".m3u8")
        ? "application/vnd.apple.mpegurl; charset=utf-8"
        : upstream.headers.get("content-type") ?? "application/octet-stream";
      return mediaResponse(null, upstream.status, { "Content-Type": headType });
    }

    const raw = Buffer.from(await upstream.arrayBuffer());
    const text = raw.toString("utf8").replace(/^\uFEFF/, "").trimStart();
    if (text.startsWith("#EXTM3U")) {
      const selectedCode = normalizeLanguageCode(selected.language || selected.name) || selected.language || selected.name;
      const rewritten = rewriteManifest(text, source, upstreamUrl, requestUrl, slug, audio, selectedCode);
      return mediaResponse(rewritten, 200, { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8" });
    }

    const upstreamType = upstream.headers.get("content-type");
    const responseHeaders = {
      "Content-Type": isTransportStream(raw)
        ? "video/mp2t"
        : /\.aac(?:$|\?)/i.test(upstreamUrl)
          ? "audio/aac"
          : upstreamType ?? "application/octet-stream",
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

function selectedForAudio(language, audio) {
  const japanese = isJapanese(language);
  return audio === "sub" ? japanese : !japanese;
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
        sub: source.audioTracks.some((track) => isJapanese(track.language) || isJapanese(track.name)),
        dub: source.audioTracks.some((track) => !isJapanese(track.language) && !isJapanese(track.name)),
        availableLanguages,
      };
    }
    const languages = frames.flatMap((frame) => frame.languages.map((item) => item.language));
    if (languages.length) {
      return {
        sub: languages.some(isJapanese),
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
  const availability = firstEpisode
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

  const defaultLang = (audio === "sub"
    ? availableLanguages.find((l) => l.code === "jpn")
    : availableLanguages.find((l) => l.code === "eng") ?? availableLanguages.find((l) => l.code !== "jpn"))
    ?? availableLanguages[0];

  return {
    success: true,
    data: {
      episodeId: `animesalt-${slug}`,
      slug,
      defaultLanguage: defaultLang,
      availableLanguages,
      streamsByLanguage: buildStreamsByLanguage(requestUrl, slug, audio, availableLanguages),
    },
  };
}

async function handleWatch(request, anilistId, audio, slug) {
  if (audio !== "sub" && audio !== "dub") return json({ error: "audio must be sub or dub" }, 400);
  const requestUrl = new URL(request.url);
  const requestedLang = (requestUrl.searchParams.get("lang") ?? "").trim();

  const media = await getMedia(anilistId);
  const series = await resolveSeries(anilistId, { media });
  const episode = series.episodes.find((item) => item.slug === slug);
  if (!episode) return json({ error: `AnimeSalt episode ${slug} does not match AniList ${anilistId}` }, 404);
  const page = await episodePage(slug);
  const frames = parseServerFrames(page.html);
  let ravok;
  try { ravok = await resolveRavokSource(slug, page); } catch {}

  const ravokTracks = ravok?.audioTracks ?? [];
  const availableLanguages = buildAvailableLanguages(ravokTracks, frames);
  const streamsByLanguage = buildStreamsByLanguage(request.url, slug, audio, availableLanguages);

  const activeRavok = preferredLanguage(
    ravokTracks.map((track) => ({ ...track, language: track.language || track.name })),
    audio,
    requestedLang
  );
  const defaultLanguage = activeRavok
    ? normalizeLanguageEntry(activeRavok.language, activeRavok.name)
    : (availableLanguages.find((l) => (audio === "sub" ? l.code === "jpn" : l.code === "eng"))
        ?? availableLanguages[0]
        ?? null);

  const ravokEligible = filterLanguages(
    ravokTracks.map((track) => ({ ...track, language: track.language || track.name })),
    audio
  );
  const hlsTrackPool = [...ravokEligible];
  if (activeRavok && !hlsTrackPool.some((t) => (t.language || t.name) === (activeRavok.language || activeRavok.name))) {
    hlsTrackPool.unshift(activeRavok);
  }
  hlsTrackPool.sort((a, b) => {
    const aActive = activeRavok && (a.language || a.name) === (activeRavok.language || activeRavok.name) ? 1 : 0;
    const bActive = activeRavok && (b.language || b.name) === (activeRavok.language || activeRavok.name) ? 1 : 0;
    return bActive - aActive;
  });

  const streams = [];
  for (const track of hlsTrackPool) {
    const norm = normalizeLanguageEntry(track.language, track.name);
    const isCurrentActive = Boolean(defaultLanguage && defaultLanguage.code === norm.code);
    streams.push({
      url: streamUrl(request.url, slug, audio, norm.code),
      type: "hls",
      server: "Ravok",
      referer: requestUrl.origin + "/",
      priority: 5,
      isActive: isCurrentActive,
      language: norm.name,
      languageCode: norm.code,
      ...(isCurrentActive ? { defaultLanguage, availableLanguages, streamsByLanguage } : { availableLanguages }),
    });
  }

  const ravokFrame = frames.find((frame) => /ravok/i.test(new URL(frame.url).hostname));
  if (ravokFrame && ravokTracks.length) {
    streams.push({
      url: ravokFrame.url,
      type: "embed",
      server: "Ravok",
      referer: page.url,
      priority: 4,
      isActive: streams.length === 0,
      ...(defaultLanguage ? { language: defaultLanguage.name, languageCode: defaultLanguage.code } : {}),
      availableLanguages,
    });
  }

  for (const frame of frames) {
    if (frame === ravokFrame) continue;
    const variants = frame.languages.filter((item) => selectedForAudio(item.language, audio));
    if (variants.length) {
      const preferred = variants.find((item) => /english/i.test(item.language)) ?? variants[0];
      for (const variant of variants) {
        const norm = normalizeLanguageEntry("", variant.language);
        streams.push({
          url: variant.url,
          type: "embed",
          server: frame.server,
          referer: page.url,
          priority: 3,
          isActive: !hlsTrackPool.length && variant === preferred,
          language: norm.name,
          languageCode: norm.code,
          availableLanguages: frame.languages.map((item) => item.language),
        });
      }
    } else if (!frame.languages.length) {
      streams.push({
        url: frame.url,
        type: "embed",
        server: frame.server,
        referer: page.url,
        priority: 3,
        isActive: false,
      });
    }
  }

  return json({
    anilistId: Number(anilistId),
    episode: Number(episode.number),
    providerEpisode: episode.number,
    audio,
    defaultLanguage,
    availableLanguages,
    streamsByLanguage,
    streams,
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
        return json(await getLanguages(epParam, request.url, category));
      } catch (error) {
        return json({ success: false, error: error.message }, error.status ?? 500);
      }
    }

    const watchMatch = url.pathname.match(/^\/watch\/animesalt\/(\d+)\/(sub|dub)\/animesalt-([a-z0-9-]+)\/?$/i);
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

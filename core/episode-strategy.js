import {
  getAsync, setAsync, isFresh, needsRefresh,
  episodeTTL,
} from "./smartcache.js";
import { withTimeout } from "./http.js";
import { getEpisodes as anihqEpisodes } from "../providers/anihq.js";
import { getEpisodes as anikotoEpisodes } from "../providers/anikoto.js";
import { getEpisodes as pahenimeEpisodes } from "../providers/pahenime.js";
import { getEpisodes as anipmEpisodes } from "../providers/anipm.js";
import { getEpisodes as animesaltEpisodes, ANIMESALT_STATIC_TTL } from "../providers/animesalt.js";
import { getEpisodes as nxshaEpisodes, NXSHA_STATIC_TTL } from "../providers/nxsha.js";

const inflight  = new Map();
const bgRunning = new Set();
const PROVIDER_TIMEOUT_MS = 18_000;
const PROVIDER_TIMEOUTS = {
  pahenime: 9_000,
  anikoto: 9_000,
  anihq: 9_000,
  anipm: 20_000,
  animesalt: 25_000,
  nxsha: 20_000,
};

export const ENABLE_SERVER_3 = process.env.ENABLE_SERVER_3 === "true";

export const SERVER1_PROVIDERS = ["anipm", "pahenime", "anikoto", "anihq"];
export const SERVER2_PROVIDER = "animesalt";
export const SERVER2_PROVIDERS = ["animesalt"];
export const SERVER3_PROVIDER = "nxsha";

function dedupe(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

function bg(key, fn) {
  if (bgRunning.has(key)) return;
  bgRunning.add(key);
  Promise.resolve()
    .then(fn)
    .catch(e => console.error(`[bg:${key}]`, e.message))
    .finally(() => bgRunning.delete(key));
}

async function withCache(key, status, fetchFn, customTtl = null) {
  const [defaultTtl, refreshAfter] = episodeTTL(status);
  const ttl = customTtl ?? defaultTtl;
  const entry = await getAsync(key);

  if (isFresh(entry)) {
    if (needsRefresh(entry)) {
      bg(key, () => dedupe(`bg:${key}`, async () => {
        const data = await fetchFn();
        await setAsync(key, data, ttl, refreshAfter);
        return data;
      }));
    }
    return entry.data;
  }

  return dedupe(key, async () => {
    const data = await fetchFn();
    await setAsync(key, data, ttl, refreshAfter);
    return data;
  });
}

function orderEpisodeFields(data) {
  if (!data?.episodes || typeof data.episodes !== "object") return data;
  const episodes = Object.fromEntries(Object.entries(data.episodes).map(([audio, list]) => [
    audio,
    Array.isArray(list)
      ? list.map(({ id, audio: itemAudio, sourceNumber, ...episode }) => ({
        ...(id === undefined ? {} : { id }),
        ...(sourceNumber === undefined ? {} : { sourceNumber }),
        ...(itemAudio === undefined ? {} : { audio: itemAudio }),
        ...episode,
      }))
      : list,
  ]));
  return { ...data, episodes };
}

async function safe(label, fn) {
  const timeoutMs = PROVIDER_TIMEOUTS[label] ?? PROVIDER_TIMEOUT_MS;
  try   { return { ok: true,  data: orderEpisodeFields(await withTimeout(fn, timeoutMs, `Provider ${label}`)) }; }
  catch (e) { console.error(`[ep:${label}]`, e.message); return { ok: false, error: e.message, stack: e.stack }; }
}

const PROVIDER_ALIASES = {
  anihq: "anihq",
  anikoto: "anikoto",
  pahenime: "pahenime",
  paheanime: "pahenime",
  anipm: "anipm",
  animesalt: "animesalt",
  nxsha: "nxsha",
};

export function resolveProviders(rawNames) {
  const resolved = new Set();
  const unknown  = [];
  for (const raw of rawNames) {
    const name = PROVIDER_ALIASES[raw.toLowerCase()];
    if (name && (name !== SERVER3_PROVIDER || ENABLE_SERVER_3)) resolved.add(name);
    else unknown.push(raw);
  }
  return { resolved, unknown };
}

function providerFns(anilistId, status, ctx) {
  return {
    anihq: () => withCache(`epv:match4:anihq:${anilistId}`, status, () => anihqEpisodes(anilistId, ctx)),
    anikoto:  () => withCache(`epv:match4:anikoto:${anilistId}`, status, () => anikotoEpisodes(anilistId, ctx)),
    pahenime: () => withCache(`epv:match4:pahenime:${anilistId}`, status, () => pahenimeEpisodes(anilistId, ctx)),
    anipm: () => withCache(`epv:match3:anipm:${anilistId}`, status, () => anipmEpisodes(anilistId, ctx)),
    animesalt: () => withCache(`epv:match4:animesalt:${anilistId}`, status, () => animesaltEpisodes(anilistId, ctx), ANIMESALT_STATIC_TTL),
    nxsha: () => ctx?.tmdbId
      ? nxshaEpisodes(anilistId, ctx)
      : withCache(`epv:match4:nxsha:${anilistId}`, status, () => nxshaEpisodes(anilistId, ctx), NXSHA_STATIC_TTL),
  };
}

export async function buildFilteredEpisodesWithCache(anilistId, providers, media, anizip, extraCtx = {}) {
  const status = media?.status ?? "RELEASING";
  const ctx  = { media, anizip, maxPages: undefined, ...extraCtx };
  const fns  = providerFns(anilistId, status, ctx);
  const names = [...providers];

  const settled = await Promise.allSettled(
    names.map(async (name) => {
      const result = await safe(name, fns[name]);
      return [name, result.ok ? result.data : { error: result.error, stack: result.stack }];
    })
  );

  const pairs = settled.map((res, idx) =>
    res.status === "fulfilled"
      ? res.value
      : [names[idx], { error: res.reason?.message ?? "Unknown error" }]
  );

  return Object.fromEntries(pairs);
}

export async function buildEpisodesWithCache(anilistId, media, anizip) {
  const status = media?.status ?? "RELEASING";
  const ctx = { media, anizip, maxPages: undefined };

  const entries = [
    ["anihq",     () => withCache(`epv:match4:anihq:${anilistId}`,     status, () => anihqEpisodes(anilistId, ctx))],
    ["anikoto",   () => withCache(`epv:match4:anikoto:${anilistId}`,   status, () => anikotoEpisodes(anilistId, ctx))],
    ["pahenime",  () => withCache(`epv:match4:pahenime:${anilistId}`,  status, () => pahenimeEpisodes(anilistId, ctx))],
    ["anipm",     () => withCache(`epv:match3:anipm:${anilistId}`,     status, () => anipmEpisodes(anilistId, ctx))],
    ["animesalt", () => withCache(`epv:match4:animesalt:${anilistId}`, status, () => animesaltEpisodes(anilistId, ctx), ANIMESALT_STATIC_TTL)],
    ...(ENABLE_SERVER_3
      ? [["nxsha", () => withCache(`epv:match4:nxsha:${anilistId}`, status, () => nxshaEpisodes(anilistId, ctx), NXSHA_STATIC_TTL)]]
      : []),
  ];

  const settled = await Promise.allSettled(
    entries.map(async ([name, fn]) => {
      const result = await safe(name, fn);
      return [name, result.ok ? result.data : { error: result.error, stack: result.stack }];
    })
  );

  return Object.fromEntries(
    settled.map((res, idx) =>
      res.status === "fulfilled"
        ? res.value
        : [entries[idx][0], { error: res.reason?.message ?? "Unknown error" }]
    )
  );
}

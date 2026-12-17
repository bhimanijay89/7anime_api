import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dedupeInflight, withTimeout } from "../core/http.js";
import { downloadHlsToMp4, downloadDirectMp4, probeMedia } from "./media-processor.js";
import { discoverSubtitles, downloadSubtitleTrack, muxSubtitlesIntoMp4 } from "./subtitle-service.js";
import { getMedia } from "../core/anilist.js";
import { getEpisodes as getAnimesaltEpisodes } from "../providers/animesalt.js";

const downloadInflight = new Map();
const downloadJobs = new Map();
const TEMP_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes
const MAX_CACHED_MP4_FILES = 1; // Keep at most 1 finished MP4 in /tmp to fit 512MB Railway containers

function normalizeQuality(raw) {
  const q = String(raw || "720p").trim().toLowerCase();
  if (!q || q === "auto" || q === "default") return "720p";
  return q;
}

const LANG_DISPLAY_NAMES = {
  hi: "Hindi",
  "hi-in": "Hindi",
  hin: "Hindi",
  hindi: "Hindi",
  ta: "Tamil",
  tam: "Tamil",
  tamil: "Tamil",
  te: "Telugu",
  tel: "Telugu",
  telugu: "Telugu",
  ml: "Malayalam",
  mal: "Malayalam",
  malayalam: "Malayalam",
  bn: "Bengali",
  ben: "Bengali",
  bengali: "Bengali",
  mr: "Marathi",
  mar: "Marathi",
  marathi: "Marathi",
  kn: "Kannada",
  kan: "Kannada",
  kannada: "Kannada",
  en: "English",
  eng: "English",
  english: "English",
  ja: "Japanese",
  jpn: "Japanese",
  japanese: "Japanese",
  ko: "Korean",
  kor: "Korean",
  korean: "Korean",
  fr: "French",
  fra: "French",
  french: "French",
  es: "Spanish",
  spa: "Spanish",
  spanish: "Spanish",
  multi: "Multi-Audio",
};

export function sanitizeCleanTitle(rawTitle, fallback = "Anime") {
  let cleaned = String(rawTitle ?? "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .trim();
  if (!cleaned) return fallback;
  // Convert pure ALL-CAPS titles like "ONE PIECE" -> "One Piece"
  if (cleaned === cleaned.toUpperCase() && /[A-Z]/.test(cleaned)) {
    cleaned = cleaned.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  }
  return cleaned;
}

export function resolveLangDisplayLabel(langCode = "") {
  const code = String(langCode ?? "").trim().toLowerCase();
  if (!code || code === "jpn" || code === "ja" || code === "jp" || code === "japanese" || code === "sub" || code === "dub" || code === "default") {
    return "";
  }
  return LANG_DISPLAY_NAMES[code] || (code.charAt(0).toUpperCase() + code.slice(1));
}

export async function resolveAnimeDisplayTitle(anilistId, explicitTitle = "", skipAnilist = false) {
  const manual = String(explicitTitle || "").trim();
  if (manual && !/^(?:[a-z]+_)?anilist_\d+/i.test(manual) && !/^anime_\d+$/i.test(manual)) {
    return sanitizeCleanTitle(manual);
  }
  if (!skipAnilist && anilistId && /^\d+$/.test(String(anilistId))) {
    const media = await getMedia(anilistId).catch(() => null);
    const metaTitle = media?.title?.english || media?.title?.romaji || "";
    if (metaTitle) return sanitizeCleanTitle(metaTitle);
  }
  return "Anime";
}

function isLegacyInternalFilename(name) {
  const s = String(name || "").trim();
  if (!s) return true;
  return /^(?:[a-z0-9-]+_)?anilist_\d+/i.test(s) || /^anime_\d+/i.test(s);
}

export function formatDownloadFilename(result, fallbackId, episode, requestedLang = "", customFilename = "") {
  const custom = String(customFilename || "").trim();
  if (custom && !isLegacyInternalFilename(custom)) {
    const cleanCustom = custom
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\.mp4$/i, "");
    if (cleanCustom) return `${cleanCustom}.mp4`;
  }

  void fallbackId;
  const titlePart = sanitizeCleanTitle(result?.animeTitle || "", "Anime");
  const epNum = episode !== null && episode !== undefined && String(episode).trim() ? String(episode).trim() : "1";
  const effectiveLang = result?.lang || requestedLang || "";
  const langLabel = resolveLangDisplayLabel(effectiveLang);

  return langLabel
    ? `${titlePart} - Episode ${epNum} (${langLabel}).mp4`
    : `${titlePart} - Episode ${epNum}.mp4`;
}

function buildJobKey(anilistId, episode, audio, preferredProvider, lang, quality, poolMode = "") {
  const normalizedLang = String(lang || (preferredProvider === "animesalt" || poolMode === "server2" ? "hin" : "")).trim().toLowerCase();
  const normalizedQuality = normalizeQuality(quality);
  return `ep_${anilistId}_${episode}_${audio}${poolMode ? `_${poolMode}` : ""}${preferredProvider ? `_${preferredProvider}` : ""}${normalizedLang ? `_${normalizedLang}` : ""}_${normalizedQuality}`;
}

function findValidatedCachedMp4(cacheKey) {
  try {
    return fs.readdirSync(DOWNLOAD_TEMP_DIR).filter((f) => f.startsWith(`${cacheKey}_`) && f.endsWith(".mp4"));
  } catch {
    return [];
  }
}

function pruneOldTempDownloads(maxKeep = MAX_CACHED_MP4_FILES, keepFilePath = "") {
  try {
    const cutoff = Date.now() - TEMP_MAX_AGE_MS;
    const completedMp4s = [];
    const activeFiles = new Set();
    if (keepFilePath) activeFiles.add(path.resolve(keepFilePath));
    for (const job of downloadJobs.values()) {
      if (job.status === "pending" && job.startedAt > cutoff) continue;
    }

    for (const entry of fs.readdirSync(DOWNLOAD_TEMP_DIR)) {
      const fullPath = path.join(DOWNLOAD_TEMP_DIR, entry);
      try {
        const stat = fs.statSync(fullPath);
        const resolved = path.resolve(fullPath);
        if (stat.isDirectory()) {
          if (stat.mtimeMs < cutoff) fs.rmSync(fullPath, { recursive: true, force: true });
          continue;
        }
        if (entry.includes(".tmp_") || !entry.endsWith(".mp4")) {
          if (stat.mtimeMs < cutoff) fs.rmSync(fullPath, { force: true });
          continue;
        }
        if (!activeFiles.has(resolved)) {
          completedMp4s.push({ fullPath: resolved, mtimeMs: stat.mtimeMs });
        }
      } catch {}
    }

    completedMp4s.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const evictList = completedMp4s.slice(Math.max(0, maxKeep));
    for (const item of evictList) {
      try {
        fs.unlinkSync(item.fullPath);
        for (const [k, job] of downloadJobs.entries()) {
          if (job.result?.filePath && path.resolve(job.result.filePath) === item.fullPath) {
            downloadJobs.delete(k);
          }
        }
      } catch {}
    }
  } catch {}
}

// Storage directory for temporary downloaded MP4s using OS /tmp for Railway 512MB container safety
export const DOWNLOAD_TEMP_DIR = path.join(os.tmpdir(), "7anime-downloads");
if (!fs.existsSync(DOWNLOAD_TEMP_DIR)) {
  fs.mkdirSync(DOWNLOAD_TEMP_DIR, { recursive: true });
}

import { ENABLE_SERVER_3 } from "../core/episode-strategy.js";

export const SERVER1_DOWNLOAD_POOL = ["anipm", "pahenime", "anikoto", "anihq"];
export const SERVER2_DOWNLOAD_POOL = ["animesalt"];
export const SERVER3_DOWNLOAD_POOL = ENABLE_SERVER_3 ? ["nxsha"] : [];
export const PROVIDER_PRIORITY = [...SERVER1_DOWNLOAD_POOL, ...SERVER2_DOWNLOAD_POOL, ...SERVER3_DOWNLOAD_POOL];

const MULTI_LANG_CODES = new Set([
  "hi", "hi-in", "hin", "ta", "tam", "te", "tel", "ml", "mal", "bn", "ben", "mr", "mar",
  "en", "eng", "ja", "jpn", "kn", "kan", "ko", "kor", "fr", "fra", "es", "spa", "multi"
]);

/**
 * Strictly isolates the 3 servers for MP4 downloads:
 * - server=1 -> ["anipm", "pahenime", "anikoto", "anihq"] ONLY (SUB/DUB)
 * - server=2 -> ["animesalt"] ONLY (Hindi default / multi-lang)
 * - server=3 -> ["nxsha"] ONLY (cached AniList -> TMDB multi-lang)
 */
export function resolveDownloadPool({ server = "", provider = "", lang = "", multiLang = false } = {}) {
  let normProv = String(provider || "").trim().toLowerCase();
  if (normProv === "paheanime") normProv = "pahenime";

  const normLang = String(lang || "").trim().toLowerCase();
  const normServer = String(server || "").trim();
  const isMultiFlag = multiLang === true || multiLang === "1" || String(multiLang).toLowerCase() === "true";
  const isMultiLangCode = Boolean(normLang && MULTI_LANG_CODES.has(normLang));

  if (normServer === "3" || (normServer !== "1" && normServer !== "2" && normProv === "nxsha")) {
    if (!ENABLE_SERVER_3) {
      throw Object.assign(
        new Error("Server 3 (Nxsha) is temporarily disabled"),
        { status: 503, server: 3, provider: "nxsha", disabled: true }
      );
    }
    return {
      poolMode: "server3",
      preferredProvider: "nxsha",
      normalizedLang: normLang || "hi",
      providersToTry: [...SERVER3_DOWNLOAD_POOL],
    };
  }

  if (normServer === "2" || (normServer !== "1" && (normProv === "animesalt" || isMultiFlag || isMultiLangCode))) {
    return {
      poolMode: "server2",
      preferredProvider: "animesalt",
      normalizedLang: normLang || "hin",
      providersToTry: [...SERVER2_DOWNLOAD_POOL],
    };
  }

  const isServer1Prov = SERVER1_DOWNLOAD_POOL.includes(normProv);
  const ordered = isServer1Prov
    ? [normProv, ...SERVER1_DOWNLOAD_POOL.filter((p) => p !== normProv)]
    : [...SERVER1_DOWNLOAD_POOL];
  return {
    poolMode: "server1",
    preferredProvider: isServer1Prov ? normProv : null,
    normalizedLang: "",
    providersToTry: ordered,
  };
}

/**
 * Resolves a stream from the local 7Anime watch endpoint for a given provider.
 */
export async function resolveProviderStream(provider, anilistId, episode, audio, baseUrl = "http://localhost:4000", lang = "", directOpts = {}) {
  try {
    let watchPath = `/watch/${provider}/${anilistId}/${audio}/${provider}-${episode}`;
    if (provider === "animesalt" && /^\d+(?:\.\d+)?$/.test(String(episode))) {
      const epJson = await withTimeout(
        () => getAnimesaltEpisodes(anilistId, { skipAudioProbe: true }),
        20000,
        "AnimeSalt episodes"
      ).catch(() => null);
      const list = epJson?.episodes?.[audio] ?? epJson?.episodes?.sub ?? [];
      const match = list.find((item) => Number(item.number) === Number(episode));
      if (match?.id) watchPath = match.id.startsWith("/") ? match.id : `/${match.id}`;
    } else if (provider === "nxsha") {
      const targetId = directOpts.tmdbId || directOpts.imdbId;
      if (!targetId) {
        throw Object.assign(new Error("Nxsha (server=3) requires tmdbId or imdbId"), { status: 400 });
      }
      watchPath = `/watch/nxsha/${targetId}/${audio}/${episode}`;
    }
    const watchObj = new URL(watchPath, baseUrl);
    const effectiveLang = provider === "nxsha"
      ? (lang ? (/^(?:hin|hindi|hi-in|hi)$/i.test(lang) ? "hi" : lang) : "hi")
      : provider === "animesalt"
        ? (lang || "hin")
        : "";
    if (effectiveLang) {
      watchObj.searchParams.set("lang", effectiveLang);
    }
    if (provider === "nxsha") {
      if (directOpts.tmdbId) watchObj.searchParams.set("tmdbId", String(directOpts.tmdbId));
      if (directOpts.imdbId) watchObj.searchParams.set("imdbId", String(directOpts.imdbId));
      if (directOpts.season) watchObj.searchParams.set("season", String(directOpts.season));
      if (directOpts.mediaType) watchObj.searchParams.set("type", String(directOpts.mediaType));
    }
    const res = await fetch(watchObj.toString(), { signal: AbortSignal.timeout(45000) });
    if (!res.ok) {
      console.warn(`[resolveProviderStream] ${provider} returned HTTP ${res.status}`);
      return null;
    }

    const data = await res.json();
    const streams = data.streams || [];

    // Filter out embed-only URLs
    const playable = streams.filter((s) => s && s.type !== "embed" && typeof s.url === "string" && s.url.startsWith("http"));
    if (playable.length === 0) {
      console.warn(`[resolveProviderStream] ${provider} had 0 playable non-embed streams (total streams: ${streams.length})`);
      return null;
    }

    // Pick primary stream: when sub is requested, prefer streams that offer soft subtitles
    let primary = playable[0];
    if (audio === "sub") {
      const softStream = playable.find(
        (s) => (Array.isArray(s.subtitles) && s.subtitles.length > 0) || s.subtitleType === "softsub"
      );
      if (softStream) {
        primary = softStream;
      }
    }

    const streamUrl = primary.url;
    const isSettlar = provider === "anipm" || streamUrl.includes("settlar.io");
    const isHls = primary.type === "hls" || streamUrl.includes(".m3u8") || streamUrl.includes("/stream/animesalt/") || isSettlar;
    const referer = primary.referer || (isSettlar ? "https://embed.settlar.io/" : "");

    return {
      provider,
      streamUrl,
      type: isHls ? "hls" : "mp4",
      referer,
      isSettlar,
      lang: primary.languageCode || effectiveLang || data.defaultLanguage || "",
      animeTitle: data.anime || data.title || "",
      server: primary.server || provider,
      subtitles: primary.subtitles || data.subtitles || [],
      watchData: data
    };
  } catch (err) {
    return null;
  }
}

/**
 * Universal episode MP4 generator with intelligent fallback.
 */
export async function generateEpisodeMp4(anilistId, episode, audio = "sub", options = {}) {
  const {
    server = "",
    preferredProvider = null,
    lang = "",
    multiLang = false,
    title = "",
    tmdbId = "",
    imdbId = "",
    season = "",
    mediaType = "",
    quality = "720p",
    signal = null,
    baseUrl = "http://localhost:4000",
    onProgress = null
  } = options;

  const pool = resolveDownloadPool({ server, provider: preferredProvider, lang, multiLang });
  const { poolMode, preferredProvider: effectivePref, normalizedLang, providersToTry } = pool;
  if (poolMode === "server3" && !tmdbId && !imdbId) {
    throw Object.assign(new Error("Nxsha (server=3) requires tmdbId or imdbId"), { status: 400 });
  }
  const normalizedQuality = normalizeQuality(quality);
  const effectiveId = poolMode === "server3" ? `${tmdbId || imdbId}_s${season || 1}` : anilistId;

  const errors = [];
  const cacheKey = buildJobKey(effectiveId, episode, audio, effectivePref, normalizedLang, normalizedQuality, poolMode);
  console.log(`[DownloadService] Pool=${poolMode} candidates=[${providersToTry.join(" -> ")}] (lang=${normalizedLang || "default"}, quality=${normalizedQuality})`);

  pruneOldTempDownloads();

  if (!options.fresh) {
    const existingFiles = findValidatedCachedMp4(cacheKey);
    for (const existing of existingFiles) {
      const fullPath = path.join(DOWNLOAD_TEMP_DIR, existing);
      const probe = await probeMedia(fullPath);
      if (probe.isValid) {
        const hasLangOverride = Boolean(preferredProvider === "animesalt" || preferredProvider === "nxsha" || normalizedLang);
        if (audio === "sub" && !hasLangOverride && !probe.hasSubtitles && !options.reuseNoSubCache) {
          console.log(`[DownloadService] Cached MP4 for ${cacheKey} lacks subtitles; re-resolving with subtitle muxing...`);
        } else {
          const animeTitle = await resolveAnimeDisplayTitle(anilistId, title, poolMode === "server3");
          console.log(`[DownloadService] Reusing existing validated MP4 for ${cacheKey}: ${existing}`);
          return {
            filePath: fullPath,
            provider: effectivePref || existing.split("_")[5] || "cached",
            lang: normalizedLang,
            quality: normalizedQuality,
            animeTitle,
            probe,
            cached: true
          };
        }
      } else {
        try { fs.unlinkSync(fullPath); } catch {}
      }
    }
  }

  return dedupeInflight(downloadInflight, `${cacheKey}:${options.fresh ? "fresh" : "std"}`, async () => {
  for (const provider of providersToTry) {
    if (signal?.aborted) throw new Error("Download cancelled");

    console.log(`[DownloadService] Attempting provider: ${provider} (ID: ${effectiveId}, Ep: ${episode}, Audio: ${audio})...`);
    const stream = await resolveProviderStream(provider, anilistId, episode, audio, baseUrl, lang, {
      tmdbId,
      imdbId,
      season,
      mediaType,
    });

    if (!stream) {
      errors.push({ provider, reason: "No playable stream returned by provider" });
      continue;
    }

    const uniqueId = `${cacheKey}_${provider}_${Date.now()}`;
    const targetFile = path.join(DOWNLOAD_TEMP_DIR, `${uniqueId}.mp4`);

    try {
      let result;
      if (stream.type === "mp4") {
        console.log(`[DownloadService] Downloading direct MP4 from ${provider}: ${stream.streamUrl}`);
        result = await downloadDirectMp4(stream.streamUrl, {
          referer: stream.referer,
          signal,
          onProgress
        }, targetFile);
      } else {
        console.log(`[DownloadService] Processing HLS stream into MP4 from ${provider}: ${stream.streamUrl}`);
        result = await downloadHlsToMp4(stream.streamUrl, {
          referer: stream.referer,
          isSettlar: stream.isSettlar,
          lang: stream.lang || normalizedLang,
          quality: normalizedQuality,
          signal,
          onProgress
        }, targetFile);
      }

      if (result?.success && result.probe?.isValid) {
        // Auto-detect & embed subtitles if audio is sub
        if (audio === "sub") {
          console.log(`[DownloadService] Discovering subtitles for ${provider}...`);
          try {
            const discoveredSubs = await discoverSubtitles({
              stream,
              watchData: stream.watchData,
              streamUrl: stream.streamUrl,
              referer: stream.referer,
              isSettlar: stream.isSettlar,
              signal
            });

            if (discoveredSubs.length > 0) {
              console.log(`[DownloadService] Discovered ${discoveredSubs.length} subtitle tracks for ${provider}. Downloading and muxing...`);
              const tempSubDir = path.join(DOWNLOAD_TEMP_DIR, `subs_${Date.now()}`);
              fs.mkdirSync(tempSubDir, { recursive: true });

              const downloadedTracks = [];
              for (let i = 0; i < discoveredSubs.length; i++) {
                try {
                  const track = await downloadSubtitleTrack(discoveredSubs[i], tempSubDir, i, signal);
                  downloadedTracks.push(track);
                  console.log(`[DownloadService] Downloaded subtitle: ${track.title} (${track.language})`);
                } catch (subErr) {
                  console.warn(`[DownloadService] Skipped subtitle "${discoveredSubs[i].label}": ${subErr.message}`);
                }
              }

              if (downloadedTracks.length > 0) {
                const muxedFile = targetFile.replace(/\.mp4$/i, "") + "_subbed.mp4";
                const muxResult = await muxSubtitlesIntoMp4(targetFile, downloadedTracks, muxedFile);
                if (muxResult.success && muxResult.probe?.isValid) {
                  try { fs.unlinkSync(targetFile); } catch { }
                  fs.renameSync(muxedFile, targetFile);
                  result.probe = muxResult.probe;
                  console.log(`[DownloadService] Successfully embedded ${downloadedTracks.length} subtitle tracks into MP4!`);
                } else {
                  console.warn(`[DownloadService] Subtitle muxing fallback to clean video.`);
                  try { if (fs.existsSync(muxedFile)) fs.unlinkSync(muxedFile); } catch { }
                }
              }

              try { fs.rmSync(tempSubDir, { recursive: true, force: true }); } catch { }
            } else {
              console.log(`[DownloadService] No external or HLS subtitle tracks found for ${provider}. Video remains as-is.`);
            }
          } catch (subDiscoveryErr) {
            console.warn(`[DownloadService] Subtitle discovery error: ${subDiscoveryErr.message}. Preserving video.`);
          }
        }

        const animeTitle = await resolveAnimeDisplayTitle(anilistId, title || stream.animeTitle, poolMode === "server3");
        pruneOldTempDownloads(0, targetFile);
        console.log(`[DownloadService] Successfully produced valid MP4 using provider: ${provider}! (Title: "${animeTitle}", Duration: ${result.probe.duration}s, Codecs: ${result.probe.video?.codec}/${result.probe.audio?.codec}, Subtitles: ${result.probe.subtitles?.length || 0})`);
        return {
          filePath: targetFile,
          provider,
          lang: stream.lang || normalizedLang,
          quality: normalizedQuality,
          animeTitle,
          probe: result.probe,
          cached: false
        };
      } else {
        throw new Error("Validation check failed on output MP4");
      }
    } catch (err) {
      console.warn(`[DownloadService] Provider ${provider} failed:`, err.message);
      errors.push({ provider, reason: err.message });
      try {
        if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile);
      } catch { }
    }
  }

  throw new Error(`All eligible providers failed to generate a valid MP4: ${JSON.stringify(errors)}`);
  });
}

/**
 * Starts or polls an asynchronous episode MP4 job so reverse proxies (Railway 60s edge limit)
 * never time out while segments download & mux.
 */
export async function startOrPollDownloadJob(anilistId, episode, audio = "sub", options = {}) {
  const { server = "", preferredProvider = null, lang = "", multiLang = false, title = "", tmdbId = "", imdbId = "", season = "", mediaType = "", quality = "720p", fresh = false } = options;
  const pool = resolveDownloadPool({ server, provider: preferredProvider, lang, multiLang });
  const { poolMode, preferredProvider: effectivePref, normalizedLang, providersToTry } = pool;
  if (poolMode === "server3" && !tmdbId && !imdbId) {
    throw Object.assign(new Error("Nxsha (server=3) requires tmdbId or imdbId"), { status: 400 });
  }
  const normalizedQuality = normalizeQuality(quality);
  const effectiveId = poolMode === "server3" ? `${tmdbId || imdbId}_s${season || 1}` : anilistId;
  const jobKey = buildJobKey(effectiveId, episode, audio, effectivePref, normalizedLang, normalizedQuality, poolMode);
  const animeTitle = await resolveAnimeDisplayTitle(anilistId, title, poolMode === "server3");

  const existing = downloadJobs.get(jobKey);
  if (!fresh && existing) {
    if (existing.status === "ready" && existing.result?.filePath && fs.existsSync(existing.result.filePath)) {
      return {
        status: "ready",
        jobId: jobKey,
        poolMode,
        providersToTry,
        animeTitle,
        quality: normalizedQuality,
        progress: { current: 100, total: 100, percent: 100 },
        result: existing.result,
      };
    }
    if (existing.status === "pending") {
      return {
        status: "pending",
        jobId: jobKey,
        poolMode,
        providersToTry,
        animeTitle,
        quality: normalizedQuality,
        progress: existing.progress,
        elapsedMs: Date.now() - existing.startedAt,
      };
    }
    if (existing.status === "error" && (Date.now() - existing.updatedAt) < 4000) {
      return {
        status: "error",
        jobId: jobKey,
        poolMode,
        providersToTry,
        animeTitle,
        quality: normalizedQuality,
        error: existing.error,
      };
    }
  }

  // Fast-path check for an already-generated cached MP4 on disk
  if (!fresh) {
    for (const fname of findValidatedCachedMp4(jobKey)) {
      const fullPath = path.join(DOWNLOAD_TEMP_DIR, fname);
      const probe = await probeMedia(fullPath);
      if (probe.isValid) {
        const readyResult = {
          filePath: fullPath,
          provider: effectivePref || fname.split("_")[5] || "cached",
          lang: normalizedLang,
          quality: normalizedQuality,
          animeTitle,
          probe,
          cached: true,
        };
        downloadJobs.set(jobKey, {
          key: jobKey,
          status: "ready",
          quality: normalizedQuality,
          progress: { current: 100, total: 100, percent: 100 },
          startedAt: Date.now(),
          updatedAt: Date.now(),
          result: readyResult,
        });
        return {
          status: "ready",
          jobId: jobKey,
          poolMode,
          providersToTry,
          animeTitle,
          quality: normalizedQuality,
          progress: { current: 100, total: 100, percent: 100 },
          result: readyResult,
        };
      }
    }
  }

  const job = {
    key: jobKey,
    status: "pending",
    quality: normalizedQuality,
    progress: { current: 0, total: 0, percent: 0 },
    startedAt: Date.now(),
    updatedAt: Date.now(),
    result: null,
    error: null,
    promise: null,
  };
  downloadJobs.set(jobKey, job);

  job.promise = generateEpisodeMp4(anilistId, episode, audio, {
    ...options,
    server,
    preferredProvider: effectivePref,
    lang: normalizedLang,
    multiLang,
    title: animeTitle,
    quality: normalizedQuality,
    fresh,
    signal: null, // Background job must survive short poll requests
    onProgress: (prog) => {
      job.progress = prog;
      job.updatedAt = Date.now();
    },
  })
    .then((result) => {
      job.status = "ready";
      job.progress = { current: 100, total: 100, percent: 100 };
      job.updatedAt = Date.now();
      job.result = result;
      return result;
    })
    .catch((err) => {
      job.status = "error";
      job.error = err.message;
      job.updatedAt = Date.now();
      throw err;
    });

  // Prevent unhandled rejection when caller is polling asynchronously
  job.promise.catch(() => {});

  return {
    status: "pending",
    jobId: jobKey,
    poolMode,
    providersToTry,
    animeTitle,
    quality: normalizedQuality,
    progress: job.progress,
    elapsedMs: 0,
  };
}

export async function resolveOrAwaitEpisodeMp4(anilistId, episode, audio = "sub", options = {}) {
  const { server = "", preferredProvider = null, lang = "", multiLang = false, title = "", tmdbId = "", imdbId = "", season = "", mediaType = "", quality = "720p", fresh = false } = options;
  const pool = resolveDownloadPool({ server, provider: preferredProvider, lang, multiLang });
  const { poolMode, preferredProvider: effectivePref, normalizedLang } = pool;
  if (poolMode === "server3" && !tmdbId && !imdbId) {
    throw Object.assign(new Error("Nxsha (server=3) requires tmdbId or imdbId"), { status: 400 });
  }
  const normalizedQuality = normalizeQuality(quality);
  const effectiveId = poolMode === "server3" ? `${tmdbId || imdbId}_s${season || 1}` : anilistId;
  const jobKey = buildJobKey(effectiveId, episode, audio, effectivePref, normalizedLang, normalizedQuality, poolMode);
  const existing = downloadJobs.get(jobKey);

  if (!fresh && existing) {
    if (existing.status === "ready" && existing.result?.filePath && fs.existsSync(existing.result.filePath)) {
      return existing.result;
    }
    if (existing.status === "pending" && existing.promise) {
      return await existing.promise;
    }
  }
  return generateEpisodeMp4(anilistId, episode, audio, {
    ...options,
    server,
    preferredProvider: effectivePref,
    lang: normalizedLang,
    multiLang,
    title,
    quality: normalizedQuality,
  });
}

/**
 * Serves an MP4 file over HTTP with full Range request support.
 */
export function serveMp4File(req, res, filePath, downloadFilename) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  // Guard against ever serving raw .m3u8 text, HTML, or JSON as video/mp4
  const headFd = fs.openSync(filePath, "r");
  const headBuf = Buffer.alloc(16);
  try {
    fs.readSync(headFd, headBuf, 0, 16, 0);
  } finally {
    fs.closeSync(headFd);
  }
  const headText = headBuf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
  const hasFtyp = fileSize >= 1024 && headBuf.subarray(4, 8).toString("ascii") === "ftyp";
  if (!hasFtyp || headText.startsWith("#EXTM3U") || headText.startsWith("{") || headText.startsWith("<")) {
    throw Object.assign(new Error("Refusing to serve invalid non-MP4 payload as video/mp4"), { status: 500 });
  }
  const range = req.headers.range;

  const sanitizedFilename = (downloadFilename || path.basename(filePath))
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const asciiFallback = sanitizedFilename.replace(/[^\x20-\x7E]/g, "");

  const commonHeaders = {
    "Content-Type": "video/mp4",
    "Content-Disposition": `attachment; filename="${asciiFallback || "episode.mp4"}"; filename*=UTF-8''${encodeURIComponent(sanitizedFilename)}`,
    "Accept-Ranges": "bytes",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, Content-Disposition",
  };

  if (req.method === "HEAD") {
    res.writeHead(200, {
      "Content-Length": fileSize,
      ...commonHeaders,
    });
    return res.end();
  }

  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

    if (start >= fileSize || end >= fileSize || start > end) {
      res.writeHead(416, {
        "Content-Range": `bytes */${fileSize}`,
        ...commonHeaders,
      });
      return res.end();
    }

    const chunksize = end - start + 1;
    const fileStream = fs.createReadStream(filePath, { start, end });

    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Content-Length": chunksize,
      ...commonHeaders,
    });

    res.on("close", () => fileStream.destroy());
    fileStream.pipe(res);
  } else {
    res.writeHead(200, {
      "Content-Length": fileSize,
      ...commonHeaders,
    });

    const fileStream = fs.createReadStream(filePath);
    res.on("close", () => fileStream.destroy());
    fileStream.pipe(res);
  }
}

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import ffmpegStatic from "ffmpeg-static";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import ffprobeInstaller from "@ffprobe-installer/ffprobe";
import { initHttpKeepAlive } from "../core/http.js";
import { wreqFetch } from "../core/wreq.js";

const execFileAsync = promisify(execFile);

// Resolve binary paths (Railway system ffmpeg via nixpacks / FFMPEG_PATH env / ffmpeg-static / @ffmpeg-installer)
export const FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegStatic || ffmpegInstaller?.path || "ffmpeg";
export const FFPROBE_PATH = process.env.FFPROBE_PATH || ffprobeInstaller?.path || "ffprobe";

const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

/**
 * Inspect a media file using FFprobe.
 */
export async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync(FFPROBE_PATH, [
      "-v", "quiet",
      "-print_format", "json",
      "-show_format",
      "-show_streams",
      "-show_error",
      filePath
    ], { timeout: 15000 });

    const data = JSON.parse(stdout);
    if (data.error) {
      return { isValid: false, error: data.error.string || "FFprobe reported error" };
    }

    const format = data.format || {};
    const streams = data.streams || [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");
    const subtitleStreams = streams.filter((s) => s.codec_type === "subtitle");
    const duration = parseFloat(format.duration || videoStream?.duration || 0);
    const size = parseInt(format.size || 0, 10);
    const formatName = format.format_name || "";

    const isMp4 = formatName.includes("mp4") || formatName.includes("mov");
    const isH264 = videoStream?.codec_name === "h264";
    const isAac = audioStream?.codec_name === "aac";

    const isValid = Boolean(
      isMp4 &&
      videoStream &&
      audioStream &&
      duration > 60 && // Must be longer than 1 minute (a full episode, not a single TS chunk)
      size > 1024 * 1024 // Greater than 1 MB
    );

    return {
      isValid,
      duration,
      size,
      formatName,
      isMp4,
      isH264,
      isAac,
      hasSubtitles: subtitleStreams.length > 0,
      subtitles: subtitleStreams.map((s) => ({
        index: s.index,
        codec: s.codec_name,
        language: s.tags?.language || "und",
        title: s.tags?.title || s.tags?.handler_name || "Subtitle",
        default: Boolean(s.disposition?.default)
      })),
      video: videoStream ? {
        codec: videoStream.codec_name,
        width: videoStream.width,
        height: videoStream.height,
        fps: evalFps(videoStream.r_frame_rate)
      } : null,
      audio: audioStream ? {
        codec: audioStream.codec_name,
        sampleRate: audioStream.sample_rate,
        channels: audioStream.channels
      } : null,
      raw: data
    };
  } catch (err) {
    return { isValid: false, error: err.message };
  }
}

function evalFps(rateStr) {
  if (!rateStr) return 0;
  const parts = rateStr.split("/");
  if (parts.length === 2 && Number(parts[1]) > 0) {
    return Math.round((Number(parts[0]) / Number(parts[1])) * 100) / 100;
  }
  return parseFloat(rateStr) || 0;
}

/**
 * Verify decodability by decoding the first 15 seconds into a null muxer.
 */
export async function verifyDecodability(filePath, seconds = 15) {
  try {
    await execFileAsync(FFMPEG_PATH, [
      "-v", "error",
      "-i", filePath,
      "-t", String(seconds),
      "-f", "null",
      "-"
    ], { timeout: 20000 });
    return true;
  } catch (err) {
    console.warn(`Decodability check warning for ${filePath}:`, err.message);
    return false;
  }
}

function normalizeAudioLangCode(raw) {
  const cleaned = String(raw ?? "").trim().toLowerCase().split(/[-_\s(]/)[0];
  if (!cleaned) return "";
  const map = {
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
  };
  return map[cleaned] ?? cleaned;
}

function parseMasterAudioRenditions(masterText, masterUrl) {
  const tracks = [];
  for (const rawLine of masterText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/\bTYPE=AUDIO\b/i.test(line)) continue;
    const attrs = {};
    for (const m of line.slice(line.indexOf(":") + 1).matchAll(/([A-Z0-9-]+)=((?:"[^"]*")|[^,]*)/gi)) {
      attrs[m[1].toLowerCase()] = m[2].replace(/^"|"$/g, "");
    }
    if (!attrs.uri) continue;
    let absUri = "";
    try { absUri = new URL(attrs.uri, masterUrl).href; } catch { continue; }
    const langCode = normalizeAudioLangCode(attrs.language || attrs.name);
    tracks.push({
      language: attrs.language || langCode || "",
      langCode,
      name: attrs.name || attrs.language || langCode || "",
      isDefault: /\bYES\b/i.test(attrs.default || ""),
      uri: absUri,
    });
  }
  return tracks;
}

function selectAudioRendition(tracks, requestedLang = "") {
  if (!tracks.length) return null;
  const reqNorm = normalizeAudioLangCode(requestedLang);
  if (reqNorm) {
    const byReq = tracks.find(
      (t) => t.langCode === reqNorm
        || t.language.toLowerCase() === requestedLang.toLowerCase()
        || t.name.toLowerCase() === requestedLang.toLowerCase()
    );
    if (byReq) return byReq;
  }
  return tracks.find((t) => t.isDefault) ?? tracks[0];
}

function parseMediaPlaylistDetails(playlistText, playlistUrl) {
  const entries = [];
  const keyUris = [];
  const mapUris = [];
  let pendingDuration = 6;
  let targetDuration = 10;

  for (const rawLine of playlistText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const td = line.match(/^#EXT-X-TARGETDURATION:(\d+(?:\.\d+)?)/i);
    if (td) {
      targetDuration = Math.ceil(Number(td[1])) || 10;
      continue;
    }
    const inf = line.match(/^#EXTINF:([\d.]+)/i);
    if (inf) {
      pendingDuration = Number(inf[1]) || 6;
      continue;
    }
    if (/^#EXT-X-KEY:/i.test(line)) {
      const u = line.match(/URI="([^"]+)"/i)?.[1];
      let abs = "";
      try { if (u) abs = new URL(u, playlistUrl).href; } catch {}
      const keyIdx = abs ? keyUris.push(abs) - 1 : -1;
      entries.push({ kind: "key", line, uri: abs, keyIdx });
      continue;
    }
    if (/^#EXT-X-MAP:/i.test(line)) {
      const u = line.match(/URI="([^"]+)"/i)?.[1];
      let abs = "";
      try { if (u) abs = new URL(u, playlistUrl).href; } catch {}
      const mapIdx = abs ? mapUris.push(abs) - 1 : -1;
      entries.push({ kind: "map", line, uri: abs, mapIdx });
      continue;
    }
    if (line.startsWith("#")) continue;
    try {
      entries.push({ kind: "seg", duration: pendingDuration, url: new URL(line, playlistUrl).href });
      pendingDuration = 6;
    } catch {}
  }

  return {
    targetDuration,
    entries,
    mediaUrls: entries.filter((e) => e.kind === "seg").map((e) => e.url),
  };
}

function unwrapDirectCdnTarget(url, defaultHeaders = {}) {
  let targetUrl = url;
  const derivedHeaders = { ...defaultHeaders };

  try {
    const pre = new URL(url);
    if (pre.pathname.startsWith("/stream/animesalt/") && pre.searchParams.has("resource")) {
      const inner = Buffer.from(pre.searchParams.get("resource"), "base64url").toString("utf8");
      if (/^https:\/\//i.test(inner)) {
        targetUrl = inner;
      }
    } else if (pre.pathname === "/proxy/hls" && pre.searchParams.has("url")) {
      const inner = pre.searchParams.get("url") || "";
      if (/^https?:\/\//i.test(inner)) {
        targetUrl = inner;
        const innerRef = pre.searchParams.get("ref") || pre.searchParams.get("referer") || "";
        if (innerRef) derivedHeaders.Referer = innerRef;
        const innerUa = pre.searchParams.get("ua") || "";
        if (innerUa) derivedHeaders["User-Agent"] = innerUa;
      }
    }
  } catch {}

  const parsed = new URL(targetUrl);
  if (/ravok/i.test(parsed.hostname) && parsed.pathname.includes("/hls/") && !derivedHeaders.Referer) {
    derivedHeaders.Referer = "https://ravok.buzz/";
  }

  return { targetUrl, parsed, headers: derivedHeaders };
}

function stripFakePngPrefix(buf) {
  if (buf.length < 380) return buf;
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return buf;
  const limit = Math.min(buf.length - 376, 8192);
  for (let start = 4; start < limit; start++) {
    if (buf[start] === 0x47 && buf[start + 188] === 0x47 && buf[start + 376] === 0x47) {
      return buf.subarray(start);
    }
  }
  return buf;
}

/**
 * Fetch helper using persistent undici keep-alive connections for standard CDNs
 * and wreqFetch Chrome TLS impersonation for Settlar/Cloudflare streams.
 */
async function fetchStreamAsset(url, headers = {}, isSettlar = false, signal = null, timeoutMs = 6000) {
  await initHttpKeepAlive();
  const { targetUrl, parsed, headers: unwrappedHeaders } = unwrapDirectCdnTarget(url, headers);
  const needsWreq = isSettlar || parsed.hostname.includes("settlar.io") || parsed.hostname.includes("anipm");
  const isAsCdn = /^as-cdn\d*\.[a-z0-9-]+$/i.test(parsed.hostname);
  const isGoogle = /(?:^|\.)(?:googleusercontent\.com|googleapis\.com)$/i.test(parsed.hostname);

  let reqHeaders;
  if (isAsCdn) {
    reqHeaders = { "User-Agent": DEFAULT_UA, Accept: "*/*", Origin: "https://ravok.buzz" };
  } else if (isGoogle) {
    reqHeaders = { "User-Agent": DEFAULT_UA, Accept: "*/*" };
  } else {
    reqHeaders = { "User-Agent": DEFAULT_UA, Accept: "*/*", ...unwrappedHeaders };
    if (unwrappedHeaders.Referer && !reqHeaders.Origin) {
      try { reqHeaders.Origin = new URL(unwrappedHeaders.Referer).origin; } catch {}
    }
  }

  if (needsWreq) {
    const origin = reqHeaders.Referer ? new URL(reqHeaders.Referer).origin : parsed.origin;
    return wreqFetch(targetUrl, {
      session: "anipm",
      browser: "chrome_149",
      os: "windows",
      signal,
      headers: {
        ...reqHeaders,
        Origin: origin,
      }
    });
  }

  const reqSignal = signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : signal || AbortSignal.timeout(timeoutMs);

  return fetch(targetUrl, {
    signal: reqSignal,
    redirect: "follow",
    headers: reqHeaders,
  });
}

function selectVideoVariant(lines, requestedQuality = "720p") {
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF")) continue;
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const height = resMatch ? parseInt(resMatch[2], 10) : 0;
    const nextLine = lines[i + 1]?.trim();
    if (nextLine && !nextLine.startsWith("#")) {
      variants.push({ uri: nextLine, height, bw });
    }
  }
  if (!variants.length) return null;

  const q = String(requestedQuality || "720p").trim().toLowerCase();
  const targetMatch = q.match(/(\d{3,4})p/);
  const targetHeight = targetMatch ? parseInt(targetMatch[1], 10) : (q === "1080" || q === "highest" || q === "best" ? 1080 : 720);

  if (q === "highest" || q === "best" || targetHeight >= 1080) {
    variants.sort((a, b) => (b.height - a.height) || (b.bw - a.bw));
    return variants[0].uri;
  }

  // Prefer the closest height <= targetHeight (e.g. 720p default for fast Railway downloads), otherwise lowest height > 0
  const withinTarget = variants.filter((v) => v.height > 0 && v.height <= targetHeight);
  if (withinTarget.length) {
    withinTarget.sort((a, b) => (b.height - a.height) || (b.bw - a.bw));
    return withinTarget[0].uri;
  }
  const withHeight = variants.filter((v) => v.height > 0).sort((a, b) => (a.height - b.height) || (b.bw - a.bw));
  if (withHeight.length) return withHeight[0].uri;

  variants.sort((a, b) => b.bw - a.bw);
  return variants[0].uri;
}

/**
 * Resolves an HLS URL (Master or Media playlist) to parsed video and optional demuxed audio playlists.
 */
export async function resolveHlsSegments(streamUrl, headers = {}, isSettlar = false, signal = null, requestedLang = "", requestedQuality = "720p") {
  const masterRes = await fetchStreamAsset(streamUrl, headers, isSettlar, signal, 10000);
  if (!masterRes.ok) {
    throw new Error(`Failed to fetch HLS playlist HTTP ${masterRes.status}: ${streamUrl}`);
  }

  let text = await masterRes.text();
  let mediaUrl = streamUrl;
  let audioDetails = null;
  let selectedAudioLang = "";

  let effectiveLang = requestedLang;
  if (!effectiveLang) {
    try {
      effectiveLang = new URL(streamUrl).searchParams.get("lang") || "";
    } catch {}
  }

  if (text.includes("#EXT-X-STREAM-INF")) {
    const audioTracks = parseMasterAudioRenditions(text, streamUrl);
    const chosenAudio = selectAudioRendition(audioTracks, effectiveLang);
    selectedAudioLang = chosenAudio?.langCode || normalizeAudioLangCode(effectiveLang);

    const lines = text.split(/\r?\n/);
    const bestVariant = selectVideoVariant(lines, requestedQuality);

    const [variantRes, audioRes] = await Promise.all([
      bestVariant ? fetchStreamAsset(new URL(bestVariant, streamUrl).href, headers, isSettlar, signal, 10000) : Promise.resolve(null),
      chosenAudio?.uri ? fetchStreamAsset(chosenAudio.uri, headers, isSettlar, signal, 10000) : Promise.resolve(null),
    ]);

    if (bestVariant && variantRes?.ok) {
      mediaUrl = new URL(bestVariant, streamUrl).href;
      text = await variantRes.text();
    }
    if (chosenAudio?.uri && audioRes?.ok) {
      const audioText = await audioRes.text();
      const parsedAudio = parseMediaPlaylistDetails(audioText, chosenAudio.uri);
      if (parsedAudio.mediaUrls.length > 0) audioDetails = parsedAudio;
    }
  }

  const videoDetails = parseMediaPlaylistDetails(text, mediaUrl);
  if (videoDetails.mediaUrls.length === 0) {
    throw new Error(`No media segments found in HLS playlist: ${streamUrl}`);
  }

  return {
    mediaUrl,
    segments: videoDetails.mediaUrls,
    audioSegments: audioDetails?.mediaUrls || [],
    videoDetails,
    audioDetails,
    selectedAudioLang,
  };
}

const SEGMENT_CONCURRENCY = 16;

async function fetchBufferWithFastRetries(url, headers, isSettlar, signal, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error("Download aborted");
    try {
      const res = await fetchStreamAsset(url, headers, isSettlar, signal, 6000);
      if (res.ok) {
        return stripFakePngPrefix(Buffer.from(await res.arrayBuffer()));
      }
      if (res.status < 500 && attempt >= retries) return Buffer.alloc(0);
    } catch (err) {
      if (signal?.aborted) throw err;
      if (attempt >= retries) {
        console.warn(`Segment failed after ${retries + 1} attempts (${url.slice(0, 70)}):`, err.message);
      }
    }
  }
  return Buffer.alloc(0);
}

/**
 * Downloads all playlist segments + key/init resources using a 16-worker bounded pool directly to
 * disk, and writes a local FFmpeg-ready `.m3u8` referencing local segment filenames.
 */
async function downloadPlaylistToLocalM3u8(details, prefix, segDir, m3u8Filename, headers, isSettlar, signal, onProgress = null) {
  const jobs = [];
  const segFilenames = new Map();
  const keyFilenames = new Map();
  const mapFilenames = new Map();

  let segCounter = 0;
  for (const entry of details.entries) {
    if (entry.kind === "key" && entry.uri && !keyFilenames.has(entry.uri)) {
      const fname = `${prefix}_key_${entry.keyIdx}.bin`;
      keyFilenames.set(entry.uri, fname);
      jobs.push({ url: entry.uri, filePath: path.join(segDir, fname) });
    } else if (entry.kind === "map" && entry.uri && !mapFilenames.has(entry.uri)) {
      const fname = `${prefix}_init_${entry.mapIdx}.mp4`;
      mapFilenames.set(entry.uri, fname);
      jobs.push({ url: entry.uri, filePath: path.join(segDir, fname) });
    } else if (entry.kind === "seg") {
      const fname = `${prefix}_${String(segCounter++).padStart(5, "0")}.ts`;
      segFilenames.set(entry.url, fname);
      jobs.push({ url: entry.url, filePath: path.join(segDir, fname) });
    }
  }

  let nextIdx = 0;
  let completed = 0;
  const total = jobs.length;

  async function worker() {
    while (nextIdx < total && !signal?.aborted) {
      const job = jobs[nextIdx++];
      const buf = await fetchBufferWithFastRetries(job.url, headers, isSettlar, signal, 2);
      if (signal?.aborted) throw new Error("Download aborted");
      await fs.promises.writeFile(job.filePath, buf);
      completed++;
      if (onProgress && (completed % 25 === 0 || completed === total)) {
        onProgress({ current: completed, total, percent: Math.round((completed / total) * 100) });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(SEGMENT_CONCURRENCY, total) }, () => worker()));
  if (signal?.aborted) throw new Error("Download aborted");

  const outLines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${details.targetDuration || 10}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
  ];
  for (const entry of details.entries) {
    if (entry.kind === "key") {
      const localKey = entry.uri ? keyFilenames.get(entry.uri) : "";
      outLines.push(localKey ? entry.line.replace(/URI="([^"]+)"/i, `URI="${localKey}"`) : entry.line);
    } else if (entry.kind === "map") {
      const localMap = entry.uri ? mapFilenames.get(entry.uri) : "";
      outLines.push(localMap ? entry.line.replace(/URI="([^"]+)"/i, `URI="${localMap}"`) : entry.line);
    } else if (entry.kind === "seg") {
      outLines.push(`#EXTINF:${entry.duration.toFixed(6)},`);
      outLines.push(segFilenames.get(entry.url));
    }
  }
  outLines.push("#EXT-X-ENDLIST");

  const localM3u8Path = path.join(segDir, m3u8Filename);
  await fs.promises.writeFile(localM3u8Path, outLines.join("\n"), "utf8");
  return localM3u8Path;
}

/**
 * Downloads an HLS stream directly into a valid MP4 container using a 16-worker parallel segment
 * downloader and local zero-reencode FFmpeg `-c copy` muxing.
 */
export async function downloadHlsToMp4(streamUrl, options = {}, outputPath) {
  const {
    referer = "",
    isSettlar = false,
    lang = "",
    quality = "720p",
    signal = null,
    onProgress = null,
    timeoutMs = 600_000
  } = options;

  const headers = {};
  if (referer) headers.Referer = referer;

  const { videoDetails, audioDetails, selectedAudioLang } = await resolveHlsSegments(streamUrl, headers, isSettlar, signal, lang, quality);
  const effectiveAudioLang = normalizeAudioLangCode(selectedAudioLang || lang);

  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const segDir = path.join(path.dirname(outputPath), `.seg_${stamp}`);
  const tempRawMp4 = outputPath.replace(/\.mp4$/i, "") + `.tmp_${stamp}.mp4`;
  await fs.promises.mkdir(segDir, { recursive: true });

  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  const mergedSignal = signal && typeof AbortSignal.any === "function"
    ? AbortSignal.any([signal, timeoutController.signal])
    : signal || timeoutController.signal;

  try {
    console.log(`[MediaProcessor] 16-worker parallel fetch: ${videoDetails.mediaUrls.length} video + ${audioDetails?.mediaUrls.length || 0} audio (${effectiveAudioLang || "default"})...`);

    const downloadTasks = [
      downloadPlaylistToLocalM3u8(videoDetails, "v", segDir, "video.m3u8", headers, isSettlar, mergedSignal, onProgress),
    ];
    if (audioDetails) {
      downloadTasks.push(
        downloadPlaylistToLocalM3u8(audioDetails, "a", segDir, "audio.m3u8", headers, isSettlar, mergedSignal, null)
      );
    }

    await Promise.all(downloadTasks);

    const ffmpegArgs = [
      "-y",
      "-allowed_extensions", "ALL",
      "-protocol_whitelist", "file,crypto,data",
      "-i", "video.m3u8",
      ...(audioDetails ? [
        "-allowed_extensions", "ALL",
        "-protocol_whitelist", "file,crypto,data",
        "-i", "audio.m3u8",
        "-map", "0:v:0",
        "-map", "1:a:0",
        "-shortest",
      ] : [
        "-map", "0:v:0",
        "-map", "0:a:0?",
      ]),
      "-c", "copy",
      ...(effectiveAudioLang && /^[a-z]{3}$/i.test(effectiveAudioLang) ? ["-metadata:s:a:0", `language=${effectiveAudioLang}`] : []),
      "-movflags", "+faststart",
      tempRawMp4,
    ];

    console.log(`[MediaProcessor] Muxing local playlists (-c copy) for audio=${effectiveAudioLang || "default"}...`);
    await execFileAsync(FFMPEG_PATH, ffmpegArgs, { cwd: segDir, timeout: 120_000 });

    const probe = await probeMedia(tempRawMp4);
    if (!probe.isValid) {
      throw new Error(`Generated MP4 failed validation: ${probe.error || "Missing streams or invalid container"}`);
    }

    if (!probe.isH264 || !probe.isAac) {
      await execFileAsync(FFMPEG_PATH, [
        "-y",
        "-i", tempRawMp4,
        "-c:v", "libx264",
        "-preset", "fast",
        "-crf", "22",
        "-c:a", "aac",
        "-b:a", "192k",
        ...(effectiveAudioLang && /^[a-z]{3}$/i.test(effectiveAudioLang) ? ["-metadata:s:a:0", `language=${effectiveAudioLang}`] : []),
        "-movflags", "+faststart",
        outputPath,
      ], { timeout: 300_000 });
      try { if (fs.existsSync(tempRawMp4)) fs.unlinkSync(tempRawMp4); } catch {}
    } else {
      fs.renameSync(tempRawMp4, outputPath);
    }

    const finalProbe = await probeMedia(outputPath);
    if (!finalProbe.isValid) {
      try { fs.unlinkSync(outputPath); } catch {}
      throw new Error("Final MP4 validation failed after processing");
    }

    return {
      success: true,
      outputPath,
      probe: finalProbe,
      audioLanguage: effectiveAudioLang,
    };
  } finally {
    clearTimeout(timer);
    try { fs.rmSync(segDir, { recursive: true, force: true }); } catch {}
    try { if (fs.existsSync(tempRawMp4)) fs.unlinkSync(tempRawMp4); } catch {}
  }
}

/**
 * Downloads a direct MP4 video file and verifies its container and codecs.
 */
export async function downloadDirectMp4(streamUrl, options = {}, outputPath) {
  const {
    referer = "",
    signal = null,
    onProgress = null,
    timeoutMs = 300_000
  } = options;

  const headers = {};
  if (referer) headers.Referer = referer;

  const tempPath = outputPath.replace(/\.mp4$/i, "") + `.tmp_${Date.now()}.mp4`;

  try {
    const res = await fetchStreamAsset(streamUrl, headers, false, signal);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching MP4 stream: ${streamUrl}`);

    const fileStream = fs.createWriteStream(tempPath);
    const totalBytes = parseInt(res.headers.get("content-length") || "0", 10);
    let downloadedBytes = 0;

    const reader = res.body.getReader();
    while (true) {
      if (signal?.aborted) throw new Error("Download aborted");
      const { done, value } = await reader.read();
      if (done) break;
      fileStream.write(Buffer.from(value));
      downloadedBytes += value.length;
      if (onProgress && totalBytes > 0 && downloadedBytes % (1024 * 512) === 0) {
        onProgress({
          current: downloadedBytes,
          total: totalBytes,
          percent: Math.round((downloadedBytes / totalBytes) * 100)
        });
      }
    }
    await new Promise((resolve) => fileStream.end(resolve));

    // Probe downloaded file
    const probe = await probeMedia(tempPath);
    if (!probe.isValid) {
      try { fs.unlinkSync(tempPath); } catch { }
      throw new Error(`Direct MP4 failed validation: ${probe.error || "Corrupted media"}`);
    }

    // Remux with faststart to ensure instant playback in browsers and mobile
    await execFileAsync(FFMPEG_PATH, [
      "-y",
      "-i", tempPath,
      "-map", "0:v:0",
      "-map", "0:a:0?",
      "-c", "copy",
      "-movflags", "+faststart",
      outputPath
    ]);

    try { fs.unlinkSync(tempPath); } catch { }

    const finalProbe = await probeMedia(outputPath);
    return {
      success: true,
      outputPath,
      probe: finalProbe
    };
  } catch (err) {
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch { }
    throw err;
  }
}

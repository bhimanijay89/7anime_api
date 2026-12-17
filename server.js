import "dotenv/config";
import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, unlinkSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import path, { dirname, join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import worker from "./index.js";
import { ENABLE_SERVER_3 } from "./core/episode-strategy.js";
import { initHttpKeepAlive, getPublicBaseUrl } from "./core/http.js";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSIBLE_RE = /(?:application\/json|application\/vnd\.apple\.mpegurl|application\/x-mpegurl|text\/|image\/svg\+xml)/i;

function computeWeakEtag(buf) {
  const hash = createHash("sha1").update(buf).digest("base64url").slice(0, 16);
  return `W/"${buf.length.toString(16)}-${hash}"`;
}
import {
  formatDownloadFilename,
  generateEpisodeMp4,
  resolveOrAwaitEpisodeMp4,
  serveMp4File,
  startOrPollDownloadJob,
  DOWNLOAD_TEMP_DIR,
  PROVIDER_PRIORITY
} from "./services/download-service.js";
import {
  downloadHlsToMp4,
  downloadDirectMp4,
  probeMedia
} from "./services/media-processor.js";

const PORT  = Number(process.env.PORT) || 4000;
const HOST  = process.env.HOST || "0.0.0.0";
const BASE  = process.env.BASE_PATH ?? "";
const TRUST_PROXY = true;
const API_VERSION = "2.3";
const __dir = dirname(fileURLToPath(import.meta.url));

/**
 * Resolves the public origin behind Railway / reverse proxies (trust proxy enabled)
 * so generated URLs inherit https:// and the external hostname cleanly.
 */
function resolveExternalOrigin(req) {
  return TRUST_PROXY ? getPublicBaseUrl(req, PORT) : `http://${req.headers["host"] || `localhost:${PORT}`}`;
}

const STATIC = {
  "/":            { file: "docs/landing.html", mime: "text/html" },
  "/docs":        { file: "docs/index.html",   mime: "text/html" },
  "/player":      { file: "docs/player.html",  mime: "text/html" },
  "/preview":     { file: "docs/player.html",  mime: "text/html" },
  "/style.css":   { file: "docs/style.css",    mime: "text/css"  },
  "/logo.svg":    { file: "docs/logo.svg",     mime: "image/svg+xml" },
  "/logo.png":    { file: "docs/logo.png",     mime: "image/png" },
  "/favicon.png": { file: "docs/logo.png",     mime: "image/png" },
};

function serveStatic(res, entry) {
  try {
    const isText = entry.mime.startsWith("text/") || entry.mime === "image/svg+xml";
    const body = isText
      ? readFileSync(join(__dir, entry.file), "utf8").replaceAll("{{API_VERSION}}", API_VERSION)
      : readFileSync(join(__dir, entry.file));
    res.writeHead(200, {
      "Content-Type":  isText ? `${entry.mime}; charset=utf-8` : entry.mime,
      "Cache-Control": "no-cache",
    });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

async function nodeToRequest(req) {
  const origin   = resolveExternalOrigin(req);
  const stripped = BASE && req.url.startsWith(BASE) ? req.url.slice(BASE.length) || "/" : req.url;
  const url      = `${origin}${stripped}`;

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : null;

  return new Request(url, {
    method:  req.method,
    headers: req.headers,
    body:    body?.length ? body : undefined,
    duplex:  "half",
  });
}

async function handleDownload(req, res) {
  try {
    const parsedUrl = new URL(req.url, resolveExternalOrigin(req));
    const pathname = parsedUrl.pathname;

    let anilistId = parsedUrl.searchParams.get("anilistId") || parsedUrl.searchParams.get("id");
    let episode = parsedUrl.searchParams.get("episode") || parsedUrl.searchParams.get("ep") || "1";
    let audio = parsedUrl.searchParams.get("audio") || "sub";
    let provider = parsedUrl.searchParams.get("provider");
    if (/^\/api\/([a-z0-9_-]+)\/download\/?$/i.test(pathname) && !provider) {
      provider = pathname.match(/^\/api\/([a-z0-9_-]+)\/download\/?$/i)?.[1]?.toLowerCase() || null;
    }
    const episodeIdParam = parsedUrl.searchParams.get("episodeId") || parsedUrl.searchParams.get("epId") || "";
    if (!anilistId && episodeIdParam) {
      const mWatch = episodeIdParam.match(/watch\/([a-z0-9_-]+)\/(\d+)\/(sub|dub)\/([^/]+)/i);
      if (mWatch) {
        if (!provider) provider = mWatch[1].toLowerCase();
        anilistId = mWatch[2];
        audio = mWatch[3].toLowerCase();
        const epNumMatch = mWatch[4].match(/(?:x|-)(\d+(?:\.\d+)?)$/);
        if (epNumMatch) episode = epNumMatch[1];
      }
    }
    const serverNum = (parsedUrl.searchParams.get("server") || "").trim();
    const multiLang = (parsedUrl.searchParams.get("multiLang") || "").trim();
    const titleParam = (parsedUrl.searchParams.get("title") || "").trim();
    const tmdbId = (parsedUrl.searchParams.get("tmdbId") || "").trim();
    const imdbId = (parsedUrl.searchParams.get("imdbId") || parsedUrl.searchParams.get("imdb_id") || "").trim();
    const season = (parsedUrl.searchParams.get("season") || "").trim();
    const mediaType = (parsedUrl.searchParams.get("type") || "").trim().toLowerCase();
    const lang = parsedUrl.searchParams.get("lang") || ((serverNum === "2" || serverNum === "3" || provider === "animesalt" || provider === "nxsha") ? "hin" : "");
    const quality = (parsedUrl.searchParams.get("quality") || "720p").trim().toLowerCase();
    const mode = (parsedUrl.searchParams.get("mode") || "").trim().toLowerCase();
    const streamUrl = parsedUrl.searchParams.get("url");
    let filename = parsedUrl.searchParams.get("filename");
    const referer = parsedUrl.searchParams.get("referer");

    // Support clean URL pattern: /download/:anilistId/:episode/:audio
    const routeMatch = pathname.match(/^\/download\/(\d+)\/(\d+)(?:\/(sub|dub))?\/?$/i);
    if (routeMatch) {
      anilistId = routeMatch[1];
      episode = routeMatch[2];
      if (routeMatch[3]) audio = routeMatch[3];
    }

    const isServer3Direct = serverNum === "3" || provider === "nxsha";
    if (isServer3Direct && !ENABLE_SERVER_3) {
      res.writeHead(503, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      return res.end(JSON.stringify({ ok: false, server: 3, provider: "nxsha", disabled: true, error: "Server 3 (Nxsha) is temporarily disabled" }));
    }
    if (isServer3Direct && !tmdbId && !imdbId && !streamUrl) {
      res.writeHead(400, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      return res.end(JSON.stringify({ ok: false, success: false, error: "Nxsha (server=3) requires tmdbId or imdbId" }));
    }

    // Async JSON job polling mode (?mode=json) prevents Railway 60s edge timeouts during segment fetch
    if ((anilistId || (isServer3Direct && (tmdbId || imdbId))) && mode === "json") {
      const targetKeyId = anilistId || tmdbId || imdbId;
      const job = await startOrPollDownloadJob(anilistId, episode, audio, {
        server: serverNum,
        preferredProvider: provider,
        lang,
        multiLang,
        title: titleParam,
        tmdbId,
        imdbId,
        season,
        mediaType,
        quality,
        fresh: parsedUrl.searchParams.get("fresh") === "1",
        baseUrl: `http://127.0.0.1:${PORT}`,
      });

      const publicOrigin = resolveExternalOrigin(req);
      const outputFilename = formatDownloadFilename(job.result || { animeTitle: job.animeTitle || titleParam, lang, quality }, targetKeyId, episode, lang, filename);
      const dlObj = new URL("/download", publicOrigin);
      if (anilistId) dlObj.searchParams.set("anilistId", String(anilistId));
      if (tmdbId) dlObj.searchParams.set("tmdbId", String(tmdbId));
      if (imdbId) dlObj.searchParams.set("imdbId", String(imdbId));
      if (season) dlObj.searchParams.set("season", String(season));
      if (mediaType) dlObj.searchParams.set("type", mediaType);
      dlObj.searchParams.set("episode", String(episode));
      dlObj.searchParams.set("audio", audio);
      if (serverNum) dlObj.searchParams.set("server", serverNum);
      if (provider) dlObj.searchParams.set("provider", provider);
      if (lang) dlObj.searchParams.set("lang", lang);
      if (multiLang) dlObj.searchParams.set("multiLang", multiLang);
      if (titleParam || job.animeTitle) dlObj.searchParams.set("title", job.animeTitle || titleParam);
      dlObj.searchParams.set("quality", job.quality || quality);
      dlObj.searchParams.set("filename", outputFilename);

      const statusCode = job.status === "ready" ? 200 : job.status === "error" ? 500 : 202;
      res.writeHead(statusCode, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      });
      return res.end(JSON.stringify({
        success: job.status !== "error",
        status: job.status,
        jobId: job.jobId,
        poolMode: job.poolMode,
        providersToTry: job.providersToTry,
        animeTitle: job.animeTitle || job.result?.animeTitle || titleParam || null,
        quality: job.quality || quality,
        progress: job.progress || { current: 0, total: 0, percent: 0 },
        ...(job.elapsedMs !== undefined ? { elapsedMs: job.elapsedMs } : {}),
        ...(job.error ? { error: job.error } : {}),
        ...(job.status === "ready" ? {
          filename: outputFilename,
          downloadUrl: dlObj.href,
          provider: job.result?.provider || provider || null,
          lang: job.result?.lang || lang || null,
          duration: job.result?.probe?.duration || null,
          size: job.result?.probe?.size || null,
        } : {}),
      }));
    }

    // Mode 1: Smart Provider Download with Fallback (when anilistId or server=3 tmdbId/imdbId is present)
    if (anilistId || (isServer3Direct && (tmdbId || imdbId))) {
      const targetKeyId = anilistId || tmdbId || imdbId;
      const abortController = new AbortController();
      req.on("close", () => abortController.abort());

      console.log(`[Server] Initiating smart MP4 download for ID: ${targetKeyId}, Ep: ${episode}, Audio: ${audio}, Server: ${serverNum || "auto"}, Lang: ${lang || "default"}, Quality: ${quality}, Preferred: ${provider || "pool default"}`);

      const result = await resolveOrAwaitEpisodeMp4(anilistId, episode, audio, {
        server: serverNum,
        preferredProvider: provider,
        lang,
        multiLang,
        title: titleParam,
        tmdbId,
        imdbId,
        season,
        mediaType,
        quality,
        fresh: parsedUrl.searchParams.get("fresh") === "1",
        signal: abortController.signal,
        baseUrl: `http://127.0.0.1:${PORT}`
      });

      const outputFilename = formatDownloadFilename(result, targetKeyId, episode, lang, filename);
      return serveMp4File(req, res, result.filePath, outputFilename);
    }

    // Mode 2: Direct Stream URL processing
    if (streamUrl) {
      const cleanBase = (filename || "video")
        .replace(/[^a-zA-Z0-9_\-.]/g, "_")
        .replace(/\.(mp4|ts|m3u8)$/i, "");
      const outputFilename = `${cleanBase}.mp4`;
      const targetPath = join(DOWNLOAD_TEMP_DIR, `${cleanBase}_${Date.now()}.mp4`);

      const abortController = new AbortController();
      req.on("close", () => abortController.abort());

      const isSettlar = (provider === "anipm") || streamUrl.includes("settlar.io");
      const isHls = streamUrl.includes(".m3u8") || streamUrl.includes("/stream/animesalt/") || isSettlar;

      let result;
      if (isHls) {
        result = await downloadHlsToMp4(streamUrl, {
          referer: referer || (isSettlar ? "https://embed.settlar.io/" : ""),
          isSettlar,
          lang,
          quality,
          signal: abortController.signal
        }, targetPath);
      } else {
        result = await downloadDirectMp4(streamUrl, {
          referer,
          signal: abortController.signal
        }, targetPath);
      }

      return serveMp4File(req, res, result.outputPath, outputFilename);
    }

    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      error: "Missing required parameters. Use ?anilistId=...&episode=... or ?url=..."
    }));
  } catch (err) {
    console.error("[Server] Download error:", err.message);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err.message }));
    } else {
      res.end();
    }
  }
}

const server = http.createServer(async (req, res) => {
  console.log(`→ ${req.method} ${req.url}`);

  const pathname = req.url.split("?")[0];
  if (
    pathname === "/download"
    || pathname.startsWith("/download/")
    || (/^\/api\/(?:[a-z0-9_-]+\/)?download\/?$/i.test(pathname) && /(?:^|[?&])mode=json(?:&|$)/i.test(req.url))
  ) {
    return handleDownload(req, res);
  }

  const staticEntry = STATIC[pathname];

  if ((req.method === "GET" || req.method === "HEAD") && staticEntry) {
    if (req.method === "HEAD") {
      res.writeHead(200, {
        "Content-Type":  staticEntry.mime + "; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      return res.end();
    }
    return serveStatic(res, staticEntry);
  }

  const tStart = performance.now();
  try {
    const request  = await nodeToRequest(req);
    const response = await worker.fetch(request, { API_VERSION });

    res.statusCode = response.status;
    for (const [k, v] of response.headers) res.setHeader(k, v);

    const elapsedMs = () => (performance.now() - tStart).toFixed(2);
    const exposeExisting = res.getHeader("Access-Control-Expose-Headers");
    if (exposeExisting) {
      const val = String(exposeExisting);
      if (!/X-Response-Time-Ms/i.test(val)) {
        res.setHeader("Access-Control-Expose-Headers", `${val}, X-Response-Time-Ms, ETag, X-Cache`);
      }
    } else {
      res.setHeader("Access-Control-Expose-Headers", "X-Response-Time-Ms, ETag, X-Cache");
    }

    if (req.method === "HEAD" || response.status === 204 || response.status === 304 || !response.body) {
      res.setHeader("X-Response-Time-Ms", elapsedMs());
      res.end();
      return;
    }

    const contentType = String(response.headers.get("content-type") || "");
    const reqUrlStr = String(req.url || "");
    const alreadyEncoded = response.headers.has("content-encoding");
    const isCompressible = !alreadyEncoded
      && response.status >= 200
      && response.status < 300
      && !/\/download/i.test(reqUrlStr)
      && COMPRESSIBLE_RE.test(contentType);

    if (isCompressible) {
      let outBuf = Buffer.from(await response.arrayBuffer());

      // ETag + 304 Not Modified on GET JSON/text payloads
      if (req.method === "GET" && outBuf.length > 0 && !response.headers.has("etag")) {
        const etag = computeWeakEtag(outBuf);
        res.setHeader("ETag", etag);
        const ifNoneMatch = String(req.headers["if-none-match"] || "").trim();
        if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch.split(",").map((s) => s.trim()).includes(etag))) {
          res.statusCode = 304;
          res.removeHeader("content-length");
          res.setHeader("X-Response-Time-Ms", elapsedMs());
          res.end();
          return;
        }
      }

      const acceptEncoding = String(req.headers["accept-encoding"] || "").toLowerCase();
      if (outBuf.length >= 256) {
        if (/\bbr\b/.test(acceptEncoding)) {
          outBuf = await brotliAsync(outBuf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
          res.setHeader("Content-Encoding", "br");
          res.setHeader("Vary", "Accept-Encoding");
        } else if (/\bgzip\b/.test(acceptEncoding)) {
          outBuf = await gzipAsync(outBuf, { level: 6 });
          res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Vary", "Accept-Encoding");
        }
      }

      res.setHeader("Content-Length", String(outBuf.length));
      res.setHeader("X-Response-Time-Ms", elapsedMs());
      res.end(outBuf);
      return;
    }

    // Zero-copy streaming for binary media (.ts, .m4s, .mp4, .aac) and non-compressible bodies
    res.setHeader("X-Response-Time-Ms", elapsedMs());
    try {
      await pipeline(Readable.fromWeb(response.body), res);
    } catch (streamErr) {
      if (streamErr?.code !== "ERR_STREAM_PREMATURE_CLOSE" && !res.destroyed) {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: streamErr?.message || "Stream failed" }));
        } else {
          res.destroy();
        }
      }
    }
  } catch (err) {
    console.error("Unhandled error:", err);
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: err.message }));
  }
});

initHttpKeepAlive();

// Prevent idle keep-alive socket close races with reverse proxies / polling clients
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  console.log(`7Anime server → http://${HOST}:${PORT}`);
});

<div align="center">

<img src="docs/logo.png" height="80" alt="7Anime"/>

# 7Anime API

**Anime streaming & download aggregator API — one endpoint, all your sources.**

</div>

---

## What is this?

A single API that aggregates anime episode lists, streaming links, and downloadable video variants from multiple providers. Give it an AniList ID, get back everything — episodes, sources, stream URLs, and direct download qualities — all in one place.

## Notice!
***This API intentionally uses AniList as its catalog and identity layer. When AniList is unavailable, the API may be partially unavailable or unstable as well. If you do not want an AniList-backed catalog, this simply is not the API for your use case!.***

---

## Providers

Six active providers are wired into the API. Coverage and stream availability vary by title and upstream site conditions.

| Provider | API Route Name | Highlights |
|---|---|---|
| **AniHQ** | `anihq` | Sub/dub catalogs; title and installment matching |
| **Reanime** | `reanime` | Broad catalog; FlixCloud manifest proxy support |
| **AniKoto** | `anikoto` | Broad catalog; MegaPlay HLS + direct download links |
| **Pahenime** | `pahenime` | AniList-ID-verified catalog; decoded HLS and player embed |
| **Ani.pm** | `anipm` | Soft-sub and hard-sub variants |
| **AnimeSalt** | `animesalt` | Season-aware matching; Ravok HLS and language-specific server embeds |

### Embed Extractors

| Extractor | Coverage |
|---|---|
| Byse | Challenge flow and AES-GCM playback payload |
| DataSV | Embed URL matcher |
| FlixCloud | WASM-derived playlist key and AES-CBC stream payload |
| MegaPlay | Embed matcher and AES-CBC source payload |
| Nova | AES-128-CBC source payload |
| Vidmoly | Embed URL matcher |
| Vidplay | Embed URL matcher |
| VOE | Obfuscated source payload |

---

## Routes

```
GET /map/:anilistId
```
Returns cross-platform ID mappings — MAL, TVDB, TMDB, Kitsu, AniDB, and more.

```
GET /episodes/:anilistId
GET /episodes/:provider[/:provider...]/:anilistId
```
Returns episode lists in a single response with smart background refresh and in-flight deduplication. Pass one or more provider names in the path to filter results — e.g. `/episodes/animesalt/anihq/16498` returns only those two. Omit providers to get all of them.

```
GET /watch/:provider/:anilistId/sub|dub/:provider-:ep
```
Returns stream URLs for a specific episode from a specific provider.

```
GET /stream/reanime/:id/sub|dub/:ep
GET /reanime/manifest?url=...&key=...
GET /stream/animesalt/:episodeSlug/sub|dub
```
Direct stream / manifest proxy routes for Reanime and AnimeSalt.

---

## Episode `/download` Endpoint

Resolve direct downloadable video links and quality variants (`1080p`, `720p`, `480p`, `360p`, `sub`/`dub`) with required headers and suggested MP4 filenames (`{AnimeTitle}-EP{Number}-{Quality}.mp4`).

### Provider-scoped Download
```
GET /api/:provider/download?episodeId=...&server=...&category=sub|dub
```

### Unified Fallback Download
```
GET /api/download?episodeId=...&provider=...&category=sub|dub
```

#### Query Parameters

| Parameter | Required | Description |
|---|---|---|
| `episodeId` | Yes | Episode ID from `/episodes` (e.g. `watch/animesalt/16498/sub/animesalt-attack-on-titan-1x1`) or episode number when paired with `anilistId`. |
| `provider` | No | Preferred provider (`anihq`, `reanime`, `anikoto`, `pahenime`, `anipm`, `animesalt`) on `/api/download`. |
| `category` | No | Audio preference: `sub` or `dub` (defaults to category in `episodeId` or `sub`). |
| `server` | No | Optional server filter (e.g. `Ravok`, `HD-1`). |
| `anilistId` | No | AniList ID when passing a short numeric/slug `episodeId` (e.g. `?anilistId=16498&episodeId=1`). |

#### `curl` Examples

```bash
# Provider-scoped download (AnimeSalt)
curl "http://localhost:4000/api/animesalt/download?episodeId=watch/animesalt/16498/sub/animesalt-attack-on-titan-1x1&category=sub"

# Unified fallback download (with preferred provider)
curl "http://localhost:4000/api/download?episodeId=1&anilistId=16498&provider=anihq&category=sub"
```

#### Example JSON Response

```json
{
  "success": true,
  "data": {
    "anilistId": 16498,
    "episode": 1,
    "episodeId": "watch/animesalt/16498/sub/animesalt-attack-on-titan-1x1",
    "provider": "animesalt",
    "category": "sub",
    "title": "Attack on Titan",
    "downloads": [
      {
        "quality": "1080p",
        "url": "http://localhost:4000/stream/animesalt/attack-on-titan-1x1/sub?lang=jpn&resource=...",
        "isM3U8": true,
        "server": "Ravok",
        "category": "sub",
        "language": "Japanese",
        "bandwidth": 4200000,
        "headers": {
          "User-Agent": "Mozilla/5.0 ...",
          "Referer": "http://localhost:4000/"
        },
        "filename": "Attack_on_Titan-EP1-1080p.mp4"
      },
      {
        "quality": "720p",
        "url": "http://localhost:4000/stream/animesalt/attack-on-titan-1x1/sub?lang=jpn&resource=...",
        "isM3U8": true,
        "server": "Ravok",
        "category": "sub",
        "language": "Japanese",
        "bandwidth": 2100000,
        "headers": {
          "User-Agent": "Mozilla/5.0 ...",
          "Referer": "http://localhost:4000/"
        },
        "filename": "Attack_on_Titan-EP1-720p.mp4"
      }
    ],
    "subtitles": []
  }
}
```

#### Local MP4 Muxing Endpoint (`server.js`)

```
GET /download/:anilistId/:episode/:audio
GET /download?anilistId=...&episode=...&audio=sub|dub&provider=...
```
Remuxes streams and soft subtitles into a single playable `.mp4` file using FFmpeg on self-hosted Node.js instances.

---

<a id="reanime-flixcloud-playback"></a>
## ReAnime / FlixCloud playback notes

<details>
<summary>Click to see playback/decryption guide</summary>

ReAnime uses FlixCloud for some streams. The returned `url` can be a signed HLS master URL, but FlixCloud may return the manifest as a Base64 + XOR payload instead of plaintext `#EXTM3U`.

The API also exposes `/reanime/manifest?url=...&key=...` to automatically decode and rewrite FlixCloud playlists, or you can use `playlist_key` / `key` directly in your own proxy/player.

</details>

---

## Performance & Caching

- **Persistent HTTP Keep-Alive Pooling:** Uses an `undici` global connection pool (`keepAliveTimeout: 30s`, `connections: 128`) in Node.js to eliminate repeated TLS handshakes.
- **Parallel Execution & Strict Timeouts:** Upstream scraper and extractor calls run concurrently via `Promise.allSettled` with strict per-request timeouts (`5s–8s`).
- **In-Flight Request Deduplication:** Concurrent requests for the same anime mapping, episode list, watch stream, or download metadata share a single upstream fetch.
- **Shared Redis & Memory Caching:** Static metadata/episodes (including AnimeSalt `4-day` / `345,600s` TTL) and short-TTL ephemeral stream/download links (`60s`) are cached in memory, disk, and Upstash Redis when `CACHE_ENABLED=true`.

---

## Self-hosted

```bash
git clone https://github.com/bhimanijay89/7anime_api
cd 7anime_api
npm install
cp .env.example .env
node server.js
```

Runs on Node.js (`>= 20`). No build step needed.

### Environment variables

Copy `.env.example` to `.env` and fill in the values.

| Variable | Default | Notes |
|---|---|---|
| `CACHE_ENABLED` | `false` | Set to `true` to enable caching (memory + disk + Redis). |
| `UPSTASH_REDIS_REST_URL` | — | From [upstash.com](https://upstash.com). Only used when `CACHE_ENABLED=true`. |
| `UPSTASH_REDIS_REST_TOKEN` | — | From [upstash.com](https://upstash.com). Only used when `CACHE_ENABLED=true`. |
| `DEFAULT_REDIS_TTL` | `900` | Seconds. Fallback expiry for Redis writes when a per-item TTL isn't computed. |
| `PORT` | `4000` | Local dev server port (`server.js` only). |

---

## Deploying on Vercel

> ⚠️ **Not recommended.** Vercel runs on shared datacenter IPs that are widely blocked by anime streaming sites. Use a self-hosted VPS, Railway, or Render for reliable scraping.

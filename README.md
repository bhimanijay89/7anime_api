<div align="center">

<img src="docs/logo.png" height="80" alt="7Anime"/>

# 7Anime API

**Anime streaming & download aggregator API — one endpoint, all your sources.**

[![GitHub stars](https://img.shields.io/github/stars/bhimanijay89/7anime_api?style=flat-square&color=yellow)](https://github.com/bhimanijay89/7anime_api/stargazers)

</div>

---

## What is this?

**7Anime API** is a unified anime streaming and download aggregator API. Give it an AniList ID and get back mapped cross-platform IDs, episode lists, multi-language HLS stream URLs, and direct downloadable video variants — all in one place.

## Notice!
***This API intentionally uses AniList as its catalog and identity layer. When AniList is unavailable, the API may be partially unavailable or unstable as well. If you do not want an AniList-backed catalog, this simply is not the API for your use case.***

---

## Providers

Six active providers are wired into **7Anime API**. Coverage and stream availability vary by title and upstream site conditions.

| Provider | API Route Name | Highlights |
|---|---|---|
| **AniHQ** | `anihq` | Sub/dub catalogs; title and installment matching |
| **AniKoto** | `anikoto` | Broad catalog; MegaPlay HLS + direct download links |
| **PaheAnime** | `pahenime` *(alias: `paheanime`)* | AniList-ID-verified catalog; unwrapped `/stream/pahenime` HLS proxy and player embed |
| **Ani.pm** | `anipm` | Soft-sub and hard-sub Settlar HLS variants |
| **AnimeSalt** | `animesalt` | Season-aware matching; multi-language Ravok HLS (`hin`, `jpn`, `eng`, `tam`, `tel`) with `hls.js` track switching |
| **Nxsha** | `nxsha` | Encrypted TMDB-backed Hindi/multi-language HLS & MP4 extractor supporting AniList auto-mapping (`4-day` cache) and direct `?tmdbId=` queries |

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

## Production Endpoints

### 1. Health & Provider Discovery

```
GET /api-info
GET /
```
*(In `server.js`, `GET /` serves the landing UI and `GET /api-info` returns the JSON discovery payload; on serverless/worker deployments `GET /` returns the discovery JSON.)*

```bash
curl "http://localhost:4000/api-info"
```

```json
{
  "name": "7Anime API 2.3",
  "cache": false,
  "providers": ["anihq", "anikoto", "pahenime", "anipm", "animesalt", "nxsha"],
  "server1Providers": ["anipm", "pahenime", "anikoto", "anihq"],
  "server2Providers": ["animesalt", "nxsha"],
  "routes": [
    "/api-info",
    "/map/:anilistId",
    "/episodes/:anilistId",
    "/episodes/:provider[/:provider...]/:anilistId?map=true|false&tmdbId=...&season=...",
    "/watch/auto/:anilistId/sub|dub/:episode?tmdbId=...&season=...&s2Provider=animesalt|nxsha",
    "/api/stream/resolve?anilistId=...&episode=...&category=sub|dub&tmdbId=...&season=...",
    "/proxy/hls?url=...&ref=...",
    "/api/animesalt/languages/:episodeId",
    "/api/:provider/download?episodeId=...&server=...&category=sub|dub",
    "/api/download?episodeId=...&provider=...&category=sub|dub",
    "/watch/anihq/:id/sub|dub/anihq-:ep",
    "/watch/anikoto/:id/sub|dub/anikoto-:ep",
    "/watch/pahenime/:id/sub|dub/pahenime-:ep",
    "/stream/pahenime",
    "/watch/anipm/:id/sub|dub/anipm-:ep",
    "/watch/animesalt/:id/sub|dub/animesalt-:ep",
    "/stream/animesalt/:episodeSlug/sub|dub?lang=hin|jpn|eng|tam|tel",
    "/watch/nxsha/:id/sub|dub/:ep?tmdbId=...&season=...&lang=hin|jpn|eng|tam|tel"
  ]
}
```

---

### 2. Cross-Platform ID Mapping

```
GET /map/:anilistId
```
Returns cross-platform ID mappings — MAL, TVDB, TMDB, Kitsu, AniDB, synonyms, and franchise relations.

```bash
curl "http://localhost:4000/map/151807"
```

```json
{
  "mappings": {
    "id": 151807,
    "title": "Solo Leveling",
    "malId": 52299,
    "aniId": 151807,
    "kitsuId": 46231,
    "thetvdbId": 389597,
    "episodes": 12
  }
}
```

---

### 3. Anime Info & Episodes

```
GET /episodes/:anilistId
GET /episodes/:provider[/:provider...]/:anilistId?map=true|false
```
Returns aggregated episode lists across all active providers (or filtered to specific providers) with smart background refresh, in-flight request coalescing, and `4-day` (`345,600s`) caching for static metadata.

```bash
# All active providers
curl "http://localhost:4000/episodes/151807"

# Filtered providers without ID map lookup
curl "http://localhost:4000/episodes/animesalt/pahenime/151807?map=false"
```

```json
{
  "page": 1,
  "type": "filtered",
  "animesalt": {
    "meta": {
      "id": "solo-leveling",
      "title": "Solo Leveling",
      "source": "animesalt",
      "numbering": "aniList-installment",
      "availableLanguages": [
        { "name": "Japanese", "code": "jpn" },
        { "name": "English", "code": "eng" },
        { "name": "Telugu", "code": "tel" },
        { "name": "Tamil", "code": "tam" },
        { "name": "Hindi", "code": "hin" }
      ]
    },
    "episodes": {
      "sub": [
        {
          "id": "watch/animesalt/151807/sub/animesalt-solo-leveling-1x1",
          "sourceNumber": "1x1",
          "audio": "sub",
          "number": 1,
          "title": "I'm Used to It",
          "duration": 1440,
          "filler": false
        }
      ],
      "dub": [
        {
          "id": "watch/animesalt/151807/dub/animesalt-solo-leveling-1x1",
          "sourceNumber": "1x1",
          "audio": "dub",
          "number": 1,
          "title": "I'm Used to It",
          "duration": 1440,
          "filler": false
        }
      ]
    }
  }
}
```

---

### 4. Server 1 (Sequential Waterfall + Auto-Failover), Server 2 (`AnimeSalt` Multi-Language) & Universal HLS Proxy

#### Unified Two-Server Auto-Resolution

```
GET /watch/auto/:anilistId/:category/:episode
GET /api/stream/resolve?anilistId=...&episode=...&category=sub|dub&exclude=...&server=1|2&lang=...
```

- **Server 1 (Sequential Waterfall):** Checks `anipm` → `pahenime` → `anikoto` → `anihq` strictly **one-by-one** and stops immediately on the first working playable stream (leaving remaining providers untouched to avoid rate-limits and `20,000ms` stalls). Caches the winning provider per `(anilistId, category)` for `345,600s` (4 days) and returns `fallbackProviders` for automatic `6.5s` stall watchdog failover in `/preview` and `/player`.
- **Server 2 (`AnimeSalt` + `Nxsha` Multi-Language):** Resolves both `animesalt` and `nxsha` (defaulting to Hindi `hin` whenever available), returning `server2` alongside `server2Providers` (`{ animesalt, nxsha }`), `availableLanguages`, `defaultLanguage`, and `streamsByLanguage` for instant switching, and automatically falls back between them if one times out or lacks Hindi. Supports optional `?tmdbId=...&season=...&ep=...&s2Provider=animesalt|nxsha`.

```bash
curl "http://localhost:4000/watch/auto/151807/sub/1"
```

```json
{
  "success": true,
  "anilistId": 151807,
  "episode": 1,
  "category": "sub",
  "title": "Solo Leveling",
  "server1": {
    "provider": "anipm",
    "cachedWinner": false,
    "stream": {
      "url": "https://media.settlar.io/...",
      "proxiedUrl": "http://localhost:4000/proxy/hls?url=...",
      "type": "hls",
      "server": "Ani.pm"
    },
    "fallbackProviders": ["pahenime", "anikoto", "anihq"]
  },
  "server2": {
    "provider": "animesalt",
    "label": "Server 2 (Multi-Language)",
    "defaultLanguage": "hin",
    "availableLanguages": [
      { "name": "Hindi", "code": "hin" },
      { "name": "Japanese", "code": "jpn" },
      { "name": "English", "code": "eng" },
      { "name": "Telugu", "code": "tel" },
      { "name": "Tamil", "code": "tam" }
    ],
    "streamsByLanguage": {
      "hin": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin",
      "jpn": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=jpn"
    }
  }
}
```

#### Universal HLS Proxy Rewriter

```
GET /proxy/hls?url=<encodedUpstreamM3u8>&ref=<encodedReferer>
```
Rewrites master `.m3u8` playlists, nested sub-playlists (`720p/video.m3u8`, audio renditions), `#EXT-X-KEY` / `#EXT-X-MAP` URIs, and `.ts`/`.m4s` segments with upstream `Referer`, `Origin`, and `User-Agent` headers, forcing `Access-Control-Allow-Origin: *` and `Content-Type: application/vnd.apple.mpegurl`. Automatically decodes double-encoded URLs (`%253A` → `:`) and blocks non-media web assets.

```bash
curl "http://localhost:4000/proxy/hls?url=https%3A%2F%2Fexample.com%2Fmaster.m3u8&ref=https%3A%2F%2Fexample.com%2F"
```

---

### 5. Watch & Multi-Language HLS Streams

```
GET /watch/:provider/:anilistId/:category/:provider-:ep
```

#### AnimeSalt Multi-Language Support (`hls.js` Audio Tracks + `?lang=`)

For `AnimeSalt`, `GET /watch/animesalt/:anilistId/:category/animesalt-:slug` defaults to **Hindi (`hin`)** whenever Hindi audio is available (falling back to `jpn` → `eng` otherwise) and exposes `availableLanguages`, `defaultLanguage`, and `streamsByLanguage` at **both** the top level and on the primary `type: "hls"` stream object. Optional `?lang=hin|jpn|eng|tam|tel` overrides the initial audio track.

```bash
curl "http://localhost:4000/watch/animesalt/151807/sub/animesalt-solo-leveling-1x1"
```

```json
{
  "anilistId": 151807,
  "episode": 1,
  "providerEpisode": 1,
  "audio": "sub",
  "defaultLanguage": "hin",
  "availableLanguages": [
    { "name": "Hindi", "code": "hin" },
    { "name": "Japanese", "code": "jpn" },
    { "name": "English", "code": "eng" },
    { "name": "Telugu", "code": "tel" },
    { "name": "Tamil", "code": "tam" }
  ],
  "streamsByLanguage": {
    "hin": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin",
    "jpn": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=jpn",
    "eng": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=eng",
    "tel": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=tel",
    "tam": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=tam"
  },
  "streams": [
    {
      "url": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin",
      "type": "hls",
      "server": "Ravok",
      "referer": "http://localhost:4000/",
      "priority": 5,
      "isActive": true,
      "language": "Hindi",
      "languageCode": "hin",
      "defaultLanguage": "hin",
      "availableLanguages": [
        { "name": "Hindi", "code": "hin" },
        { "name": "Japanese", "code": "jpn" },
        { "name": "English", "code": "eng" },
        { "name": "Telugu", "code": "tel" },
        { "name": "Tamil", "code": "tam" }
      ],
      "streamsByLanguage": {
        "hin": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin",
        "jpn": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=jpn",
        "eng": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=eng",
        "tel": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=tel",
        "tam": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=tam"
      }
    }
  ]
}
```

#### Language-Aware AnimeSalt HLS Stream (`hls.js` compatible)

```
GET /stream/animesalt/:episodeSlug/:category?lang=hin|jpn|eng|tam|tel
```
Returns a CORS-enabled `application/vnd.apple.mpegurl` master playlist with all `#EXT-X-MEDIA:TYPE=AUDIO` renditions (`AUTOSELECT=YES`) and `DEFAULT=YES` set on the requested `?lang=` track so `hls.js` (`hls.audioTracks` / `hls.audioTrack = index`) can switch languages seamlessly and direct `?lang=` playback starts immediately in the requested language.

```bash
curl "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin"
```

#### Nxsha Hindi & Multi-Language (`anilistId` Auto-Mapping + `?tmdbId=` Direct Mode)

```
GET /watch/nxsha/:anilistId/:category/:episode
GET /watch/nxsha/:anilistId/:category/:episode?tmdbId=<id>&season=<season>&ep=<ep>&lang=hin
GET /episodes/nxsha/:anilistId?tmdbId=<id>&season=<season>
```

Automatically resolves `anilistId` → `(tmdbId, season, episode)` via a 4-day (`345,600s`) cached ARM + Ani.zip + AniList prequel-chain mapper, or accepts direct `?tmdbId=&season=&ep=` overrides from frontends. Defaults to Hindi (`hin`) when available and rewrites all `.m3u8` / `.ts` / `.m4s` URLs through `/proxy/hls`.

```bash
# Auto AniList -> TMDB resolution (Solo Leveling Ep 1)
curl "http://localhost:4000/watch/nxsha/151807/sub/1"

# Direct TMDB override (Naruto TMDB 46260 Season 1 Ep 1)
curl "http://localhost:4000/watch/nxsha/20/sub/1?tmdbId=46260&season=1&lang=hin"
```

#### AnimeSalt Language Discovery Endpoint

```
GET /api/animesalt/languages/:episodeId
GET /api/animesalt/languages?episodeId=...&category=sub|dub
```

```bash
curl "http://localhost:4000/api/animesalt/languages/animesalt-solo-leveling-1x1"
```

```json
{
  "success": true,
  "data": {
    "episodeId": "animesalt-solo-leveling-1x1",
    "slug": "solo-leveling-1x1",
    "defaultLanguage": { "name": "Japanese", "code": "jpn" },
    "availableLanguages": [
      { "name": "Japanese", "code": "jpn" },
      { "name": "English", "code": "eng" },
      { "name": "Telugu", "code": "tel" },
      { "name": "Tamil", "code": "tam" },
      { "name": "Hindi", "code": "hin" }
    ],
    "streamsByLanguage": {
      "jpn": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=jpn",
      "eng": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=eng",
      "tel": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=tel",
      "tam": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=tam",
      "hin": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin"
    }
  }
}
```

#### PaheAnime Unwrapped HLS Proxy

```
GET /stream/pahenime?episode=...&quality=...&audioIndex=...&serverIndex=...
```
Automatically strips PaheAnime image headers from upstream playlists and fMP4 segments so any standard HLS player can play PaheAnime streams directly.

---

### 6. Episode `/download` Endpoints

Resolve direct downloadable video links and quality variants (`1080p`, `720p`, `480p`, `360p`, `sub`/`dub`) with required upstream headers and suggested MP4 filenames (`{AnimeTitle}-EP{Number}-{Quality}.mp4`).

```
GET /api/:provider/download?episodeId=...&server=...&category=sub|dub&lang=...
GET /api/download?episodeId=...&provider=...&category=sub|dub&lang=...
```

#### Query Parameters

| Parameter | Required | Description |
|---|---|---|
| `episodeId` | Yes | Episode ID from `/episodes` (e.g. `watch/animesalt/151807/sub/animesalt-solo-leveling-1x1`) or episode number when paired with `anilistId`. |
| `provider` | No | Preferred provider (`anihq`, `anikoto`, `pahenime`, `anipm`, `animesalt`) on `/api/download`. |
| `category` | No | Audio preference: `sub` or `dub` (defaults to category in `episodeId` or `sub`). |
| `server` | No | Optional server filter (e.g. `Ravok`, `Ani.pm`). |
| `lang` | No | Optional language code for `AnimeSalt` (e.g. `hin`, `jpn`, `eng`, `tam`, `tel`). |
| `anilistId` | No | AniList ID when passing a short numeric/slug `episodeId` (e.g. `?anilistId=151807&episodeId=1`). |

```bash
# Provider-scoped download (AnimeSalt Hindi track)
curl "http://localhost:4000/api/animesalt/download?episodeId=watch/animesalt/151807/sub/animesalt-solo-leveling-1x1&category=sub&lang=hin"

# Unified fallback download across active providers
curl "http://localhost:4000/api/download?episodeId=1&anilistId=151807&provider=pahenime&category=sub"
```

```json
{
  "success": true,
  "data": {
    "anilistId": 151807,
    "episode": 1,
    "episodeId": "watch/animesalt/151807/sub/animesalt-solo-leveling-1x1",
    "provider": "animesalt",
    "category": "sub",
    "title": "Solo Leveling",
    "downloads": [
      {
        "quality": "1080p",
        "url": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin&resource=...",
        "isM3U8": true,
        "server": "Ravok",
        "category": "sub",
        "language": "Hindi",
        "bandwidth": 4096000,
        "headers": {
          "User-Agent": "Mozilla/5.0 ...",
          "Referer": "http://localhost:4000/"
        },
        "filename": "Solo_Leveling-EP1-1080p.mp4"
      },
      {
        "quality": "720p",
        "url": "http://localhost:4000/stream/animesalt/solo-leveling-1x1/sub?lang=hin&resource=...",
        "isM3U8": true,
        "server": "Ravok",
        "category": "sub",
        "language": "Hindi",
        "bandwidth": 2048000,
        "headers": {
          "User-Agent": "Mozilla/5.0 ...",
          "Referer": "http://localhost:4000/"
        },
        "filename": "Solo_Leveling-EP1-720p.mp4"
      }
    ],
    "subtitles": []
  }
}
```

#### Local FFmpeg MP4 Muxing (`server.js`)

```
GET /download/:anilistId/:episode/:audio
GET /download?anilistId=...&episode=...&audio=sub|dub&provider=...
```
Remuxes streams and soft subtitles into a single playable `.mp4` file using FFmpeg on self-hosted Node.js instances.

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

---

## Contributing

Repo: [https://github.com/bhimanijay89/7anime_api](https://github.com/bhimanijay89/7anime_api)

- ⭐ **Star the repo** if **7Anime API** helps your project
- 🛠️ **Open a PR** if you want to add or fix a provider

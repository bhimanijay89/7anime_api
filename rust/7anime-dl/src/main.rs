use aes::Aes128;
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use clap::Parser;
use futures::stream::{self, StreamExt};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, ORIGIN, REFERER, USER_AGENT};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::env;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

#[derive(Parser, Debug)]
#[command(name = "7anime-dl", version = "0.1.0", about = "Low-RAM HLS downloader & streaming muxer")]
struct Args {
    /// Path to JSON job specification file (reads stdin if omitted)
    #[arg(long)]
    job_file: Option<PathBuf>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobSpec {
    #[serde(default = "default_mode")]
    mode: String,
    video_playlist_url: Option<String>,
    audio_playlist_url: Option<String>,
    direct_url: Option<String>,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default = "default_ffmpeg")]
    ffmpeg_path: String,
    output_path: PathBuf,
    #[serde(default)]
    lang: String,
    #[serde(default = "default_concurrency")]
    concurrency: usize,
}

fn default_mode() -> String {
    "hls".to_string()
}
fn default_ffmpeg() -> String {
    "ffmpeg".to_string()
}
fn default_concurrency() -> usize {
    20
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JobResult {
    ok: bool,
    segments: usize,
    bytes: u64,
    rss_kb: u64,
    elapsed_ms: u128,
}

#[derive(Clone, Debug)]
enum SegmentKind {
    Init,
    Media,
}

#[derive(Clone, Debug)]
struct SegmentJob {
    kind: SegmentKind,
    url: String,
    key_url: Option<String>,
    iv: Option<[u8; 16]>,
}

fn build_request_headers(target_url: &Url, base_headers: &HashMap<String, String>) -> HeaderMap {
    let mut map = HeaderMap::new();
    let host = target_url.host_str().unwrap_or("").to_ascii_lowercase();
    let is_as_cdn = host.starts_with("as-cdn") && host.contains('.');
    let is_google = host.ends_with("googleusercontent.com") || host.ends_with("googleapis.com");

    let ua = base_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("user-agent"))
        .map(|(_, v)| v.as_str())
        .unwrap_or(DEFAULT_UA);

    if let Ok(v) = HeaderValue::from_str(ua) {
        map.insert(USER_AGENT, v);
    }
    map.insert(ACCEPT, HeaderValue::from_static("*/*"));

    if is_as_cdn {
        map.insert(ORIGIN, HeaderValue::from_static("https://ravok.buzz"));
        return map;
    }
    if is_google {
        return map;
    }

    let mut has_referer = false;
    let mut has_origin = false;
    for (k, v) in base_headers {
        if k.eq_ignore_ascii_case("user-agent") || v.trim().is_empty() {
            continue;
        }
        if k.eq_ignore_ascii_case("referer") {
            has_referer = true;
        } else if k.eq_ignore_ascii_case("origin") {
            has_origin = true;
        }
        if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            map.insert(hn, hv);
        }
    }

    if host.contains("ravok") && target_url.path().contains("/hls/") && !has_referer {
        map.insert(REFERER, HeaderValue::from_static("https://ravok.buzz/"));
        has_referer = true;
    }
    if has_referer && !has_origin {
        if let Some(ref_val) = map.get(REFERER).and_then(|h| h.to_str().ok()) {
            if let Ok(ref_url) = Url::parse(ref_val) {
                let scheme = ref_url.scheme();
                if let Some(rh) = ref_url.host_str() {
                    let origin_str = match ref_url.port() {
                        Some(p) => format!("{scheme}://{rh}:{p}"),
                        None => format!("{scheme}://{rh}"),
                    };
                    if let Ok(hv) = HeaderValue::from_str(&origin_str) {
                        map.insert(ORIGIN, hv);
                    }
                }
            }
        }
    }
    map
}

async fn fetch_bytes_with_retries(
    client: &Client,
    url_str: &str,
    base_headers: &HashMap<String, String>,
    retries: usize,
) -> Result<Vec<u8>, String> {
    let parsed = Url::parse(url_str).map_err(|e| format!("Invalid URL '{url_str}': {e}"))?;
    let mut last_err = String::new();
    for attempt in 0..=retries {
        let headers = build_request_headers(&parsed, base_headers);
        match client.get(parsed.clone()).headers(headers).send().await {
            Ok(resp) => {
                if resp.status().is_success() {
                    match resp.bytes().await {
                        Ok(b) => return Ok(b.to_vec()),
                        Err(e) => last_err = format!("Read body error: {e}"),
                    }
                } else {
                    last_err = format!("HTTP {}", resp.status());
                }
            }
            Err(e) => {
                last_err = format!("Network error: {e}");
            }
        }
        if attempt < retries {
            let jitter_ms = (attempt as u64 + 1) * 200 + ((attempt as u64 * 73) % 120);
            tokio::time::sleep(Duration::from_millis(jitter_ms)).await;
        }
    }
    Err(format!("Failed fetching '{}': {}", &url_str[..url_str.len().min(90)], last_err))
}

fn parse_attr(line: &str, attr_name: &str) -> Option<String> {
    let key = format!("{attr_name}=");
    let upper = line.to_ascii_uppercase();
    let idx = upper.find(&key.to_ascii_uppercase())?;
    let rest = &line[idx + key.len()..];
    if let Some(stripped) = rest.strip_prefix('"') {
        let end = stripped.find('"')?;
        Some(stripped[..end].to_string())
    } else {
        let end = rest.find(',').unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

fn parse_iv_hex(iv_str: &str) -> Option<[u8; 16]> {
    let s = iv_str.trim().trim_start_matches("0x").trim_start_matches("0X");
    if s.is_empty() || s.len() > 32 {
        return None;
    }
    let padded = format!("{s:0>32}");
    let mut out = [0u8; 16];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&padded[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn parse_hls_playlist(text: &str, playlist_url: &str) -> Result<Vec<SegmentJob>, String> {
    let base = Url::parse(playlist_url).map_err(|e| format!("Invalid playlist URL: {e}"))?;
    let mut jobs = Vec::new();
    let mut media_seq: u128 = 0;
    let mut seg_idx: u128 = 0;
    let mut current_key_url: Option<String> = None;
    let mut current_iv: Option<[u8; 16]> = None;

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(seq_str) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(v) = seq_str.trim().parse::<u128>() {
                media_seq = v;
            }
            continue;
        }
        if line.starts_with("#EXT-X-KEY:") {
            let method = parse_attr(line, "METHOD").unwrap_or_default().to_ascii_uppercase();
            if method == "NONE" {
                current_key_url = None;
                current_iv = None;
            } else if method == "AES-128" {
                if let Some(uri) = parse_attr(line, "URI") {
                    current_key_url = base.join(&uri).ok().map(|u| u.to_string());
                }
                current_iv = parse_attr(line, "IV").and_then(|s| parse_iv_hex(&s));
            }
            continue;
        }
        if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = parse_attr(line, "URI") {
                if let Ok(u) = base.join(&uri) {
                    jobs.push(SegmentJob {
                        kind: SegmentKind::Init,
                        url: u.to_string(),
                        key_url: None,
                        iv: None,
                    });
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Ok(u) = base.join(line) {
            let effective_iv = current_iv.or_else(|| {
                current_key_url.as_ref().map(|_| (media_seq + seg_idx).to_be_bytes())
            });
            jobs.push(SegmentJob {
                kind: SegmentKind::Media,
                url: u.to_string(),
                key_url: current_key_url.clone(),
                iv: effective_iv,
            });
            seg_idx += 1;
        }
    }

    if jobs.is_empty() {
        return Err(format!("No segments found in playlist: {playlist_url}"));
    }
    Ok(jobs)
}

fn is_html_or_json(buf: &[u8]) -> bool {
    let head = &buf[..buf.len().min(256)];
    let s = String::from_utf8_lossy(head);
    let trimmed = s.trim_start_matches('\u{feff}').trim_start().to_ascii_lowercase();
    trimmed.starts_with("<html")
        || trimmed.starts_with("<!doctype")
        || trimmed.starts_with("<?xml")
        || trimmed.starts_with("<head")
        || trimmed.starts_with('{')
        || trimmed.starts_with('[')
}

fn has_isobmff_box(buf: &[u8], off: usize) -> bool {
    if buf.len() < off + 8 {
        return false;
    }
    matches!(
        &buf[off + 4..off + 8],
        b"ftyp" | b"moof" | b"styp" | b"sidx" | b"emsg" | b"moov" | b"mdat"
    )
}

fn is_fake_image_wrapper(buf: &[u8]) -> bool {
    buf.len() >= 16
        && (buf.starts_with(&[0x89, 0x50, 0x4E, 0x47])
            || buf.starts_with(b"GIF")
            || buf.starts_with(b"BM")
            || buf.starts_with(&[0xFF, 0xD8, 0xFF])
            || buf.starts_with(b"RIFF"))
}

fn validate_and_strip_segment(raw: Vec<u8>, kind: &SegmentKind) -> Result<Vec<u8>, String> {
    if raw.is_empty() {
        return Err("empty segment (0 bytes)".to_string());
    }
    if is_html_or_json(&raw) {
        return Err("received HTML/JSON error page instead of media".to_string());
    }

    let scan_max = if is_fake_image_wrapper(&raw) {
        raw.len().saturating_sub(4).min(8192)
    } else {
        raw.len().saturating_sub(4).min(512)
    };

    if matches!(kind, SegmentKind::Init) {
        for off in 0..=scan_max {
            if has_isobmff_box(&raw, off) {
                return Ok(if off == 0 { raw } else { raw[off..].to_vec() });
            }
        }
        return Err("invalid init segment (missing ftyp/moov box)".to_string());
    }

    if raw.len() < 188 {
        if raw.len() >= 16 && has_isobmff_box(&raw, 0) {
            return Ok(raw);
        }
        return Err(format!("segment shorter than 188 bytes ({} bytes)", raw.len()));
    }

    for start in 0..=scan_max {
        if raw[start] == 0x47 {
            let ok2 = if start + 188 < raw.len() { raw[start + 188] == 0x47 } else { true };
            let ok3 = if start + 376 < raw.len() { raw[start + 376] == 0x47 } else { true };
            if ok2 && ok3 {
                return Ok(if start == 0 { raw } else { raw[start..].to_vec() });
            }
        }
        if has_isobmff_box(&raw, start) {
            return Ok(if start == 0 { raw } else { raw[start..].to_vec() });
        }
    }

    Err("missing MPEG-TS 0x47 sync byte or ISO-BMFF header".to_string())
}

fn decrypt_aes128(data: &mut Vec<u8>, key: &[u8; 16], iv: &[u8; 16]) -> Result<(), String> {
    if data.is_empty() || data.len() % 16 != 0 {
        return Err(format!("invalid AES-128 block length ({})", data.len()));
    }
    let dec = cbc::Decryptor::<Aes128>::new_from_slices(key, iv)
        .map_err(|e| format!("AES-128 init error: {e}"))?;
    let plain_len = dec
        .decrypt_padded_mut::<Pkcs7>(data)
        .map_err(|e| format!("AES-128 decrypt error: {e}"))?
        .len();
    data.truncate(plain_len);
    Ok(())
}

async fn resolve_playlist_keys(
    client: &Client,
    jobs: &[SegmentJob],
    headers: &HashMap<String, String>,
) -> Result<HashMap<String, [u8; 16]>, String> {
    let mut keys = HashMap::new();
    for j in jobs {
        if let Some(ref kurl) = j.key_url {
            if !keys.contains_key(kurl) {
                let bytes = fetch_bytes_with_retries(client, kurl, headers, 3).await?;
                if bytes.len() != 16 {
                    return Err(format!("Expected 16-byte AES-128 key from {kurl}, got {}", bytes.len()));
                }
                let mut key = [0u8; 16];
                key.copy_from_slice(&bytes);
                keys.insert(kurl.clone(), key);
            }
        }
    }
    Ok(keys)
}

async fn download_and_prepare_segment(
    client: &Client,
    job: SegmentJob,
    headers: &HashMap<String, String>,
    keys: &HashMap<String, [u8; 16]>,
) -> Result<Vec<u8>, String> {
    let parsed = Url::parse(&job.url).map_err(|e| format!("Invalid segment URL: {e}"))?;
    let mut last_err = String::new();
    for attempt in 0..=3 {
        let req_headers = build_request_headers(&parsed, headers);
        match client.get(parsed.clone()).headers(req_headers).send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    last_err = format!("HTTP {}", resp.status());
                } else {
                    match resp.bytes().await {
                        Ok(b) => {
                            let mut buf = b.to_vec();
                            if let (Some(ref kurl), Some(ref iv)) = (&job.key_url, &job.iv) {
                                if is_html_or_json(&buf) {
                                    last_err = "received HTML/JSON on encrypted segment".to_string();
                                    continue;
                                }
                                if let Some(key) = keys.get(kurl) {
                                    decrypt_aes128(&mut buf, key, iv)?;
                                }
                            }
                            match validate_and_strip_segment(buf, &job.kind) {
                                Ok(clean) => return Ok(clean),
                                Err(e) => last_err = e,
                            }
                        }
                        Err(e) => last_err = format!("Body read failed: {e}"),
                    }
                }
            }
            Err(e) => last_err = format!("Request failed: {e}"),
        }
        if attempt < 3 {
            let jitter = (attempt as u64 + 1) * 200 + ((attempt as u64 * 97) % 150);
            tokio::time::sleep(Duration::from_millis(jitter)).await;
        }
    }
    Err(format!("Segment failed ({}): {last_err}", &job.url[..job.url.len().min(80)]))
}

fn verify_ftyp(path: &Path) -> Result<u64, String> {
    let meta = fs::metadata(path).map_err(|e| format!("Output stat error: {e}"))?;
    let size = meta.len();
    if size < 1024 {
        return Err(format!("Output MP4 too small ({size} bytes)"));
    }
    let mut f = File::open(path).map_err(|e| format!("Output open error: {e}"))?;
    let mut head = [0u8; 16];
    f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    f.read_exact(&mut head).map_err(|e| format!("Output header read error: {e}"))?;
    if &head[4..8] != b"ftyp" {
        return Err("Output file does not start with valid MP4 ftyp box".to_string());
    }
    Ok(size)
}

fn read_peak_rss_kb() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(status) = fs::read_to_string("/proc/self/status") {
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmHWM:") {
                    if let Some(num) = rest.split_whitespace().next() {
                        if let Ok(kb) = num.parse::<u64>() {
                            return kb;
                        }
                    }
                }
            }
        }
    }
    0
}

async fn run_hls_job(spec: &JobSpec, client: &Client) -> Result<(usize, u64), String> {
    let v_url = spec
        .video_playlist_url
        .as_deref()
        .ok_or_else(|| "Missing videoPlaylistUrl".to_string())?;
    let v_bytes = fetch_bytes_with_retries(client, v_url, &spec.headers, 2).await?;
    let v_text = String::from_utf8_lossy(&v_bytes);
    let video_jobs = parse_hls_playlist(&v_text, v_url)?;
    let video_keys = Arc::new(resolve_playlist_keys(client, &video_jobs, &spec.headers).await?);

    let concurrency = spec.concurrency.clamp(4, 24);
    let headers_arc = Arc::new(spec.headers.clone());

    let mut temp_audio_path: Option<PathBuf> = None;
    let mut total_segments = video_jobs.len();

    if let Some(ref a_url) = spec.audio_playlist_url {
        let a_bytes = fetch_bytes_with_retries(client, a_url, &spec.headers, 2).await?;
        let a_text = String::from_utf8_lossy(&a_bytes);
        let audio_jobs = parse_hls_playlist(&a_text, a_url)?;
        total_segments += audio_jobs.len();
        let audio_keys = Arc::new(resolve_playlist_keys(client, &audio_jobs, &spec.headers).await?);

        let tmp_audio = env::temp_dir().join(format!(
            "7anime_dl_aud_{}_{}.ts",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        let mut aud_file = tokio::fs::File::create(&tmp_audio)
            .await
            .map_err(|e| format!("Failed creating temp audio pipe file: {e}"))?;

        let mut aud_stream = stream::iter(audio_jobs.into_iter().map(|job| {
            let c = client.clone();
            let h = headers_arc.clone();
            let k = audio_keys.clone();
            async move { download_and_prepare_segment(&c, job, &h, &k).await }
        }))
        .buffered(concurrency);

        while let Some(res) = aud_stream.next().await {
            let buf = res?;
            aud_file
                .write_all(&buf)
                .await
                .map_err(|e| format!("Audio write error: {e}"))?;
        }
        aud_file.flush().await.map_err(|e| e.to_string())?;
        drop(aud_file);
        temp_audio_path = Some(tmp_audio);
    }

    let mut cmd = Command::new(&spec.ffmpeg_path);
    cmd.arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-y")
        .arg("-threads")
        .arg("1")
        .arg("-i")
        .arg("pipe:0");

    if let Some(ref a_path) = temp_audio_path {
        cmd.arg("-i")
            .arg(a_path)
            .arg("-map")
            .arg("0:v:0")
            .arg("-map")
            .arg("1:a:0")
            .arg("-shortest");
    } else {
        cmd.arg("-map").arg("0:v:0").arg("-map").arg("0:a:0?");
    }

    cmd.arg("-c").arg("copy");
    if !spec.lang.is_empty() && spec.lang.len() == 3 && spec.lang.chars().all(|c| c.is_ascii_alphabetic()) {
        cmd.arg("-metadata:s:a:0")
            .arg(format!("language={}", spec.lang.to_ascii_lowercase()));
    }
    cmd.arg("-movflags").arg("+faststart").arg(&spec.output_path);

    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed spawning ffmpeg '{}': {e}", spec.ffmpeg_path))?;

    let mut stdin = child.stdin.take().ok_or("Missing ffmpeg stdin")?;
    let mut stderr = child.stderr.take();

    let stderr_handle = tokio::spawn(async move {
        let mut s = String::new();
        if let Some(ref mut err) = stderr {
            let _ = err.read_to_string(&mut s).await;
        }
        s
    });

    let mut vid_stream = stream::iter(video_jobs.into_iter().map(|job| {
        let c = client.clone();
        let h = headers_arc.clone();
        let k = video_keys.clone();
        async move { download_and_prepare_segment(&c, job, &h, &k).await }
    }))
    .buffered(concurrency);

    let mut pipe_err: Option<String> = None;
    while let Some(res) = vid_stream.next().await {
        match res {
            Ok(buf) => {
                if let Err(e) = stdin.write_all(&buf).await {
                    pipe_err = Some(format!("FFmpeg stdin write failed: {e}"));
                    break;
                }
            }
            Err(e) => {
                pipe_err = Some(e);
                break;
            }
        }
    }
    let _ = stdin.shutdown().await;
    drop(stdin);

    let status = child.wait().await.map_err(|e| format!("FFmpeg wait error: {e}"))?;
    let stderr_text = stderr_handle.await.unwrap_or_default();
    if let Some(ref ap) = temp_audio_path {
        let _ = fs::remove_file(ap);
    }

    if let Some(pe) = pipe_err {
        let _ = fs::remove_file(&spec.output_path);
        return Err(format!("{pe} (ffmpeg stderr: {})", stderr_text.trim()));
    }
    if !status.success() {
        let _ = fs::remove_file(&spec.output_path);
        return Err(format!(
            "FFmpeg exited with {}: {}",
            status.code().map(|c| c.to_string()).unwrap_or_else(|| "signal".to_string()),
            stderr_text.trim()
        ));
    }

    let out_bytes = verify_ftyp(&spec.output_path)?;
    Ok((total_segments, out_bytes))
}

async fn run_direct_job(spec: &JobSpec, client: &Client) -> Result<(usize, u64), String> {
    let url_str = spec
        .direct_url
        .as_deref()
        .ok_or_else(|| "Missing directUrl".to_string())?;
    let parsed = Url::parse(url_str).map_err(|e| format!("Invalid directUrl: {e}"))?;
    let headers = build_request_headers(&parsed, &spec.headers);
    let resp = client
        .get(parsed)
        .headers(headers)
        .send()
        .await
        .map_err(|e| format!("Direct fetch error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Direct MP4 returned HTTP {}", resp.status()));
    }

    let tmp_raw = spec.output_path.with_extension("raw.tmp.mp4");
    let mut file = tokio::fs::File::create(&tmp_raw)
        .await
        .map_err(|e| format!("Create temp file failed: {e}"))?;

    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("Stream read error: {e}"))?;
        file.write_all(&bytes)
            .await
            .map_err(|e| format!("File write error: {e}"))?;
    }
    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);

    let out = Command::new(&spec.ffmpeg_path)
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-y")
        .arg("-threads")
        .arg("1")
        .arg("-i")
        .arg(&tmp_raw)
        .arg("-map")
        .arg("0:v:0")
        .arg("-map")
        .arg("0:a:0?")
        .arg("-c")
        .arg("copy")
        .arg("-movflags")
        .arg("+faststart")
        .arg(&spec.output_path)
        .output()
        .await
        .map_err(|e| format!("FFmpeg remux spawn failed: {e}"))?;

    let _ = fs::remove_file(&tmp_raw);
    if !out.status.success() {
        let _ = fs::remove_file(&spec.output_path);
        return Err(format!("Direct MP4 remux failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
    }

    let out_bytes = verify_ftyp(&spec.output_path)?;
    Ok((1, out_bytes))
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let started = Instant::now();

    let json_text = match args.job_file {
        Some(p) => fs::read_to_string(&p).unwrap_or_else(|e| {
            eprintln!("Failed reading job file: {e}");
            std::process::exit(2);
        }),
        None => {
            let mut buf = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut buf).unwrap_or_else(|e| {
                eprintln!("Failed reading stdin: {e}");
                std::process::exit(2);
            });
            buf
        }
    };

    let spec: JobSpec = serde_json::from_str(&json_text).unwrap_or_else(|e| {
        eprintln!("Invalid JSON job spec: {e}");
        std::process::exit(2);
    });

    if let Some(parent) = spec.output_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    let client = Client::builder()
        .pool_max_idle_per_host(20)
        .tcp_nodelay(true)
        .timeout(Duration::from_secs(12))
        .build()
        .unwrap_or_else(|e| {
            eprintln!("Failed building HTTP client: {e}");
            std::process::exit(1);
        });

    let run_res = if spec.mode.eq_ignore_ascii_case("direct") {
        run_direct_job(&spec, &client).await
    } else {
        run_hls_job(&spec, &client).await
    };

    match run_res {
        Ok((segments, bytes)) => {
            let res = JobResult {
                ok: true,
                segments,
                bytes,
                rss_kb: read_peak_rss_kb(),
                elapsed_ms: started.elapsed().as_millis(),
            };
            println!("{}", serde_json::to_string(&res).unwrap());
        }
        Err(err) => {
            eprintln!("7anime-dl error: {err}");
            std::process::exit(1);
        }
    }
}

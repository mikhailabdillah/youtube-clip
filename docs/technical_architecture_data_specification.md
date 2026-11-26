# Technical Architecture & Data Specification

**System:** Project Clipping (`youtube-hype-clipper`)  
**Runtime Stack:** Node.js 22+ LTS, TypeScript (ESM, `tsx` for dev), Express 5, `yt-dlp` + a JS runtime (`deno`), `ffmpeg`/`ffprobe`  
**Last aligned with code:** 2026-11-25 (see `logs/`)  

---

## 1. End-to-End System Architecture

### 1.1 Local & Single-VPS Pipeline Flow

```text
================================================================================
INPUT LAYER (300ms Debounced Web UI / 5m Channel Poller)
================================================================================
       │
       ▼ (YouTube URL / Video ID + Selected Cut Duration)
┌──────────────────────────────────────────────────────────────────────────────┐
│ 1. Metadata Extraction (`yt-dlp --skip-download --dump-single-json`)         │
│    • In-memory cache (15m TTL) for results that produced clips; cut-duration │
│      changes re-inspect against the cache instead of re-running yt-dlp       │
└──────┬───────────────────────────────┬──────────────────────────┬────────────┘
       │                               │                          │
       ▼ (`meta.chapters` exists)      ▼ (`meta.heatmap` exists)  ▼ (Neither)
┌──────────────────────────┐  ┌─────────────────────────┐  ┌───────────────────┐
│ 2A. Chapter Splitter     │  │ 2B. Heatmap Peak Finder │  │ 2C. Live Chat     │
│ • Split Ch 1..N into     │  │ • Local maxima >= 0.70  │  │     Velocity      │
│   Parts 1..M of `cutSec` │  │ • >= 60s gap, padded    │  │ • 10s NDJSON      │
│ • Keep trailing remainder│  │   to target clip length │  │   buckets + smooth│
└──────┬───────────────────┘  └────────┬────────────────┘  └─────────┬─────────┘
       │                               │                             │
       └───────────────────────────────┼─────────────────────────────┘
                                       │ (If all 3 empty -> Return:
                                       │  "The videos doesnt have metadata yet"
                                       │  + Future AI Hook placeholder)
                                       ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ 3. User / Poller Selection -> Global render limiter (max 2 concurrent)       │
│    • One failed clip is reported and skipped; the rest of the batch renders  │
└──────┬───────────────────────────────────────────────────────────────────────┘
       │ (For each selected ClipCandidate)
       ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ 4. Partial Byte-Range Slice (`yt-dlp --download-sections *start-end`)        │
│    • Format MUST contain video; ffprobe rejects audio-only slices            │
│    • Bypasses residential proxy on googlevideo.com CDN chunks (saves 95% BW) │
└──────┬───────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ 5. Render (`ffmpeg` libx264 CRF 22, yuv420p, AAC, +faststart)                │
│    • `blur_bg` | `pad_black` | `center` (1080x1920) or `original`            │
│    • Save `clip_{N}_{chapter}_part-{N}_{datetime}.mp4` -> Unlink `*_raw.mp4` │
│    • Append to `clips/<videoId>/meta.json` (library index)                   │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

### 1.2 Code Organization (pnpm workspace)

```text
frontend/   Vite app (vanilla JS): index.html, src/main.js, src/style.css
            dev: :5173, proxies /api and /clips to the backend (BACKEND_URL, default :3000)
            prod: `vite build` -> frontend/dist, served by the backend
backend/    Express 5 API, NestJS-style modules wired by hand (no decorators / reflect-metadata)
  src/main.ts           HTTP bootstrap: new AppModule().createHttpApp().listen(PORT)
  src/poller.main.ts    Poller bootstrap: reuses AppModule services, no HTTP
  src/app.module.ts     Composition root: creates modules, mounts controllers under /api,
                        serves /clips and frontend/dist, registers the exception filter
  src/common/
    config/             env config (paths resolve from the repo root), crop modes, yt-dlp anti-block args
    exceptions/         HttpException, BadRequestException, NotFoundException
    filters/            httpExceptionFilter (Express error middleware -> { error } JSON)
    utils/              execFileAsync, formatSeconds
  src/modules/<feature>/
    <feature>.module.ts      creates the feature's services/controller from the modules it depends on
    <feature>.controller.ts  Express Router; parses input with DTOs, calls the service
    <feature>.service.ts     business logic (class instance = singleton per process)
    dto/*.dto.ts             parse + validate request input, throw BadRequestException
    *.util.ts / *.types.ts   pure helpers (unit-tested) and shared types
```

| Module | Responsibility | Depends on |
| :--- | :--- | :--- |
| `youtube` | URL/ID validation (`resolveInput`), yt-dlp channel lookup, Data API v3 | none |
| `detection` | Tiered detection + 15m cache; chapter/peak clip builders | none |
| `library` | `clips/<videoId>/meta.json`, list/delete (`/api/clips`) | none |
| `jobs` | In-memory jobs, SSE fan-out (`/api/jobs`) | none |
| `render` | `VideoProcessorService` (download + encode, limiter), batch render, `/api/render`, `/api/process` | library, detection, youtube, jobs |
| `inspect` | Preview (`/api/inspect`) | detection, youtube |
| `poller` | Channel polling daemon + JSON state repository | youtube, detection, render |

## 2. Core Data Structures (`TypeScript`)

```typescript
// backend/src/modules/detection/detection.types.ts
export type DetectionSource = "chapters" | "heatmap" | "live_chat";
export type CutDurationSetting = number | "full";        // "full" = Full Chapter mode
// backend/src/common/config/config.ts
export type CropMode = "blur_bg" | "pad_black" | "original" | "center";

export interface ChapterSegment {
  start_time: number;
  end_time: number;
  title: string;
}

export interface HeatmapSegment {
  start_time: number;
  end_time: number;
  value: number; // Normalized 0.0 to 1.0
}

export interface ClipCandidate {
  rank: number;            // Global clip index (1..N)
  source: DetectionSource;
  label?: string;          // Display label, e.g. "Intro (Part 1/4)"; plain title when 1 part
  chapterTitle?: string;   // Raw chapter title, or "heatmap" / "live_chat" (used in filenames)
  chapterIndex?: number;   // 1-based chapter index (chapters only)
  partNumber?: number;     // 1-based part index within the chapter (1 for peaks)
  totalParts?: number;     // Total parts generated for this chapter
  peakTimestamp: number;
  rawStart: number;        // Original chapter start, or the peak time
  rawEnd: number;          // Original chapter end, or the video duration
  clipStart: number;       // Inclusive start in seconds
  clipEnd: number;         // Exclusive end in seconds
  duration: number;        // clipEnd - clipStart
  formattedRange: string;  // "HH:MM:SS - HH:MM:SS"
  hypeScore: number;       // 1.0 for chapters; 0.0-1.0 for peaks
}

export interface DetectionResult {
  videoId: string;
  title: string;
  duration: number;
  source: DetectionSource | "none";
  message?: string;        // "The videos doesnt have metadata yet", or a validation error
  clips: ClipCandidate[];
  chapters?: ChapterSegment[];
}

// Future AI hook (on hold): plug in transcript/audio analysis without touching the renderer.
export interface AiHighlightProvider {
  detectSegments(videoUrl: string, durationSeconds: number, clipDuration: number): Promise<ClipCandidate[]>;
}

// backend/src/modules/poller/poller-state.repository.ts
export interface PendingStreamJob {
  channelId: string;
  title: string;
  attempts: number;
  nextCheckAt: number;
}

export interface PollerState {
  processedVideoIds: string[]; // Capped at last 500 IDs
  pendingStreams: Record<string, PendingStreamJob>;
}
```

---

## 3. Algorithms & Processing Rules

### 3.1 Multi-Part Chapter Splitting Algorithm (`buildClipsFromChapters`)
Given `chapters: ChapterSegment[]`, `videoDuration: number`, `cutDuration: number | "full"` (default `40`), and `MIN_PART_DURATION_SECONDS = 3`:
1. Iterate over each chapter $c \in [0, N-1]$ with 1-based index `chapterIndex = c + 1`.
2. Clamp boundaries: `chStart = Math.max(0, Math.floor(ch.start_time))`, `chEnd = Math.min(videoDuration, Math.ceil(ch.end_time))`.
3. Skip chapters shorter than `minPartDurationSeconds`.
4. **If `cutDuration === "full"` (Full Chapter Mode):** Emit 1 candidate spanning `[chStart, chEnd]` with `chapterTitle = ch.title`, `partNumber = 1`, `totalParts = 1`.
5. **If `cutDuration > 0` (Segmented Mode):**
   * Advance `cursor` from `chStart` to `chEnd` in steps of `cutDuration`.
   * Compute `partEnd = Math.min(chEnd, cursor + cutDuration)`.
   * **Remainder Merging:** If `(partEnd - cursor) < MIN_PART_DURATION_SECONDS` and at least one part already exists for this chapter, extend the previous part's `end` to `partEnd` instead of emitting a sub-3-second fragment.
   * Assign `partNumber = 1..M`, `totalParts = M`, `chapterTitle = ch.title`, and format `label` as `"${ch.title} (Part ${partNumber}/${totalParts})"` when `totalParts > 1`, otherwise just `ch.title`.

### 3.2 Heatmap & Live Chat Peak Detection (`findTopHypePeaks`)
1. **Live Chat NDJSON Fallback:** Stream-read `.live_chat.json` line-by-line via `node:readline`. Ignore events where `videoOffsetTimeMsec < 0`. Bucket into `10s` intervals, adding weight `3` for paid ticker/SuperChat actions (`addLiveChatTickerItemAction`) and `1` for regular messages. Smooth with a `[1, 2, 1]` weighted kernel and normalize by `maxVelocity`.
2. **Peak Selection:** Filter segments where `value >= config.minIntensity` (`0.70`) and `value >= prev` and `value >= next`. Sort descending by `value`, greedily select up to `config.topNClips` (`3`) maintaining `>= config.minGapSeconds` (`60s`) separation, then re-sort chronologically.
3. **Window Padding:** Pad around `peakTime` with a 37.5% lead-in / 62.5% follow-through split of `cutDuration` (40s → `-15s` / `+25s`), clamped to `[0, videoDuration]`. If no peak reaches `minIntensity`, the top relative maxima are used instead. Set `chapterTitle = source` (`"heatmap"` or `"live_chat"`) and `partNumber = 1`.

### 3.3 Output Filename Formatting (`formatClipFilename`)
Every rendered clip is saved using the deterministic pattern:
`clip_{N}_{chapter}_part-{N}_{datetime}.mp4`

* **`clip_{N}`:** Global 1-based clip rank (`clip.rank`, e.g., `clip_1`, `clip_2`).
* **`{chapter}`:** Sanitized lowercase slug of `clip.chapterTitle` (or `clip.source` if chapter title is absent), replacing non-alphanumeric characters with `_`, trimming leading/trailing underscores, max 36 chars (e.g., `"Intro"` $\rightarrow$ `intro`, `"Boss Fight!"` $\rightarrow$ `boss_fight`).
* The timestamp also makes every render a new URL, so browsers never replay a cached copy of an older file with the same name.
* **`part-{N}`:** 1-based part number within the chapter (`clip.partNumber ?? 1`, e.g., `part-1`, `part-2`).
* **`{datetime}`:** All-numeric 14-digit timestamp formatted as `YYYYMMDDHHmmss` (e.g., `20261125160600`), containing digits `0–9` only with no hyphens, colons, or spaces.

Implemented in `backend/src/modules/render/video-processor.util.ts` as `formatNumericDateTime()` and `buildOutputFilename()` (covered by TC-01/TC-02 in `backend/test/clip-pipeline.test.ts`).


### 3.4 Slice Download & FFmpeg Rendering Profiles
* **Format selector (`yt-dlp -f`):**
  ```text
  bv*[height<=1080][vcodec^=avc1][protocol=https]+ba[ext=m4a][protocol=https]
  /bv*[height<=1080][protocol=https]+ba[protocol=https]
  /bv*[height<=1080]+ba/b[height<=1080]/b[vcodec!=none]
  ```
  H.264 over plain HTTPS comes first: Debian's ffmpeg 5.1 (Docker image) decoded **0 video frames** from YouTube's VP9 HLS (m3u8) streams. Every branch requires video. A bare `best` fallback can resolve to an audio-only stream when YouTube hides video formats (for example a failed n-challenge), which produced MP4s with no picture.
* **No `--force-keyframes-at-cuts`:** the slice is a stream copy. ffmpeg's `-ss` writes an MP4 edit list, so our single encode below still starts on the exact frame (verified against a force-keyframes reference: PSNR 47–51 dB, versus 22 dB for a 2-second shift). This removes a second full encode per clip.
* **Timing:** YouTube caps a single stream at roughly real time, so downloading takes about as long as the clip, at any resolution. Encoding a 40s `blur_bg` clip takes ~9s in the Docker image (it was ~35s, plus another ~85s for the extra download-stage encode).
* **Slice validation:** `ffprobe -select_streams v:0` must find a video stream in `*_raw.mp4`, otherwise the clip fails with a clear error instead of producing an unplayable file.
* **Common output flags:** `-map <video> -map 0:a:0? -c:v libx264 -preset veryfast -crf 22 -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart`. `yuv420p` is required: 10-bit/4:4:4 sources would otherwise produce High 10 / High 4:4:4 H.264, which Chrome and Safari will not play.
  The background is blurred at quarter size and then upscaled, which looks the same and is ~4x faster than blurring at 1080x1920.
* **On failure:** both `*_raw.mp4` and any half-written final MP4 are deleted. `toFriendlyError()` turns the raw execFile error (full command line plus stderr) into one short line, e.g. `Download failed: This video is unavailable`, and logs the full error to the server console.
* **Progress:** `downloadAndCropClip(..., onStage)` reports `queued` → `downloading` → `encoding`. Each clip owns an equal slice of 10–95%, and a clip only counts as done once its MP4 exists.
* **`blur_bg` (default):**
  ```text
  -filter_complex "[0:v]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[bg];[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2[v]" -map "[v]"
  ```
* **`pad_black`:** `-vf "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black"`
* **`center`:** `-vf "crop=ih*(9/16):ih:(iw-ow)/2:0,scale=1080:1920:flags=lanczos"`
* **`original`:** `-vf "scale=trunc(iw/2)*2:trunc(ih/2)*2"` (source aspect ratio, even dimensions)

### 3.5 Web API & Input Validation
| Endpoint | Purpose |
| :--- | :--- |
| `POST /api/inspect` `{url, duration}` (also `GET ?url=&duration=`) | Detection preview. Errors come back as `200` with `source: "none"` and `message`. |
| `POST /api/render` `{videoId, title, clips, cropMode}` | Starts a render job, returns `{jobId}`. |
| `GET /api/jobs/:jobId/stream` | SSE progress (`initial`, `progress`, `completed`, `error`). |
| `GET /api/jobs/:jobId` | Poll job state. |
| `GET /api/clips` / `DELETE /api/clips/:videoId` | Library list / delete one video's folder. |
| `POST /api/process` | Legacy one-shot detect + render (top N). |

Trust-boundary rules:
* `resolveInput()` accepts only YouTube hosts (`youtube.com`, `*.youtube.com`, `youtu.be`), 11-char video IDs, `UC…` channel IDs and `@handles`. Everything else is rejected **before** `yt-dlp` runs. All `yt-dlp` calls also pass `--` before the URL.
* `videoId` in `/api/render` and `DELETE /api/clips/:videoId` must match `^[A-Za-z0-9_-]{11}$` (blocks path traversal such as `..`).
* Client-sent clip bounds are coerced to integers and must satisfy `clipEnd > clipStart >= 0`.
* The frontend escapes YouTube-supplied text (titles, chapter names) before inserting HTML.

---

## 4. Anti-Block & Rate-Limit Mitigation (VPS / Datacenter)

YouTube throttles datacenter IPv6/IPv4 ranges with HTTP 429 or *"Sign in to confirm you're not a bot"* prompts. The system applies three defenses:
1. **Polite Request Jitter & IPv4 Enforcement:** `--sleep-requests 1.5 --min-sleep-interval 2 --max-sleep-interval 5 --force-ipv4`.
2. **Authenticated Burner Session (`cookies.txt`):** Mounted at `/app/data/cookies.txt` (exported from an Incognito tab on `youtube.com/robots.txt` and closed immediately to prevent token rotation).
3. **Hybrid Proxy Routing (`getYtDlpAntiBlockArgs(includeProxy)`):**
   * `includeProxy = true` for lightweight JSON calls (`--dump-single-json`, `--write-subs`).
   * `includeProxy = false` for `--download-sections` media chunk downloads from `googlevideo.com`, reducing residential proxy bandwidth consumption by **>95%**.

---

## 5. Production Scaling Blueprint (1–5 Users vs. 10,000 Users)

### 5.1 Storage Strategy: Cloudflare R2 + Optional Google Drive
* **Primary Storage — Cloudflare R2:** S3-compatible (`@aws-sdk/client-s3`), `$0.015/GB-month`, **$0.00/GB egress**. Workers upload finished `clip_{N}_{chapter}_part-{N}_{datetime}.mp4` files directly to R2, delete local files immediately, serve presigned URLs to users, and apply an **R2 Bucket Lifecycle Rule** to auto-delete clips after **24–72 hours**.
* **User Export Only — Google Drive API:** Because Google Drive enforces a hard **750 GB / 24-hour upload cap** per account and lacks CDN streaming, Google Drive is offered strictly as a user-authorized export button using the non-sensitive `https://www.googleapis.com/auth/drive.file` OAuth2 scope (uploading to the *user's* Drive).

### 5.2 Infrastructure Evolution Matrix

| Dimension | Local-First (1 User) | Small VPS (1–5 Users) | Production Scale (10,000 Users) |
| :--- | :--- | :--- | :--- |
| **Compute** | Host PC / Mac / WSL2 | 1× VPS: **4 vCPU, 8 GB RAM, 120–160 GB NVMe** (e.g., Hetzner CPX31) | **Web/API:** 2× VPS (4 vCPU, 8 GB RAM) + Managed Postgres & Redis.<br>**Workers:** 3–6× Autoscaling Nodes (8 Dedicated vCPU, 16 GB RAM). |
| **Job Queue** | In-process render limiter (max 2 concurrent, implemented) | In-memory FIFO queue (max 2 concurrent `ffmpeg` workers) | **BullMQ + Redis** distributed queue with per-user rate limits & progress events. |
| **Preview Cache** | In-memory `Map`, 15m TTL (implemented) | 15-minute in-memory `Map` keyed by `videoId` | **Redis Cache (15–30m TTL)** + in-flight request deduplication for 300ms paste previews. |
| **Storage & Cleanup** | Local `./clips` folder | Local `./clips` + hourly cron deleting files `> 24h` old | **Cloudflare R2** (48h lifecycle rule) + optional user Google Drive export. |
| **Channel Discovery** | Optional 5m API poll | 5m `playlistItems.list` poll (~300 quota units/channel/day) | **YouTube WebSub (PubSubHubbub)** push webhooks (0 quota units). |
| **Bot Evasion** | Home residential IP | 1× burner `cookies.txt` + hybrid residential proxy | Pool of **10–20 rotating burner `cookies.txt`** + rotating residential proxy. |
# Technical Architecture & Data Specification

**System:** Project Clipping (`youtube-hype-clipper`)  
**Runtime Stack:** Node.js 22+ LTS, TypeScript (ESM, `tsx` for dev), Express 5, `yt-dlp` + a JS runtime (`deno`), `ffmpeg` (with `libass` for captions)/`ffprobe`, optional `@google/genai`  
**Last aligned with code:** 2026-11-27, v3.0 (see `logs/`)  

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

### 1.1a v2.2 Analyze → Render flow

```text
[Web UI / poller]
   │
   ├── 1. POST /api/v1/videos/analyze { url, cutDurationSeconds, domainOverride }  (300ms debounced)
   │        ├── yt-dlp --dump-single-json  -> chapters, heatmap, categories, tags, caption tracks
   │        ├── detection tiers (chapters -> heatmap -> live chat -> empty)  -> clips (all parts)
   │        ├── yt-dlp --write-subs --write-auto-subs (.vtt, best language first) -> cues (15m cache)
   │        ├── domain: override > Gemini (text) > keyword classifier  -> mode "topic" | "moment"
   │        ├── moment mode: Gemini watches the video -> events -> one clip each (else heatmap/chat peaks)
   │        ├── topic mode, no creator chapters + GEMINI_API_KEY: Gemini chapters (transcript, else URL) -> clips
   │        ├── Pass 1: domain taxonomy, chapter + video summaries, 0-100 score per clip, top N
   │        └── Pass 2 (GEMINI_API_KEY, not for Gemini moments): Gemini JSON refinement -> grounding check -> clamp to chapters
   │
   └── 2. POST /api/v1/clips/render { videoId, clips, cropMode, captionStyle, splitIntroSeconds, domain }
            ├── yt-dlp --download-sections *start-end  (stream copy)
            ├── captions: slice cues to the clip -> rebase to 0 -> clip_X.ass (next to the MP4)
            │     (no track + GEMINI_API_KEY: clip audio -> 32k mono AAC -> Gemini transcript -> cues)
            └── ffmpeg (cwd = clip folder): layout filter + ",ass=clip_X.ass" -> MP4; .ass removed
```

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
| `captions` | `.vtt` download (`CaptionsService`, 15m cache), VTT clean-up, `.ass` builder, hex → ASS colors | none |
| `analysis` | `/api/v1/videos/analyze`: summaries, taxonomy, 0–100 scoring (`analysis.util.ts`), Knowledge Graph + grounding (`grounding.util.ts`), optional `GeminiService` | detection, youtube, captions |
| `render` | `VideoProcessorService` (download + caption + encode, limiter), `FaceDetectorService` (Smart 9:16 face detection), batch render, `/api/v1/clips/render`, `/api/process` | library, detection, youtube, jobs, captions |
| `poller` | Channel polling daemon + JSON state repository | youtube, detection, render |

## 2. Core Data Structures (`TypeScript`)

```typescript
// backend/src/modules/detection/detection.types.ts
export type DetectionSource = "chapters" | "heatmap" | "live_chat" | "moments"; // moments: Gemini events (analysis only)
export type CutDurationSetting = number | "full";        // "full" = Full Chapter mode
// backend/src/common/config/config.ts
export type CropMode = "smart" | "blur_bg" | "pad_black" | "original" | "center"; // smart: default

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
  chapterTitle?: string;   // Raw chapter title, the moment label, or "heatmap" / "live_chat" (used in filenames)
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
  clipScore?: number;      // 0-100 integer (analysis module)
  reason?: string;         // e.g. "Topic: saham, gaji • Clean sentence finish"
  postCaption?: string;    // Ready-to-post caption + hashtags (≤ 300 chars, single line)
  hookStart?: number;      // Games: preview range, played first (see §3.4)
  hookEnd?: number;
}

export interface VideoContext {   // extra yt-dlp metadata for analysis
  categories: string[];
  tags: string[];
  description: string;            // first 5,000 chars
  captionLanguages: string[];     // creator subs, then "<lang>-orig" auto track; video language first
  heatmap: HeatmapSegment[];
}

export interface DetectionResult {
  videoId: string;
  title: string;
  duration: number;
  source: DetectionSource | "none";
  message?: string;        // "The videos doesnt have metadata yet", or a validation error
  clips: ClipCandidate[];
  chapters?: ChapterSegment[];
  context?: VideoContext;  // internal; stripped from the analyze response
}

// backend/src/modules/captions/captions.types.ts
export interface CaptionStyleOptions {
  enabled: boolean;        // default true
  language: string;        // "en", "id", "pt-BR"... (validated: plain codes only, yt-dlp treats it as a regex)
  fontFamily: "Neue Montreal" | "Liberation Sans" | "DejaVu Sans" | "Montserrat" | "DejaVu Serif" | "DejaVu Sans Mono";
  fontSize: number;        // px on 1080x1920, default 80, clamped 24-160
  primaryColorHex: string; // "#FFFFFF" default; invalid -> white
  outlineColorHex: string; // "#000000"
  outlineWidth: number;    // 5 (0-12)
  marginBottom: number;    // 700 (0-1600): just below the middle of the 1920px frame
}

// backend/src/modules/analysis/analysis.types.ts
export type Domain = "sports" | "games" | "music" | "finance" | "tech" | "news" | "podcast_talk" | "education" | "entertainment";
export interface AnalyzeResult extends Omit<DetectionResult, "context"> {
  taxonomy: { domain: Domain; subTopic: string; overridden: boolean } | null;
  hasCaptions: boolean;
  availableCaptionLanguages: string[];
  videoSummary: string;
  chapterSummaries: { chapterIndex: number; title: string; formattedRange: string; durationSeconds: number; summary: string }[];
  recommendedClips: ClipCandidate[];   // >= TOP_N_CLIPS topics, then every topic scoring >= 70 within 10 clips; every part of a picked chapter; rank 1..N in video order (clipStart); ends on a finished thought
  scoredBy: "manual" | "gemini";
  chaptersBy: "creator" | "gemini" | null; // "gemini": generated because the video had none (§3.10)
  aiCaptions: boolean;                     // Gemini transcribes clips when the video has no subtitles (§3.10)
  whisperCaptions: boolean;                // no subtitle track: the transcript came from Whisper (§3.10)
  savedAt?: string;                        // ISO time; only when served from data/analyses/ (§3.9)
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
   * This fixed split (`splitFixed`) is what detection and the poller use. When subtitles are available, the analysis re-splits the same chapters at thought ends (`buildClipsFromChapters(..., split)`, §3.8), so parts there are 0.75–1.5x `cutDuration`.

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
* **`smart` (default):** `FaceDetectorService.smartLayout(raw, frame)` runs before the encode. ffmpeg streams 2 frames/s of the slice, scaled to fit 640x640 and padded right/bottom, as raw BGR (`streamRecords`, so a long clip never sits in memory) into OpenCV Zoo's YuNet face detector (`backend/models/face_detection_yunet_2023mar.onnx`, Apache-2.0, ~230 KB) on `onnxruntime-node` (CPU, ~10 ms/frame). `smart-crop.util.ts` (pure, unit-tested) then:
  * `decodeYunet`: score `sqrt(cls*obj)` ≥ 0.8 (real faces, even a 50px facecam, scored ≥ 0.84 on test footage; textured backgrounds ~0.75), NMS at IoU 0.3.
  * Measurements per sample (`face-detector.service.ts` on the 640px model frame): each face's `sharpness` (variance of the 4-neighbour Laplacian inside the box; in-focus faces ~300–550, a blurred audience ~10) and the frame's `flatness` (share of 8x8 blocks with luma stddev < 6, per third and per 8px column band; camera shots ~0.55, a whiteboard/screen panel > 0.9).
  * `classifyFrame`: faces under 3% of the frame height, or under 25% of the sharpest face's sharpness (out of focus: background, audience), are ignored. Two faces of similar size (second ≥ 40% of the first's area): `follow` their midpoint if they fit in 80% of a 9:16 crop, else `duo`. One small face (< 14% of the height) in the outer 30% of the width: `cam` (facecam). A face of any size in the outer 30% whose other two thirds are ≥ 80% flat: `cam` with `panel` (speaker beside a whiteboard, slides or screen share). Otherwise `follow` the biggest face.
  * `chooseSmartLayout`: frames without a face keep the previous layout. A change starts a new segment only if it holds for 2 samples (a single odd frame is noise), on the camera cut between the two samples (`sceneCuts`: a second ffmpeg pass, run alongside the face pass, on a 320px copy with `select=gt(scene\,0.3),showinfo`, ~2s for a 74s slice; a cut counts when it falls between sample i-1 and half an interval after sample i, nearest the midpoint wins), else at the midpoint between the samples. Without the cut, switches landed up to 0.4s before the cut on `r3r5n8yzIB4`, showing the wrong shot through the new crop. `follow` segments within 10% of the width are one shot. The clip gets one stack (the more common of `cam`/`duo`; the other kind follows its biggest face): `cam` = 9:8 crop around the facecam (3x the face height, ≥ 20% of the frame) over a full-height 9:8 crop of the frame center; `duo` = left speaker over right speaker (≥ 40% of the frame each). When most `cam` shots are `panel` shots, `panelEdge` finds where the panel starts (the first 3 column bands ≥ 85% flat beyond the face, median over the shots) and the stack becomes the speaker (head and shoulders, kept on their side of the edge) over the panel (as much of it as fits 9:8, kept on its side); reason `speaker over screen panel`. No face in any sample, or a source already ≤ 9:16 → null → `blur_bg`. Detection errors are logged and also fall back; they never fail the render.
  * **Opening split (`splitIntroSeconds`, render request, 0 = off, clamped to 0–60, forced to 0 when the request's `domain` is `games` or `music`):** in frames sampled before N s, `chooseSmartLayout(..., splitIntroSeconds)` turns the frame into a `stack` when each stack rect holds the center of a different person (`people()`: not tiny, in focus). The rects are the clip's two-speaker stack, else `halvesStack` (left half over right half, each the largest centered 9:8 rect of its half: 960x852 on 1920x1080). Other intro frames keep their normal layout: on a multi-camera podcast the two-speaker rects come from the wide shot, and a fixed split over a close-up cut showed wall and the mic arm (2026-12-10, `r3r5n8yzIB4`). A facecam clip is already a split, so the option changes nothing there. The usual 2-sample hold then builds the segments. When the intro split a frame that would not have been split anyway, the reason reads `split screen in the first Ns, …`.
  * Filter (`smartGraph`): `follow` = a 4:5 crop (`FOLLOW_ASPECT`, `cropW = ih*4/5`) shown as a 1080x1350 band at y=285 over a blurred, zoomed fill of the same crop (`split` → `boxblur` fill + `scale=1080:1350` → `overlay=0:285`), so the shot keeps more of the frame than a full-height 9:16 crop. Older text: `follow` only → `crop=<ih*9/16>:<ih>:<x expr>:0,scale=1080:1920` where `x` is a per-frame expression `if(lt(t\,4.25)\,594\,126)` (commas escaped for the filtergraph parser). `stack` only → `split`, two crops scaled to 1080x960, `vstack`. Both → the follow chain and the stack chain from a `split`, `overlay=0:0:enable=between(t\,a\,b)+...` during the stack segments (both chains run every frame, so such clips encode ~2x slower than `blur_bg`). The hook input starts at the hook, so its times are shifted by `-hookStart`. Captions (`ass=`) go after the final `vstack`/`overlay`. The server log prints the choice per clip, e.g. `[smart-crop] clip_7_….mp4: facecam over gameplay (9 shots)`.
* **`blur_bg`:**
  ```text
  -filter_complex "[0:v]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[bg];[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2[v]" -map "[v]"
  ```
* **`pad_black`:** `-vf "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black"`
* **`center`:** `-vf "crop=ih*(9/16):ih:(iw-ow)/2:0,scale=1080:1920:flags=lanczos"`
* **`original`:** `-vf "scale=trunc(iw/2)*2:trunc(ih/2)*2"` (source aspect ratio, even dimensions)
* **Hook transitions (`hook.transition`, from `clip.hookTransition`, allowlisted in the render DTO):** `bars` (games, default) as below; `blackout` (finance/podcast/entertainment): a dip to black. The hook's last `BLACKOUT_OUT_SECONDS` (0.25) fade to black (`fade=t=out`, audio `afade` out), then `BLACKOUT_HOLD_SECONDS` (0.2) of `color=c=black` with `anullsrc` silence, then the clip fades in over `BLACKOUT_IN_SECONDS` (0.3; audio 0.15), `concat=n=3`. The black hold carries a generated camera-shutter "click-clack" (`aevalsrc`: two decaying white-noise bursts 60ms apart, high-passed at 1.5 kHz; −18/−24 dB RMS) instead of silence. Adds 0.2s. (It replaced a peach light-leak flash on 2026-11-27: the user found the orange distracting.)
* **Hook headline (`buildHookTitleAss`, needs libass):** every hook with a post caption gets `<clip>_hook.ass`, burned into the hook chain only, laid out like the user's reference (~80% video / 20% text): the hook video is cropped to the top `HOOK_VIDEO_SHARE` (0.8: `crop=1080:1536:0:96`, keeping the smart follow band whole) and padded black below (`pad=1080:1920:0:0:black`), before its captions. Over it, a short shadow: a 50%-opaque blurred black rectangle from 10% of the height above the video's bottom edge (blur 80) and an opaque one from 90px above it (blur 40, so the video reaches black right at its edge); when a tall headline starts higher than that, both move up so the opaque one starts at the headline's top; both extend 300px past the sides so the blur never lightens the corners, and a dark-gold `#4D3A00` glow over the bottom 12%. The headline is the caption without hashtags and part markers (`(Part 1/3)`, from chapter-title captions), letters and numbers only like the burned-in captions (`hookTitleText` → `captionDisplayText`), uppercase `Arial Narrow` bold (condensed like the user's reference; in Docker fontconfig's metric aliases map it to Liberation Sans Narrow from `fonts-liberation`) at 7.4% of the width in balanced lines of ≤ 20 characters (6% and ≤ 25 past 4 lines; > 5 lines cut with …), white with a 2.5px outline, centered horizontally and vertically (`\an5`) in the band between the video and the bottom 19% (`HOOK_BOTTOM_SHARE`, where TikTok/Reels put their caption and buttons; the user's reference leaves about that much empty: never below y 1555; was 40px off the bottom until 2026-12-15), the second-to-last line yellow `#FFD400` (the last of two). Under it, after a gap of 0.8 × the headline size, a yellow `#FFD400` pill (rounded ASS drawing, width estimated from the text) with the source channel in black `Liberation Sans` bold at 4% of the width: `channelTagText` takes yt-dlp's `uploader_id` when it is an `@handle`, else the channel's display name as is (never a made-up handle). `DetectionService.getChannelTag` reads it from the 15-minute metadata cache, else one yt-dlp call, once per render batch; unknown → no pill, never a failure. With the pill, headline + gap + pill are centered together in the band, never below y 1555. A clip without a headline (no hook, no post caption, silent slice) gets the same pill smaller (2.8% of the width) at the top of the whole clip instead, just below the platforms' top bar (170px of 1920): `buildClipAssFile(..., credit)` adds it to the clip's captions `.ass` (layers 5–6, above the captions), or writes a file holding only the credit when there are no captions. No fade-in, so frame 1 (the cover) shows it. During the hook the speech captions use `<clip>_hookcap.ass`: top-aligned (`buildClipAssFile(..., 8)`, ASS alignment 8) 170px from the top, so they sit at the top of the hook video, away from the headline. Both files are removed with the other temp files. Only for 1080x1920 layouts; `original` keeps its frame.
* **Hook (`buildVideoFilterArgs(cropMode, assFileName, hook)`):** when the clip has `hookStart`/`hookEnd` (games) and the slice has audio, the hook is read as a second input of the same raw file (`-ss <hookStart - clipStart> -t <len> -i <raw>`) and gets the same layout and captions (`setpts=PTS+<start>/TB` before `ass` so the clip-relative captions line up); both chains are reset to 0 (`setpts/asetpts=PTS-STARTPTS`, `setsar=1`, audio `aformat` 48 kHz stereo) and `concat=n=3:v=1:a=1` plays hook → transition → full clip (`-map [vo] -map [ao]`), in the same single encode. Transition (like a TV channel switch, after a reference Short): `smptehdbars` color bars at the output size (`1080x1920`, or the even source size for `original`) with a `sine` 1 kHz beep, `HOOK_TRANSITION_SECONDS` = 0.5s. The file is `hookEnd - hookStart + 0.5` seconds longer than `duration`. Do not `split` one stream for the hook: concat reads the hook first, so ffmpeg 5.1 (Docker) queued every frame before it (~4 GB for 23s of 1080x1920 at 60 fps) and the encode was OOM-killed with no stderr. The render DTO keeps the hook only as whole seconds inside the clip, 2–15s long (`validHook`), since it reaches the filter graph.
* **Captions (`buildVideoFilterArgs(cropMode, assFileName)`):** `,ass=<clip>.ass` is appended to the end of the chain: after the overlay for `blur_bg` (`[bg][fg]overlay=(W-w)/2:(H-h)/2,ass=clip_1.ass[v]`), after the `-vf` chain otherwise. ffmpeg runs with `cwd` = the clip folder and a relative `.ass` name, so drive colons and backslashes never need escaping inside the filter string. `original` uses a PlayRes that matches the source aspect (`1920 * w / h` x `1920`) so text is not stretched. `VideoProcessorService.hasLibass()` checks `ffmpeg -filters` once; without libass (Homebrew `ffmpeg` 9), or without a subtitle track, the batch renders uncaptioned and the job log says why. The `.ass` file is deleted in the same `finally` as `*_raw.mp4`.

### 3.6 Subtitle Clean-up & Rebasing (`caption-builder.util.ts`)
YouTube auto-captions are rolling 2-line windows with inline word timings (`<00:01:02.300><c>word</c>`) and ~10ms transition cues.
1. **Parse:** split cue blocks on truly empty lines (YouTube puts a `" "` line between the timing line and the text), strip `<...>` tags, decode entities.
2. **Micro cues:** drop cues shorter than `0.15s`.
3. **Rolling dedupe:** drop lines the previous cue already showed; a cue with nothing new extends the previous cue's `end`. Adjacent cues with identical text merge (`previous.end = current.end`).
4. **Window + rebase:** keep cues with `cue.end > clipStart && cue.start < clipEnd`; `relStart = max(0, cue.start - clipStart)`, `relEnd = min(clipEnd - clipStart, cue.end - clipStart)`.
5. **Escape:** `{` / `}` become `\{` / `\}` (libass renders them literally), `\` becomes `/`, line breaks become `\N`.

### 3.7 ASS Header & Colors
`hexToAssColor("#RRGGBB" | "#RGB", fallback = "&H00FFFFFF")` returns `&H00BBGGRR` (BGR, opaque). The header uses `PlayResX: 1080`, `PlayResY: 1920`, `WrapStyle: 2`, `ScaledBorderAndShadow: yes` and:
```text
Style: Default,<font>,<size>,<primary>,&H000000FF,<outline>,&H80000000,-1,0,0,0,100,100,0,0,1,<outlineWidth>,2,2,80,80,<marginBottom>,1
```
(bold, 2px shadow, Alignment 2 = bottom-center). Docker installs `fonts-liberation`, `fonts-dejavu-core`, `fonts-crosextra-carlito`; Neue Montreal (the default) and Montserrat are not packaged in Debian bookworm, so fontconfig falls back unless their font files are added.

**Letters and numbers only.** Before wrapping, each caption line goes through `captionDisplayText`: sound labels in brackets (`[Musik]`) are removed, and every other symbol (punctuation, emoji, `♪`, `>>`) becomes a space, except `'`/`’`/`-` between letters or digits (`anak-anak`, `don't`) and `.`/`,` between digits (`15.000`). A cue with nothing left is not drawn. Analysis still sees the original cue text.

**Per-sentence build animation** (reference: a podcast clipper's burned-in subtitles, `r3r5n8yzIB4`, stepped frame by frame: the whole sentence builds within ~0.3–0.5s of the cue start, a word every 1–2 frames, each sharpening in 2–3 frames; it is not paced to the speech). Each cue is wrapped as one text, ignoring the source's line breaks (rolling auto-captions split mid-sentence), by the builder (`balancedWrap`: fewest lines of about `(PlayResX − 160) / (0.45 × fontSize)` chars, filled evenly), so libass never re-wraps (`WrapStyle: 2`). A cue becomes one `Dialogue` per word, every one ending with the cue: word *k* starts at `start + k × stagger`, with `stagger = min(60ms, 0.4 × duration / words)` (`WORD_STAGGER_MS`), so a sentence of 8 words is complete after ~0.5s. Each event draws the whole laid-out cue with only its own word visible (the rest `\alpha&HFF&`), pinned with `{\anA\pos(PlayResX/2, y)}` (`y` = `PlayResY − marginBottom` for alignment 2, `marginBottom` for 8) so the overlapping events line up exactly and libass never moves them apart as collisions. The word starts transparent with letter spacing `\fsp` = `0.5 × fontSize` and `\blur6`, and animates to opaque, spacing 0, blur 0 over 120ms (`WORD_ENTER_MS`, `\t(0,120,0.5,…)`, ease-out). Before 2026-12-10 words were spread over 85% of the cue by character count, so a sentence trickled in at speaking pace; the reference builds it at once. Its line also carries an invisible copy of the word at each end (the left one with the same `\fsp` animation), which keeps the centered line's visible words in place while the spacing shrinks; the space sits inside the line because libass trims spaces at line ends. All lines use the style's primary color (the red last line was removed on 2026-12-10).

### 3.8 Summaries, Taxonomy & Pass 1 Scoring (`analysis.util.ts`)
* **Transcript language:** `availableCaptionLanguages[0]` (the video's own language first; `listCaptionLanguages` matches yt-dlp's `language` exactly, else by its base code, since uploaders tag a region like `en-US` while tracks are keyed `en`. Auto-dubbed videos list one `-orig` track per dub (`ar-orig`, `bn-orig`, ...): without the base-code match the first dub's captions were used). No track → scoring uses heat only, summaries fall back to chapter titles.
* **Summaries:** per chapter, the two highest keyword-density sentences (or 25-word windows when captions have no punctuation), max 240 chars. Video summary = chapter count + top 5 keywords + a 200-char extract.
* **Taxonomy:** `domainOverride` wins. Else, with Gemini, a text-only call (title, categories, tags, chapter titles, 600 chars of description, 3,000 chars of transcript; `enum` schema, re-checked against `DOMAINS`, cached 15 min per video). Else / on failure `classifyDomain`: score per domain = category (`8` for Sports/Gaming/Music, `3` for other matching categories) + `1.5` × min(4, keyword hits in title/tags/chapter titles) + min(6, keyword hits per 1,000 transcript words). Keyword lists hold domain-specific words only: everyday words (`juta`, `uang`, `gaji`, `main`, `story`, `data`) matched every Indonesian talk and pushed sports/podcast videos into finance. Highest wins; default `entertainment`.
* **Talk hooks (`partSeconds`, `hook`):** finance, podcast_talk and entertainment have `partSeconds: 80` (used when the request sets no cut length: chapters are re-split, heatmap/chat peaks re-cut 30s before / 50s after) and `hook: "light_leak"`. Pass 1 gives every part a hook with `pickTalkHook`: whole sentences inside the clip, 6–13s, not starting in the clip's first 5s, scored by topic keywords + 2 for `?`/`!` + 3 × Most Replayed heat, ending with the cut tail; without a transcript the hottest heatmap point ±5s; else no hook. In Pass 2 these domains send Gemini each candidate's timed transcript (5s blocks, ≤ 1,500 chars) instead of the 400-char excerpt and ask for `hookStart`/`hookEnd` (6–13s of whole sentences, not the first 5s); it is used when inside the final range (`validHook`), otherwise the Pass 1 hook is clamped to the moved edges.
* **Mode (`DOMAIN_RUBRICS[d].mode`):** `topic` for finance, tech, news, podcast_talk, education, entertainment; `moment` for sports (window 15s / 20s), games (20s / 40s, ends on a thought, hook), music (10s / 20s).
  * **Moment mode** never builds Gemini chapters or parts and never re-cuts at thoughts. With Gemini, `findMoments` watches the video (1 fps up to 30 min, else 0.25 fps, low resolution, plus the transcript as commentary) and returns `{summary, moments[{time, label, description, score, hookStart?, hookEnd?}]}`; `sanitizeAiMoments` keeps valid times inside the video and non-empty labels (60 chars, single line), clamps scores, keeps the stronger of two moments < 20s apart, max 30. Each becomes a `source: "moments"` clip `[time - before, time + after]` with Gemini's score and description as `clipScore`/`reason`; the summary becomes `videoSummary`; Pass 2 is skipped (`scoredBy: "gemini"`). Without Gemini moments: heatmap/chat peaks (from detection, or the heatmap when the video has creator chapters) re-cut to the window and scored by Pass 1. No events and no peaks: creator chapters as in topic mode.
  * **Games (`endOnThought`, `hook`; `fitMoment`):** ~1 minute. With a transcript the clip starts on the sentence being spoken 20s before the event and ends at the best thought end 30–60s after it (`findThoughtEnd(sentences, event, 40)`), plus the cut tail below; without one, `[event - 20, event + 40]`. Hook = Gemini's `hookStart`/`hookEnd` (kept when 2–15s long and within 30s of the event), else `[event - 3, event + 5]`, clamped inside the clip.
* **Score (0–100):** weighted mean of the signals that have data, with weights from the domain rubric:
  * `speech` = min(1, words per second / 2.5)
  * `boundary` = share of clean edges (no sentence straddles the edge by more than 1s, and the last sentence before the end finishes the thought, see "Thought ends" below)
  * `topic` = share of the chapter's top keywords spoken in the window. Keywords (max 6) = title words + transcript words said ≥ 2 times in the chapter, ranked by `count × ln(1 + chapters / chapters using the word)`, skipping an English + Indonesian filler list (`adalah`, `bersama`, `berarti`, …)
  * `heat` = peak `hypeScore` for heatmap/chat candidates, or the max Most Replayed value over the window for chapter parts
  No transcript and no heat → `50` for every candidate (a Whisper transcript, §3.10, avoids this for videos without subtitles).
* **Reason:** `Topic: <up to 3 matched keywords>`, plus `Replay peak` / `Chat spike` when heat ≥ 0.7. With a transcript but no topic match it quotes the clip's first ~10 words. Speech density and clean edges feed the score only, they are not shown.
* **Thought ends (`conversation.util.ts`, with a transcript and a fixed cut duration):** cues are split into sentences on punctuation (word times interpolated inside a cue) and on ≥ 0.7s pauses. Ending after a sentence is not allowed when it ends with `?` (the answer follows), `,` `;` `:`, or a dangling connector (`yang`, `karena`, `to`, …), or when the next sentence opens with a continuation word (`tapi`, `dan`, `terus`, `karena`, `bukan`, `but`, `and`, `so`, …). Otherwise quality = 1, +1 if the next sentence opens a new point (`nah`, `oke`, `pertanyaannya`, `now`, …), +1 for a ≥ 0.7s pause; the chapter/video end is 3.
  * **Chapter parts** are re-split: from the cursor, take the best-quality end in `[0.75 D, 1.5 D]` (nearest to `D` on ties, never leaving less than `0.5 D` before the chapter end), cut at `cutAfter` (below); the next part starts there. When ≤ `1.5 D` remains, the rest of the chapter is the last part. No acceptable end in range → fixed `D` cut. So a 40s setting gives 30–60s parts.
  * **Heatmap / chat peaks** start at the sentence being spoken at `clipStart` (≤ 5s earlier) and end at the best thought end in the same window.
  * Full Chapter mode and videos without subtitles keep the chapter/fixed cuts; their recommended edges are snapped (≤ 2s, whole seconds, inside the chapter) to subtitle pauses as before.
  * **Cut tail (`cutAfter`):** every end taken from speech (thought ends, snapped pauses, game moments) is `ceil(end + 0.3)`, so 0.3–1.3s of silence follows the last word, but never later than the next sentence/cue start (rounded down; at least `ceil(end)`) or the chapter/video end. Before 2026-11-26 parts used `round(end)`, which could cut up to 0.5s off the last word.
* **Recommended:** topics (a chapter, or one heatmap/chat peak) picked by their best candidate's score, skipping overlaps (parts sharing one boundary second are not an overlap): always `TOP_N_CLIPS` (default 3) topics, then every other topic scoring `≥ 70` while the clip total stays within 10 (`MAX_RECOMMENDED_CLIPS`). A picked chapter brings **all** its parts, low-scoring ones included, so a `Part 1/2` never comes without `Part 2/2`; a neighbour part is trimmed to the winner's edge if snapping/refinement moved the winner into it. After Gemini refinement the parts Gemini did not return come from Pass 1. The result is sorted by `clipStart` and re-ranked `1..N` in video order. The analysis asks heatmap/chat detection for up to 10 peaks so those tiers can fill the list too.

### 3.9 Gemini Refinement & Grounding (`gemini.service.ts`, `grounding.util.ts`)
* Runs only when `GEMINI_API_KEY` is set (`GEMINI_MODEL`, default `gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash`; the old `gemini-flash-latest` alias returns 404 since 2026-11-26). **Model fallback (all Gemini calls):** `GEMINI_MODEL` and `GEMINI_TRANSCRIBE_MODEL` are comma-separated lists, primary first. Each model gets one SDK retry; on 404, 429, 500, 502, 503 or 504 the next model is tried (`withModelFallback`). Other errors (400, timeout, bad JSON) and the last model's failure end the call with the usual fallback to the non-Gemini path. Input: Knowledge Graph (video, chapters with keywords, entities, numbers), Pass 1 summaries, the top 40 candidates with chapter bounds and a 400-char excerpt. Output: JSON (`responseJsonSchema`) with `subTopic`, `videoSummary`, `chapterSummaries[]`, `clips[{id, clipScore, clipStart, clipEnd, reason, caption}]`. 60s timeout.
* **Post captions (`post-caption.util.ts`):** every candidate gets `postCaption`. Gemini writes it in the calls it already makes (`refine` for topic domains, `findMoments` for moment domains; no extra request): one line in the video's language (≤ 120 chars, no spoilers, no invented facts) + 3–5 hashtags ending in `#shorts`. All Gemini/client captions go through `cleanPostCaption` (single line, control characters removed, ≤ 300 chars). Refined captions must also pass `verifyGroundedClaims` (numbers/tickers in the source). Fallback (`buildPostCaption`): clip label (or video title) + domain hashtag (`#sports`, `#gaming`, `#music`, `#finance`, `#tech`, `#news`, `#podcast`, `#education`, `#entertainment`) + up to 2 topic keywords + `#shorts`. Parts Gemini did not caption keep their own title but take the hashtags Gemini wrote for another part of the same chapter. The render DTO re-cleans `postCaption`; it is saved in `meta.json` and shown on the clip card with a Copy button (`navigator.clipboard`, `execCommand("copy")` fallback on plain-http origins).
* **Knowledge Graph:** chapters (index, title, bounds, keywords), top entities, every number in title/description/chapters/transcript (normalized to digits), and the full source vocabulary (used only for checking).
* **`verifyGroundedClaims(text, kg)`:** every number and every ticker-like ALL-CAPS token (`$TSLA`, `BBCA`) in generated text must appear in the source. Ungrounded summaries/reasons fall back to Pass 1; the dropped claims are logged.
* **Clamping:** clip edges are clamped to `[max(chapterStart, pass1Start - 15), min(chapterEnd, pass1End + 15)]`; scores are rounded and clamped to `0..100`; unknown ids are ignored. If nothing valid comes back, or the call fails, Pass 1 stands (`scoredBy: "manual"`).
* **Saved analyses:** every result with clips is written to `ANALYSIS_DIR/<videoId>.json` (default `data/analyses/`), one entry per `cutDuration | domain` with its `savedAt`. The next analyze of the same video and settings (any link form, after restarts too) is answered from that file before yt-dlp or Gemini run, with `savedAt` set on the result. `refresh: true` skips the file and overwrites the entry. Empty/failed results are not saved; a write error only logs. Saved entries never expire and are kept when clips are deleted.

### 3.10 Gemini Chapters & Auto-Captions (`gemini.service.ts`, `ai-chapters.util.ts`, `caption-builder.util.ts`)
* **Chapters (`generateChapters`):** only when detection found no creator chapters, Gemini is enabled and the duration is known. With subtitles, the prompt is the transcript in ~15s lines prefixed `[HH:MM:SS]` (capped at 400k chars); without, Gemini reads the public YouTube URL (`fileData`, `videoMetadata.fps = 0.2`, `MEDIA_RESOLUTION_LOW`, ~45 tokens/s). It asks for about one chapter per 5 minutes (2–40) as `{start "HH:MM:SS", title, summary}`. Timeouts: 120s (transcript) / 300s (video).
* **`sanitizeAiChapters`:** drops bad timestamps, empty titles and starts within the last 30s; sorts; keeps starts ≥ 30s apart; forces the first start to 0; each chapter ends where the next starts (last at the duration); titles ≤ 80 chars, summaries ≤ 400, single line. The result goes through `buildClipsFromChapters` and Pass 1 like creator chapters. Gemini summaries replace the extractive ones when they pass `verifyGroundedClaims` against the transcript (no transcript: kept, Gemini watched the video). Cached 15 minutes per video, so a cut-duration or domain change does not call Gemini again; failures are not cached.
* **Whisper transcript (`CaptionsService.transcribeVideo`):** when the video lists no subtitle track (or its download fails), the analysis uses `data/transcripts/<videoId>.vtt` if saved, else, when the `WHISPER_MODEL` file exists and the duration is ≤ 90 min (`MAX_WHISPER_SECONDS`): `yt-dlp -f wa[language_preference>=10]/wa/ba/b` (`WHISPER_AUDIO_FORMAT`; audio only on purpose: a transcript, never a clip; the smallest original track first, since a bare `wa` on an auto-dubbed video picks a dubbed track and Whisper transcribed the dub) → `ffmpeg -ar 16000 -ac 1 pcm_s16le` → `whisper-cli -l auto --max-len 40 --split-on-word -ovtt`, saved to `data/transcripts/` and parsed with `parseVtt` + `cleanCues` (repeated lines, e.g. Whisper's outro loops, collapse into one cue). Concurrent analyses of one video share one run; failures log and are not saved. The cues then drive Pass 1 and Gemini exactly like subtitles (`whisperCaptions: true`). The render uses the saved file (`savedTranscript`, never transcribes) when `getCues` finds no track, before the Gemini per-clip fallback below. Measured 2026-12-01 on `bLT3c2Ak6ck` (59 min, Indonesian, M2): 8 min, large-v3-turbo q5_0.
* **Auto-captions (`transcribeAudio`):** when `getCues` finds no track and Gemini is enabled, the render extracts each clip's audio from `*_raw.mp4` (`-vn -ac 1 -ar 16000 -c:a aac -b:a 32k -f adts`, ~4 KB/s, `*_audio.aac`, removed in `finally`) and sends it inline (≤ 15 MB). Model: `GEMINI_TRANSCRIBE_MODEL` (default `gemini-3.5-flash-lite,gemini-3.1-flash-lite`; the 3.1 Lite fallback's timing accuracy is not measured). Measured on a 40s Indonesian clip: Flash Lite segments were within ~1s of the creator subtitles, `gemini-3.5-flash` drifted 3–5s early. Gemini returns sentence segments; `sanitizeTranscribedCues` clamps them to the clip, removes overlaps and micro-cues, and splits segments into ≤ 7-word cues with time shared by character count. Times are already clip-relative (no rebasing).

### 3.5 Web API & Input Validation
| Endpoint | Purpose |
| :--- | :--- |
| `POST /api/v1/videos/analyze` `{url, cutDurationSeconds, domainOverride, refresh}` | Detection + summaries + scores (`AnalyzeResult`), from the saved analysis when there is one (`refresh: true` fetches again). `cutDurationSeconds`: seconds, or `null` / `"full"` for Full Chapter (missing → the domain's `partSeconds`, else 40; the Web UI no longer sends it). Errors come back as `200` with `source: "none"` and `message`. |
| `POST /api/v1/clips/render` `{videoId, title?, clips, cropMode, captionStyle, splitIntroSeconds?, domain?}` | Starts a render job, returns `{jobId}`. `captionStyle` missing → defaults (captions on). `splitIntroSeconds` (Smart 9:16 opening split, 0–60, default 0) is ignored when `domain` is `games` or `music`. Clips may carry only `label`; the chapter name for the filename is taken from it. |
| `GET /api/jobs/:jobId/stream` | SSE progress (`initial`, `progress`, `completed`, `error`). Every connect starts with `initial` (state + full log) and replays a finished job's `completed`/`error`, so a reconnect loses nothing. A `: keep-alive` comment every 15s keeps proxies from dropping the stream during long download/encode steps. Jobs live in memory: after a server restart the stream and `GET /api/jobs/:jobId` are `404`. |
| `GET /api/jobs/:jobId` | Poll job state. |
| `GET /api/clips` / `DELETE /api/clips/:videoId` | Library list / delete one video's folder. |
| `DELETE /api/clips/:videoId/:fileName` | Delete one clip: its MP4 and its `meta.json` entry; the last clip removes the folder. `fileName` must be a bare `*.mp4` name listed in that video's `meta.json` (400 for other names, 404 when not in the library). |
| `DELETE /api/clips` | Delete the whole library: every folder in `OUTPUT_DIR` named like a video ID (other folders stay). Returns `{ removed }`. |
| `POST /api/process` | Legacy one-shot detect + render (top N). |

Trust-boundary rules:
* `resolveInput()` accepts only YouTube hosts (`youtube.com`, `*.youtube.com`, `youtu.be`), 11-char video IDs, `UC…` channel IDs and `@handles`. Everything else is rejected **before** `yt-dlp` runs. All `yt-dlp` calls also pass `--` before the URL.
* `videoId` in `/api/render` and `DELETE /api/clips/:videoId[/:fileName]` must match `^[A-Za-z0-9_-]{11}$` (blocks path traversal such as `..`).
* Client-sent clip bounds are coerced to integers and must satisfy `clipEnd > clipStart >= 0`.
* `captionStyle.fontFamily` must be one of the 6 supported fonts (it is written into the `.ass` Style line, where a comma would add fields); `language` must look like `en` / `pt-BR` (yt-dlp treats `--sub-langs` as a regex); numbers are clamped; colors are only ever passed through `hexToAssColor`.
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
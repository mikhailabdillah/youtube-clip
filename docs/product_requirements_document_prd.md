# Product Requirements Document (PRD): Project Clipping

**Project Name:** Project Clipping (`youtube-hype-clipper`)  
**Version:** 2.2 (aligned with code on 2026-11-25, see `logs/`)  
**Target Platform:** Local-First (Node.js / TypeScript Web UI & background poller) with Docker VPS & Cloud Scaling Path  

---

## 1. Executive Summary & Vision

**Project Clipping** is an automated and on-demand video repurposing tool that transforms long-form YouTube videos, podcasts, tutorials, and live stream VODs into ready-to-publish **9:16 vertical short-form clips** (`1080x1920` MP4) for YouTube Shorts, TikTok, and Instagram Reels.

Rather than downloading multi-gigabyte source files or requiring manual scrubbing, the system inspects video metadata instantaneously, breaks down structured content into sequential parts or detects peak audience engagement moments, downloads only the exact timestamp ranges via byte-range requests, and renders vertical videos locally or on a server.

---

## 2. User Personas & Operating Modes

### 2.1 Primary Personas
1. **Solo Content Creator / Clipper (Local-First):** Wants to paste any YouTube URL into a local browser UI, preview detected chapters or hype moments immediately, choose clip length and crop layout, and generate vertical MP4s on their home PC/Mac at zero hosting cost.
2. **Channel Growth Manager (Automated Poller):** Monitors 1–25 target YouTube channels in the background and automatically generates vertical highlight clips whenever a live stream ends.
3. **SaaS / Multi-User Platform (Scale Tier):** Serves 1–5 concurrent beta users on a single VPS, scaling up to 10,000 registered users with cloud object storage (Cloudflare R2) and optional Google Drive export.

### 2.2 Supported Input & Execution Modes
* **Mode A — Local Web UI (`frontend/` Vite app + `backend/` Express API; `pnpm dev` → `http://localhost:5173`, or `pnpm start` after `pnpm build` → `http://localhost:3000`):** Browser interface featuring a **300ms debounced URL input** that fetches and displays available chapters/peaks immediately upon pasting, with checkboxes for clip selection, cut duration chips, crop mode chips, a saved library, and in-browser MP4 preview/download. Requires zero `.env` configuration or API keys. Also accepts a channel URL/handle (uses the channel's latest video).
* **Mode B — Automated Channel Poller (`backend/src/poller.main.ts`, `pnpm daemon`):** Background worker polling target channels via YouTube Data API v3 every 5 minutes to catch newly ended live streams; renders the top `TOP_N_CLIPS` candidates into the same library.

---

## 3. Core Functional Requirements

### FR-1: Runtime URL Input & 300ms Debounced Preview
* **FR-1.1:** Users must be able to input any standard YouTube URL format (`youtube.com/watch?v=`, `youtu.be/`, `youtube.com/live/`, `youtube.com/shorts/`) or a raw 11-character video ID at runtime without hardcoding URLs in `.env`.
* **FR-1.2 (Web UI Debounce):** When a user pastes or types a valid YouTube URL into the Web UI input field, the frontend must debounce input by **300ms** before triggering a metadata inspection request (`POST /api/inspect`, `GET /api/inspect?url=...` also supported). Unrecognized or non-YouTube input is rejected with a visible message before `yt-dlp` runs.
* **FR-1.3 (Preview Display):** Upon inspection, the UI must display the video title, detection source (`chapters`, `heatmap`, or `live_chat`), and a structured list/table of all generated clip candidates (Part numbers, labels, timestamp ranges, and durations) *before* downloading any video stream.

### FR-2: Prioritized Detection & Segmentation Hierarchy
The metadata and segmentation engine (`backend/src/modules/detection/`) must evaluate sources in the following strict priority order:

1. **Priority 1 — YouTube Chapters (`meta.chapters`) with Multi-Part Splitting:**
   * Extract creator-defined or YouTube auto-generated chapters (`1..N`).
   * Subdivide each chapter's full `[start_time, end_time]` duration into sequential parts (**Part 1 to Part M**) based on the user's selected `cutDurationSeconds` (e.g., `10s`, `20s`, `30s`, `40s`, `60s`, or `Full Chapter`).
   * **Trailing Remainder Rule:** If a chapter does not divide evenly by `cutDurationSeconds`, the final part (`Part M`) retains the exact remaining duration (e.g., a `02:30` / `150s` chapter at `40s` produces `00:00–00:40`, `00:40–01:20`, `01:20–02:00`, and `02:00–02:30` [30s]).
   * **Micro-Clip Prevention:** If a trailing remainder is shorter than `minPartDurationSeconds` (default `3s`), merge it into the preceding part rather than creating a broken 1–2s clip.
2. **Priority 2 — Official "Most Replayed" Heatmap (`meta.heatmap`):**
   * Triggered when `meta.chapters` is empty/null.
   * Identifies local maxima with normalized intensity $\ge 0.70$, enforces a minimum spacing gap (`60s`) between peaks, selects up to `TOP_N_CLIPS` (default `3`), and applies lead-in/follow-through padding (`-15s` / `+25s` or centered around the selected `cutDurationSeconds`).
3. **Priority 3 — Live Chat Replay Velocity (`live_chat` NDJSON):**
   * Triggered when both `meta.chapters` and `meta.heatmap` are unavailable (common on newly ended live streams).
   * Stream-parses `.live_chat.json` into 10-second buckets, weights SuperChats/tickers `3x`, applies a `[1, 2, 1]` moving average filter, normalizes to `[0.0, 1.0]`, and runs peak selection.
4. **Priority 4 — Graceful Empty Metadata State & Future AI Hook:**
   * If a brand-new upload has no chapters, no heatmap, and no live chat replay, the system must return an empty clip list with the explicit status message: **`"The videos doesnt have metadata yet"`**.
   * **Future AI Hook (On Hold):** Architecture must expose a clean interface/placeholder (`detectClipsWithAI()`) to plug in an LLM/transcript or audio-energy analyzer in a future phase without refactoring the downloader or renderer.

### FR-3: Configurable Cut Duration & Clip Selection
* **FR-3.1:** Users can configure or select the target cut length per clip (Web UI: `10s`, `20s`, `30s`, `40s` [default], `60s`, or `Full Chapter`). Changing it re-inspects against the 15-minute metadata cache, so it does not re-run `yt-dlp`.
* **FR-3.2:** Users can select all detected clips (`all`) or a specific subset by rank/index (e.g., `1,3,4`) before starting video rendering.

### FR-4: Bandwidth-Efficient Partial Download & 9:16 Rendering
* **FR-4.1:** Download only the target `[clipStart, clipEnd]` time windows using `yt-dlp --download-sections` as a stream copy (no extra encode), preferring H.264 over plain HTTPS.
* **FR-4.1a (Render Feedback):** The Web UI shows each clip's real stage (waiting for a slot / downloading / encoding / done), short one-line error messages, and a **Retry** button for a failed job or for only the clips that failed.
* **FR-4.2:** Render browser-playable H.264 (`yuv420p`) / AAC MP4 files via `ffmpeg` supporting four selectable layout modes:
  * `blur_bg` (default): Full `16:9` frame centered over a scaled, box-blurred `9:16` background copy (preserves gameplay HUDs and screen-share edges). `1080x1920`.
  * `pad_black`: Full frame centered on a black `1080x1920` canvas.
  * `center`: Hard center-crop (`16:9` $\rightarrow$ `9:16`) scaled with Lanczos filtering. `1080x1920`.
  * `original`: Source aspect ratio and resolution (no 9:16 canvas).
* **FR-4.2a (Playable output):** Every output must contain a video stream. The downloader must never fall back to an audio-only format; an audio-only slice fails that clip with a clear error, and the rest of the batch continues.
* **FR-4.3:** Delete intermediate `*_raw.mp4` slices immediately after encoding (including on failure) and save output files using the exact naming convention **`clip_{N}_{chapter}_part-{N}_{datetime}.mp4`**, where `{datetime}` is an all-numeric timestamp (`YYYYMMDDHHmmss`, e.g., `clip_1_intro_part-1_20261125160600.mp4`).

### FR-5: Background Channel Monitoring (Optional Poller Mode)
* **FR-5.1:** Poll configured `TARGET_CHANNEL_IDS` every 5 minutes using `playlistItems.list` (`UU...` uploads playlist = 1 quota unit) and batch `videos.list` (1 quota unit).
* **FR-5.2:** Seed existing videos on first boot so historical VODs are not accidentally processed.
* **FR-5.3:** Queue newly ended live streams (`actualEndTime` present & `liveBroadcastContent === "none"`) with up to 6 retry attempts spaced 10 minutes apart while YouTube finishes processing post-stream metadata.

---

## 4. Non-Functional Requirements & Roadmap

| Phase | Target Users | Infrastructure & Storage | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **Phase 1 (Current)** | 1 Local User | Local PC/Mac (`./clips`, `./data/poller-state.json`) | Local Web UI, background poller, Chapter/Heatmap/Chat detection, 15-min preview cache, max 2 concurrent renders, Residential IP advantage. |
| **Phase 2 (Team/Beta)** | 1–5 Users | Single VPS (4 vCPU, 8 GB RAM, 120 GB NVMe) + Docker | Global `ffmpeg` render queue (max 2 concurrent), 15-min metadata preview cache, 24h local file TTL, `cookies.txt` + hybrid proxy. |
| **Phase 3 (Scale)** | Up to 10,000 Users | Decoupled API + BullMQ/Redis + Autoscaling 8-vCPU Worker Pool + **Cloudflare R2** | Zero-egress R2 CDN with 48h lifecycle deletion, optional user OAuth **Google Drive** export (`drive.file`), WebSub webhooks, rotating cookie/proxy pool. |
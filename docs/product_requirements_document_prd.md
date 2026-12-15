# Product Requirements Document (PRD): Project Clipping

**Project Name:** Project Clipping (`youtube-hype-clipper`)  
**Version:** 3.0 (aligned with code on 2026-11-27, see `logs/`; v2.2 added FR-6 captions and FR-7 summaries/scoring; v3.0 adds domain-aware recommendations: moments, hooks with transitions, 1–2 minute talk clips, post captions, smart crop)  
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
* **Mode A — Local Web UI (`frontend/` Vite app + `backend/` Express API; `pnpm dev` → `http://localhost:5173`, or `pnpm start` after `pnpm build` → `http://localhost:3000`):** Browser interface featuring a **300ms debounced URL input** that analyzes the video immediately upon pasting (summaries, a domain badge with manual override, **Recommended Clips** scored 0–100, and every chapter part), with checkboxes for clip selection, crop mode chips, a caption style panel, a saved library, and in-browser MP4 preview/download. Requires zero `.env` configuration or API keys (`GEMINI_API_KEY` is optional). Also accepts a channel URL/handle (uses the channel's latest video).
* **Mode B — Automated Channel Poller (`backend/src/poller.main.ts`, `pnpm daemon`):** Background worker polling target channels via YouTube Data API v3 every 5 minutes to catch newly ended live streams; renders the top `TOP_N_CLIPS` candidates into the same library, with default-style captions in the video's own language.
* **Not built: interactive CLI.** The v2.2 brief lists an `npm run clip` prompt with caption presets. The CLI was removed on 2026-11-25 (`logs/2026-11-25-remove-cli-update-yt-dlp.md`) and stays removed.

---

## 3. Core Functional Requirements

### FR-1: Runtime URL Input & 300ms Debounced Preview
* **FR-1.1:** Users must be able to input any standard YouTube URL format (`youtube.com/watch?v=`, `youtu.be/`, `youtube.com/live/`, `youtube.com/shorts/`) or a raw 11-character video ID at runtime without hardcoding URLs in `.env`.
* **FR-1.2 (Web UI Debounce):** When a user pastes or types a valid YouTube URL into the Web UI input field, the frontend must debounce input by **300ms** before triggering an analysis request (`POST /api/v1/videos/analyze`). Unrecognized or non-YouTube input is rejected with a visible message before `yt-dlp` runs.
* **FR-1.3 (Preview Display):** Upon analysis, the UI must display the video title, its length as `HH:MM:SS`, detection source (`chapters`, `heatmap`, or `live_chat`), the detected domain, the video and chapter summaries (FR-7), the Recommended Clips, and an expandable list of all generated clip candidates (Part numbers, labels, timestamp ranges, durations, scores) *before* downloading any video stream.

### FR-2: Prioritized Detection & Segmentation Hierarchy
The metadata and segmentation engine (`backend/src/modules/detection/`) must evaluate sources in the following strict priority order:

1. **Priority 1 — YouTube Chapters (`meta.chapters`) with Multi-Part Splitting:**
   * Extract creator-defined or YouTube auto-generated chapters (`1..N`).
   * Subdivide each chapter's full `[start_time, end_time]` duration into sequential parts (**Part 1 to Part M**) based on `cutDurationSeconds` (default `40s`; `Full Chapter` and other values are API-only).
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
* **FR-3.1:** The target cut length per clip is `40s`, or `80s` (parts of 60–120s) for finance, podcast/talk and entertainment. The Web UI has no cut-length selector (removed 2026-11-26: the analysis already fits parts to finished thoughts); API callers can still pass `cutDurationSeconds`.
* **FR-3.2:** Users can select all detected clips (`all`) or a specific subset by rank/index (e.g., `1,3,4`) before starting video rendering. In the Web UI, Recommended clips and All parts each have a Select all checkbox (Recommended starts all selected); it shows checked, partial or empty to match the boxes below it.

### FR-4: Bandwidth-Efficient Partial Download & 9:16 Rendering
* **FR-4.1:** Download only the target `[clipStart, clipEnd]` time windows using `yt-dlp --download-sections` as a stream copy (no extra encode), preferring H.264 over plain HTTPS.
* **FR-4.1a (Render Feedback):** The Web UI shows each clip's real stage (waiting for a slot / downloading / encoding / done), short one-line error messages, and a **Retry** button for a failed job or for only the clips that failed. A dropped progress connection is not a failure: the UI says it is reconnecting and picks the job up again; only a job the server no longer has (it restarted) shows "Render failed" with Retry.
* **FR-4.2:** Render browser-playable H.264 (`yuv420p`) / AAC MP4 files via `ffmpeg` supporting five selectable layout modes:
  * `smart` (default, "Smart 9:16"): finds the people in the slice with a local face detector (no API key) and frames them. A small facecam near a side becomes a split screen (facecam on top, middle of the gameplay below); a podcast host gets a 9:16 crop that follows them across camera cuts; two speakers too far apart for one crop are stacked. No face anywhere falls back to `blur_bg`. `1080x1920`.
    * **Opening split screen (optional, off by default):** "Split screen for the first N s" (1–60, default 10) shows both people as a split screen during each clip's first N seconds, whoever is talking: the clip's two-speaker split, else the left half over the right half. A frame is split only when each half shows a person, so a close-up camera cut (one person in the shot) keeps the normal crop instead of showing wall. After N seconds the detected layout continues. Not applied to `games` and `music` videos (the server ignores the option for those domains; the UI disables it).
  * `blur_bg`: Full `16:9` frame centered over a scaled, box-blurred `9:16` background copy (preserves gameplay HUDs and screen-share edges). `1080x1920`.
  * `pad_black`: Full frame centered on a black `1080x1920` canvas.
  * `center`: Hard center-crop (`16:9` $\rightarrow$ `9:16`) scaled with Lanczos filtering. `1080x1920`.
  * `original`: Source aspect ratio and resolution (no 9:16 canvas).
* **FR-4.2a (Playable output):** Every output must contain a video stream. The downloader must never fall back to an audio-only format; an audio-only slice fails that clip with a clear error, and the rest of the batch continues.
* **FR-4.3:** Delete intermediate `*_raw.mp4` slices and `.ass` caption files immediately after encoding (including on failure); downloaded `.vtt` subtitles live in a temp folder removed right after parsing, and save output files using the exact naming convention **`clip_{N}_{chapter}_part-{N}_{datetime}.mp4`**, where `{datetime}` is an all-numeric timestamp (`YYYYMMDDHHmmss`, e.g., `clip_1_intro_part-1_20261125160600.mp4`).

### FR-5: Background Channel Monitoring (Optional Poller Mode)
* **FR-5.1:** Poll configured `TARGET_CHANNEL_IDS` every 5 minutes using `playlistItems.list` (`UU...` uploads playlist = 1 quota unit) and batch `videos.list` (1 quota unit).
* **FR-5.2:** Seed existing videos on first boot so historical VODs are not accidentally processed.
* **FR-5.3:** Queue newly ended live streams (`actualEndTime` present & `liveBroadcastContent === "none"`) with up to 6 retry attempts spaced 10 minutes apart while YouTube finishes processing post-stream metadata.

### FR-6: Burned-In Captions & Custom Styling (v2.2 FR-1)
* **FR-6.1 (Toggle & Language):** Captions are on by default (`captionStyle.enabled`, default `true`). The language comes from the video's own tracks (`availableCaptionLanguages`, best first; default `en` when the client sends none). Creator subtitles (`--write-subs`) win over YouTube auto-captions (`--write-auto-subs`). A video with no track in that language renders a clean, uncaptioned clip and logs a notice; it never fails the render. If the installed `ffmpeg` has no `libass`, captions are skipped the same way (Homebrew's `ffmpeg` 9 ships without it; the Docker image has it).
* **FR-6.2 (Style):**
  * **Font (`fontFamily`):** `Neue Montreal` (default; must be installed where ffmpeg runs, else fontconfig falls back), `Liberation Sans`, `DejaVu Sans`, `Montserrat`, `DejaVu Serif`, `DejaVu Sans Mono`. Only these names are accepted.
  * **Size (`fontSize`, px on the 1080x1920 canvas):** Normal `80` (default), Large `96`, Extra large `112`; custom values are clamped to `24–160`.
  * **Color (`primaryColorHex`):** presets `#FFFFFF` (default), `#FFE600`, `#00FF88`, `#00E5FF`, `#FF4D4D`, or any `#RRGGBB` / `#RGB`, converted to ASS `&H00BBGGRR`. Invalid input falls back to white.
  * **Outline:** `#000000`, `5px` stroke, `2px` drop shadow.
  * **Text:** captions show letters and numbers only: punctuation, emoji and other symbols are removed (joiners inside words and numbers like `anak-anak`, `don't`, `15.000` stay), and sound labels like `[Musik]` are not shown.
  * **Animation:** each caption sentence builds quickly when it starts: its words land one after another about 60ms apart (the whole sentence within ~0.5s), each entering with wide letter spacing and a blur that close up as it fades in (120ms), then the sentence holds until the next one. Every line uses the chosen caption color (no red second line since 2026-12-10).
* **FR-6.3 (Safe Placement):** Bottom-aligned center (`Alignment = 2`), `MarginV = 700` on the 1920px canvas: the caption block ends just below the middle of the frame (≈ 57–64% down), well above Shorts/TikTok/Reels UI (340 before 2026-12-10).
* **FR-6.6 (Whisper transcript):** A video with no subtitle track at all (fresh upload, auto-captions not ready) is transcribed locally with Whisper (whisper.cpp) during analysis, when a model file is installed and the video is ≤ 90 minutes. The transcript feeds summaries, scoring and thought-end cuts like a subtitle track, is saved per video, and is burned in as captions at render time. No model, a longer video or a Whisper failure falls back to FR-6.5 / FR-6.1.
* **FR-6.5 (Gemini auto-captions):** With `GEMINI_API_KEY` set, a video with no subtitle track in the requested language is not rendered uncaptioned: each clip's own audio (from the downloaded slice) is transcribed by Gemini in the spoken language and burned in with the same style. Gemini returns sentence segments; the server splits them into cues of at most 7 words, clamped to the clip. A failed transcription renders that clip uncaptioned with a job-log line (FR-6.1 still applies without a key).

### FR-7: Summaries, 0–100 Scoring, Domain Taxonomy & Recommended Clips (v2.2 FR-3)
* **FR-7.1 (Summaries first):** Before ranking, every chapter `1..N` is summarized from its transcript (`.vtt`), plus one whole-video summary.
* **FR-7.2 (Pass 1, deterministic):** Every candidate gets an integer `clipScore` (0–100) and a `reason` from speech density, sentence/pause boundaries, chapter keyword alignment, and Most Replayed / chat intensity when available. The reason names the topic (matched chapter keywords, filler words excluded) or quotes the clip's opening words; internal signals such as speech density are not shown. Recommended clips are every strong non-overlapping topic (`clipScore ≥ 70`), at least `TOP_N_CLIPS` topics and at most 10 clips, so their number depends on the video. A recommended chapter is always complete: all its parts are recommended, even weak ones. They are listed in video order, not score order.
* **FR-7.2a (Finished conversations):** With subtitles, a clip must not stop mid-thought. Chapter parts are cut at the sentence end nearest the selected duration (within 0.75–1.5x) where the speaker has finished: not after an unanswered question, not on a trailing connector, and not when the next sentence continues with `tapi`/`dan`/`but`/`because`…; a pause or a new-point opener (`Nah,`, `Oke,`) is preferred. Heatmap/chat clips get the same treatment. Without subtitles, the fixed cut stays.
* **FR-7.3 (Pass 2, Gemini, optional):** With `GEMINI_API_KEY` set, the chapter summaries, domain rubric, per-video Knowledge Graph and the top 40 candidates go to Gemini (structured JSON output). Gemini may re-score, re-word summaries/reasons, and move clip edges by ≤ 15s, but edges are clamped inside the parent chapter. Any summary or reason that mentions a number or ticker missing from the video (`verifyGroundedClaims`) is dropped in favor of Pass 1. Any Gemini failure keeps Pass 1.
* **FR-7.5 (Gemini chapters):** In a topic domain (FR-7.6), with `GEMINI_API_KEY` set, a video without creator chapters (heatmap, live chat, or no metadata at all) gets chapters from Gemini: from the transcript when the video has subtitles, otherwise by having Gemini watch the public YouTube URL. Chapters are sanitized (valid timestamps, ≥ 30s apart, first at 0, contiguous, at most 40), then split, summarized and scored like creator chapters; heat still feeds the scores. The UI labels them "AI Chapters (Gemini)" (`chaptersBy: "gemini"`). If Gemini fails, the heatmap/chat result (or the empty-metadata message) stays.
* **FR-7.4 (Taxonomy):** Videos are classified into `sports`, `games`, `music`, `finance`, `tech`, `news`, `podcast_talk`, `education`, `entertainment`. With `GEMINI_API_KEY`, Gemini picks the domain from the title, category, tags, description and the start of the transcript; otherwise (or if it fails) a keyword classifier does (YouTube category + domain-specific keywords, English and Indonesian; a Sports/Gaming/Music category outweighs words said in passing). Each domain has its own scoring weights. The user can override the domain from the badge dropdown, which re-analyzes.
* **FR-7.6 (Recommendation mode per domain):** *Topic* domains (finance, tech, news, podcast/talk, education, entertainment) recommend whole chapters split into parts (FR-7.2). *Moment* domains (sports, games, music) recommend one short clip per event, never chapters or parts: goals, great saves, clutch plays, the chorus. With Gemini, it watches the video and lists the events with a label (`Gol Alexander 41'`), a one-line description and a 0–100 score (UI: "AI Moments (Gemini)"); without it, or if it fails, the heatmap/chat peaks are used. Each clip spans the domain's window around the event: sports 15s before / 20s after, music 10s / 20s. Games run about a minute: 20s before, then until the player finishes talking 30–60s after the event; the funniest 3–10s (Gemini's pick, else the peak) are played first as a hook, then a 0.5s TV color-bars transition with a beep, then the whole clip.
* **FR-7.8 (Post captions):** Every clip comes with a ready-to-post caption: a punchy line in the video's language plus hashtags ending in `#shorts`, written by Gemini when available (checked like other Gemini text), otherwise built from the clip title, domain and topic keywords. It is shown on each rendered clip card with a Copy button and kept in the library.
* **FR-7.9 (Talk hooks):** Finance, podcast/talk and entertainment clips run 1–2 minutes (80s target, cut at finished thoughts) and each opens with its strongest 6–15s (the key question, a punchline, a surprising statement: Gemini's pick in refinement, otherwise the transcript sentence(s) with the most topic words and a question/exclamation, or the hottest Most Replayed point), then a short dip to black (0.25s out, 0.2s black with a camera-shutter click, 0.3s in) into the full clip. The hook shows a headline: the clip's caption without hashtags, bold uppercase over a dark gradient, one line in yellow, and under it a yellow pill crediting the source channel (its `@handle`, else its name). Clips without a headline carry a smaller pill at the top for their whole length. The headline is letters and numbers only (like the captions, no `(Part 1/3)`), in a condensed bold font, and stays above the bottom 19% of the frame, where TikTok/Reels put their caption and buttons. Each checklist row's Hook pill is a switch: turned off, that clip renders without its hook (and so without the headline). Games keep the color-bars transition. With Gemini, every recommended clip gets its own caption and hook (refinement covers some parts; one follow-up request covers the rest, up to 20).
* **FR-7.10 (Library cleanup):** The Web UI can delete one rendered clip (Delete clip on its card), all clips of a video (Delete all clips on the open video, or the trash button on its Saved Library card), or the whole Saved Library (Delete all). Every delete asks for confirmation first, since the MP4s are removed from disk.
* **FR-7.11 (Saved analyses):** An analysis is saved locally the first time a link is analyzed. Pasting the same video again (any link form) or opening it from the Saved Library shows the saved analysis without fetching YouTube or calling Gemini, marked "Saved <date>"; a Re-analyze button fetches it again.
* **FR-7.7 (Clean cut ends):** A clip that ends on speech keeps 0.3–1s of silence after the last word, without running into the next sentence.

---

## 4. Non-Functional Requirements & Roadmap

| Phase | Target Users | Infrastructure & Storage | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **Phase 1 (Current)** | 1 Local User | Local PC/Mac (`./clips`, `./data/poller-state.json`) | Local Web UI, background poller, Chapter/Heatmap/Chat detection, 15-min preview cache, max 2 concurrent renders, Residential IP advantage. |
| **Phase 2 (Team/Beta)** | 1–5 Users | Single VPS (4 vCPU, 8 GB RAM, 120 GB NVMe) + Docker | Global `ffmpeg` render queue (max 2 concurrent), 15-min metadata preview cache, 24h local file TTL, `cookies.txt` + hybrid proxy. |
| **Phase 3 (Scale)** | Up to 10,000 Users | Decoupled API + BullMQ/Redis + Autoscaling 8-vCPU Worker Pool + **Cloudflare R2** | Zero-egress R2 CDN with 48h lifecycle deletion, optional user OAuth **Google Drive** export (`drive.file`), WebSub webhooks, rotating cookie/proxy pool. |
# YouTube Hype Clipper 🎬✨

An automated, local-first YouTube engagement highlight extraction pipeline with a Gemini-inspired web interface and Docker support. It identifies engagement ("hype") peaks using YouTube's internal **Most Replayed** heatmap (with an automatic fallback to **Live Chat Replay velocity**), downloads only the target timestamp slices via byte-range requests, and renders **9:16 (1080×1920)** vertical short-form MP4 clips ready for TikTok, YouTube Shorts, or Instagram Reels.

---

## ✨ Features

- **Web UI**: centered prompt bar with 300ms debounced auto-analysis, video + chapter summaries, a domain badge (with override), **Recommended Clips** scored 0–100, an expandable list of every chapter part, cut-time chips (10–60s or Full Chapter), a caption style panel with a live 9:16 preview, real-time SSE progress, in-browser playback and a saved library.
- **Burned-in captions**: creator subtitles first, YouTube auto-captions as fallback; rolling auto-captions are de-duplicated and rebased per clip, then burned in via `.ass` with your font, size (48–96px) and color. Needs an `ffmpeg` with libass (the Docker image has it; Homebrew's does not, so local renders skip captions).
- **Scoring**: deterministic 0–100 score per candidate (speech density, clean sentence edges, chapter keywords, replay heat) with domain-specific weights (`sports`, `games`, `finance`, `tech`, `podcast_talk`, `education`, `entertainment`). With `GEMINI_API_KEY`, Gemini refines scores and summaries; anything citing numbers or tickers not in the video is discarded. It also writes chapters for videos that have none, and transcribes clips for captions when a video has no subtitles.
- **Detection hierarchy** (`backend/src/modules/detection/`):
  1. **YouTube chapters**: each chapter is split into sequential parts (`Intro (Part 1/4)` …); remainders under 3s merge into the previous part.
  2. **Most Replayed heatmap**: local maxima ≥ 0.70, ≥ 60s apart.
  3. **Live chat replay velocity**: NDJSON stream-parsed into 10s buckets, SuperChats weighted 3×, `[1,2,1]` smoothing.
  4. Otherwise: `"The videos doesnt have metadata yet"`.
- **Zero full-VOD downloads**: `yt-dlp --download-sections` fetches only the clip window. Audio-only slices are rejected, so every clip has a picture.
- **Five layouts**: `smart` (default: finds the people with a local face detector; facecam over gameplay, or a crop that follows the speaker across camera cuts; `blur_bg` when nobody is on screen), `blur_bg`, `pad_black`, `center` crop (all 1080×1920), or `original`. Output is H.264 `yuv420p` + AAC with `+faststart`, playable in every browser.
- **Filenames**: `clip_{N}_{chapter}_part-{N}_{YYYYMMDDHHmmss}.mp4`.
- **Docker & Compose ready**: Node.js 22, ffmpeg (with libass), caption fonts, yt-dlp and deno.

Full specs live in [`docs/`](docs/), and change history in [`logs/`](logs/).

---

## 🚀 Quick Start with Docker

The easiest way to run the application is with Docker Compose:

```bash
# 1. Build and start the container
docker compose up -d --build

# 2. Open the web interface
open http://localhost:3000
```

Clips will be saved to `./clips/` and state to `./data/` on your host machine.

---

## 💻 Local Development

### Requirements
- **Node.js**: v22.12+ (required by Vite 8)
- **pnpm**: v10+ / v12+
- **ffmpeg** and **ffprobe**: installed on host system
- **yt-dlp** (keep it updated) and **deno** (yt-dlp needs a JS runtime for YouTube challenges)

### Project layout
A pnpm workspace with two packages:
- **`backend/`**: Express 5 API organized like NestJS (feature modules with controller / service / DTO files, common exceptions and an exception filter, wired in `app.module.ts`).
- **`frontend/`**: Vite app (vanilla JS). In dev it proxies `/api` and `/clips` to the backend; in production the backend serves its `dist/`.

### Setup & Run
```bash
# 1. Install dependencies (both packages)
pnpm install

# 2. Develop: API on :3000 (auto-reload) + UI on http://localhost:5173 (hot reload)
pnpm dev

# 3. Or run production-style: one server on http://localhost:3000
pnpm build && pnpm start

# 4. (Optional) Background channel poller
pnpm daemon

# 5. Tests and typecheck
pnpm test
pnpm typecheck
```

---

## 🌐 Web Interface Usage

1. Open `http://localhost:5173` (`pnpm dev`) or `http://localhost:3000` (`pnpm start` / Docker).
2. In the centered prompt bar, paste any:
   - **Video URL**: `https://www.youtube.com/watch?v=...` or `https://youtu.be/...`
   - **Channel URL / Handle**: `@ChannelName` or `https://www.youtube.com/@ChannelName`
   - **Video ID / Channel ID**: `dQw4w9WgXcQ` or `UC...`
3. Pick a **Cut Time** and a **Mobile Fit** layout. Read the summaries, keep the pre-selected **Recommended Clips** or tick others under **All chapter parts**, and set the caption style.
4. Click **Render Selected Clips** to watch real-time download and rendering progress.
5. Watch the preview in the embedded 9:16 vertical player and download your MP4 clips!

---

## ⚙️ Configuration (.env)

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Web server port |
| `YOUTUBE_API_KEY` | `""` | Optional for the Web UI; required for daemon mode |
| `TARGET_CHANNEL_IDS` | `""` | Comma-separated `UC...` channel IDs for background polling daemon |
| `POLL_INTERVAL_MINUTES` | `5` | Daemon polling frequency |
| `TOP_N_CLIPS` | `3` | Number of hype peaks the poller clips, and the minimum number of Recommended Clips (the UI adds every other clip scoring ≥ 70, up to 10) |
| `GEMINI_API_KEY` | `""` | Optional: enables Gemini refinement of scores and summaries, chapters for videos without any, and captions for videos without subtitles |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash` | Gemini models for refinement, chapters, domain and moments; comma-separated, primary first, the next is tried on 503/429/404 |
| `GEMINI_TRANSCRIBE_MODEL` | `gemini-3.5-flash-lite,gemini-3.1-flash-lite` | Gemini models that transcribe clips for captions (same fallback) |
| `MIN_HYPE_INTENSITY` | `0.70` | Local maxima minimum intensity threshold (0.0 to 1.0) |
| `MIN_GAP_SECONDS` | `60` | Minimum separation between adjacent hype peaks |
| `PAD_BEFORE_SECONDS` | `15` | Seconds to include before the hype peak |
| `PAD_AFTER_SECONDS` | `25` | Seconds to include after the hype peak |
| `CROP_MODE` | `smart` | `smart`, `blur_bg`, `pad_black`, `center` or `original` (daemon; the Web UI picks per render) |
| `OUTPUT_DIR` | `./clips` | Directory for rendered vertical video clips |
| `STATE_FILE` | `./data/poller-state.json` | Daemon state file |
| `ANALYSIS_DIR` | `./data/analyses` | Saved video analyses (a pasted link is not fetched again) |

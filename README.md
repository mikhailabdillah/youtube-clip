# YouTube Hype Clipper 🎬✨

An automated, local-first YouTube engagement highlight extraction pipeline with a Gemini-inspired web interface and Docker support. It identifies engagement ("hype") peaks using YouTube's internal **Most Replayed** heatmap (with an automatic fallback to **Live Chat Replay velocity**), downloads only the target timestamp slices via byte-range requests, and renders **9:16 (1080×1920)** vertical short-form MP4 clips ready for TikTok, YouTube Shorts, or Instagram Reels.

---

## ✨ Features

- **Web UI**: centered prompt bar with 300ms debounced auto-preview, per-clip checkboxes, cut-time chips (10–60s or Full Chapter), real-time SSE progress, in-browser playback and a saved library.
- **Detection hierarchy** (`src/peakDetector.ts`):
  1. **YouTube chapters**: each chapter is split into sequential parts (`Intro (Part 1/4)` …); remainders under 3s merge into the previous part.
  2. **Most Replayed heatmap**: local maxima ≥ 0.70, ≥ 60s apart.
  3. **Live chat replay velocity**: NDJSON stream-parsed into 10s buckets, SuperChats weighted 3×, `[1,2,1]` smoothing.
  4. Otherwise: `"The videos doesnt have metadata yet"`.
- **Zero full-VOD downloads**: `yt-dlp --download-sections` fetches only the clip window. Audio-only slices are rejected, so every clip has a picture.
- **Four layouts**: `blur_bg` (default), `pad_black`, `center` crop (all 1080×1920), or `original`. Output is H.264 `yuv420p` + AAC with `+faststart`, playable in every browser.
- **Filenames**: `clip_{N}_{chapter}_part-{N}_{YYYYMMDDHHmmss}.mp4`.
- **Docker & Compose ready**: Node.js 22, ffmpeg, yt-dlp and deno.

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
- **Node.js**: v20+ (v22 LTS recommended)
- **pnpm**: v10+ / v12+
- **ffmpeg** and **ffprobe**: installed on host system
- **yt-dlp** (keep it updated) and **deno** (yt-dlp needs a JS runtime for YouTube challenges)

### Setup & Run
```bash
# 1. Install dependencies
pnpm install

# 2. Build TypeScript
pnpm run build

# 3. Start the Gemini-style Web UI (Port 3000)
pnpm start

# 4. (Optional) Run the background polling daemon
pnpm run daemon

# 5. Unit tests
pnpm test
```

---

## 🌐 Web Interface Usage

1. Navigate to `http://localhost:3000`.
2. In the centered prompt bar, paste any:
   - **Video URL**: `https://www.youtube.com/watch?v=...` or `https://youtu.be/...`
   - **Channel URL / Handle**: `@ChannelName` or `https://www.youtube.com/@ChannelName`
   - **Video ID / Channel ID**: `dQw4w9WgXcQ` or `UC...`
3. Pick a **Cut Time** and a **Mobile Fit** layout, then tick the chapters/peaks you want.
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
| `TOP_N_CLIPS` | `3` | Default number of hype peaks to clip |
| `MIN_HYPE_INTENSITY` | `0.70` | Local maxima minimum intensity threshold (0.0 to 1.0) |
| `MIN_GAP_SECONDS` | `60` | Minimum separation between adjacent hype peaks |
| `PAD_BEFORE_SECONDS` | `15` | Seconds to include before the hype peak |
| `PAD_AFTER_SECONDS` | `25` | Seconds to include after the hype peak |
| `CROP_MODE` | `blur_bg` | `blur_bg`, `pad_black`, `center` or `original` (daemon; the Web UI picks per render) |
| `OUTPUT_DIR` | `./clips` | Directory for rendered vertical video clips |
| `STATE_FILE` | `./data/poller-state.json` | Daemon state file |

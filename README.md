# YouTube Hype Clipper 🎬✨

An automated, local-first YouTube engagement highlight extraction pipeline with a Gemini-inspired web interface and Docker support. It identifies engagement ("hype") peaks using YouTube's internal **Most Replayed** heatmap (with an automatic fallback to **Live Chat Replay velocity**), downloads only the target timestamp slices via byte-range requests, and renders **9:16 (1080×1920)** vertical short-form MP4 clips ready for TikTok, YouTube Shorts, or Instagram Reels.

---

## ✨ Features

- **Web UI**: centered prompt bar with 300ms debounced auto-analysis, video + chapter summaries, a domain badge (with override), **Recommended Clips** scored 0–100, an expandable list of every chapter part, cut-time chips (10–60s or Full Chapter), a caption style panel with a live 9:16 preview, real-time SSE progress, in-browser playback and a saved library.
- **Burned-in captions**: creator subtitles first, YouTube auto-captions as fallback, then a local Whisper transcript for videos with no subtitles yet; rolling auto-captions are de-duplicated and rebased per clip, then burned in via `.ass` with your font, size (48–96px) and color. Needs an `ffmpeg` built with libass: the Docker image has one; on macOS install `ffmpeg-full` (see [Local Development](#-local-development)). Without libass, clips still render, just without captions.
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

Running outside Docker needs a few system tools besides Node. Install them once, then check them with the commands in step 2.

### 1. Install the system tools

| Tool | Why the app needs it |
|---|---|
| **Node.js 22.12+** | Runs the backend and Vite (Vite 8 needs 22.12 or newer) |
| **pnpm** (version pinned in `package.json`) | Workspace package manager; corepack picks the right version |
| **yt-dlp** (latest) | Reads video metadata, subtitles and live chat, and downloads only the clip's time range. YouTube breaks old versions often |
| **deno** | JavaScript runtime yt-dlp uses to solve YouTube's player challenges. Without it, downloads can come back audio-only and the clip fails |
| **ffmpeg-full** (ffmpeg + ffprobe **with libass**) | Encodes the 9:16 clips. libass draws the burned-in captions and the hook headline |
| Whisper model *(optional)* | `whisper-cli` (whisper.cpp, comes with `ffmpeg-full`) plus a model file. Transcribes videos that have no subtitles yet, so scores and captions work on fresh uploads |
| Caption fonts *(optional)* | Neue Montreal (default; install it yourself), DejaVu, Liberation and Montserrat, the fonts offered in the caption panel. Missing fonts fall back to a default |

**macOS (Homebrew):**

```bash
brew install node yt-dlp deno
brew install ffmpeg-full
brew install --cask font-dejavu font-liberation font-montserrat   # optional caption fonts
corepack enable                                                   # provides the pinned pnpm
# optional, 574 MB: Whisper model for videos without subtitles (whisper-cli comes with ffmpeg-full)
mkdir -p data/models && curl -L -o data/models/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
```

> **Why `ffmpeg-full` and not `ffmpeg`?** Homebrew's regular `ffmpeg` is built without libass, so clips would render without captions or a headline. `ffmpeg-full` is keg-only: it installs alongside `ffmpeg` without replacing it. The backend puts `/opt/homebrew/opt/ffmpeg-full/bin` first on its own PATH when that folder exists, so you don't need to change your shell. On an Intel Mac, or with ffmpeg installed somewhere else, set `FFMPEG_DIR` in `.env`, for example `FFMPEG_DIR=/usr/local/opt/ffmpeg-full/bin`.

**Linux (Debian/Ubuntu) or Windows via WSL2:**

```bash
sudo apt install ffmpeg fonts-dejavu-core fonts-liberation   # Debian's ffmpeg includes libass
curl -fsSL https://deno.land/install.sh | sh                 # deno
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp                        # latest yt-dlp (distro packages are often outdated)
corepack enable                                              # after installing Node 22.12+ (e.g. via nvm)
```

### 2. Check the setup

```bash
node -v                                             # v22.12 or newer
pnpm -v                                             # matches "packageManager" in package.json
yt-dlp --version                                    # update with: brew upgrade yt-dlp  (or: yt-dlp -U)
deno --version
ffmpeg -hide_banner -filters | grep -w ass          # Linux: must print an "ass" line
/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg -hide_banner -filters | grep -w ass   # macOS: must print an "ass" line
```

### 3. Install, configure and run

```bash
pnpm install                 # both packages (backend + frontend)
cp .env.example .env         # optional: every setting has a default (see Configuration below)

pnpm dev                     # API on :3000 (auto-reload) + UI on http://localhost:5173 (hot reload)
```

Other commands:

```bash
pnpm build && pnpm start     # production-style: one server on http://localhost:3000
pnpm daemon                  # background channel poller (needs YOUTUBE_API_KEY + TARGET_CHANNEL_IDS, after pnpm build)
pnpm test                    # unit + HTTP tests
pnpm typecheck
```

If Docker already uses port 3000, run the dev backend on another port:

```bash
PORT=3001 BACKEND_URL=http://localhost:3001 pnpm dev
```

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| A render fails with *"YouTube only sent audio for this clip"*, or yt-dlp warns `n challenge solving failed` | yt-dlp is outdated or deno is missing. Run `brew upgrade yt-dlp` (or `yt-dlp -U`) and install deno |
| Clips have no captions or headline, and the job log says libass is missing | The ffmpeg in use lacks libass. Install `ffmpeg-full` (macOS) or set `FFMPEG_DIR` to an ffmpeg that has it |
| `❌ Port 3000 is already in use` | Another process (often the Docker container) holds :3000. Stop it, or use the `PORT=3001 …` command above |
| Downloads fail with a bot check, 403 or 429 | Usually only on servers or VPNs. See the anti-block section of the [runbook](docs/local_setup_deployment_runbook.md) (`cookies.txt`, proxy) |

### Project layout
A pnpm workspace with two packages:
- **`backend/`**: Express 5 API organized like NestJS (feature modules with controller / service / DTO files, common exceptions and an exception filter, wired in `app.module.ts`).
- **`frontend/`**: Vite app (vanilla JS). In dev it proxies `/api` and `/clips` to the backend; in production the backend serves its `dist/`.

More detail (directory tree, Docker on a VPS, anti-block setup) is in the [setup & deployment runbook](docs/local_setup_deployment_runbook.md).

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
| `WHISPER_MODEL` | `data/models/ggml-large-v3-turbo-q5_0.bin` | whisper.cpp model that transcribes videos without subtitles (up to 90 min). Missing file = Whisper off |
| `GEMINI_TRANSCRIBE_MODEL` | `gemini-3.5-flash-lite,gemini-3.1-flash-lite` | Gemini models that transcribe clips for captions (same fallback) |
| `MIN_HYPE_INTENSITY` | `0.70` | Local maxima minimum intensity threshold (0.0 to 1.0) |
| `MIN_GAP_SECONDS` | `60` | Minimum separation between adjacent hype peaks |
| `PAD_BEFORE_SECONDS` | `15` | Seconds to include before the hype peak |
| `PAD_AFTER_SECONDS` | `25` | Seconds to include after the hype peak |
| `CROP_MODE` | `smart` | `smart`, `blur_bg`, `pad_black`, `center` or `original` (daemon; the Web UI picks per render) |
| `OUTPUT_DIR` | `./clips` | Directory for rendered vertical video clips |
| `STATE_FILE` | `./data/poller-state.json` | Daemon state file |
| `ANALYSIS_DIR` | `./data/analyses` | Saved video analyses (a pasted link is not fetched again) |
| `FFMPEG_DIR` | `/opt/homebrew/opt/ffmpeg-full/bin` | Folder with an ffmpeg/ffprobe that has libass; put first on the backend's PATH when it exists |
| `YTDLP_COOKIES_PATH` | `./data/cookies.txt` | Optional cookies for yt-dlp (anti-block, mainly on a VPS) |
| `YTDLP_PROXY_URL` | `""` | Optional proxy for yt-dlp |

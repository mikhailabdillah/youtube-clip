# Local Setup & Deployment Runbook

This guide covers running **Project Clipping** locally first, deploying via Docker Compose on a single VPS (1–5 users), and configuring anti-block protections.

---

## 1. Local-First Setup (macOS / Linux / Windows WSL2)

### 1.1 Prerequisites

Install the system tools. The per-OS commands and what each tool is for are in the [README](../README.md#-local-development). On macOS:

```bash
brew install node yt-dlp deno ffmpeg-full
brew install --cask font-dejavu font-liberation font-montserrat   # optional caption fonts
corepack enable
```

Then verify that Node.js, pnpm, `yt-dlp`, deno, and an `ffmpeg`/`ffprobe` with libass are available:

```bash
node -v      # v22+ LTS
pnpm -v      # matches "packageManager" in package.json
yt-dlp -U    # keep yt-dlp current; YouTube breaks old versions often
deno --version   # JS runtime yt-dlp uses to solve YouTube's n/sig challenges
ffmpeg -version && ffprobe -version
ffmpeg -hide_banner -filters | grep -w ass   # libass, needed to burn in captions (macOS: check /opt/homebrew/opt/ffmpeg-full/bin/ffmpeg)
```

> **Captions need libass.** Homebrew's `ffmpeg` 9 is built without it, so local renders skip captions (the job log says so) and still produce clean MP4s. The Docker image's Debian `ffmpeg` has libass plus the caption fonts (`fonts-liberation`, `fonts-dejavu-core`, `fonts-crosextra-carlito`). For captions on macOS, `brew install ffmpeg-full` (keg-only, installs next to `ffmpeg`): the backend puts `/opt/homebrew/opt/ffmpeg-full/bin` first on its own PATH when it exists (override with `FFMPEG_DIR`, e.g. `/usr/local/opt/ffmpeg-full/bin` on an Intel Mac), so `pnpm dev` needs no shell change. On Linux, Debian/Ubuntu's `ffmpeg` already has libass. The hook headline also needs libass. Neue Montreal (the default caption font, from Pangram Pangram) and Montserrat are not packaged in Debian bookworm; without their font files, fontconfig falls back. On macOS, install Neue Montreal's OTF/TTF (double-click → Install, lands in `~/Library/Fonts`) so `ffmpeg-full` finds it.

> **Whisper for videos without subtitles (optional):** fresh uploads often have no subtitle track yet, which leaves scoring with nothing to read (every part `50/100`, "No transcript available"). With `whisper-cli` on PATH (whisper.cpp; Homebrew's `ffmpeg-full` depends on it) and a model at `WHISPER_MODEL` (default `data/models/ggml-large-v3-turbo-q5_0.bin`, 574 MB from `https://huggingface.co/ggerganov/whisper.cpp`), the analysis downloads the audio and transcribes it. Speed on an M2: ~7x realtime (59 min in 8 min), and the analyze request waits for it. Videos over 90 minutes are skipped. The Docker image has no whisper.cpp, so Whisper is off there.

> **Why deno matters:** if yt-dlp prints `n challenge solving failed: Some formats may be missing`, video formats can disappear and only audio is left. The app now refuses those audio-only slices (the clip fails with a clear error) instead of writing an unplayable MP4. Fix it by updating yt-dlp (`yt-dlp -U`, or `brew upgrade yt-dlp`) and installing deno (`brew install deno`).

### 1.2 Directory Structure

```text
youtube-clipper/
├── AGENTS.md / CLAUDE.md  # Instructions for coding agents
├── .env                   # Local config (copy from .env.example)
├── package.json           # Workspace scripts: dev, build, start, daemon, test, typecheck
├── pnpm-workspace.yaml    # packages: backend, frontend
├── Dockerfile / docker-compose.yml
├── docs/                  # PRD, technical spec, runbook, acceptance criteria, test cases
├── logs/                  # One markdown change log per feature/fix (YYYY-MM-DD-slug.md)
├── data/                  # poller-state.json & optional cookies.txt (gitignored)
├── clips/                 # Rendered MP4s + meta.json per video (gitignored)
├── frontend/              # Vite app: index.html, src/main.js, src/style.css, vite.config.js
└── backend/               # Express API, NestJS-style modules
    ├── test/              # node:test unit + HTTP tests (pnpm test)
    └── src/
        ├── main.ts        # Web server bootstrap
        ├── poller.main.ts # Channel poller bootstrap (pnpm daemon)
        ├── app.module.ts  # Composition root: wires modules, mounts /api, serves clips + frontend/dist
        ├── common/        # config, exceptions, exception filter, utils
        └── modules/       # youtube, detection, captions, analysis, library, jobs, render, poller
                           # each: *.module.ts, *.controller.ts, *.service.ts, dto/, *.util.ts
```

### 1.3 Installation & Configuration

1. Install Node dependencies:

   ```bash
   pnpm install
   ```

2. Copy `.env.example` to `.env` (note: `YOUTUBE_API_KEY` is **only** required for the background channel poller `pnpm run daemon`; the Web UI works without it):

   ```env
   # Optional: Only needed for background channel monitoring (`pnpm run daemon`)
   YOUTUBE_API_KEY=your_google_cloud_youtube_data_api_v3_key
   TARGET_CHANNEL_IDS=UC_CHANNEL_ID_1,UC_CHANNEL_ID_2
   POLL_INTERVAL_MINUTES=5

   # Clipping & Peak Defaults
   TOP_N_CLIPS=3
   MIN_HYPE_INTENSITY=0.70
   MIN_GAP_SECONDS=60
   PAD_BEFORE_SECONDS=15
   PAD_AFTER_SECONDS=25
   CROP_MODE=smart     # smart | blur_bg | pad_black | center | original (daemon default)

   # Optional Gemini: refines summaries/scores (Pass 2), writes chapters for videos without any,
   # and transcribes clips for captions when a video has no subtitles. Empty = deterministic Pass 1 only.
   GEMINI_API_KEY=
   GEMINI_MODEL=gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash   # primary first; next one on 503/429/404
   GEMINI_TRANSCRIBE_MODEL=gemini-3.5-flash-lite,gemini-3.1-flash-lite         # keep Lite models: larger Flash models drifted seconds off the audio

   # Optional Anti-Block Settings (usually unnecessary on a local residential IP)
   YTDLP_COOKIES_PATH=./data/cookies.txt
   YTDLP_PROXY_URL=

   # Optional: folder of an ffmpeg/ffprobe with libass (default: Homebrew's ffmpeg-full on Apple Silicon)
   # FFMPEG_DIR=/usr/local/opt/ffmpeg-full/bin
   ```

### 1.4 Running Locally

* **Development** (backend with auto-reload on `:3000`, Vite UI with hot reload on `http://localhost:5173`, which proxies `/api` and `/clips` to the backend):

  ```bash
  pnpm dev
  ```

  If port 3000 is taken (e.g. by the Docker container), run the backend elsewhere: `PORT=3001 BACKEND_URL=http://localhost:3001 pnpm dev`. The backend refuses to start on a busy port (`❌ Port 3000 is already in use ...`, exit code 1). Watch for that line: Vite keeps running, and its proxy would otherwise talk to whatever already holds :3000, such as an older Docker image with the old API.

* **Stopping:** Ctrl+C (or `docker stop`, SIGTERM) shuts down gracefully. The server stops accepting connections, kills running `yt-dlp`/`ffmpeg` children (their clip's partial files are removed), gives in-flight requests 5s, then closes open progress streams. Exit takes at most 10s. Press Ctrl+C twice to force it.

* **Production-style local run** (one process on `http://localhost:3000` serving the API and the built UI):

  ```bash
  pnpm build && pnpm start
  ```

* **Automated Channel Poller** (requires `YOUTUBE_API_KEY` and `TARGET_CHANNEL_IDS`, after `pnpm build`):

  ```bash
  pnpm daemon
  ```

* **Unit tests:**

  ```bash
  pnpm test
  ```

---

## 2. Docker & VPS Deployment (1–5 Users)

Use a Debian-slim Node.js 22 image (`node:22-bookworm-slim`) rather than Alpine Linux to guarantee `glibc` compatibility with `yt-dlp` and `ffmpeg`.

### 2.1 Recommended VPS Specifications

* **Light (1–2 Users):** 2–3 vCPU, 4 GB RAM, 80 GB NVMe SSD, Ubuntu 24.04 LTS.
* **Recommended (3–5 Users):** **4 vCPU, 8 GB RAM, 120–160 GB NVMe SSD**, Ubuntu 24.04 LTS (e.g., Hetzner CPX31 or DigitalOcean 4 vCPU Droplet).

### 2.2 `Dockerfile` & `docker-compose.yml`

See the files in the repo root (they are the source of truth). Key points:
* Base image `node:22-bookworm-slim` with `ffmpeg`, `python3` and the latest `yt-dlp` binary.
* `deno` is copied from `denoland/deno:bin` so yt-dlp can solve YouTube's JS challenges (without it, downloads can come back audio-only).
* pnpm via corepack, workspace `pnpm install --frozen-lockfile`, `pnpm build` (backend `tsc` + frontend `vite build`), then `node backend/dist/main.js` on port 3000, which serves both the API and `frontend/dist`.
* Compose mounts `./clips` and `./data`, reads `.env` if present, and restarts `unless-stopped`.

### 2.4 Exporting `cookies.txt` Safely for VPS Use

1. Open an **Incognito / Private** browser window.
2. Log into a **secondary/burner YouTube account** (never your primary creator account).
3. Navigate to `https://www.youtube.com/robots.txt` in that tab.
4. Export cookies using **Get cookies.txt LOCALLY** and save to `./data/cookies.txt` on your VPS.
5. **Close the Incognito window immediately** so YouTube does not rotate/invalidate the exported session cookies.

### 2.5 Maintenance Commands

```bash
# Build and start in background
mkdir -p data clips && docker compose up -d --build

# Tail live container logs
docker compose logs -f

# Update yt-dlp + deno when YouTube changes player signatures
docker compose build --no-cache && docker compose up -d
```

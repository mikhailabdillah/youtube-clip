# Local Setup & Deployment Runbook

This guide covers running **Project Clipping** locally first, deploying via Docker Compose on a single VPS (1–5 users), and configuring anti-block protections.

---

## 1. Local-First Setup (macOS / Linux / Windows WSL2)

### 1.1 Prerequisites

Verify that Node.js, pnpm, `yt-dlp`, a JS runtime for yt-dlp, and `ffmpeg`/`ffprobe` are installed and available in your `PATH`:

```bash
node -v      # v22+ LTS
pnpm -v      # matches "packageManager" in package.json
yt-dlp -U    # keep yt-dlp current; YouTube breaks old versions often
deno --version   # JS runtime yt-dlp uses to solve YouTube's n/sig challenges
ffmpeg -version && ffprobe -version
```

> **Why deno matters:** if yt-dlp prints `n challenge solving failed: Some formats may be missing`, video formats can disappear and only audio is left. The app now refuses those audio-only slices (the clip fails with a clear error) instead of writing an unplayable MP4. Fix it by updating yt-dlp (`yt-dlp -U`, or `brew upgrade yt-dlp`) and installing deno (`brew install deno`).

### 1.2 Directory Structure

```text
youtube-clipper/
├── AGENTS.md / CLAUDE.md  # Instructions for coding agents
├── .env                   # Local config (copy from .env.example)
├── package.json           # Scripts: build, start, daemon, test
├── Dockerfile / docker-compose.yml
├── docs/                  # PRD, technical spec, runbook, acceptance criteria, test cases
├── logs/                  # One markdown change log per feature/fix (YYYY-MM-DD-slug.md)
├── data/                  # poller-state.json & optional cookies.txt (gitignored)
├── clips/                 # Rendered MP4s + meta.json per video (gitignored)
├── public/                # Web UI (index.html, app.js, style.css)
├── test/                  # node:test unit tests (pnpm test)
└── src/
    ├── config.ts          # Env config, crop modes, anti-block yt-dlp args
    ├── stateManager.ts    # Poller JSON state persistence
    ├── youtubeApi.ts      # YouTube Data API v3 channel discovery (2 units/poll)
    ├── peakDetector.ts    # Chapter splitter + Heatmap + Live Chat fallback + 15m cache
    ├── videoProcessor.ts  # Slice downloader, ffmpeg renderer, filenames, render limiter
    ├── pipeline.ts        # Input validation, inspect, render batch, library meta.json
    ├── server.ts          # Express Web UI + REST/SSE API
    └── index.ts           # Background channel poller (daemon)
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
   CROP_MODE=blur_bg   # blur_bg | pad_black | center | original (daemon default)

   # Optional Anti-Block Settings (usually unnecessary on a local residential IP)
   YTDLP_COOKIES_PATH=./data/cookies.txt
   YTDLP_PROXY_URL=
   ```

### 1.4 Running Locally

* **Local Web UI** (`http://localhost:3000`, 300ms debounced paste inspection). Run `pnpm run build` first:

  ```bash
  pnpm start
  ```

  For development without a build step: `node --import tsx src/server.ts`.

* **Automated Channel Poller** (requires `YOUTUBE_API_KEY` and `TARGET_CHANNEL_IDS`, after `pnpm run build`):

  ```bash
  pnpm run daemon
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
* pnpm via corepack, `pnpm install --frozen-lockfile`, `pnpm run build`, then `node dist/server.js` on port 3000.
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

# 2026-12-01: README local setup (ffmpeg-full, yt-dlp, deno)

**Type:** Documentation
**Docs touched:** `README.md`, `docs/local_setup_deployment_runbook.md` §1.1 and §1.3, `.env.example`

## Why
The README listed "ffmpeg and ffprobe" and "yt-dlp and deno" as requirements without saying how to install them. It also still claimed that local renders skip captions. Since the `ffmpeg-full` lookup in `config.ts`, captions and the hook headline do work locally, but only when `ffmpeg-full` is installed, and the README never mentioned it.

## What changed
- **`README.md`, Local Development**, rewritten as numbered steps:
  1. A table of the system tools and why each is needed.
  2. Install commands for macOS (Homebrew: `node yt-dlp deno ffmpeg-full`, optional font casks, `corepack enable`) and for Debian/Ubuntu/WSL2 (apt `ffmpeg` with libass, deno install script, latest yt-dlp binary).
  3. A verification block.
  4. Install, configure, run.

  It also gained a troubleshooting table: audio-only / `n challenge`, missing libass, busy port 3000, and bot check / 403 / 429.
- **`README.md`, other fixes:**
  - The captions feature line now points to `ffmpeg-full` instead of saying local renders skip captions.
  - pnpm is described as the pinned version via corepack, instead of "v10+ / v12+".
  - The configuration table lists `FFMPEG_DIR`, `YTDLP_COOKIES_PATH` and `YTDLP_PROXY_URL`.
- **Runbook §1.1:** macOS install commands and a link to the README, plus notes for Intel Macs (`FFMPEG_DIR`) and Linux.
- **Runbook §1.3 and `.env.example`:** a *commented* `FFMPEG_DIR` example. An empty `FFMPEG_DIR=` would replace the default with `""` (`config.ts` uses `??`) and turn the ffmpeg-full lookup off.

## Verification
- `brew info` confirms the names `ffmpeg-full` and the `font-dejavu`, `font-liberation` and `font-montserrat` casks.
- `/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg -filters` lists `ass`.
- The quoted error messages match the code (`video-processor.service.ts`, `render.service.ts`, `main.ts`).
- No code changed.

## Known leftovers
- The Linux commands were not run on a Linux machine; they follow the Dockerfile (Debian `ffmpeg`, the yt-dlp release binary).
- Intel Macs need `FFMPEG_DIR` set by hand, because `config.ts` only checks the Apple Silicon Homebrew path.

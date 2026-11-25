# AGENTS.md

Instructions for coding agents (Claude Code, Codex, Cursor, etc.) working in this repo.

## What this is
**YouTube Hype Clipper**: a local-first Node.js/TypeScript tool that turns YouTube videos into short clips (9:16 by default). It inspects metadata with `yt-dlp`, picks segments (chapters → heatmap → live chat → empty), downloads only the needed time ranges, and renders with `ffmpeg`.

## Read first
The specs in `docs/` are the source of truth. Read the relevant one before changing behavior:
- `docs/product_requirements_document_prd.md`: what and why (FR-x)
- `docs/technical_architecture_data_specification.md`: data types, algorithms, ffmpeg profiles, API, validation rules
- `docs/acceptance_criteria.md`: release criteria (AC-x)
- `docs/test_cases_specification.md`: test cases (TC-x)
- `docs/local_setup_deployment_runbook.md`: setup, Docker, anti-block
- `logs/`: history of past changes and why they were made

If your change makes a doc wrong, update the doc in the same change.

## Commands
```bash
pnpm install
pnpm test                          # node:test + tsx, test/*.test.ts
./node_modules/.bin/tsc --noEmit   # typecheck (npx fails: devEngines requires pnpm)
pnpm run build                     # tsc -> dist/
pnpm start                         # Web UI on :3000 (needs build)
node --import tsx src/server.ts    # Web UI without a build step
pnpm run daemon                    # channel poller (needs YOUTUBE_API_KEY, TARGET_CHANNEL_IDS)
```
System deps: `yt-dlp` (keep updated), `deno` (yt-dlp JS challenge solver), `ffmpeg` and `ffprobe`.

## Layout
- `src/config.ts`: env config, `CropMode`, `getYtDlpAntiBlockArgs(includeProxy)`
- `src/peakDetector.ts`: `detectHypeClips` (tiered detection + 15m cache), `buildClipsFromChapters`, `findTopHypePeaks`
- `src/videoProcessor.ts`: `downloadAndCropClip` (render limiter, max 2), `buildOutputFilename`, ffmpeg profiles
- `src/pipeline.ts`: `resolveInput` (input validation), `inspectVideo`, `renderSelectedClips` (appends `meta.json`)
- `src/server.ts`: Express API + SSE, serves `public/` and `clips/`
- `src/index.ts`: poller daemon; `src/youtubeApi.ts` and `src/stateManager.ts` support it
- `public/`: vanilla JS Web UI (no build step)

## Rules that matter
- **Every clip must have video.** Never add a `yt-dlp -f` fallback that can resolve to audio-only (a bare `best`). Keep the `ffprobe` video-stream check and `-pix_fmt yuv420p`. See `logs/2026-11-25-video-playback-fix-and-docs-alignment.md`.
- **Trust boundaries:** user input goes through `resolveInput()` before reaching yt-dlp. Pass `--` before URLs in yt-dlp args. Validate `videoId` with `isValidVideoId()` before using it in a path. Escape YouTube-supplied text before `innerHTML`.
- **Clip logic lives on the server only.** The frontend displays the candidates `/api/inspect` returns; do not re-implement splitting in `public/app.js`.
- Filenames follow `clip_{N}_{chapter}_part-{N}_{YYYYMMDDHHmmss}.mp4`.
- The user-facing empty message is exactly `The videos doesnt have metadata yet` (spec'd text, keep the typo).
- ESM with `.js` import suffixes in TS. Use `execFile` with arg arrays, never a shell string.
- `data/`, `clips/` and `.env` are gitignored user data. Don't delete or rewrite them unless asked.

## Change logs (required)
Every feature added or adjusted, and every non-trivial fix, gets a markdown file in `logs/`:
- Name: `logs/YYYY-MM-DD-short-slug.md`
- Contents: type, what changed and why (root cause for bugs), files touched, docs updated, how it was verified, known leftovers.

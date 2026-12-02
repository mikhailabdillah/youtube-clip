# AGENTS.md

Instructions for coding agents (Claude Code, Codex, Cursor, etc.) working in this repo.

## What this is
**YouTube Hype Clipper**: a local-first Node.js/TypeScript tool that turns YouTube videos into short clips (9:16 by default). It inspects metadata with `yt-dlp`, picks segments (chapters → heatmap → live chat → empty), summarizes and scores them 0–100 (optionally refined by Gemini), downloads only the needed time ranges, and renders with `ffmpeg`, burning in styled captions.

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
Run from the repo root (pnpm workspace: `backend/`, `frontend/`):
```bash
pnpm install
pnpm dev          # backend :3000 (tsx watch) + Vite :5173 (proxies /api, /clips)
pnpm test         # backend node:test + tsx: unit + HTTP tests
pnpm typecheck    # backend tsc --noEmit
pnpm build        # backend tsc -> backend/dist, frontend vite build -> frontend/dist
pnpm start        # backend serves API + frontend/dist on :3000 (needs build)
pnpm daemon       # channel poller (needs build, YOUTUBE_API_KEY, TARGET_CHANNEL_IDS)
```
If Docker already holds :3000: `PORT=3001 BACKEND_URL=http://localhost:3001 pnpm dev`.
Add dependencies with `pnpm --filter backend add <pkg>@latest` (or `--filter frontend`); keep them on the latest version.
System deps: `yt-dlp` (keep updated), `deno` (yt-dlp JS challenge solver), `ffmpeg` and `ffprobe`. Captions and the hook headline need `ffmpeg` with libass: Homebrew's `ffmpeg` lacks it; `brew install ffmpeg-full` and the backend uses it automatically (`config.ts` prepends its bin to PATH; `FFMPEG_DIR` overrides). The Docker image has it.

## Layout
- `frontend/`: Vite, vanilla JS (`index.html`, `src/main.js`, `src/style.css`). Talks to the backend only through `/api` and `/clips`.
- `backend/src/main.ts` / `poller.main.ts`: bootstraps (web server / poller daemon).
- `backend/src/app.module.ts`: composition root. Creates modules, mounts controllers under `/api`, serves `/clips` and `frontend/dist`, registers the exception filter.
- `backend/src/common/`: `config/` (env; paths resolve from the repo root), `exceptions/`, `filters/`, `utils/`.
- `backend/src/modules/`:
  - `youtube`: `resolveInput`/`isValidVideoId` (input validation), yt-dlp channel lookup, Data API
  - `detection`: `DetectionService.detectHypeClips` (tiers + 15m cache); `clip-builder.util.ts` (pure)
  - `library`: `meta.json` index, `GET/DELETE /api/clips`
  - `jobs`: in-memory jobs + SSE (`/api/jobs/:id[/stream]`)
  - `render`: `VideoProcessorService` (yt-dlp slice + captions + ffmpeg, max 2 concurrent), `FaceDetectorService` + `smart-crop.util.ts` (Smart 9:16: YuNet ONNX face detection → facecam/speaker layout timeline; model in `backend/models/`), `RenderService`, `/api/v1/clips/render`, `/api/process`
  - `captions`: `CaptionsService` (`.vtt` download, 15m cache; Whisper transcript of videos without subtitles, saved to `data/transcripts/`), `caption-builder.util.ts` (VTT clean-up, rebasing, `.ass`, hex → ASS colors)
  - `analysis`: `/api/v1/videos/analyze` (results saved to `data/analyses/<videoId>.json`, reused until `refresh`); `analysis.util.ts` (summaries, taxonomy, 0–100 scoring), `grounding.util.ts` (Knowledge Graph, `verifyGroundedClaims`, Gemini clamping), `ai-chapters.util.ts` (Gemini chapters for videos without any), `GeminiService` (optional: refinement, chapters, clip transcription)
  - `poller`: `PollerService` + `PollerStateRepository`

## NestJS-style conventions (backend)
- One folder per feature in `modules/`: `<name>.module.ts`, `<name>.controller.ts`, `<name>.service.ts`, `dto/<name>.dto.ts`, plus `*.util.ts` (pure, unit-tested) and `*.types.ts`.
- **Module** = small class that instantiates its services/controller and receives the modules it depends on through its constructor. Register new modules in `AppModule`. No decorators, no reflect-metadata, no DI container.
- **Controller** = class with a `router` (Express `Router`); routes are relative to `/api`. Controllers only parse input (via DTO functions) and call services.
- **DTO** = `parseXxxDto(body)` that validates/coerces input and throws `BadRequestException`.
- **Service** = class with the business logic; dependencies come in as `private readonly` constructor params. One instance per process (state like caches and the render limiter lives on the instance).
- Errors: throw `HttpException` subclasses from `common/exceptions`; `httpExceptionFilter` turns them into `{ error }` JSON. Express 5 forwards async errors automatically.

## Rules that matter
- **Every clip must have video.** Never add a `yt-dlp -f` fallback that can resolve to audio-only (a bare `best`). Keep the `ffprobe` video-stream check and `-pix_fmt yuv420p`. See `logs/2026-11-25-video-playback-fix-and-docs-alignment.md`.
- **Trust boundaries:** user input goes through `resolveInput()` before reaching yt-dlp. Pass `--` before URLs in yt-dlp args. Validate `videoId` with `isValidVideoId()` before using it in a path. Escape YouTube-supplied text before `innerHTML`.
- **Clip logic lives on the server only.** The frontend displays the candidates, scores and recommendations `/api/v1/videos/analyze` returns; do not re-implement splitting or scoring in `frontend/src/main.js`.
- **API contract:** `/api/v1/videos/analyze` returns `200` with `source: "none"` and `message` on analysis failures (the UI shows `message`); keep that when touching the analysis module.
- **Captions never fail a render.** No subtitle track or no libass means a clean uncaptioned clip plus a job-log line. `captionStyle.fontFamily` and `language` are allowlisted in the DTO (they reach the `.ass` file and yt-dlp's regex `--sub-langs`).
- **Gemini output is untrusted.** Refinement goes through `applyRefinement()` (clamp to the parent chapter, clamp scores, drop ungrounded text), generated chapters through `sanitizeAiChapters()`, transcribed captions through `sanitizeTranscribedCues()`. Gemini stays optional; Pass 1 and the heatmap/chat tiers must work alone, and a Gemini failure never fails an analysis or render.
- Filenames follow `clip_{N}_{chapter}_part-{N}_{YYYYMMDDHHmmss}.mp4`.
- The interactive CLI (`npm run clip` in the v2.2 brief) was removed on purpose on 2026-11-25; don't re-add it unless asked.
- The user-facing empty message is exactly `The videos doesnt have metadata yet` (spec'd text, keep the typo).
- ESM with `.js` import suffixes in TS. Use `execFile` with arg arrays, never a shell string.
- `data/`, `clips/` and `.env` (repo root) are gitignored user data. Don't delete or rewrite them unless asked.

## Change logs (required)
Every feature added or adjusted, and every non-trivial fix, gets a markdown file in `logs/`:
- Name: `logs/YYYY-MM-DD-short-slug.md`
- Contents: type, what changed and why (root cause for bugs), files touched, docs updated, how it was verified, known leftovers.

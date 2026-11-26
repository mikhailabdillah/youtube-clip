# 2026-11-26: Split into backend (Express, NestJS-style) and frontend (Vite)

**Type:** Restructure (no API or behavior change for users)
**Branch:** `refactor/split-backend-frontend`
**Docs touched:** technical spec (new §1.2 Code Organization, paths), runbook (layout, commands, Docker), PRD (mode paths/commands), acceptance criteria, test cases, `README.md`, `AGENTS.md`, `CLAUDE.md`

## Why
Separate the UI from the API so each can be developed and deployed on its own (Vite hot reload, proper ES modules), and give the backend a predictable NestJS-like structure. A Go rewrite was considered and deferred: render time is spent in yt-dlp (download, capped by YouTube) and ffmpeg (encode), not in Node.

## What changed
- **pnpm workspace** (`pnpm-workspace.yaml`: `backend`, `frontend`). Root scripts: `dev`, `build`, `start`, `daemon`, `test`, `typecheck`.
- **Dependencies installed at `@latest`:** express 5.3.0, dotenv 18.0.10, typescript 7.0.2, tsx 4.23.15, @types/express 5.0.6, @types/node 26.6.7, vite 8.3.8. `pnpm -r outdated` reports nothing.
- **backend/** (Express 5, NestJS-style, wired by hand, without decorators or a DI container):
  - `app.module.ts` is the composition root: it builds modules, mounts controllers under `/api`, serves `/clips` and `frontend/dist`, returns JSON 404s for unknown `/api` routes, and registers `httpExceptionFilter`.
  - `common/`: config, `HttpException`/`BadRequestException`/`NotFoundException`, the exception filter, `execFileAsync`, `formatSeconds`.
  - `modules/`: `youtube`, `detection`, `library`, `jobs`, `render`, `inspect`, `poller`. Each module has `*.module.ts`, `*.controller.ts`, `*.service.ts`, `dto/`, plus pure `*.util.ts` files where useful.
  - Files were moved with `git mv` where possible. Function bodies are unchanged; module-level state (metadata cache, render limiter) now lives on service instances.
  - `/api/render` and `/api/process` share `JobsService.start()` instead of two copies of the job bookkeeping. The legacy `/process` orchestration moved into `RenderService.processInput()`.
  - Paths (`clips/`, `data/`, `.env`, `frontend/dist`) resolve from the **repo root**, so running from `backend/` still uses the root folders.
- **frontend/**: Vite with the existing vanilla JS (`public/app.js` → `frontend/src/main.js`, loaded as an ES module). `vite.config.js` proxies `/api` and `/clips` to `BACKEND_URL` (default `http://localhost:3000`).
- **Docker:** installs the workspace, builds both packages, and runs `node backend/dist/main.js`, which serves the API and the built UI on :3000. `.dockerignore` now excludes nested `node_modules`/`dist`.

## Bug fixed along the way
- **SSE missed fast endings:** if a job finished before the browser opened `/api/jobs/:id/stream`, the browser only received the initial snapshot and never the `completed`/`error` event, so the UI waited forever. `JobsService.subscribe()` now replays the final event.

## Verification
- `pnpm test`: 19/19 (14 unit tests + 5 new HTTP tests that boot `AppModule` on a random port: inspect contract, 400s from DTOs, raw-path `DELETE /api/clips/..` → 400, JSON 404s).
- `pnpm typecheck` clean; `pnpm build` builds both packages.
- `pnpm dev` (backend on :3001, temp `OUTPUT_DIR`): pasted a URL in the Vite UI on :5173, switched to 10s, rendered one clip with live SSE progress through the proxy, and it played at 1080x1920. A `/clips` Range request through the proxy returned `206 video/mp4`.
- Docker rebuild: `/` serves the Vite build, `/api/clips` lists the existing library, unknown routes fall back to the SPA, unknown `/api` routes return JSON 404. A render through `AppModule` inside the container took 43s and produced H.264 `yuv420p` 1080x1920 + AAC, recorded in the library.

## Known leftovers
- The frontend is still plain JS (moved as-is). Converting it to TypeScript and sharing types with the backend is a possible follow-up.
- The Docker image is single-stage, so dev dependencies (vite, typescript) ship in the image. A multi-stage build would shrink it.

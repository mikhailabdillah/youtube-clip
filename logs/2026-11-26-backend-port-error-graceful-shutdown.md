# 2026-11-26: Fail loudly on a busy port, graceful shutdown

**Type:** Bug fix

## Symptoms
- `pnpm dev`: http://localhost:5173 showed the v2.2 UI, but http://localhost:3000 showed v1.1.
- `pnpm start`: the server didn't behave like a running process, and stopping it did no cleanup.

## Root cause
- Port 3000 was held by the user's Docker container, built from an older image (v1.1 UI and API).
- Express 5's `app.listen(port, host, cb)` passes listen errors (`EADDRINUSE`) **to the callback** instead of throwing. `main.ts` ignored the argument, printed "🚀 API running", and the process then exited with code 0 because nothing was listening. Under `pnpm dev`, `tsx watch` kept waiting and Vite kept proxying `/api` to :3000, so the new UI was talking to the old container's API.
- No SIGINT/SIGTERM handling. As PID 1 in Docker, node ignores SIGTERM, so `docker stop` waited for its 10s kill. A plain SIGTERM locally left `yt-dlp`/`ffmpeg` children running as orphans. Open SSE job streams would also block a plain `server.close()` forever.

## Fix
- `backend/src/main.ts`: handle the listen-callback error. On `EADDRINUSE` print what holds the port and how to fix it (`docker compose down`, or `PORT=3001 BACKEND_URL=http://localhost:3001 pnpm dev`), then exit 1.
- `backend/src/main.ts`: SIGINT/SIGTERM handler. Stop accepting connections, kill children, close idle connections, close everything after 5s (SSE), hard exit after 10s; a second Ctrl+C forces exit.
- `backend/src/common/utils/exec.util.ts`: `execFileAsync` is now a typed wrapper that passes a shared shutdown `AbortSignal` to every `yt-dlp`/`ffmpeg`/`ffprobe` child; `abortChildProcesses()` kills them all. A killed render goes through the existing failure path, which deletes its partial MP4, `_raw.mp4` and `.ass`.

## Files
`backend/src/main.ts`, `backend/src/common/utils/exec.util.ts`, `docs/local_setup_deployment_runbook.md`

## Verification
- `PORT=3000 tsx src/main.ts` with Docker holding 3000: before, "🚀 running" and exit 0; now, the `❌ Port 3000 is already in use` message and exit 1.
- Script on :3005 with a temp `OUTPUT_DIR`: start a real render (yt-dlp running), open the SSE stream, then (a) SIGINT to the whole `pnpm start` process group (= Ctrl+C) and (b) SIGTERM to node only (= `docker stop`). Both: node exits in ~5s, 0 yt-dlp/ffmpeg left, SSE closed, no files left in the output dir, port freed.
- `pnpm test` 37/37, `pnpm typecheck`, `pnpm build` clean.

## Known leftovers
- The user's Docker container still runs the old v1.1 image until it is rebuilt (`docker compose up -d --build`).
- The poller daemon (`pnpm daemon`) has no shutdown handler; Ctrl+C still kills it and its children, since they share the terminal's process group.

# Render progress survives a dropped connection

**Type:** bug fix (UI, jobs)

## What changed and why
The user reported that rendering more than 2–3 clips "always fails". Investigation (no code change needed in the render pipeline itself):
- **Not Gemini:** a failed Gemini transcription only drops captions for that clip; it can never fail a clip.
- **Not memory in one batch:** a 6-clip batch of `FAKEUetF9qs` (smart crop, captions, hooks; the clips from the user's failed Nov 27 run) rendered fine in 15.5 min. Peak: ffmpeg ~600 MB, backend ~360 MB, system free memory ≥ 23% on the 8 GB Mac (already ~7.7 GB swap in use before the test).
- **Root cause 1 (fixed here):** the browser treated any `EventSource` `error` as a failed render: it showed "Render failed" and closed the stream, while the server kept rendering. Native `error` fires on every dropped connection, and the stream can be silent for long stretches (141s before clip 1 while subtitles and the channel name load, 50–98s per clip during download/encode).
- **Root cause 2 (not fixable in code):** in the Nov 27 failure, clip 2's temp files (`_raw.mp4`, `.ass`) and a half-written MP4 (no moov atom) were left behind. `renderClip` removes them in `finally` even when a clip fails, so the Node process itself stopped mid-encode. `pnpm dev` runs `tsx watch`, which restarts on every backend file save, and jobs live in memory. What stopped it at 16:06 could not be proven (no git change at that minute).

Fix:
- **Frontend (`connectJobStream`):** an `error` with data is the job's own failure (as before). A dropped connection now shows "Connection lost, reconnecting... (the render keeps going on the server)" and lets the browser reconnect; the server's `initial` event replaces the log, so nothing is duplicated. If the reconnect is refused, `GET /api/jobs/:id` decides: `404` → "The server restarted and this render stopped. Clips finished before that are in the Saved Library." + Retry; job still there → listen again after 3s; server unreachable → the old "Lost connection" message.
- **Backend:** the job stream sends a `: keep-alive` SSE comment every 15s (`SSE_KEEPALIVE_MS`), cleared when the client leaves. The render job logs "Loading subtitles and the channel name (can take a minute)..." before those two slow lookups.

## Files touched
- `frontend/src/main.js`
- `backend/src/modules/jobs/jobs.service.ts`, `backend/src/modules/render/render.service.ts`
- `backend/test/app.http.test.ts` (TC-37 keep-alive test)

## Docs updated
Technical spec (job stream row), PRD FR-4.1a, TC-37.

## Verification
- `pnpm test` (69 pass), `pnpm typecheck`, `pnpm build`.
- Live (scratch folders, built UI served by the backend behind a TCP relay): relay killed mid-render → "reconnecting", no failure; relay back after 20s → reconnected, log replaced without duplicates, clip finished and plays. Backend killed and restarted mid-render → the "server restarted" message with Retry. No yt-dlp/ffmpeg processes left over.

## Known leftovers
- Jobs are still in memory: a server restart stops the render (now reported clearly). For long batches use `pnpm build && pnpm start` (no file watcher) instead of `pnpm dev`.
- Several render jobs at the same time (3+) and the Docker setup were not load-tested.
- Killing the Vite dev server reloads the page (Vite's own client), which loses the progress card; the render itself continues on the backend.

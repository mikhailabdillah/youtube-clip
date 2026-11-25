# 2026-11-25: Video playback fix, docs alignment, hardening

**Type:** Bug fix + spec alignment + security
**Docs touched:** all files in `docs/`, `README.md`, `.env.example`

## 1. Bug: "sometimes the video can't play"

### Symptom
Some clips in the Web UI player showed a blank or broken video. Example: `clips/7tsAnroKzrM/clip_2_…mp4` and `clip_3_…mp4` (~650 KB for 40s).

### Root cause
`ffprobe` showed those files contain **only an AAC audio stream and no video**.

1. yt-dlp could not solve YouTube's n-challenge (`n challenge solving failed: Some formats may be missing`), so the available format list changed from run to run.
2. The format selector `bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best` ended in a bare `best`. When no complete format is left, yt-dlp lets `best` resolve to an **audio-only** format.
3. ffmpeg happily encoded that into an `.mp4` with no picture, and the browser could not play it.

Two smaller ways the same symptom could appear:
- 10-bit / 4:4:4 sources (VP9.2, AV1 HDR) were encoded to High 10 / High 4:4:4 H.264 because no `-pix_fmt` was set. Chrome and Safari refuse those profiles.
- Re-rendering a clip reused the same filename, served with `Cache-Control: max-age=1d`. Browsers could replay a cached copy of the old file.

### Fix (`src/videoProcessor.ts`)
- Format selector is now `bv*[height<=1080]+ba/b[height<=1080]/b[vcodec!=none]`: every branch requires video, and any codec is accepted because we re-encode anyway.
- After the download, `ffprobe` checks for a video stream; audio-only slices fail with a clear error.
- ffmpeg: explicit `-map`, `-pix_fmt yuv420p`, `-loglevel error`, larger `maxBuffer`.
- A half-written final MP4 is deleted if ffmpeg fails.
- Filenames now follow the spec `clip_{N}_{chapter}_part-{N}_{YYYYMMDDHHmmss}.mp4`, so every render gets a new URL and cache collisions are gone.
- `Dockerfile` now ships `deno` so yt-dlp can solve the challenges inside the container.
- Web UI CSS: `[hidden] { display: none !important }`. The "no metadata" box used to stay visible next to the clip list because `display:flex` overrode `hidden`.

## 2. Flow and functions aligned with `docs/`
- **Chapter splitting** (`buildClipsFromChapters`): labels are `Title (Part n/M)` (plain title when there is one part), remainders under 3s merge into the previous part, chapters under 3s are skipped, and candidates carry `chapterTitle`, `chapterIndex`, `partNumber` and `totalParts`.
- **15-minute metadata cache** in `detectHypeClips`. Only results that produced clips are cached, so the poller's 10-minute retries still see fresh metadata.
- **Frontend**: deleted its duplicated copy of the splitting/padding logic. Changing the cut time re-inspects against the server cache, so client and server can no longer drift apart.
- **Render limiter**: at most 2 concurrent download+encode jobs across all callers (AC-5.4).
- **Batch resilience**: one failed clip is logged and skipped, and the rest still render. `meta.json` is now appended instead of overwritten, so earlier renders stay in the library.
- **Poller** (`src/index.ts`) uses `renderSelectedClips`, so poller clips appear in the Web UI library, capped at `TOP_N_CLIPS`.
- **Errors in the UI**: the preview shows the real error message (for example "Only YouTube links are supported") instead of always showing "no metadata".

## 3. Security hardening
- `DELETE /api/clips/..` used to resolve to the parent of `clips/`, i.e. it would `rm -rf` the project root. `videoId` is now validated (`^[A-Za-z0-9_-]{11}$`) on delete and render.
- `resolveInput` used to pass any unrecognized string to yt-dlp (option injection, e.g. `--exec=...`). It now accepts only YouTube URLs, IDs and handles, and every yt-dlp call passes `--` before the URL.
- Client-sent clip bounds are coerced to integers and checked.
- The frontend escapes YouTube-supplied titles before inserting them into `innerHTML` (XSS).

## Verification
- `pnpm test`: 13/13 pass (new: TC-01 filenames, TC-02, TC-03 merge, short-chapter skip, TC-07 URL validation).
- `tsc --noEmit` clean.
- End-to-end on `7tsAnroKzrM` in `original`, `blur_bg` and `center` modes: all outputs are H.264 High `yuv420p` + AAC, with no `_raw` leftovers. Two jobs ran at once while the third waited (limiter works).
- Browser: pasted URL, switched 40s→20s (served from cache), rendered 1 clip, and it played at 1080x1920 with no media error.
- `DELETE --path-as-is /api/clips/..` → 400; render with `videoId: "../../x"` → 400.

## Known leftovers
- The old audio-only files `clips/7tsAnroKzrM/clip_2_…` and `clip_3_…` were deleted on 2026-11-25, along with that folder's `meta.json` (it listed only those two). `clip_1_…_9x16.mp4` is still on disk but not in the library.
- The local yt-dlp (2026.10.26) still fails the n-challenge with deno 2.9.8. Run `yt-dlp -U` / `brew upgrade yt-dlp`. Until then, some formats stay hidden, but clips will fail loudly instead of rendering without video.
- The interactive CLI described in older docs (`src/cli.ts`) was never built. Docs now describe `pnpm run test:vod` as the CLI.

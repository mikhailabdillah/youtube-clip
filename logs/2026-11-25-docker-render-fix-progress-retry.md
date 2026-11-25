# 2026-11-25: Docker render failure, faster renders, progress & Retry UI

**Type:** Bug fix + performance + UX
**Docs touched:** technical spec §3.4, PRD FR-4.1/4.1a, acceptance criteria AC-4.1/4.1a

## 1. "Process failed" at 53% in Docker
### Symptom
In the Docker container, rendering failed with a huge raw ffmpeg dump ending in `Stream specifier ':v' ... matches no streams`.

### Root cause (two layers)
1. **Stale image:** the container was built at 15:12, before the earlier playback fix. It had no deno and the old ffmpeg arguments. Rebuilt with `docker compose up -d --build`.
2. **After rebuilding it still failed**, this time caught by the new audio-only guard. yt-dlp picked format `616` (VP9 over **HLS/m3u8**), and Debian's **ffmpeg 5.1** decoded **0 video frames** from it (`video:0kB`). ffmpeg 9 on macOS handles the same stream fine, which is why it only failed in Docker.

### Fix (`src/videoProcessor.ts`)
- The format selector prefers H.264 over plain HTTPS (`[vcodec^=avc1][protocol=https]`), then any HTTPS format, then anything with video.

## 2. "Progress takes too long"
Measured for a 40s `blur_bg` clip in the container:

| | Before | After |
|---|---|---|
| Download | ~40s, plus an extra full encode from `--force-keyframes-at-cuts` (~85s) | ~40s (stream copy) |
| Encode | ~35s | ~9s |
| Total | ~160s (and failed) | **~49s** |

- **Download ≈ clip length is normal.** YouTube caps a single stream near real time. 1080p and 720p took the same time (35s vs 33s), so lowering resolution does not help.
- **Dropped `--force-keyframes-at-cuts`.** It re-encoded every slice before our own encode. Cuts stay frame-accurate because ffmpeg writes an MP4 edit list; checked against a force-keyframes reference: PSNR 47–51 dB, versus 22 dB for a deliberate 2s shift.
- **Cheaper blur.** The `blur_bg` background is blurred at 270x480 and then upscaled (25.7s → 10.8s locally).
- **`-preset veryfast`** instead of `fast` (10.8s → 6.8s locally). Versus the old output: PSNR 37 dB, no visible difference.

## 3. UI: stuck percentage, no Retry, unreadable errors
- **Progress was misleading:** it reported clip *i* as finished the moment it *started* (53% = "clip 1 of 2 done" while clip 1 was still downloading). It now shows real stages per clip: waiting for a slot / downloading (with a note that this takes about as long as the clip) / encoding / done.
- **Errors:** `toFriendlyError()` turns execFile failures into one line (`Download failed: This video is unavailable`, bot check, 403, 429, …). The full error still goes to the server log. When every clip fails, the job error is `All N clips failed. <first reason>`.
- **Retry:** a Retry button in the progress card re-runs a failed job. After a partial success, it reads "Retry N failed clip(s)" and re-renders only the missing ones. A lost SSE connection also shows a readable message instead of failing silently.

## Verification
- `pnpm test`: 14/14 pass (new: `toFriendlyError`).
- Docker (rebuilt image): rendered `7tsAnroKzrM` 00:40–01:20 in `blur_bg` in 49s, output H.264 High `yuv420p` 1080x1920 + AAC.
- API SSE: a failing video gives short per-clip messages and progress 10 → 53 → 95.
- Browser (localhost:3000): a failed render shows "Render failed", a one-line reason, a visible Retry button, and the Render button enabled again.

## Known leftovers
- A failed render still leaves an empty `clips/<videoId>/` folder (existing behavior; e.g. `clips/0iMvTIxFRPk/`).
- A clip range past the end of the video is clamped by yt-dlp to the last few seconds instead of being rejected (the UI never sends one).

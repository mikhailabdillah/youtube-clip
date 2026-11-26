# Fix: hook renders killed in Docker (OOM); Select all for Recommended clips

**Type:** bug fix (render) + small UI feature

## What changed and why
**Hook encode failed in Docker.** Log: `[render] Encoding failed: Command failed: ffmpeg ...` with no stderr after the command, for game clips with a hook (e.g. `Hcg067atjCU`, hooks at 22–29s). No stderr means ffmpeg was killed, not that it reported an error.
Root cause: the hook graph `split` the finished video stream, then `concat` read the hook copy first. Until the hook ended, every frame of the other copy was queued in memory: about 23s × 60 fps of 1080x1920 frames ≈ 4 GB. Debian's ffmpeg 5.1 in the image kept that queue (reproduced: same graph, 60 fps 1080p source, hook at 23s, `docker run --memory=2g` → `Killed`, exit 137); the Homebrew ffmpeg used locally peaked at ~0.5 GB, so it did not show up in local tests.
Fix: the hook is now a second input of the same raw file (`-ss <start> -t <len> -i <raw>`) with its own copy of the layout and captions chain (`setpts=PTS+<start>/TB` before `ass` keeps clip-relative captions aligned). Each input is decoded on demand, so nothing is queued. No-hook renders produce exactly the same command as before.

**Select all for Recommended clips.** Recommended clips had no Select all (only All parts did). Both lists now have one; Recommended's starts checked, and each follows its boxes (checked / indeterminate / empty, disabled when the list is empty).

## Files touched
- `backend/src/modules/render/video-processor.util.ts` (`layoutFilter`, `layoutGraph`, hook as input 1), `video-processor.service.ts` (passes the raw path)
- `backend/test/captions-analysis.test.ts` (TC-28)
- `frontend/index.html`, `frontend/src/main.js` (Select all + sync)

## Docs updated
Technical spec §3.4 (hook), PRD FR-3.2, TC-28.

## Verification
- `pnpm test` (50 pass), `pnpm typecheck`, `pnpm build`.
- Localhost only (per the user's request, no more Docker testing): `9jFxIQ7AWcA` → 8 recommended clips. Select all starts checked (8/8); unticking one → partial, 7 selected; Select all → 8; again → 0; again → 8; the render counter follows.
- Rendered "Funny Kill" (54s, 3s hook at 13s): 57.5s h264 1080x1920 yuv420p + aac, plays (`error === null`). Output frame at 1s matches clip time 14s (PSNR 45.3 dB) and not the clip start (14.8 dB); 1 kHz beep in the bars (−24 dB).

## Known leftovers
- The fix was not re-run inside Docker (the user asked to stop Docker testing); the OOM was reproduced there with the old graph only.
- The hook still decodes the hook seconds twice (once per input); cheap for 3–10s.

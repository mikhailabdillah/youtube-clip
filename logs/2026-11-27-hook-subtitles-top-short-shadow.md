# Hook: subtitles at the top, shorter shadow over the headline

**Type:** adjustment (follow-up to `2026-11-27-hook-headline-layout.md`, same branch)

## What changed and why
The user tried the headline on top (commit `2ff2f36`) and asked for the opposite, with a sketch: keep the hook caption (headline) at the bottom, move the speech **subtitles** to the top of the hook video, and make the shadow between the video and the headline smoother and smaller.

- `2ff2f36` is reverted: the hook video keeps the top 80% again, headline below.
- `buildClipAssFile` takes an optional `alignment` (2 = bottom, the default; 8 = top, `MarginV` from the top). The hook's `<clip>_hookcap.ass` uses alignment 8, 170px from the top (`HOOK_CAPTION_TOP`, below the Shorts/TikTok top bar). The clip after the hook keeps its normal bottom captions.
- Shadow: the soft rectangle now starts 10% of the height above the video's bottom edge (was 22%), 50% opaque, blur 80; the opaque one starts 90px above it, blur 40 (was 110px, blur 90). The rectangles now extend 300px past both sides: before, the blur lightened the left/right corners, leaving a visible step at the video's edge. The headline starts 30% of a line above the edge (was a full line).

## Files
- `backend/src/modules/captions/caption-builder.util.ts`
- `backend/src/modules/render/video-processor.service.ts`
- `backend/test/captions-analysis.test.ts` (TC-33)

## Docs
- `docs/technical_architecture_data_specification.md` (hook headline)
- `docs/test_cases_specification.md` (TC-33)

## Verification
- `pnpm test` (66 pass), `pnpm typecheck`. Frontend unchanged.
- Brightness profile at x=5 and x=1000 across the edge: it falls smoothly to black with no step.
- Localhost render (backend on :3002, scratch `OUTPUT_DIR`) of `7tsAnroKzrM` "Sasa (29)… Part 1/7": 128.24s, h264 High 1080x1920 yuv420p + aac. In the hook, the subtitles are at the top of the video and the headline is at the bottom from frame 1; the main clip keeps bottom captions. It plays in the browser (`video.error === null`, 1080x1920).

## Leftovers
- The top subtitles can cover a speaker's forehead when the face sits high in the frame (stack layout).
- In the stack layout, a camera switch to another person can show their face cut at the top of the cam crop (smart-crop timeline, not this change).

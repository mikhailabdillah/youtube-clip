# Hook headline on top

**Type:** adjustment (follow-up to `2026-11-27-hook-headline-layout.md`, same branch)

## What changed and why
The user asked for the hook headline (the post caption) on top instead of below the video.

- The hook video still keeps 80% of the 9:16 frame but is now padded black **above** (`pad=1080:1920:0:384:black`), so it fills the bottom 80% and the top 20% is the headline band. A follow-only smart layout is now cut from y=230 instead of 96: with y=96 its band's blurred fill showed as a 189px strip under the gradient; now ~55px is left and the gradient hides it (the rest of the fill is at the bottom, under the speech captions, like a normal clip). Other layouts keep y=96, because a speaker-over-panel stack starts with the speaker at y=0 and a deeper cut would clip their head.
- `buildHookTitleAss` mirrors the layout: the gradient fades the video's **top** edge into black (44% rect down to 12% of the height below the edge, opaque rect down to 110px below it), the gold glow covers the top 12%, and the headline is bottom-anchored (`\an2`) one line below the video's top edge (never above 5% of the height). The 44% gradient is shorter than before (12% instead of 22%) so it doesn't darken the speaker's face, which now sits near the top of the video.
- With the headline out of the bottom, the speech captions keep their normal bottom position during the hook. The separate raised `<clip>_hookcap.ass` file (and `captionsAss` in `buildVideoFilterArgs`, `HOOK_CAPTION_MARGIN`) is removed.

## Files
- `backend/src/modules/captions/caption-builder.util.ts`
- `backend/src/modules/render/video-processor.util.ts`
- `backend/src/modules/render/video-processor.service.ts`
- `backend/test/captions-analysis.test.ts` (TC-33)

## Docs
- `docs/technical_architecture_data_specification.md` (hook headline)
- `docs/test_cases_specification.md` (TC-33)

## Verification
- `pnpm test` (66 pass) and `pnpm typecheck`. Frontend unchanged.
- Still frames through libass with a follow-band clip: the band now meets the gradient with no blurred strip.
- Localhost render (backend on :3002, scratch `OUTPUT_DIR`) of `7tsAnroKzrM` "Sasa (29)… Part 1/7", smart crop `speaker over screen panel`: 128.24s, h264 High 1080x1920 yuv420p + aac; frame 1 shows the headline on top; speech captions at their normal bottom spot; no `_hook.ass` left behind; plays in the browser (`video.error === null`, 1080x1920).

## Leftovers
- In the stack (speaker-over-panel) layout, a shot where the camera switches to another person can show their face cut at the top of the cam crop (smart-crop timeline, not this change).
- No `@handle` pill; headline font is still Liberation Sans bold (lighter than the reference).

# Hook caption centered in its band

**Type:** adjustment (follow-up to `2026-11-27-hook-subtitles-top-short-shadow.md`, same branch)

## What changed and why
The user asked for the hook caption (headline) to be centered on both axes (top/bottom and left/right) in its area. Before, it was top-anchored 30% of a line above the video's bottom edge, so it sat high and touched the shadow. Now `buildHookTitleAss` places it with `\an5` at the center of the band below the video: x = width / 2, y = (80% of the height + height) / 2 = 1728 on 1080x1920. The lines were already centered left/right. At most 5 lines at 5.6% of the width (about 355px) fit the 384px band.

## Files
- `backend/src/modules/captions/caption-builder.util.ts`
- `backend/test/captions-analysis.test.ts` (TC-33)

## Docs
- `docs/technical_architecture_data_specification.md`, `docs/test_cases_specification.md` (TC-33)

## Verification
- `pnpm test`, `pnpm typecheck`.
- Still frames through libass (ffmpeg-full) with the 5-line test caption, plus a 2-line one: measured in the 384px band: 5 lines have 53px above and below (193/191px left/right), 2 lines have 133px above and below (236/236px).
- No full re-render: the change is only the headline's position in the `.ass` file, and the stills use the same libass renderer.

# Caption animation: faster, no red line, closer to center

**Type:** adjustment (follow-up to `2026-12-09-word-by-word-caption-animation.md`)

## What changed and why
After trying the word-by-word captions, the user asked for three changes:
- **Shorter entry:** `WORD_ENTER_MS` went from 250 to 120. At 250ms each word was still spreading out while the next one began, and on fast speech the whole line looked slow. At 120ms a word settles in about 3 frames at 25 fps.
- **No red:** the last line of a multi-line caption is no longer red `#FF2B2B`. Every line now uses the caption color picked in the panel.
- **Higher:** the default `marginBottom` (bottom-aligned `MarginV`) went from 340 to 700 on the 1920px canvas. The caption block now ends about 57–64% of the way down the frame, just below the middle. The backend default (`DEFAULT_CAPTION_STYLE`) and the frontend's `captionStyle` both changed, so the live preview moves too. The hook-preview captions keep their own top position (`HOOK_CAPTION_TOP`).

## Files touched
- `backend/src/modules/captions/caption-builder.util.ts`
- `backend/src/modules/captions/captions.types.ts`
- `frontend/src/main.js`
- `backend/test/captions-analysis.test.ts`

## Docs updated
PRD FR-6.2 animation + FR-6.3 placement, AC-6.9, tech spec (`marginBottom`, word-by-word animation), TC-12.

## Verification
- `pnpm test` (73 pass), `pnpm typecheck`.
- Rendered a generated `.ass` over a 1080x1920 test frame with ffmpeg-full: the line sits just below the middle, the second line is white, and the entering word's spacing closes within a few frames.
- End-to-end in the UI (`OUTPUT_DIR` in the scratchpad): the caption preview moved (`--cap-margin: 700`). A 64s part of `bLT3c2Ak6ck` rendered with Whisper captions just below the middle, all white, each word settled in about 3 frames. The file is H.264 High yuv420p 1080x1920 + AAC and plays in the page (`video.error === null`, width 1080).

## Known leftovers
- At 700, captions overlap the lower part of the picture in `blur_bg`/`smart` layouts (on purpose, as in the reference). Users can still send a different `marginBottom` through the API, but the UI has no position control.

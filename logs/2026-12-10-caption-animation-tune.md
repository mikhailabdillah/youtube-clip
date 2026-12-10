# Caption animation: per-sentence build, no red line, closer to center

**Type:** adjustment (follow-up to `2026-12-09-word-by-word-caption-animation.md`)

## What changed and why
After trying the word-by-word captions, the user asked for three changes:
- **Per-sentence build:** the first try only cut each word's entry from 250ms to 120ms. The user said that was not it: the animation should run per sentence, so a caption is on screen fast. Stepping the reference (`r3r5n8yzIB4`) frame by frame confirmed it. The whole sentence builds within about 0.3–0.5s of the caption's start, a word every 1–2 frames, each sharpening from a blur in 2–3 frames. It does not follow the speech. Our version spread the words over 85% of the cue by character count, so a sentence trickled in at speaking pace. Now word *k* starts `k × 60ms` after the cue (squeezed into the first 40% of short cues), enters over 120ms (spacing + `\blur6` + alpha), and every word holds until the cue ends. Because those events overlap, each one draws the whole laid-out cue with only its own word visible, pinned with the same `\an2\pos(...)`. That way the words line up and libass doesn't push overlapping events apart as collisions.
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
- `pnpm test` (73 pass), `pnpm typecheck`, `pnpm build`.
- Reference: downloaded 0:00–0:40 of `r3r5n8yzIB4` and stepped it at 24 fps. "akhirnya gua nemu satu / Fakta yang sederhana" builds from 0.13s to 0.55s, and "ini kita ada tujuan nya gak sih" builds in about 0.3s.
- Rendered a generated `.ass` over a 1080x1920 test frame with ffmpeg-full: a 7-word, 2-line sentence is complete 0.4s after the cue starts, the line never shifts, and the second line is white.
- End-to-end in the UI (`OUTPUT_DIR` in the scratchpad): the caption preview moved (`--cap-margin: 700`). A 64s part of `bLT3c2Ak6ck` rendered with Whisper captions just below the middle, all white. "kalinya di podcast dengan Bapak" builds in about 10 frames at 25 fps and then holds. The file is H.264 High yuv420p 1080x1920 + AAC and plays in the page (`video.error === null`, width 1080).

## Known leftovers
- At 700, captions overlap the lower part of the picture in `blur_bg`/`smart` layouts (on purpose, as in the reference). Users can still send a different `marginBottom` through the API, but the UI has no position control.

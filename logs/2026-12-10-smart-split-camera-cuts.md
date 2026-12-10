# 2026-12-10: Smart 9:16 opening split no longer shows wall on camera cuts

**Type:** Bug fix (follow-up to `2026-12-10-smart-crop-opening-split.md`, PR #17)
**Docs touched:** PRD crop modes, AC-4.3a, TC-39, technical spec (`smart` crop, opening split)

## Bug
A user render of `r3r5n8yzIB4` ("Orang Bebal Gak Pernah Merasa Salah", part 1) with "Split screen for the first 10 s" showed empty wall and the mic arm for the first 10 seconds after the hook.

## Root cause
The video is a multi-camera podcast: close-ups of one person, and now and then a wide shot of both.
- The split took its two crop rects from the wide shot (host left, guest right) and applied them to every intro frame, with face detection off.
- On the close-up cuts those rects land on the background.
- A fixed split cannot work across camera cuts.

## Fix
`chooseSmartLayout` now decides frame by frame during the intro:
- **Split:** a frame becomes a stack when each stack rect holds a different person. The rects are the clip's two-speaker stack, else the left/right halves.
- **Not split:** other frames, such as a single-person close-up, keep their normal layout.
- **Facecam clips:** the option changes nothing, because they are already a split.
- **Gone:**
  - the forced `stack@0` plus resume-at-N rewrite;
  - the "whole clip shorter than the intro is split" special case.
- **Kept:** no face anywhere is still `blur_bg`.
- **New helper:** `people()` is the person filter (minimum size, in focus), pulled out of `classifyFrame` so the intro check uses the same rule.

When the split applies now:
- **Two people in one shot:** say a single-camera podcast, where the normal crop would frame both together. The intro shows them as left over right.
- **Multi-camera footage:** the intro looks like the normal layout. Only a wide shot can show both people, and that shot was already split.

## Files
- `backend/src/modules/render/smart-crop.util.ts`
- `backend/test/smart-crop.test.ts` (TC-39 rewritten: halves case, multi-camera regression, facecam, no face)

## Verification
- **Checks:** `pnpm test` 75/75 and `pnpm typecheck` clean.
- **Same slice (scratch copy):**
  - **Layout:** with a 10s intro it equals the layout with the option off.
  - **Re-render:** the first 20s showed a face in every second of the intro (it was wall before).

## Known leftovers
- **Early switch at camera cuts (not new):** the normal layout switches about half a second before some camera cuts. The switch lands halfway between two 2 fps samples, so in this slice one frame near 13s shows the mic arm. This happens with the option off too.
- **Multi-camera videos:** the option has little visible effect.

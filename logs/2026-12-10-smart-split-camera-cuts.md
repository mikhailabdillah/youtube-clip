# 2026-12-10: Smart 9:16 opening split no longer shows wall on camera cuts; layout switches on the cut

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
- `backend/src/modules/render/face-detector.service.ts` (`sceneCuts`)
- `backend/test/smart-crop.test.ts` (TC-39 rewritten: halves case, multi-camera regression, facecam, no face)

## Verification
- **Checks:** `pnpm test` 75/75 and `pnpm typecheck` clean.
- **Same slice (scratch copy):**
  - **Layout:** with a 10s intro it equals the layout with the option off.
  - **Re-render:** the first 20s showed a face in every second of the intro (it was wall before).

## Second fix in this change: switch on the camera cut
**Bug:** the normal Smart layout (with the option off too) often switched a fraction of a second before a camera cut. In this slice, 8 switches were 0.1–0.4s early. For example, at 13.25s the crop switched to the wide-shot stack while the close-up was still on screen (the cut is at 13.625s), so a few frames showed the mic arm.

**Root cause:**
- Faces are sampled at 2 fps, and a switch was placed halfway between the two samples that differ.
- A 2 fps sample can show a frame up to a quarter second after its nominal time, so the midpoint guess runs early.
- Nothing knew where the actual cut was.

**Fix:**
- **`sceneCuts`** (`face-detector.service.ts`): a second ffmpeg pass, run alongside the face pass, finds cut times. It uses the scene score on a 320px copy, about 2s for a 74s slice. If it fails, it returns `[]`.
- **`chooseSmartLayout`** takes the cuts. A switch lands on the cut between the two samples, nearest the midpoint. With no cut in that window (a pan, a slow change), it stays at the midpoint.

**Verification:**
- **Switch times:** on the same slice the switches now land on the cuts, at 13.63, 17.96, 30.92, 33.88, 39.5, 41, 61.42, 65.63 and 69s.
- **Frames:** the frames one render frame before and after each switch show the right crop.
- **Contact sheet:** a 2 fps contact sheet of the whole re-render has a person in every frame.
- **Tests:** a new unit test covers snapping to a cut, the midpoint fallback, and a cut outside the window.
- **Checks:** `pnpm test` 76/76.

## Known leftovers
- **Soft transitions:** a dissolve or fade may not reach the scene threshold. Those switches stay at the midpoint between samples.
- **Multi-camera videos:** the option has little visible effect.

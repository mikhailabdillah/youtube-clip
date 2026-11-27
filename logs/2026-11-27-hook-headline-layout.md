# Hook headline: 80% video / 20% text, visible from frame 1, smoother gradient with a gold glow

**Type:** fix (render), after user review against a reference short

## What the user reported (their render vs. the reference)
1. "On first render/play it's blank": the first frame had the gradient but no headline.
2. The headline covered half of the hook video; the reference is ~80% video, ~20% text.
3. The gradient color should be better.

## Root causes
1. The headline had `\fad(150,0)`: on frame 1 (the frame players and platforms show as the cover) it was fully transparent.
2. The headline sat over the full-height 9:16 hook with its gradient starting at 55% of the height, so the lower half of the video (the whiteboard in that clip) went dark.

## What changed
- The hook video is cropped to the top 80% (`crop=1080:1536:0:96`, which keeps the smart follow band whole) and padded black below (`pad=1080:1920:0:0:black`), before its captions. Only when the hook has a headline and a 1080x1920 layout.
- `buildHookTitleAss`: no fade-in; the headline is top-anchored one line above the video's bottom edge (6.8% of the width, 5.6% past 4 lines, max 5 lines); gradient = a 44%-opaque blurred black layer from 22% above the edge plus an opaque one from 110px above it (blur 90) so the video fades into the black text area, and a dark-gold `#4D3A00` glow over the bottom 12% (the reference's warm tint).
- The hook's speech captions sit just above the headline (`marginBottom` = 20% + 110px).

## Files touched
- `backend/src/modules/captions/caption-builder.util.ts` (`HOOK_VIDEO_SHARE`, layout, gradient)
- `backend/src/modules/render/video-processor.util.ts` (hook crop + pad), `video-processor.service.ts` (hook caption margin)
- `backend/test/captions-analysis.test.ts` (TC-33)

## Docs updated
Technical spec (hook headline), TC-33.

## Verification
- `pnpm test` (66 pass), `pnpm typecheck`, `pnpm build`.
- Localhost render of `7tsAnroKzrM` "Sasa (29)… Part 1/7": 128.2s, 1080x1920 yuv420p, plays; frame 1 shows the headline; the whiteboard stays readable in the top 80%; speech captions above the headline; temp `.ass` files removed.
- The gradient was softened after that render (the video's bottom edge looked abrupt) and checked on stills from the source slice through ffmpeg-full + libass in both layouts (speaker over whiteboard, 4:5 speaker band): the video fades into black at its edge, gold glow at the bottom.

## Known leftovers
- The softened gradient was checked on stills, not in another full render.
- No `@handle` badge (the reference shows the clipper's handle); the headline font is lighter than the reference's.

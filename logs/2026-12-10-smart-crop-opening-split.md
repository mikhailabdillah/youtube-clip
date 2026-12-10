# 2026-12-10: Smart 9:16 opening split screen (optional, adjustable seconds)

**Type:** Feature
**Docs touched:** PRD crop modes (Smart 9:16), acceptance criteria AC-4.3a, test cases TC-39, technical spec (flow 1.1a, `smart` crop section, render API row)

## What changed and why
Smart 9:16 follows whoever is on camera from the first frame. Some clips read better if they open on a split screen, whoever is talking, before the crop starts following. This adds that as an option.

- **UI:** a "Split screen for the first [10] s" toggle under the Mobile Fit chips.
  - It only shows for Smart 9:16.
  - It is off by default; the seconds field takes 1–60.
  - It is disabled for videos analyzed (or overridden) as Games or Music.
- **API:** `POST /api/v1/clips/render` takes `splitIntroSeconds` (whole seconds, clamped to 0–60, default 0) and `domain`.
  - `parseRenderDto` sets the split to 0 when `domain` is `games` or `music` (`NO_SPLIT_INTRO_DOMAINS`). In those domains the detected facecam/gameplay layout is the point, so this is enforced on the server, not only in the UI.
  - An unknown domain doesn't block the split.
- **Layout (`chooseSmartLayout`):**
  - Faces in frames sampled before N seconds are ignored (no speaker detection there).
  - The timeline gets a `stack` segment at 0. The layout in effect at N seconds starts exactly at N.
  - The split uses the clip's detected stack (facecam over gameplay, or the two speakers) when it has one, else the left half over the right half (`halvesStack`, 960x852 per half on 1080p).
  - A clip shorter than N is split throughout. A clip with no face after the intro still falls back to `blur_bg`.
  - The ffmpeg graph needed no change: a stack segment followed by follow segments is the existing mixed layout.
- **Plumbing:** the seconds pass through `RenderService.renderSelectedClips`, `VideoProcessorService.downloadAndCropClip`/`renderClip` and `FaceDetectorService.smartLayout` as a trailing parameter (default 0). The poller and `/api/process` don't use it.

## Files
- **Backend:** `render/smart-crop.util.ts`, `render/face-detector.service.ts`, `render/video-processor.service.ts`, `render/render.service.ts`, `render/render.controller.ts`, `render/dto/render.dto.ts`
- **Frontend:** `index.html`, `src/main.js`, `src/style.css`
- **Tests:** `backend/test/smart-crop.test.ts` (TC-39, 2 tests)

## Verification
- **Checks:** `pnpm test` 75/75; `pnpm typecheck` and `pnpm build` clean.
- **Browser (`pnpm dev`, scratch `OUTPUT_DIR` and `ANALYSIS_DIR`):**
  - **Toggle:** it hides for other crop modes, and the seconds field is enabled only when the box is checked.
  - **Render:** `bWp6V92qLxE` (Auto · Podcast / Talk), first recommended part (90s + 12s hook) with a 6s split.
    - **Log:** `split screen for 6s, then two speakers, stacked (13 shots)`.
    - **Frames:** after the hook, clip seconds 0–6 show host over guest; at 6.5s the detected guest crop takes over.
  - **Output:** H.264 High yuv420p 1080x1920 + AAC; it plays in the browser.

## Known leftovers
- **Close-up cuts:** the split crops are fixed for the whole intro. A camera cut to a close-up inside the first N seconds shows that close-up through the two-speaker rects, which can look off (seen at 5.5s in the live check). That follows from "no detection in the intro".
- **Domain:** Games/Music comes from the analysis (or the override) the UI sends. A client that omits `domain` gets the split.
- **Not tested live:** the Games/Music rule was not tried in the browser; it is covered by the DTO unit test.

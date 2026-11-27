# Dip-to-black transition; smart crop ignores blurred faces and stacks speaker over screen panels; Gemini caption + hook for every recommended clip

**Type:** fixes after user review (render, analysis)

## What the user reported (latest 2 clips, `7tsAnroKzrM` "Sasa (29)…" Part 1/7 and 2/7)
1. Hook/headline looked bad. 2. Smart crop looked weird. 3. The transition was orange; they want black (a dim/blackout) and a different duration.

## Root causes (from the rendered clips and the source slices 725–745s / 700–712s)
- **Hook crop:** in that part the source is a composite: the speaker in the left ~25% of the frame, a whiteboard app (white, with toolbar icons) in the rest. The `follow` crop centered on the face showed half speaker, half white panel. Face metrics: cx 0.12–0.19, h 0.22–0.26; the other two thirds 92–95% flat (camera shots ~55–60%).
- **Main-part stack:** YuNet also found the out-of-focus audience behind the speaker (score 0.86–0.91, h 0.14–0.18). One was ≥ 40% of the speaker's face area, so the frame became a `duo` and the bottom half showed a blurred audience member. Laplacian sharpness: speaker 290–550, audience 7–18.
- **Headline:** Gemini's Pass 2 only returns a subset of candidates; the other parts of a recommended chapter got the fallback (chapter title "Sasa (29), gaji 15 juta… (Part 1/7)" + borrowed hashtags) and a transcript-guessed hook.

## What changed
- **Smart crop** (`smart-crop.util.ts`, `face-detector.service.ts`): per sample, each face's `sharpness` and the frame's `flatness` (per third and per 8px column band) are measured on the 640px model frame. Faces under 25% of the sharpest face's sharpness are ignored. A face in the outer 30% whose other two thirds are ≥ 80% flat is a `cam` shot with `panel`; `panelEdge` finds the panel's first flat column run and the stack becomes speaker (head and shoulders, inside their side) over panel (inside its side). Small-facecam stacks are unchanged.
- **Transition:** `light_leak` → `blackout`: hook fades to black 0.25s, 0.2s black + silence, clip fades in 0.3s (audio 0.15s). Constants `BLACKOUT_*_SECONDS` in `video-processor.util.ts`.
- **Captions/hooks:** new `GeminiService.captionClips` (one request after the recommendations are final, ≤ 20 clips) for recommended clips Pass 2 did not caption (or all of them when it failed): a caption per clip written from that clip's timed transcript, and the hook seconds for hook domains. `applyClipCaptions` applies them with the usual checks (grounded numbers/tickers, cleaned text, hook inside the clip and only with a transition). `RefinedAnalysis.captionedKeys` + `clipKey` track which clips Pass 2 already covered.
- Test IDs: the talk-hook case is now TC-31 (TC-30 is smart crop); new TC-32.

## Files touched
- `backend/src/modules/render/`: `smart-crop.util.ts`, `face-detector.service.ts`, `video-processor.util.ts`
- `backend/src/modules/analysis/`: `gemini.service.ts` (`captionClips`, shared `CAPTION_RULE`/`HOOK_RULE`), `grounding.util.ts` (`applyClipCaptions`, `clipKey`, `captionedKeys`), `analysis.service.ts`, `analysis.types.ts`, `analysis.util.ts` (rubric transition name)
- `backend/src/modules/detection/detection.types.ts` (`HOOK_TRANSITIONS`)
- `backend/test/captions-analysis.test.ts`, `backend/test/smart-crop.test.ts`

## Docs updated
Technical spec (smart-crop measurements/rules, hook transitions), PRD FR-7.9, AC-4.3, AC-7.11, TC-31/TC-32.

## Verification
- `pnpm test` (63 pass), `pnpm typecheck`, `pnpm build`.
- Source slices through the real detector + render args: hook slice → `speaker over screen panel (2 shots)`, top 0–478 px, bottom 592–1806 px; frames show the speaker cleanly over the readable whiteboard; main slice → `crop follows the face`, no audience. Dip to black visible in a 10 fps strip (hook fades, black, clip fades in).
- Localhost analyze of `7tsAnroKzrM`: finance, 14 recommended clips, each with its own Gemini caption (e.g. Part 2/7 "Orang tua sudah tidak bekerja dan adik masih kuliah, beban finansial ini membuat Sasa sulit menabung. #curhat #shorts") and a hook with `blackout`.
- Localhost render of Part 1/7 (Smart crop default): log `speaker over screen panel (2 shots)`; 128.2s (11s hook + 0.2s black + 117s) h264 1080x1920 yuv420p + aac, plays; frames: hook = speaker over readable whiteboard, dip to black at ~11s, camera shots follow the speaker (no audience), whiteboard part stacked; caption "Gaji 15 juta tapi nol tabungan di usia 29 karena harus setor 10 juta ke orang tua. Apakah ini wajar? #finansial #shorts".

## Known leftovers
- At a source cut between camera and composite there can be one transitional frame with the previous layout (2 samples/s).
- Blackout timings (0.25 / 0.2 / 0.3s) are a first guess at "adjust the duration"; tune `BLACKOUT_*_SECONDS`.
- The caption follow-up adds one Gemini request per analysis (≤ 20 clips); the hook/title banner and end card from the reference are still not built.

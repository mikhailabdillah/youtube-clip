# Game clips ~1 minute with a hook preview; 0.3-1s tail after the last word

**Type:** feature adjustment (analysis + render)

## What changed and why
- **Games run about a minute.** The 25s games window cut reactions off. Games now keep 20s before the event and end where the player finishes talking 30–60s after it (`findThoughtEnd(sentences, event, 40)`), starting on the sentence being spoken; without subtitles `[event - 20, event + 40]`. (`DOMAIN_RUBRICS.games.moment = { before: 20, after: 40, endOnThought, hook }`, `fitMoment`.)
- **Hook preview.** The funny part of a game moment is often 3–10s. Gemini now also returns `hookStart`/`hookEnd` per moment (kept when 2–15s and within 30s of the event; else `[event - 3, event + 5]`). The renderer plays that range first, then the whole clip, in the same single ffmpeg encode (split + trim + concat after layout and captions). The render DTO re-validates the hook (`validHook`: whole seconds inside the clip, 2–15s) because it reaches the filter graph; a slice without audio renders without the hook. The UI shows a "Hook: HH:MM:SS (Ns)" pill on rows and result cards.
- **Cut tail (all speech-based cuts).** Chapter parts used `round(sentenceEnd)`, which could cut up to 0.5s off the last word; peaks/snaps used `ceil`. All now use `cutAfter`: `ceil(end + 0.3)` (0.3–1.3s of silence), never past the next sentence/cue start beyond rounding up, nor the chapter/video end.

## Files touched
- `backend/src/modules/analysis/`: `conversation.util.ts` (`cutAfter`, `cutAfterSentence`), `analysis.util.ts` (games rubric, `fitMoment` in Pass 1, tails), `moments.util.ts` (`MomentWindow`, hooks in `sanitizeAiMoments`/`buildMomentClips`, `fitMoment`, `validHook`), `gemini.service.ts` (hook fields + prompt)
- `backend/src/modules/detection/detection.types.ts`, `library/library.types.ts` (`hookStart`/`hookEnd`)
- `backend/src/modules/render/`: `dto/render.dto.ts` (hook validation), `video-processor.util.ts` (`withHook`), `video-processor.service.ts` (`hasAudio`, hook args), `render.service.ts` (hook in library meta)
- `frontend/src/main.js`, `frontend/src/style.css` (hook pill, wrap)
- `backend/test/captions-analysis.test.ts` (TC-26 games window, TC-27, TC-28, cut-tail cases)

## Docs updated
PRD FR-7.6/7.7, AC-7.8/7.9, technical spec §3.4 (hook) and §3.8 (games window, cut tail), TC-20a/27/28.

## Verification
- `pnpm test` (50 pass), `pnpm typecheck`, `pnpm build`.
- Browser, `9jFxIQ7AWcA` (Valorant funny moments, 15 min, English subs): Auto · Games, "AI Moments (Gemini)", 9 recommended clips of 52–74s (the last 30s, cut by the video end), hooks 4–7s. Rendered "Clutch Ace" (53s + 6s hook): 59.0s h264 1080x1920 yuv420p + aac, `<video>` plays. Output frame at 1s matches the frame at 27s (hook start + 1s inside the clip, PSNR 44.9 dB) and not the clip's first second (15.9 dB).

## Known leftovers
- Captions were not checked with a hook locally (Homebrew ffmpeg has no libass); they are burned before the split, so the hook repeats its captions.
- The hook has no visual separator (no fade/"replay" mark) between preview and clip.
- Library/result `duration` stays the clip length; the file is longer by the hook.
- Longer game clips overlap more, so dense montages get fewer non-overlapping recommendations.

# Talk/finance/entertainment clips: 1–2 minutes, hook preview, light-leak transition; v3.0

**Type:** feature (analysis, render) + version bump

## What changed and why
The user shared a reference short (a finance talk: 110s, a ~14.6s hook of the key exchange, then a warm light-leak flash into the main ~92s clip, then an end card). Measured with ffmpeg scene detection and frame strips: only the hook→clip cut uses the flash (≈8 frames up into a near-white peach, ≈4 frames down); other cuts are the source's camera switches.
- **Clip length:** `DOMAIN_RUBRICS` gain `partSeconds` (finance, podcast_talk, entertainment = 80 → 60–120s parts at thought ends). `POST /api/v1/videos/analyze` without `cutDurationSeconds` now means "domain default" (the UI never sends it); the service re-splits chapters or re-cuts heatmap/chat peaks (30s before / 50s after) once the domain is known.
- **Hook:** `hook: "light_leak"` on those domains. Pass 1 picks the strongest 6–13s of whole sentences per part (`pickTalkHook`: topic keywords, question/exclamation, heat; not the opening 5s; heatmap fallback). Gemini refinement gets each candidate's timed transcript and returns `hookStart`/`hookEnd`, validated against the final clip range.
- **Transition:** new `hookTransition` on clips (`bars` | `light_leak`, allowlisted in the render DTO). `light_leak` = a peach `color` layer fading in over the hook's last 0.3s and out over the clip's first 0.35s, short audio fades, no added time. Games keep the color bars.
- **Fix:** an aborted download left yt-dlp's `*_raw.mp4.part` in the clip folder; it is now removed with the other temp files.
- **Version:** UI title/badge `v3.0`, package versions `3.0.0`, PRD/spec headers.

## Files touched
- `backend/src/modules/analysis/`: `analysis.util.ts` (rubrics, `pickTalkHook`), `analysis.service.ts` (domain part length), `dto/analyze.dto.ts`, `gemini.service.ts`, `grounding.util.ts`, `moments.util.ts`, `analysis.types.ts`
- `backend/src/modules/detection/detection.types.ts` (`HookTransition`)
- `backend/src/modules/render/`: `video-processor.util.ts` (light leak branch), `video-processor.service.ts` (transition, `.part` cleanup), `dto/render.dto.ts`
- `backend/test/captions-analysis.test.ts` (TC-30)
- `frontend/index.html`, `package.json`, `backend/package.json`, `frontend/package.json` (version)

## Docs updated
PRD (version, FR-3.1, FR-7.9), technical spec (header, API, talk hooks, transitions), AC-7.11, TC-30.

## Verification
- `pnpm test` (59 pass), `pnpm typecheck`, `pnpm build`.
- Synthetic 1280x720 source: `light_leak` encodes in all four layouts, 38.0s (8s hook + 30s, no added time), audio = video length; strip shows the ramp into the flash and back.
- Localhost, `SJs3dlgs4kg` (PARAWARGA #4): Auto · Podcast / Talk, parts mostly 72–107s, hooks 7–14s; rendered Part 1/3 = 97.0s (12s hook + 85s), plays, hook frames match the clip at the hook position (47.4 dB), strip shows hook → flash → clip; Gemini caption "Siapa yang tiap bulan bayar gym tapi jarang nge-gym? Ngaku! #gaji #keuangan #tipskeuangan #shorts".
- First render attempt was aborted because editing a backend file restarted `tsx watch` mid-download (not a product bug); that is how the leftover `.part` was found.

## Known leftovers
- That video recommended 17 clips: "always `TOP_N_CLIPS` whole chapters" adds up when Gemini chapters have 6–8 parts. Pre-existing rule, more visible with longer clips.
- Not built from the reference: the hook's title banner and the end card (need burned-in text; libass is missing in local ffmpeg so it could not be checked here).
- Finance was added to the hook domains mid-task; it was covered by the unit test but not by a separate live render.

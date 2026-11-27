# Hook headline, shutter click at the cut, 4:5 smart-crop band; captions back on macOS (ffmpeg-full)

**Type:** feature + fix (render, setup)

## What the user asked (with reference screenshots of a TikTok podcast clip)
1. A camera "photo click" sound at the transition cut.
2. Smart crop should not be a full-height 9:16 crop: the reference shows the speaker in a wide band in the middle with a blurred copy of the video above and below.
3. "Now I don't see the caption."
4. The hook should look like the reference: a big headline over the lower part, text = the video caption without hashtags.

## Root cause of (3)
Since the move from Docker to localhost, renders use Homebrew's `ffmpeg` 9.1, which has no `ass`/`subtitles`/`drawtext` filters: every render logged "Captions skipped: this ffmpeg build has no libass". Docker's Debian ffmpeg had libass. The user approved `brew install ffmpeg-full` (keg-only, has libass). `config.ts` now prepends `/opt/homebrew/opt/ffmpeg-full/bin` (or `FFMPEG_DIR`) to the backend's PATH when it exists, so `pnpm dev` and the poller use it without a shell change.

## What changed
- **Shutter click:** the blackout's 0.2s black hold carries a generated "click-clack" (`aevalsrc` white-noise bursts at 0 and 60ms with fast exponential decay, high-passed at 1.5 kHz) instead of silence. No sound file.
- **Smart crop band:** `follow` segments crop 4:5 (`FOLLOW_ASPECT`, 864x1080 from 1080p) and show it as a 1080x1350 band at y=285 over a blurred, zoomed fill of the same crop. Stacks (facecam, duo, speaker over panel) are unchanged.
- **Hook headline:** `hookTitleText` (post caption minus hashtags/emoji, uppercase) and `buildHookTitleAss` (two blurred black rectangles as a gradient from 55% of the height, bold white uppercase text with an outline centered at 72%, second-to-last line yellow #FFD400, smaller font past 5 lines, cut at 6). Burned into the hook chain only. During the hook the speech captions use their own file raised to `marginBottom` 900 so they sit above the headline (as in the reference) instead of behind it.

## Files touched
- `backend/src/common/config/config.ts` (ffmpeg-full PATH)
- `backend/src/modules/captions/caption-builder.util.ts` (`hookTitleText`, `wrapWords`, `buildHookTitleAss`)
- `backend/src/modules/render/`: `video-processor.util.ts` (shutter click, follow band, hook `titleAss`/`captionsAss`), `video-processor.service.ts` (writes/removes `_hook.ass` and `_hookcap.ass`), `smart-crop.util.ts` (`FOLLOW_ASPECT`)
- `backend/test/captions-analysis.test.ts` (TC-31 click, TC-33), `backend/test/smart-crop.test.ts` (864px crop, band graph)

## Docs updated
Technical spec (blackout click, hook headline, smart band), PRD FR-7.9, AC-4.3, TC-33, runbook (ffmpeg-full), AGENTS.md (system deps).

## Verification
- `pnpm test` (64 pass), `pnpm typecheck`, `pnpm build`.
- `ffmpeg-full` 9.1 has `ass`, `subtitles`, `drawtext`, `smptehdbars`, `aevalsrc`; the dev server's render logged no "Captions skipped".
- Click: parsed by ffmpeg; envelope 0ms −18 dB, 60ms −24 dB, silent after ~90ms.
- Localhost render of `7tsAnroKzrM` "Sasa (29)… Part 1/7" (128.2s, plays, 1080x1920): main part = 4:5 band over blur with burned-in captions ("juta per bulan."); hook = headline "GAJI 15 JUTA TAPI NOL / TABUNGAN DI USIA 29 / KARENA HARUS SETOR 10 / JUTA KE ORANG TUA. (yellow) / APAKAH INI WAJAR?" over the gradient; click-clack at 10.98s/11.04s in the cut; temp `.ass` files removed.
- First render showed the speech captions behind the headline (same height). Fix: the hook gets its own captions file (`_hookcap.ass`, `marginBottom` 900). Re-render: hook frames at 1.5s/3s/6s show the speech captions above the headline, headline lines intact, yellow line, gradient; 128.2s, plays.

## Known leftovers
- The headline uses Liberation Sans Bold (the reference's font is heavier); the user can pick a font later.
- No `@handle` pill under the headline (the reference shows the clipper's own handle).
- Captions in Docker were not re-checked in this round (localhost only, as the user asked).

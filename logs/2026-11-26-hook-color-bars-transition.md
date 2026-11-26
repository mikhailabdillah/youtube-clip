# Color-bars transition between the hook and the clip

**Type:** feature (render)

## What changed and why
The hook (games) cut straight into the full clip, so the jump back looked like a glitch. Following a reference Short the user shared (`DocyPBP5uoQ`: at 8.5s it holds SMPTE color bars for ~0.5s with a ~1 kHz tone, measured in the browser via frame luminance and a Web Audio analyser), the render now plays: hook → 0.5s of `smptehdbars` color bars with a 1 kHz `sine` beep → full clip. All generated inside the same single ffmpeg encode; no asset files.
- Bars are made at the output size (1080x1920, or the even source size for `original`), so `concat` gets matching frames; `setsar=1` on every segment; audio normalized to 48 kHz stereo with `aformat` so the beep and the clip concat cleanly.
- `HOOK_TRANSITION_SECONDS = 0.5` in `video-processor.util.ts`.

## Files touched
- `backend/src/modules/render/video-processor.util.ts` (`withHook`, `HOOK_TRANSITION_SECONDS`, hook takes the source `frame`)
- `backend/src/modules/render/video-processor.service.ts` (passes `frame`)
- `backend/test/captions-analysis.test.ts` (TC-28 graph assertions)

## Docs updated
Technical spec §3.4 (hook), PRD FR-7.6, AC-7.8, TC-28.

## Verification
- `pnpm test` (50 pass), `pnpm typecheck`, `pnpm build`.
- Synthetic 30s 1280x720 source with 44.1 kHz stereo: all four layouts encode, each 38.5s (8s hook + 0.5s bars + 30s), audio and video the same length; frames at 7.9–8.15s are the bars; 1 kHz band −24 dB during the bars.
- Real render via the app (`9jFxIQ7AWcA` "Clutch Ace", blur_bg): 59.5s h264 1080x1920 yuv420p + aac, plays in the browser (`error === null`); frame strip shows hook → bars → clip; 1 kHz band −24 dB at the bars vs −47 dB in the clip.

## Known leftovers
- The beep is a fixed 1 kHz at −18 dBFS (sine default); no loudness matching to the clip.
- Captions with a hook + transition not checked locally (no libass in Homebrew ffmpeg).

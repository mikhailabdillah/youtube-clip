# Hook switch per clip, hook headline moved up, auto-dubbed videos read in their own language

**Date:** 2026-12-15
**Type:** feature + fix

## What changed and why

1. **Hook headline like the user's reference.** The headline (and its channel pill) was kept only 40px off
   the bottom of the 1920px frame, under the caption and buttons TikTok/Reels draw there. A first pass kept
   it above the bottom 7%; the user wanted it higher with a large empty bottom and sent a reference frame
   (condensed bold headline, clear gap, pill around 81% of the height). Now:
   - above the bottom 19% (`HOOK_BOTTOM_SHARE`, y 1555): a 3-line headline + pill moved ~290px up;
   - `Arial Narrow` bold (in Docker fontconfig maps it to Liberation Sans Narrow, which bookworm's
     `fonts-liberation` ships; not rendered in Docker yet) at 7.4% of the width, balanced lines of <= 20
     characters, 2.5px outline; pill label stays `Liberation Sans` (its width is estimated for that font),
     at 4% of the width, 0.8 x the headline size below it;
   - when a tall headline starts above the black area, the opaque dark rectangle (and the gradient over it)
     moves up with it, so the text never sits on bright video.
   - **Symbols:** the headline cleaner kept most punctuation but not `/`, so a chapter-title caption showed
     as `AI: BUBBLE ATAU PELUANG? (PART 1 3)`. A first fix made it letters and numbers only like the captions;
     the user then asked to keep the caption exactly as written. `hookTitleText` now removes only hashtags
     and emoji/pictographs and keeps all punctuation: `AI: BUBBLE ATAU PELUANG? (PART 1/3)`. Burned-in
     captions keep their letters-and-numbers rule (2026-12-09).
2. **Hook on/off per clip.** In the analysis checklist, each row's "Hook: mm:ss (Ns)" pill is now a button
   (`aria-pressed`). Off ("Hook off"), the render request leaves out `hookStart`/`hookEnd`/`hookTransition`
   for that clip, so it renders as the clip alone (no hook, no headline; the channel pill goes to the top as
   for any hookless clip). The switch is keyed by moment, so the same clip in Recommended and All parts
   shares it; it resets when a new analysis loads. No backend change: the render DTO already treats the hook
   as optional.
3. **Finance video with no hooks (bug).** Root cause: `2Bw2W8qjvoQ` is auto-dubbed by YouTube. yt-dlp lists
   one `-orig` caption track and one audio track per dub (Arabic, Bengali, ...), and the uploader tagged the
   video `en-US` while the original track's captions are keyed `en` (they are the real Indonesian speech).
   - `listCaptionLanguages` only matched `en-US` exactly, found nothing, and kept the list's first key: `ar`.
     The analysis read the Arabic dub's captions; when that download hit a bot check, Whisper ran instead.
     Fix: fall back to the base code (`en-US` -> `en`).
   - Whisper's audio download used `-f wa/ba/b`; `wa` (worst audio) is a dubbed track (`233-0`, Arabic), so
     Whisper transcribed the Arabic dub (`data/transcripts/2Bw2W8qjvoQ.vtt` is Arabic). Fix:
     `WHISPER_AUDIO_FORMAT = "wa[language_preference>=10]/wa/ba/b"` (yt-dlp ranks the original track 10).
   - The Arabic transcript has none of `.!?`, so `buildSentences` split only on pauses, Whisper cues have
     none, and `pickTalkHook` found no 6-13s window: 0 of 50 Finance clips had a hook (and so no hook
     preview). The podcast_talk run of the same video had hooks only because that time the Arabic captions
     downloaded (punctuated).
   - The clip render's audio was never affected: its selector (`ba[ext=m4a]...`) already picks the original
     track (`140-20`, checked with yt-dlp).

## Files touched
- `backend/src/modules/captions/caption-builder.util.ts`: `hookTitleText` keeps punctuation, `HOOK_BOTTOM_SHARE`, font, size, wrap, gap and dark area in `buildHookTitleAss`; base-code match in `listCaptionLanguages`
- `backend/src/modules/captions/captions.service.ts`: `WHISPER_AUDIO_FORMAT`
- `backend/test/captions-analysis.test.ts`: TC-33 / TC-35 positions, tall-headline case, auto-dubbed language list
- `frontend/src/main.js`, `frontend/src/style.css`: hook switch

## Docs updated
- `docs/technical_architecture_data_specification.md`: hook headline layout, transcript language, Whisper audio selector
- `docs/product_requirements_document_prd.md` (FR-7.9), `docs/acceptance_criteria.md` (AC-7.11), `docs/test_cases_specification.md` (TC-33, TC-35)

## Verification
- `pnpm test` 75/75, `pnpm typecheck`, `pnpm build` clean.
- yt-dlp on `2Bw2W8qjvoQ`: old `wa/ba/b` -> `233-0` (Arabic dub); new selector -> `249-drc` (original). On
  `r3r5n8yzIB4` (not dubbed) -> `233-1` (original). The `en-orig` captions of `2Bw2W8qjvoQ` are Indonesian
  and punctuated.
- Browser (`pnpm dev`, scratch `OUTPUT_DIR` and a copy of `data/analyses`): on `r3r5n8yzIB4`, clicking a
  row's hook pill set it and its twin in All parts to "Hook off" without unticking the row; the render
  request held no hook fields for that clip and kept them for the other. The render itself could not finish:
  YouTube refused the slice download (403) with the installed yt-dlp 2026.11.23 (2026.12.12 is out).
- Headline: the `.ass` for the reference's text, `AI: Bubble atau Peluang? (Part 1/3)` and a 5-line
  headline, each with the `@nizarmonza` pill, burned over a real frame with ffmpeg-full (libass) and compared
  with the reference: condensed text, yellow second-to-last line, gap, pill, empty bottom ~19%.

## Known leftovers
- Saved data made before this fix stays wrong until redone: `data/transcripts/2Bw2W8qjvoQ.vtt` (Arabic)
  and its saved analyses in `data/analyses/2Bw2W8qjvoQ.json` (analyze with refresh). The transcript file is
  reused as long as it exists, so it must be deleted for Whisper to run again.
- A transcript without any sentence punctuation and without pauses still yields no talk hook (only the
  Most Replayed fallback).

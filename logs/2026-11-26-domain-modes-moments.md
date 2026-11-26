# Domain-aware recommendations: moments for sports/games/music, Auto domain fix, News and Music domains

**Type:** feature + bug fix (analysis)

## What changed and why
**Bug: Auto picked the wrong domain.** `classifyDomain` gave the YouTube category only 4 points while transcript keyword density was unbounded, and the finance list (3–4× longer than the others) was full of everyday Indonesian words (`juta`, `ribu`, `uang`, `duit`, `gaji`, `modal`, `bisnis`). A football video mentioning a transfer fee, or a podcast talking about salaries, came out as `finance`. Ambiguous words (`main`, `push`, `match`, `score`, `story`, `data`, `app`) matched unrelated videos.
Fix: domain-specific keyword lists only; category `8` for Sports/Gaming/Music, `3` for others; meta hits capped at 4, transcript at 6. With Gemini, a cheap text-only call picks the domain first (cached per video, checked against `DOMAINS`); the keyword classifier is the fallback.

**Football/game clips were cut like a podcast.** Any video without creator chapters got Gemini chapters split into 40s parts, so a match became "topics" with summaries of the commentary. The domain was decided after that, so it could not change the cut.
Now the domain is decided first and each domain has a mode (`DOMAIN_RUBRICS[d].mode`):
- `topic` (finance, tech, news, podcast_talk, education, entertainment): unchanged (chapters, whole-chapter parts).
- `moment` (sports, games, music): one clip per event, no chapters or parts. Gemini watches the video (`findMoments`, 1 fps ≤ 30 min) and returns events with label, description and score; `sanitizeAiMoments` validates them; each clip is the domain window around the event (sports 15s/20s, games 12s/13s, music 10s/20s). Gemini's scores stand (text refinement skipped). Without Gemini, or if it fails, heatmap/chat peaks are re-cut to the window.

**New domains:** `news` (News & Politics was lumped into podcast_talk) and `music` (moment mode).

New `source: "moments"` (UI badge "AI Moments (Gemini)"); render needs no change (label → filename).

## Files touched
- `backend/src/modules/analysis/`: `analysis.types.ts` (DOMAINS, `RecommendMode`), `analysis.util.ts` (rubrics, classifier, Pass 1 takes a decided taxonomy, no thought re-cut in moment mode, moment scores kept), `analysis.service.ts` (domain first, moment/topic branches, caches), `gemini.service.ts` (`classifyDomain`, `findMoments`), new `moments.util.ts`, `ai-chapters.util.ts` (export `cleanText`)
- `backend/src/modules/detection/detection.types.ts` (`"moments"` source)
- `backend/test/captions-analysis.test.ts` (TC-24, TC-25, TC-26; fake Gemini gains the new calls)
- `frontend/index.html`, `frontend/src/main.js` (Music, News / Politics options; moments badge)

## Docs updated
PRD FR-7.4/7.5/7.6, AC-7.6/7.7, technical spec (flow, types, taxonomy, mode), TC-24–26.

## Verification
- `pnpm test` (47 pass), `pnpm typecheck`, `pnpm build`.
- Browser, `KreUik6uD50` (Persija vs Persib, 16 min): Auto · Sports. First run Gemini returned 503 (overloaded) → 2 heatmap peaks (both goals), 35s each, no parts. Second run Gemini moments: "Gol Alexander 41'", "Gol Balsa 81'", "Gol Mamut 90'+4'" plus saves and chances, match summary "…2-1 victory for Persija". Rendered "Gol Alexander 41'": h264 1080x1920 yuv420p + aac, `<video>` plays.
- `GCWkjdE8TQw` (10 min Valorant): Auto · games, 8 "ACE" moments of 25s, "AI Moments (Gemini)".

## Known leftovers
- Gemini spells player names from the commentary and may spell the same player two ways ("Mamut"/"Mahmut"). Labels are not grounded (there is no text to check them against when Gemini watches the video).
- Without Gemini, moment labels are "Highlight #n" (no caption-based "GOOOL" detection).
- Gemini watching a long video costs more tokens than the transcript-only chapter call; videos over 30 min drop to 0.25 fps, so very short events may be missed there.
- Filenames keep the spec'd `_part-1_` suffix for moments.

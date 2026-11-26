# 2026-11-26: Gemini chapters for videos without chapters, Gemini captions for videos without subtitles

**Type:** Feature + config fix
**Docs touched:** PRD FR-6.5 / FR-7.5, acceptance criteria AC-6.6 / AC-6.7 / AC-7.5, test cases TC-22 / TC-23, technical spec (flow 1.1a, `AnalyzeResult`, §3.9 default model, new §3.10), runbook and `README.md` (Gemini env), `AGENTS.md` (analysis module, Gemini rule), `.env.example`

## What changed and why
The Gemini integration was used only to refine scores. It now also covers the two gaps that made videos clip badly.

### Videos with no creator chapters
- **When it runs:** a Gemini key is set and detection found no creator chapters (heatmap, live chat, or "The videos doesnt have metadata yet"). Gemini then writes the chapters (`GeminiService.generateChapters`).
- **Input:**
  - **With subtitles:** the transcript, in ~15s lines prefixed `[HH:MM:SS]`, so it can only pick timestamps that exist.
  - **Without subtitles:** the public YouTube URL (0.2 fps, low media resolution).
- **Sanitizing (`ai-chapters.util.ts`, `sanitizeAiChapters`):**
  - valid timestamps only;
  - starts at least 30s apart, the first one at 0;
  - each chapter ends where the next one starts;
  - at most 40 chapters;
  - single-line titles and summaries.
- **After that:** the chapters go through `buildClipsFromChapters` and Pass 1 like creator chapters, so the clips are split at finished thoughts, scored, and recommended. Heatmap heat still feeds the scores.
- **Summaries:** Gemini's chapter summaries replace the extractive ones when they pass `verifyGroundedClaims`.
- **Caching:** chapters are cached per video, so changing the cut duration or domain does not call Gemini again.
- **API:** `AnalyzeResult` gains `chaptersBy` (`"creator"`, `"gemini"`, or null) and `aiCaptions`. The UI badge reads "AI Chapters (Gemini)".
- **When Gemini fails:** the old heatmap/chat/empty result is returned unchanged.

### Videos with no subtitles
- **When it runs:** a Gemini key is set and `getCues` finds no track in the requested language. Instead of rendering uncaptioned, each clip is transcribed.
- **Audio:** the renderer extracts the clip's audio from the slice it already downloaded (32 kbps mono AAC, ~4 KB/s, deleted afterwards) and sends it inline (`GeminiService.transcribeAudio`).
- **Cue format:**
  - Gemini returns sentence segments.
  - `sanitizeTranscribedCues` clamps them to the clip, removes overlaps and micro-cues, and splits them into cues of at most 7 words.
  - Asking Gemini for short phrases directly gave worse timing, so the splitting is done on the server.
- **Job log:**
  - New render stage "transcribing audio with Gemini for captions".
  - A failed transcription logs a line and renders that clip uncaptioned.
- **UI:** the caption panel says Gemini will transcribe when the video has no subtitles.

### Gemini model defaults
- `gemini-flash-latest` (the old default) now returns 404 for this key. Pass 2 had been failing silently on fresh setups.
- The default is now `gemini-3.5-flash-lite`.
- **New `GEMINI_TRANSCRIBE_MODEL`:** also defaults to Flash Lite. On the same 40s clip, Flash Lite kept segments within ~1s of the creator subtitles, while `gemini-3.5-flash` drifted 3–5s early.

## Files
- **New:** `backend/src/modules/analysis/ai-chapters.util.ts`
- **Changed:**
  - analysis: `analysis.service.ts`, `analysis.types.ts`, `analysis.controller.ts`, `gemini.service.ts`, `analysis.module.ts` wiring via `app.module.ts`
  - captions: `caption-builder.util.ts`
  - render: `render.service.ts`, `render.module.ts`, `video-processor.service.ts`, `video-processor.util.ts`
  - other: `common/config/config.ts`, `frontend/src/main.js`, `backend/test/captions-analysis.test.ts`, docs listed above

## Verification
- **Checks:** `pnpm test` 44/44 (new: TC-22 ×2, TC-23 ×2); `pnpm typecheck` and `pnpm build` clean.
- **Live Gemini, transcript chapters:** `7tsAnroKzrM`, 90 min.
  - `gemini-3.5-flash`: 15 chapters in 33s.
  - `gemini-3.5-flash-lite`: 14 chapters in 20s.
  - Both sets of boundaries closely match the creator's own chapters.
- **Live Gemini, URL chapters:** `0kP71mTQW2Y`, 18 min, no transcript given: 4 chapters in 16s on Flash Lite. Boundaries are coarser (round minutes).
- **Browser (`pnpm dev`, temp `OUTPUT_DIR`):** `bWp6V92qLxE` (10 min, heatmap only, no chapters) showed:
  - "AI Chapters (Gemini)" with 2 chapters and English summaries;
  - domain `education`;
  - 6 recommended clips, "Scored by Gemini".
- **Docker (separate image on :3002, temp clips mount, user's container untouched):**
  - Rendered a 40s clip with captions requested in `ja`, which has no track (YouTube also answered 429).
  - The log showed the Gemini fallback and a 4s transcription.
  - Frames at 3/12/25/35s show yellow captions that match the video's own on-screen text.
  - ffprobe: H.264 High yuv420p 1080x1920 + AAC. It plays in the browser (`video.error === null`). No `_audio.aac`, `.ass` or `_raw.mp4` left.
  - The test container and image were removed.

## Known leftovers
- **Gemini availability:** `gemini-3.8-flash` (set in the local `.env`) and `gemini-3.5-flash` returned 503 "high demand" for most of the session, and `gemini-3.7-flash` returned 504/500. Every failure falls back cleanly, but with 3.8 configured, Gemini features mostly won't run until demand drops.
- **URL chapters:**
  - work only for public videos;
  - cost ~45 tokens/s of video (~490k tokens for 3h);
  - have coarser timestamps than transcript chapters.
- **Poller:** the poller (`pnpm daemon`) still uses detection only. It gets Gemini captions (render path) but not Gemini chapters.
- **Long clips:** captions for clips over ~1 hour (inline audio > 15 MB) are skipped with a log line.
- **Summary language:** Flash Lite sometimes writes chapter summaries in the video's language instead of English.

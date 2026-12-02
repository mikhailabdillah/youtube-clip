# Whisper transcript for videos without subtitles

**Type:** feature (fixes flat scoring on fresh uploads)

## Problem
A video with no subtitle track yet (just uploaded, auto-captions not ready) had no transcript. Pass 1 had nothing to score on, so every part came back `50/100` with "No transcript available". Summaries and finished-thought cuts were empty too, and captions depended on Gemini transcribing each clip at render time.

## What changed
- `CaptionsService.transcribeVideo(videoId, duration)`: returns the saved transcript `data/transcripts/<videoId>.vtt` if one exists. Otherwise it downloads the smallest audio track (`yt-dlp -f wa/ba/b`, audio only on purpose because this is a transcript, never a clip), converts it to 16 kHz mono WAV, and runs `whisper-cli -l auto --max-len 40 --split-on-word -ovtt`. The `.vtt` is saved and parsed with the existing `parseVtt` + `cleanCues`. It is off when the `WHISPER_MODEL` file is missing (default `data/models/ggml-large-v3-turbo-q5_0.bin`) or the video is over 90 minutes. Concurrent analyses of one video share a single run. A failure is logged and not saved.
- Analysis: when the video has no subtitle track, it uses the Whisper cues, so Pass 1, Gemini chapters and refinement all get text. New result field `whisperCaptions`.
- Render: when there is no subtitle track, it uses the saved transcript (`savedTranscript`, which never transcribes) before the Gemini per-clip fallback.
- UI caption note: "Captions come from the Whisper transcript of its audio."
- Chose whisper.cpp over the Python `openai-whisper` (and the linked Subtitle-Generator-AI repo, which wraps it). `whisper-cli` is already installed as a dependency of Homebrew's `ffmpeg-full`, runs on Metal, needs no Python or torch, and writes VTT that the existing parser reads.

## Files
`backend/src/common/config/config.ts`, `backend/src/modules/captions/captions.service.ts`, `backend/src/modules/analysis/{analysis.service,analysis.controller,analysis.types}.ts`, `backend/src/modules/render/render.service.ts`, `frontend/src/main.js`, `backend/test/captions-analysis.test.ts`.

## Docs
README (prerequisites, model download, `WHISPER_MODEL`), `.env.example`, AGENTS.md, PRD FR-6.6, AC-6.8, tech spec §3.8/§3.10 + `AnalyzeResult`, runbook §1.1, TC-38.

## Verification
- `pnpm test` (71 pass), `pnpm typecheck`.
- Manual run on `bLT3c2Ak6ck` (59 min, Indonesian, no subtitles), M2, large-v3-turbo q5_0: about 8 min for the full audio. The transcript reads well. A 5-min slice took 33 s with beam 5 and 30 s greedy (not worth changing). The outro music came out as about 24 repeated "Sampai jumpa." lines, which `cleanCues` collapses into one cue.
- Live in the UI (scratch `OUTPUT_DIR`/`ANALYSIS_DIR`): re-analyzing `bLT3c2Ak6ck` took about 7 min of Whisper and then gave 12 Gemini chapters with 43 parts scored 45–91 (before: all 50). A rendered 50s part has the Whisper captions burned in (H.264 High yuv420p 1080x1920 + AAC) and plays in the browser.

## Known leftovers
- The analyze request waits for Whisper with only a spinner (about 1 min per 7–8 min of video). Moving analysis into a job with progress (like renders) would fix that.
- Videos over 90 min (streams) skip Whisper.
- The Docker image has no whisper.cpp, so Whisper is off there.
- No VAD: long silence or music can still produce hallucinated lines.
- Saved analyses made before this change still show 50/100 until **Re-analyze**.

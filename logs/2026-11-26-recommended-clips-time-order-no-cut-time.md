# Recommended clips in time order, Cut Time removed, HH:MM:SS duration badge

**Type:** feature adjustment (UI + analysis ordering)

## What changed and why
- **Recommended clips are sorted by start time.** `pickRecommended()` still picks by score (same count, same overlap rule) but now returns the picks sorted by `clipStart` and ranks them `1..N` in that order. Score order made the list jump back and forth through the video; the score is still shown on each row. Rank also feeds the filename `clip_{N}_...`, so clip 1 is now the earliest clip.
- **Cut Time selector removed** from the Web UI (10s–60s / Full Chapter chips and the "Cut Range" note). The UI no longer sends `cutDurationSeconds`, so the backend uses its 40s default; the analysis already re-splits parts at finished thoughts. The API still accepts `cutDurationSeconds` (poller and API callers unchanged).
- **Video duration badge** shows `HH:MM:SS` (e.g. `02:20:30`) via the existing `formatSeconds()`; `formatDurationSummary()` was removed.

## Files touched
- `backend/src/modules/analysis/analysis.util.ts`, `analysis.types.ts`
- `backend/test/captions-analysis.test.ts` (time-order assertions in TC-18/TC-19)
- `frontend/index.html`, `frontend/src/main.js`, `frontend/src/style.css`

## Docs updated
PRD (FR-1.3, FR-2, FR-3.1, FR-7.2, Mode A), acceptance criteria (AC-2.2, AC-2.5, AC-7.2), technical spec (§3.8 Recommended, AnalyzeResult, API table), test cases (TC-18, TC-19).

## Verification
- `pnpm test` (44 pass), `pnpm typecheck`, `pnpm build`.
- Browser (`OUTPUT_DIR` in a temp dir): `0iMvTIxFRPk` → badge `00:03:15`, no Cut Time chips, recommended clips `00:00:40`, `00:01:19`, `00:01:52` ranked #1–#3 with scores 66/66/87. Rendered one clip: h264 High 1080x1920 yuv420p + aac, `<video>` plays (`error === null`, `videoWidth 1080`).

## Known leftovers
- Full Chapter mode is no longer reachable from the UI (API only).

# Saved analyses: a pasted link is analyzed once

**Type:** feature (analysis, UI)

## What changed and why
The user wanted analyses kept locally so the Saved Library opens without fetching again, and a pasted link checked against what was already analyzed. Before, results lived in a 15-minute in-memory cache, and even a hit only came after the yt-dlp detection call.
- **Store:** `AnalysisService` writes every result with clips to `ANALYSIS_DIR/<videoId>.json` (default `data/analyses/`, gitignored with `data/`), one entry per `cutDuration | domain` with `savedAt`. Plain JSON files, no database: the library already works this way (`meta.json`).
- **Lookup first:** the video ID comes from `resolveInput` (or the channel's latest video) and the file is checked before yt-dlp or Gemini run, so `youtu.be/…`, `watch?v=…` and a bare ID all hit the same entry, also after restarts. The result then carries `savedAt`.
- **Refresh:** `POST /api/v1/videos/analyze` takes `refresh: true` to fetch again and overwrite the entry. The UI shows a "Saved <date>" badge and a Re-analyze button.
- **Library:** clicking a Saved Library card now also loads that video's analysis into the preview (from the saved copy), so more clips can be rendered without a fetch.
- The in-memory result cache was removed (the file replaces it). Gemini part caches and the detection cache are unchanged.
- Empty/failed results are not saved (metadata may appear later); a write error only logs.

## Files touched
- `backend/src/common/config/config.ts` (`analysisDir`), `backend/src/modules/analysis/analysis.service.ts`, `analysis.types.ts` (`savedAt`), `dto/analyze.dto.ts` (`refresh`)
- `frontend/index.html`, `frontend/src/main.js`
- `backend/test/captions-analysis.test.ts` (TC-36; `fakeAnalysis` now uses a temp folder)

## Docs updated
Technical spec (§3.9, `AnalyzeResult`, API table), PRD FR-7.11, AC-7.13, TC-36, README env table, AGENTS.md layout.

## Verification
- `pnpm test` (68 pass), `pnpm typecheck`, `pnpm build`.
- Localhost with scratch `OUTPUT_DIR`/`ANALYSIS_DIR`: first library click on `7tsAnroKzrM` fetched (~1 min) and saved; after a reload the same click showed it in 85 ms with "Saved …"; pasting the `youtu.be` link also came from the file; a library clip still played (`video.error === null`, width 1080).

## Known leftovers
- Saved analyses never expire; heatmap or chapter changes on YouTube need Re-analyze.
- Deleting clips from the library keeps the saved analysis (it is in `data/`, not `clips/`).
- Re-analyze was not clicked in the live check (covered by the unit test). Within 15 minutes of the last fetch it reuses the detection and Gemini caches.
- Videos rendered before this change get their analysis saved on the first library click (one fetch).

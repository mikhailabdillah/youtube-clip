# Gemini model fallback on 503

**Type:** fix / feature

## What and why
Gemini calls kept failing with `503 This model is currently experiencing high demand`. 503 is per model: on 2026-11-26 every full Flash model we probed (`gemini-3.5/3.6/3.7/3.8-flash`) returned 503 while the Lite models (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`) answered. `gemini-2.5-flash` and `gemini-2.5-flash-lite` return 404 (retired). Each call used one model with no retry (the SDK only retries when `retryOptions` is set), so one overloaded model meant no Gemini at all.

- `GEMINI_MODEL` and `GEMINI_TRANSCRIBE_MODEL` now take a comma-separated list, primary first (reorder to switch the primary). Single values still work.
- `withModelFallback` (in `gemini.service.ts`) tries each model in order; 404/429/500/502/503/504 move to the next one, other errors stop. Each model also gets one SDK retry (`retryOptions: { attempts: 2 }`).
- All five Gemini calls (refine, chapters, domain, moments, transcription) go through it. The final failure still falls back to the non-Gemini path as before.
- Defaults: `gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash` and, for captions, `gemini-3.5-flash-lite,gemini-3.1-flash-lite`.

## Files
- `backend/src/common/config/config.ts` (`geminiModels`, `geminiTranscribeModels`, `modelList`)
- `backend/src/modules/analysis/gemini.service.ts` (`withModelFallback`, `generate`)
- `backend/test/captions-analysis.test.ts`
- `.env.example`, `README.md`, `docs/local_setup_deployment_runbook.md`, `docs/technical_architecture_data_specification.md`

## Verified
`pnpm test` (new `withModelFallback` test), `pnpm typecheck`. Probed the live API with the configured key to pick defaults (statuses above).

## Leftovers
- A repo `.env` with a single `GEMINI_MODEL` value overrides the default list: add fallbacks there.
- `gemini-3.1-flash-lite` caption timing accuracy is not measured.
- No non-Google provider backup: video watching (chapters/moments from the YouTube URL) is Gemini-only.

# 2026-11-25: Remove the CLI, update yt-dlp

**Type:** Feature removal + environment update
**Docs touched:** PRD, acceptance criteria, technical spec, runbook, `README.md`, `AGENTS.md`, `.env.example`

## Removed: single-VOD CLI
- Deleted `src/test-single-vod.ts` and the `test:vod` script in `package.json` (also the stale `dist/test-single-vod.*` build output).
- The app now has two modes: **Mode A** is the Web UI (`pnpm start`) and **Mode B** is the channel poller (`pnpm run daemon`).
- Docs no longer mention a CLI. `AC-1.1` now covers Web UI input only, and `CROP_MODE` is described as the daemon default.

## Updated: yt-dlp
- `brew upgrade yt-dlp`: 2026.10.26 → **2026.11.23** (deno 2.9.8 unchanged).
- The `n challenge solving failed: Some formats may be missing` warning is gone. On `7tsAnroKzrM`, the selector now picks `616+251` (1080p VP9 + Opus) with no warnings.
- This removes the trigger behind the audio-only clips (see `2026-11-25-video-playback-fix-and-docs-alignment.md`). The `ffprobe` guard stays in place for the next time YouTube changes something.

## Verification
- `tsc` build clean; `pnpm test` 13/13 pass.
- A test render with the new yt-dlp (to a temp `OUTPUT_DIR`) produced H.264 High `yuv420p` + AAC at 1080x1920.
- `grep` finds no remaining `test:vod`, `test-single-vod` or `CLI` references outside `logs/`.

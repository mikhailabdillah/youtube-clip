# CLAUDE.md

@AGENTS.md

## Claude Code notes
- Before finishing a task: run `pnpm test` and `pnpm typecheck` (plus `pnpm build` when the frontend changed), then add or update the `logs/` entry and any `docs/` file your change made stale.
- For UI or playback changes, verify in the browser: run `OUTPUT_DIR=<temp dir> pnpm dev` (open http://localhost:5173), render a short clip, and check that the `<video>` actually plays (`video.error === null`, `videoWidth > 0`). Never write test renders into the user's `clips/`.
- To check an output file: `ffprobe -v error -show_entries stream=codec_type,codec_name,profile,pix_fmt,width,height -of compact <file.mp4>`

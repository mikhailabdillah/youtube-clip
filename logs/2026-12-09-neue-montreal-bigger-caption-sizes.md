# Caption default: Neue Montreal, bigger sizes

**Type:** feature adjustment

## What changed and why
- The default caption font is now `Neue Montreal` (added to `SUPPORTED_CAPTION_FONTS`, first in the font picker). The other five fonts stay.
- Caption sizes moved up: the old Large (80px) is now the smallest. The chips are Normal `80` (default), Large `96` and Extra large `112` on the 1080x1920 canvas. Small (48) and Medium (64) are gone. The DTO clamp (24–160) did not change.
- Neue Montreal is not packaged in Debian or Homebrew. When it is missing where ffmpeg runs, fontconfig falls back (Verdana on this Mac). Install the font's OTF/TTF (macOS: `~/Library/Fonts`) to get it in renders. The browser preview stack also tries `PP Neue Montreal` (the family name used by newer Pangram Pangram releases), then Helvetica Neue.

## Files touched
- `backend/src/modules/captions/captions.types.ts`
- `frontend/index.html`, `frontend/src/main.js`
- `backend/test/captions-analysis.test.ts`

## Docs updated
PRD FR font/size lines, AC-6.2/AC-6.3, tech spec (`CaptionStyleOptions`, Docker fonts note, validation), test case spec TC-12 input, runbook libass note, README font row.

## Verification
- `pnpm test` (71 pass), `pnpm typecheck`, `pnpm build`.
- Browser: caption panel shows Neue Montreal selected and Normal/Large/Extra large chips (80/96/112) with Normal pressed.
- No clip rendered: the render path did not change; the `.ass` Style line is covered by the tests.

## Known leftovers
- The font is not bundled (license). The Docker image still falls back until its font file is added. If the installed family name is `PP Neue Montreal`, libass will not match `Neue Montreal` and falls back.

# Ready-to-post caption for every clip

**Type:** feature (analysis, render, UI)

## What changed and why
The user wanted a caption to post with each short. Every clip candidate now has `postCaption`: one punchy line in the video's language plus 3–5 hashtags ending in `#shorts`.
- **Gemini, no extra calls:** the existing `refine` (topic domains) and `findMoments` (sports/games/music) responses gain a `caption` field. Gemini text stays untrusted: `cleanPostCaption` (single line, no control characters, ≤ 300 chars) on everything; refined captions must also pass `verifyGroundedClaims`, else the fallback stays.
- **Fallback (`buildPostCaption`)**, for every Pass 1 candidate: clip label (or video title) + domain hashtag + up to 2 topic keywords + `#shorts`.
- **Uncaptioned parts:** Gemini only scores a subset, so the other parts of a recommended chapter used the generic fallback with weak keyword tags (`#badan #hilang`). They now keep their own title but borrow the hashtags Gemini wrote for another part of the same chapter.
- **Render/library:** the render DTO re-cleans `postCaption` (it comes from the browser) and drops non-strings; it is saved in `meta.json`. The clip card shows the caption with a Copy button; `copyText()` falls back to `execCommand("copy")` because `navigator.clipboard` is missing on plain-http origins (e.g. the app opened from another machine).

## Files touched
- `backend/src/modules/analysis/`: new `post-caption.util.ts`; `analysis.util.ts` (fallback in Pass 1), `moments.util.ts`, `gemini.service.ts` (schemas + prompt), `grounding.util.ts` (grounded caption, chapter hashtags), `analysis.types.ts`
- `backend/src/modules/detection/detection.types.ts`, `library/library.types.ts`, `render/dto/render.dto.ts`, `render/render.service.ts`
- `frontend/src/main.js`, `frontend/src/style.css`
- `backend/test/captions-analysis.test.ts` (TC-29)

## Docs updated
Technical spec (ClipCandidate, §3.9 post captions), PRD FR-7.8, AC-7.10, TC-29.

## Verification
- `pnpm test` (51 pass), `pnpm typecheck`, `pnpm build`.
- Localhost: `0kP71mTQW2Y` → domain news, 10 recommended clips, Gemini captions in Indonesian with topical hashtags; uncaptioned Part 2/3, 3/3, 2/2 got their chapter's Gemini hashtags. `9jFxIQ7AWcA` → rendered "Random Ace" (56.5s with hook, 1080x1920, plays); card shows "The most accidental ace you will ever see. #valorant #ace #luck #shorts"; a real click on Copy → "Copied"; caption present in `/api/clips`.

## Known leftovers
- The copied clipboard contents could not be read back in the test browser (permission); only the button state was checked.
- Gemini wrote the game caption in English (the stream is English), the news ones in Indonesian, as asked; there is no language override.
- Clips rendered before this change have no caption (no backfill).

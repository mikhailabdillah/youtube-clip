# Recommended clips: complete chapters, not lone parts

**Type:** feature adjustment (analysis)

## What changed and why
Recommended clips were picked per candidate, so a long chapter split into parts could show "Langkah 1 … (Part 1/2)" with no Part 2/2 when Part 2 scored lower (seen on `0kP71mTQW2Y`: Langkah 1 and Langkah 2 each showed only Part 1).

`pickRecommended()` now picks **topics** (a chapter, or one heatmap/chat peak) by their best part's score and recommends **every part** of a picked chapter, weak parts included:
- Same thresholds, counted per topic: always `TOP_N_CLIPS` topics, then every other topic scoring ≥ 70 while the clip total stays within `MAX_RECOMMENDED_CLIPS` (10). A topic that would go past the cap is skipped and a smaller one may still fit.
- The winning part keeps its snapped/refined range; a neighbour part it moved into is trimmed to its edge (dropped if under 3s).
- After Gemini refinement (which returns only a subset of candidates), the other parts come from Pass 1 (`applyRefinement` passes a `pool`).
- Signature: `pickRecommended(clips, minCount, { pool, maxCount, minScore })`.

## Files touched
- `backend/src/modules/analysis/analysis.util.ts`, `grounding.util.ts`
- `backend/test/captions-analysis.test.ts` (TC-17 now `topN: 1` and checks all parts; TC-18 expects the sibling part, trimmed; TC-19 adds the whole-chapter and cap cases)

## Docs updated
Technical spec (§3.8 Recommended, `AnalyzeResult`), AC-7.2, FR-7.2, TC-17/18/19.

## Verification
- `pnpm test` (44 pass), `pnpm typecheck`, `pnpm build`.
- Live `POST /api/v1/videos/analyze` on `0kP71mTQW2Y` (Gemini chapters + scoring): 10 recommended clips, every split chapter complete, e.g. "Langkah 2: kampanye publik" Part 1/2 (94) + Part 2/2 (69), "Pasal yang hilang" Parts 1–3/3. Frontend and render path unchanged, so no render re-check.

## Known leftovers
- The 10-clip cap now counts parts, so a video with long chapters gets fewer distinct topics. In that run "Langkah 1" was left out (Gemini scores vary between runs).

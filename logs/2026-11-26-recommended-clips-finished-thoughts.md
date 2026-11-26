# 2026-11-26: More Recommended Clips, clips end on finished thoughts, cleaner reasons

**Type:** Bug fix + behavior change
**Docs touched:** PRD FR-7.2 / new FR-7.2a, technical spec §3.1 and §3.8 (and the `recommendedClips` type comment), acceptance criteria AC-7.2 / new AC-7.2a, test cases TC-19–TC-21, `README.md` (`TOP_N_CLIPS`)

## Symptoms (reported on `0kP71mTQW2Y`, an Indonesian commentary video with 19 chapters)
1. The Recommended Clips list always had exactly 3 clips.
2. Clips stopped mid-conversation. Example: "Langkah 2: kampanye publik (Part 1/3)" cut at 16:21, right after "…tetap mesti diperjuangkan." and before "Tapi kita juga punya ini."
3. Reasons showed filler and internal labels: `Topic: adalah, bersama, dijawab • Clean sentence finish • Dense speech`.

## Root causes
1. `pickRecommended(clips, TOP_N_CLIPS)` with `TOP_N_CLIPS=3`. Heatmap/chat detection was also capped at 3 peaks.
2. Chapter parts were fixed `D`-second windows. The ≤ 2s edge snap only looked for a cue ending in punctuation or a ≥ 0.3s gap. This video's creator subtitles have 0.01s gaps and sentences that end mid-cue, and a sentence end is not the end of a thought ("Tapi …" carries on).
3. Chapter keywords were raw word frequency, so a word said once in a 12s chapter ("dijawab") or common filler ("adalah") became a "topic". The two labels were scoring signals that were shown in the UI.

## What changed
- **`analysis/conversation.util.ts` (new):**
  - `buildSentences` splits cues into sentences on punctuation (word times interpolated inside a cue) and on ≥ 0.7s pauses.
  - `endQuality` rules a stop out after a question, a trailing comma or connector, or before a sentence that opens with a continuation word (`tapi`, `dan`, `karena`, `bukan`, `but`, `so`, …). It prefers new-point openers (`Nah,`, `Oke,`, `Pertanyaannya`) and real pauses.
  - `findThoughtEnd` and `splitAtThoughts` pick the best end in 0.75–1.5x the cut duration.
- **`detection/clip-builder.util.ts`:**
  - `buildClipsFromChapters` takes an optional `split` function.
  - The old fixed loop is now `splitFixed`. It is still the default, so detection and the poller are unchanged.
- **`analysis.util.ts`:**
  - **Fitting to thoughts:** with subtitles and a fixed cut duration, Pass 1 re-splits chapter parts at thought ends, and moves heatmap/chat clips to start on a sentence and end on a finished thought (`fitToThoughts`).
  - **Boundary score** uses the same sentence logic.
  - **`pickRecommended`** returns at least `TOP_N_CLIPS`, then every other non-overlapping clip with `clipScore ≥ 70`, up to `MAX_RECOMMENDED_CLIPS = 10`. Parts that share one boundary second don't count as overlapping.
  - **Keywords:**
    - The filler list is larger (Indonesian + English).
    - Chapter transcript keywords must be said ≥ 2 times, weighted by `ln(1 + chapters / chapters using the word)`.
  - **Reasons:**
    - `Clean sentence finish` and `Dense speech` are gone.
    - With no topic match, the reason quotes the clip's first ~10 words.
- **`analysis.service.ts`:**
  - passes `cutDuration` to Pass 1;
  - asks detection for up to 10 heatmap/chat peaks.
- **`gemini.service.ts`:**
  - asks Gemini for its best 10 candidates instead of the best `TOP_N_CLIPS`, so the score threshold decides the count;
  - asks it to keep clip ends on a finished thought.

## Verification
- `pnpm test`: 40/40. New: TC-19 (count), TC-20 (thought ends, built from the real video's sentence pattern, including a mid-cue sentence end), TC-21 (keywords/reasons).
- Real subtitles of `0kP71mTQW2Y` through `buildPass1Analysis` at 40s:
  - **Candidates:** 26 parts instead of 36.
  - **Recommended:** 10 clips instead of 3.
  - **"Kampanye publik" Part 1:** 15:39–16:31, ending after "…yang mendorong isu ini." Part 2 starts at "Nah, kalau kampanyenya jalan…".
  - **Reasons:** read like `Topic: kampanye, publik, undang`. The 12s "Siapa yang mau mulai?" chapter shows its opening words.
- Browser (`pnpm dev`, temp `OUTPUT_DIR`):
  - Pasting the link showed 10 Recommended Clips with the reasons above.
  - Rendering "Langkah 2: kampanye publik (Part 1/2)" gave a 52s clip that plays in the page: `video.error === null`, 1080x1920.
  - ffprobe: H.264 High `yuv420p` + AAC.
- Gemini (local `.env` key) failed during the check with 503 "high demand" and 504 deadline errors, with the old prompt too, so Pass 1 results were shown. The prompt now asks for the best 10 candidates (not every candidate), which keeps the response small.

## Known leftovers
- Parts now run 0.75–1.5x the chosen duration (30–60s at 40s), so the duration chip is a target, not an exact length.
- Unpunctuated auto-captions with no pauses form one long "sentence", so those videos fall back to the fixed cut.
- The burned-in caption at a clip's last frame can still show the start of the next sentence when the cut falls inside a cue (for example "…isu ini. Nah,").
- The poller (`pnpm daemon`) still renders fixed-length detection clips. It doesn't load subtitles before cutting.
- Not part of this fix: this political/legal commentary is classified as `entertainment`. The taxonomy has no news/politics keywords beyond the YouTube category.

# Word-by-word caption animation

**Type:** feature

## What changed and why
The user asked for burned-in captions animated like a reference podcast clip (YouTube `r3r5n8yzIB4`, 0:00–0:40). Stepping through its frames showed four things: (1) words appear one at a time while the line is already laid out at its final position; (2) each new word comes in with wide letter spacing that closes up as it fades in (about 250ms); (3) a two-line caption has its second line in red; (4) now and then one keyword sits in a red box.

`buildClipAssFile` now does 1–3:
- `captionWordEvents`: one `Dialogue` per word. Earlier words are drawn normally and later words transparent, so nothing reflows. The entering word animates `\fsp` (0.5 × font size → 0) and `\alpha` (transparent → opaque) over `min(250ms, time until the next word)`, with ease-out.
- A centered line would shift while the entering word's spacing shrinks. To prevent that, the line also gets an invisible copy of the entering word at each end, and the left copy animates the same way. The first version put a space at the right end of the line, and libass trims spaces at line ends, so visible words moved by 5px. The copies now keep the space inside the line. After the fix, measured left edges are identical in every frame.
- `balancedWrap` wraps each cue as one text in the builder (`WrapStyle: 2`) using the fewest lines, filled evenly, so libass never re-wraps between steps and no one-word last line is left behind. The source's line breaks are ignored: the first real render showed a rolling auto-caption cue split into three lines ("Ini dunia ada / penciptanya / enggak"). Width estimate: 0.45em per char (Neue Montreal is narrow), about 25 chars per line at 80px.
- When a cue has 2+ lines, the last line is red `#FF2B2B`.

**Letters and numbers only** (user follow-up request): `captionDisplayText` cleans each caption line before wrapping. Bracketed sound labels (`[Musik]`) are removed entirely, and other symbols (punctuation, emoji, `♪`, `>>`) become spaces. `'`/`-` between letters (`anak-anak`, `don't`) and `.`/`,` between digits (`15.000`) are kept. Empty cues are dropped. Only the drawn text changes; analysis keeps the original transcript.

Not done: (4) the keyword box, because it needs a way to pick the keyword. Captions stay at the existing bottom position (`marginBottom`), not mid-frame like the reference.

## Files touched
- `backend/src/modules/captions/caption-builder.util.ts`
- `backend/test/captions-analysis.test.ts`

## Docs updated
Tech spec (caption section: WrapStyle 2, clean text, animation), PRD FR-6.2 text + animation, AC-6.9, AC-6.10, TC-12 expected.

## Verification
- `pnpm test` (73 pass), `pnpm typecheck`, `pnpm build`.
- Rendered a generated `.ass` over a plain 1080x1920 background with ffmpeg-full (libass) and checked a frame sheet: words enter with spacing collapsing, the second line is red, and pixel-measured line left edges stay constant across all steps.
- End-to-end render of the reference video's 0:00–0:20 through `/api/v1/clips/render` into a temp `OUTPUT_DIR`.

## Known leftovers
- Word reveal times are spread by character count. YouTube auto-caption VTTs carry inline word timings (`<00:00:40.500>`), but `cleanLine` strips them. Keeping them would sync the reveal to speech.
- The frontend caption preview is still static.

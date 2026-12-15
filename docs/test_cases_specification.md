# Test Cases Specification

Automated coverage: `pnpm test` runs `backend/test/clip-pipeline.test.ts` (TC-01, TC-02, TC-03, TC-07, chapter edge cases, error formatting), `backend/test/captions-analysis.test.ts` (TC-12 to TC-21, plus v2.2 TC-02/TC-11) and `backend/test/app.http.test.ts` (HTTP contract, validation, TC-09c path traversal, 404s, removed pre-v1 routes).

**Project:** Project Clipping (`youtube-hype-clipper`)  
**Scope:** Unit Tests, Integration Tests, Edge Cases, and End-to-End Verification  

---

## 1. Chapter-First Multi-Part Splitting Tests

### TC-01: Standard Chapter Multi-Part Splitting with Trailing Remainder (User Reference Case)
* **Objective:** Verify that a chapter longer than `cutDurationSeconds` is split sequentially into `Part 1..N`, preserves the exact remaining duration on the final part, and outputs filenames matching `clip_{N}_{chapter}_part-{N}_{datetime}.mp4` with an all-numeric timestamp.
* **Preconditions:**
  * Video has Chapter 1 (`"Intro"`) spanning `00:00` (`0s`) to `02:30` (`150s`).
  * `cutDurationSeconds` is set to `40`.
  * Render timestamp is `2026-11-25 16:06:00` (`20261125160600`).
* **Steps:**
  1. Run `buildClipsFromChapters([{ start_time: 0, end_time: 150, title: "Intro" }], 600, 40)`.
  2. Inspect the returned `ClipCandidate[]` array and generated filenames via `buildOutputFilename()`.
* **Expected Result:**
  * Returns **4** `ClipCandidate` objects:
    * **Rank 1:** `Intro (Part 1/4)` | `00:00:00 -> 00:00:40` | `durationSeconds: 40` | `clip_1_intro_part-1_20261125160600.mp4`
    * **Rank 2:** `Intro (Part 2/4)` | `00:00:40 -> 00:01:20` | `durationSeconds: 40` | `clip_2_intro_part-2_20261125160600.mp4`
    * **Rank 3:** `Intro (Part 3/4)` | `00:01:20 -> 00:02:00` | `durationSeconds: 40` | `clip_3_intro_part-3_20261125160600.mp4`
    * **Rank 4:** `Intro (Part 4/4)` | `00:02:00 -> 00:02:30` | `durationSeconds: 30` | `clip_4_intro_part-4_20261125160600.mp4`
  * Every `{datetime}` segment matches `/^\d{14}$/` (all numbers, no separators).

### TC-02: Multiple Chapters Sequential Numbering & Cut Duration Presets (`10s`, `20s`, `Full Chapter`)
* **Objective:** Verify global `rank` increments continuously across multiple chapters (`1..N`) while `part-{N}` resets per chapter (`1..M`).
* **Preconditions:**
  * Chapter 1 (`"Warm Up"`): `00:00`–`00:25` (`25s`), Chapter 2 (`"Main Topic"`): `00:25`–`00:45` (`20s`).
* **Steps:**
  1. Execute `buildClipsFromChapters` with `cutDurationSeconds = 10`.
  2. Execute `buildClipsFromChapters` with `cutDurationSeconds = null` (`Full Chapter`).
* **Expected Result:**
  * At `10s`: Returns 5 clips:
    * `clip_1_warm_up_part-1_{datetime}.mp4` (`10s`)
    * `clip_2_warm_up_part-2_{datetime}.mp4` (`10s`)
    * `clip_3_warm_up_part-3_{datetime}.mp4` (`5s`)
    * `clip_4_main_topic_part-1_{datetime}.mp4` (`10s`)
    * `clip_5_main_topic_part-2_{datetime}.mp4` (`10s`)
  * At `Full Chapter` (`null`): Returns 2 clips:
    * `clip_1_warm_up_part-1_{datetime}.mp4` (`00:00:00 -> 00:00:25`)
    * `clip_2_main_topic_part-1_{datetime}.mp4` (`00:00:25 -> 00:00:45`)

### TC-03: Trailing Micro-Clip Merging (`< 3s` Remainder)
* **Objective:** Prevent broken 1–2 second trailing clips when a chapter length leaves a tiny remainder.
* **Preconditions:**
  * Chapter 1 (`"Outro"`) spans `00:00` to `00:42` (`42s`); `cutDurationSeconds = 20`; `minPartDurationSeconds = 3`.
* **Steps:**
  1. Call `buildClipsFromChapters`.
* **Expected Result:**
  * Returns **2** clips instead of 3:
    * `clip_1_outro_part-1_{datetime}.mp4`: `00:00:00 -> 00:00:20` (`20s`)
    * `clip_2_outro_part-2_{datetime}.mp4`: `00:00:20 -> 00:00:42` (`22s` — the `2s` remainder is merged into Part 2).

---

## 2. Detection Fallback Hierarchy & Empty Metadata Tests

### TC-04: Fallback A — No Chapters, Official Heatmap Available
* **Objective:** Verify seamless fallback to `meta.heatmap` when `meta.chapters` is `null` or `[]`, and verify filename generation when no chapter title exists.
* **Preconditions:**
  * Video metadata has `chapters: null` and `heatmap` with spikes at `120s` (`0.95`), `135s` (`0.82` — within 60s gap), and `450s` (`0.78`).
* **Steps:**
  1. Run `findTopHypePeaks(segments, duration, "heatmap")` (or `detectHypeClips(videoUrl)` on a real video).
* **Expected Result:**
  * `source` is `"heatmap"`.
  * Spike at `135s` is suppressed due to `minGapSeconds = 60`.
  * Returns 2 clips saved as `clip_1_heatmap_part-1_{datetime}.mp4` and `clip_2_heatmap_part-1_{datetime}.mp4`.

### TC-05: Fallback B — Fresh Ended Live Stream (No Chapters, No Heatmap, Live Chat Available)
* **Objective:** Verify NDJSON stream parsing and `[1, 2, 1]` smoothing on archived `.live_chat.json`.
* **Preconditions:**
  * Video metadata has `chapters: null`, `heatmap: null`, and an archived `.live_chat.json` with a burst of 80 messages + 5 SuperChats between `01:10:00` and `01:10:20`.
* **Steps:**
  1. Run `detectHypeClips(videoUrl)`.
* **Expected Result:**
  * `source` is `"live_chat"`.
  * Peak timestamp falls inside `01:10:00 -> 01:10:20` with `hypeScore = 1.0`, saved as `clip_1_live_chat_part-1_{datetime}.mp4`.
  * Temporary `yt-chat-*` directory is deleted after parsing.

### TC-06: Fresh Upload with Zero Metadata (Empty State Handling)
* **Objective:** Verify graceful handling when a video uploaded minutes/hours ago has no chapters, no heatmap, and no live chat replay.
* **Preconditions:**
  * Brand-new standard upload (`chapters: null`, `heatmap: null`, no `live_chat` subtitle track).
* **Steps:**
  1. Paste URL into Web UI or run `detectHypeClips(videoUrl)`.
* **Expected Result:**
  * No unhandled exception or crash occurs.
  * Returns `clips: []` and displays the exact message: **`"The videos doesnt have metadata yet"`**.

---

## 3. Input Validation & 300ms Debounce UI Tests

### TC-07: Multi-Format YouTube URL Extraction
* **Objective:** Verify `resolveInput()` (`backend/src/modules/youtube/youtube-url.util.ts`) accurately extracts 11-character IDs across all supported URL formats and rejects everything else before `yt-dlp` runs.
* **Test Inputs:**
  * `https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s` $\rightarrow$ `dQw4w9WgXcQ`
  * `https://youtu.be/dQw4w9WgXcQ?si=abc123` $\rightarrow$ `dQw4w9WgXcQ`
  * `https://www.youtube.com/live/dQw4w9WgXcQ?feature=share` $\rightarrow$ `dQw4w9WgXcQ`
  * `https://www.youtube.com/shorts/dQw4w9WgXcQ` $\rightarrow$ `dQw4w9WgXcQ`
  * `dQw4w9WgXcQ` $\rightarrow$ `dQw4w9WgXcQ`
  * `https://vimeo.com/123456` $\rightarrow$ rejected (`"Only YouTube links are supported"`)
  * `--exec=whoami`, `https://evilyoutube.com/watch?v=...`, `watch?v=../../etc` $\rightarrow$ rejected

### TC-08: Web UI 300ms Debounced Link Paste Preview
* **Objective:** Verify that pasting or editing a URL in the Web UI triggers exactly one `POST /api/v1/videos/analyze` call 300ms after input settles. *(v2.2 TC-08)*
* **Steps:**
  1. Open Web UI (`http://localhost:3000`) with browser Network tab open.
  2. Paste a valid YouTube URL with chapters into the input box.
  3. Within 100ms, replace it with a second valid YouTube URL.
* **Expected Result:**
  * Only **1** network request to `/api/v1/videos/analyze` is sent (for the second URL), fired ~300ms after the second paste.
  * Chapter list and part breakdown render in the UI preview table before clicking "Render Clips".

---

## 4. Video Processing, Rendering & Filename Verification Tests

### TC-09: Partial Section Download, 9:16 Vertical Encoding & Output Filename Regex
* **Objective:** Verify byte-range slicing, video dimensions, codecs, temp file cleanup, and strict filename compliance.
* **Steps:**
  1. Render a `40s` clip for Chapter 1 (`"Intro"`, Part 1) with `CROP_MODE=center`.
  2. Render the same `40s` clip with `CROP_MODE=blur_bg`.
  3. Run `ffprobe -v error -show_entries stream=width,height,codec_name -of json <output.mp4>`.
* **Expected Result:**
  * Both outputs report `width: 1080`, `height: 1920`, video `codec_name: "h264"`, audio `codec_name: "aac"`.
  * Output filename matches regex `/^clip_\d+_[a-z0-9_]+_part-\d+_\d{14}\.mp4$/` (e.g., `clip_1_intro_part-1_20261125160600.mp4`).
  * `blur_bg` output displays full 16:9 frame centered over blurred vertical bars.
  * Video stream reports `pix_fmt: "yuv420p"` and `profile: "High"`.
  * No `*_raw.mp4` file remains in `./clips/<videoId>/`.
  * The clip plays in the Web UI result card (no `video.error`).

### TC-09b: Audio-Only Slice Is Rejected (Playback Regression)
* **Objective:** Guard against the 2026-11-25 bug where clips rendered with no video stream.
* **Steps:**
  1. Feed `downloadAndCropClip` a source where `yt-dlp` can only return audio (e.g. formats hidden by a failed n-challenge), or run `ffprobe -select_streams v:0` on an audio-only MP4.
* **Expected Result:**
  * The clip fails with `"Downloaded slice has no video stream..."`; no final MP4 is left on disk.
  * Other clips in the same render job still complete; the job log lists the failed clip.

### TC-09c: Path Traversal & Bad Render Input
* **Steps:**
  1. `curl --path-as-is -X DELETE localhost:3000/api/clips/..`
  2. `POST /api/render` with `videoId: "../../x"`.
* **Expected Result:** Both return `400` and nothing is deleted or written.

### TC-10: Hybrid Proxy Routing & `cookies.txt` Flag Injection
* **Objective:** Verify residential proxy bandwidth conservation and cookie attachment.
* **Preconditions:**
  * `./data/cookies.txt` exists on disk and `YTDLP_PROXY_URL=http://user:pass@proxy:8080`.
* **Steps:**
  1. Inspect argument array from `getYtDlpAntiBlockArgs(true)` (metadata/chat calls).
  2. Inspect argument array from `getYtDlpAntiBlockArgs(false)` (video slice download).
* **Expected Result:**
  * `getYtDlpAntiBlockArgs(true)` includes `--cookies ./data/cookies.txt`, `--proxy http://user:pass@proxy:8080`, and `--force-ipv4`.
  * `getYtDlpAntiBlockArgs(false)` includes `--cookies ./data/cookies.txt` and `--force-ipv4`, and **omits** `--proxy`.

---

## 5. Background Channel Poller Tests

### TC-11: First-Boot Seeding & Retry Backoff Queue
* **Objective:** Verify that existing videos are not clipped on initial boot and that newly ended live streams retry up to 6 times.
* **Steps:**
  1. Delete `./data/poller-state.json` and start `pnpm run daemon`.
  2. Simulate a newly ended live stream with empty metadata (`attempts = 0`).
* **Expected Result:**
  * On boot, recent 10 videos are added to `processedVideoIds` with 0 downloads triggered.
  * New ended live stream enters `pendingStreams`, increments `attempts` every 10 minutes on empty metadata, and moves to `processedVideoIds` after 6 failed attempts (`[GiveUp]`).

---

## 6. Captions & Analysis Tests (v2.2)

IDs in parentheses are the v2.2 brief's own TC numbers. v2.2 TC-01 = TC-01 here, v2.2 TC-02 = TC-03 (exact 82s case also in `captions-analysis.test.ts`), v2.2 TC-10 = TC-06, v2.2 TC-11 = TC-01 (exact `clip_1_intro_part-1_20261126092100.mp4` case also automated).

### TC-12: Default Burned-In Captions (v2.2 TC-03)
* **Input:** video with English auto-subs, `clipStart = 40`, `clipEnd = 80`, default `captionStyle` (Neue Montreal, 80px, `#FFFFFF`).
* **Expected:** `.ass` cues rebased to start at `0:00:00.00`; `Style:` line has `Alignment 2` and `MarginV 700`; the MP4 shows white captions just below the middle of the frame building each sentence within ~0.5s of its start (one `Dialogue` per word, starting 60ms apart and all ending with the cue, pinned with the same `\an2\pos`; the word animating `\fsp`, `\blur` and `\alpha` back to 0 within 120ms; every line white); the `.ass` file is gone afterwards. *(Automated: rebase + header. Manual: render in Docker and grab frames.)*

### TC-13: Custom Font, Size & Color (v2.2 TC-04)
* **Input:** `fontFamily = "DejaVu Serif"`, `fontSize = 80`, `primaryColorHex = "#FFE600"`.
* **Expected:** `.ass` `Style:` line contains `DejaVu Serif,80,&H0000E6FF`; the MP4 shows large yellow serif captions.

### TC-14: Invalid Hex Color Fallback (v2.2 TC-05)
* **Input:** `hexToAssColor("not-a-color")`.
* **Expected:** `&H00FFFFFF` (opaque white); no ffmpeg error.

### TC-15: Video Without Subtitles (v2.2 TC-06)
* **Input:** video with no `.vtt` tracks, `captionStyle.enabled = true`.
* **Expected:** `downloadVideoSubtitles()` returns `null`; the job log says `No "<lang>" subtitles for this video. Rendering without captions.`; ffmpeg runs without `ass=` and outputs a valid 9:16 MP4. The same happens when `ffmpeg` lacks libass (log: `Captions skipped: this ffmpeg build has no libass`).

### TC-16: Blur Background + Captions (v2.2 TC-07)
* **Input:** `cropMode = "blur_bg"`, captions enabled.
* **Expected:** the filter graph contains `[bg][fg]overlay=(W-w)/2:(H-h)/2,ass=<clip>.ass[v]`, so captions sit on top of both layers. ffmpeg runs with `cwd` = the clip folder and a relative `.ass` name.

### TC-17: Whole-Video Summary & 0–100 Score (v2.2 TC-09)
* **Input:** multi-chapter video with a transcript (`buildPass1Analysis`, or `POST /api/v1/videos/analyze`).
* **Expected:** a summary for every chapter `1..N`, a domain taxonomy, an integer `clipScore` in `0..100` on every candidate, and `recommendedClips` sorted by `clipStart`, ranked `1..N`, inside chapter bounds; with `TOP_N_CLIPS = 1` the on-topic chapter is recommended with all of its parts.

### TC-18: Grounded Gemini Refinement
* **Input:** a Gemini response that moves a clip past its chapter end, scores it `150`, and writes a summary citing `9000 tickers including NVDA`.
* **Expected:** the clip is clamped to the chapter end, the score to `100`, and the summary falls back to Pass 1 (`verifyGroundedClaims` flags `9000`). Unknown candidate ids are ignored. The chapter's other part comes from Pass 1, trimmed to the refined clip's start.

### TC-19: Recommended Clip Count Follows the Video, Not a Fixed 3
* **Input:** 20 non-overlapping candidates: (a) 12 scoring ≥ 70, (b) 5 scoring ≥ 70, (c) none ≥ 70; `TOP_N_CLIPS = 3`.
* **Expected:** (a) 10 clips (`MAX_RECOMMENDED_CLIPS`), all ≥ 70; (b) exactly 5; (c) exactly 3 (the `TOP_N_CLIPS` minimum). Neighbouring parts that share one boundary second both count (not an overlap). The picked clips come back in video order, ranked `1..N` that way.
* **Whole chapters:** chapters `0–120` (3 parts), `120–200` (2 parts), `200–240` (1 part); Langkah 1 Part 1 scores 90, Langkah 2 Part 2 scores 85, the rest 20; `minCount = 1` → all 5 parts of the first two chapters, ranked 1–5 in video order; with `maxCount = 4` only the 3 parts of the first chapter.
* **Regression:** before 2026-11-26 every video showed exactly 3 Recommended Clips, whatever its length. Until the later 2026-11-26 change a chapter could show `Part 1/2` without `Part 2/2`.

### TC-20: Clips End Where the Conversation Finishes (Subtitle-Based)
* **Input:** a 52s chapter at `cutDuration = 24` whose subtitles are: …`Kebebasan berpendapat juga mesti diperjuangkan.` (ends 24s) / `Tapi kita juga punya ini.` / `Apa iya kita mau bilang ini enggak perlu?` / `Perlu diperjuangkan oleh aktivis yang mendorong isu ini.` (ends 36s) / `Nah, kalau kampanyenya jalan, …`
* **Expected:** Part 1 is `0–36s`: it does not stop at 24s (the next sentence opens with `Tapi`, so the thought continues) or at 32s (an unanswered question), and it ends before `Nah,` opens the next point. The last part ends at the chapter end. A sentence that ends inside a cue (`mendorong isu ini. Nah, kalau`) splits at the interpolated word time.
* **Regression:** `0kP71mTQW2Y` "Langkah 2: kampanye publik (Part 1/3)" was cut at 16:21, after "…tetap mesti diperjuangkan." and before "Tapi kita juga punya ini."; it now runs 15:39–16:31 and ends after "…yang mendorong isu ini."

### TC-21: Topic Reasons Without Filler or Internal Labels
* **Input:** chapter text `Ini adalah pertanyaan yang mesti dijawab oleh kita bersama. Kampanye publik. Kampanye ini penting. Kita bersama.`
* **Expected:** chapter keywords are `["kampanye"]`: filler (`adalah`, `bersama`) is skipped, and transcript words said only once (`dijawab`) do not count. No candidate `reason` contains `Clean sentence finish` or `Dense speech`. A clip with no topic match shows its opening words in quotes instead.

### TC-22: Gemini Chapters for a Video Without Chapters
* **Input:** (a) a Gemini chapter list with unsorted entries, a bad timestamp, an empty title, one entry < 30s after another and one inside the last 30s, for a 600s video; (b) `AnalysisService` with a heatmap-only detection and a fake Gemini returning two chapters, then the same with Gemini returning `null`.
* **Expected:** (a) three chapters `0–300`, `300–420`, `420–600`, titles single-line, summaries kept in order. (b) `source: "chapters"`, `chaptersBy: "gemini"`, no `message`, Gemini's summaries per chapter, all candidates `source: "chapters"`; a second analysis at `cutDuration: "full"` makes no second Gemini call. With `null`: `source: "heatmap"`, `chaptersBy: null`, heatmap candidates unchanged.
* **Live check (2026-11-26):** `7tsAnroKzrM` (90 min, transcript) → 14–15 chapters close to the creator's own; `0kP71mTQW2Y` without transcript (YouTube URL) → 4 chapters; `bWp6V92qLxE` (10 min, no chapters) in the UI → "AI Chapters (Gemini)", 2 chapters, 6 recommended clips.

### TC-23: Gemini Auto-Captions When a Video Has No Subtitles
* **Input:** (a) Gemini segments with an overlap, a negative start, an end past the clip, a non-numeric time, a blank text, and one 14-word segment; (b) `RenderService` with no subtitle track, Gemini enabled and a transcription that fails.
* **Expected:** (a) cues sorted, clamped to `0..clipDuration`, overlaps trimmed, blanks/bad times dropped, the 14-word segment split into two 7-word cues sharing its time by character count. (b) the job log says `Gemini will transcribe each clip`, then `could not transcribe this clip`, and the clip still renders.
* **Live check (2026-11-26, Docker):** 40s clip of `bWp6V92qLxE` with captions requested in `ja` (no track): transcribed in 4s, burned-in Indonesian/English captions match the video's own on-screen text; H.264 High yuv420p 1080x1920 + AAC; plays in the browser.

### TC-24: Auto Domain Ignores Money Words Said in Passing
* **Input:** (a) "Persija vs Persib 2-1 Highlights", category Sports, commentary plus 3 mentions of a transfer fee; (b) "Elden Ring blind run", Gaming, English speech with "main"; (c) "Ngobrol santai", People & Blogs, tag podcast, talk about salary; (d) an investing podcast; (e) a News & Politics video about a law.
* **Expected:** (a) `sports`, (b) `games`, (c) `podcast_talk`, (d) `finance`, (e) `news`.
* **Regression:** before 2026-11-26 (a) and (c) were `finance`.

### TC-25: Gemini Moments Are Validated and Windowed
* **Input:** moments with a duplicate within 20s, a score of 150, a label with a newline, a time past the end, an unparsable time and a blank label; video 3000s; sports window.
* **Expected:** two moments (kick-off at 5s clamped to 100, the goal at 1390s keeping the higher-scored duplicate), clips `0–25` and `1375–1410`, `source: "moments"`, label as `chapterTitle`.

### TC-26: Sports and Games Use Moments, Never Chapters
* **Input:** heatmap-tier video (peak at 300s), Gemini faked: (a) domain sports + two moments; (b) domain sports, moments fail; (c) override `games`.
* **Expected:** (a) `source: "moments"`, Gemini summary, `scoredBy: "gemini"`, clips `105–140` and `285–320` ranked in time order, no chapter or refinement call; (b) the heatmap peak re-cut to `285–320`, no chapters; (c) `288–313`, no domain call.
* **Live check (2026-11-26):** `KreUik6uD50` (Persija vs Persib extended highlights, 16 min) → Auto · Sports; Gemini: 3 goals (41', 81', 90+4') plus saves, each 35s; with Gemini overloaded (503) the 2 heatmap peaks, both goals. `GCWkjdE8TQw` (10 min Valorant) → Auto · games, 8 "ACE" moments of 25s.

### TC-27: Game Moments Run ~1 Minute, End on a Finished Thought, Carry a Hook
* **Input:** a moment at 100s with subtitles whose clean thought end lies 30–60s later; a Gemini moment with a 6s hook; a 40s "hook"; the sports window.
* **Expected:** default window `80–140`; with subtitles the end moves to a thought end 30–60s after the event (≥ 50s total) and the hook defaults to `97–105`; Gemini's hook `102–108` is kept; the 40s hook is dropped; sports gets no hook.

### TC-28: Hook Validated at the Render Boundary and Played First
* **Input:** hooks outside the clip, non-numeric (`"1;rm"`, `"[v]x"`) and 40s long; `buildVideoFilterArgs` with a hook.
* **Expected:** hooks clamped into the clip and rounded out to whole seconds, or removed; the args add `-ss 17 -t 8 -i <raw>` as input 1, the graph has no `split`, input 1 gets `setpts=PTS+17/TB` before `ass`, and it concatenates hook + 0.5s `smptehdbars` (output size; `1280x720` for `original` from a 1281x720 source) with a 1 kHz `sine` + clip into `[vo][ao]`.
* **Live check (2026-11-26):** `9jFxIQ7AWcA` (Valorant funny moments, 15 min, English subs) → Auto · games, 9 moments of 52–74s (30s for the last, at the video end) with 4–7s Gemini hooks. Rendered "Clutch Ace" (53s + 6s hook) = 59.0s MP4 (59.5s with the color-bars transition: bars at 6.0–6.5s, 1 kHz band −24 dB there vs −47 dB in the clip); output frame at 1s vs 27s (hook start + 1s inside the clip) PSNR 44.9 dB, vs the clip's own 1s frame 15.9 dB.

### TC-20a: Cut Tail
* **Input:** `cutAfter(end, nextStart, hardEnd)`.
* **Expected:** `(10.2, 12)` → 11; `(10.8, 12.5)` → 12; `(10.8, 11.4)` → 11; `(10.2, 10.2)` → 11 (back-to-back speech); `(59.9, –, 60)` → 60.

### TC-29: Ready-to-Post Captions
* **Input:** `buildPostCaption` with and without a label; captions with newlines, 500 chars, non-strings; a Gemini moment caption; Pass 1 on two chapters; a refinement with one grounded and one ungrounded (`9000%`) caption; a render request with a string and an object caption.
* **Expected:** `"<label> #news #kampanye #publik #shorts"` / `"<video title> #gaming #shorts"`; newlines → spaces, 300-char cap, non-strings dropped; the moment clip carries Gemini's cleaned caption; every Pass 1 clip has one ending in `#shorts`; the grounded caption replaces Pass 1's, the ungrounded one does not (`9000` rejected); the uncaptioned part 2 of the refined chapter gets `"<label> #saham #shorts"`; the DTO keeps the cleaned string and drops the object.
* **Live check (2026-11-27):** `0kP71mTQW2Y` (news) → Gemini captions such as "Kenapa UU Perampasan Aset yang baru disahkan dianggap percuma? Simak penjelasannya. #UUPerampasanAset #Hukum #shorts"; Part 2/3 and 3/3 → "<title> #Korupsi #Hukum #shorts". `9jFxIQ7AWcA` (games) → rendered "Random Ace" card shows "The most accidental ace you will ever see. #valorant #ace #luck #shorts", Copy → "Copied", caption saved in `meta.json`.

### TC-30: Smart 9:16 Keeps the People in Frame
* **Unit (`backend/test/smart-crop.test.ts`):** no face or a portrait source → `null` (blur_bg); one host → 9:16 crop centered on the face, clamped to the frame; a corner facecam → stack (facecam 9:8 on top, centered full-height gameplay below); two far-apart speakers → `duo`, close ones → one crop on their midpoint; a camera cut moves the crop after 2 samples while one odd frame and faceless frames do not; `decodeYunet` math and the 0.8 threshold; the ffmpeg args for follow (`x` expression), stack (`vstack`) and mixed timelines (`overlay` with `enable`), including the hook's time shift.
* **Manual:** render with Smart 9:16 (1) a gaming stream VOD with a corner facecam: top half is the facecam, bottom half the game; (2) a multi-camera podcast: the speaker stays in frame across cuts; (3) a video with no people: the output matches Fit 9:16 (Blur BG). Each output is 1080x1920 H.264 `yuv420p` and plays in the result card.

### TC-31: Talk Clips Run 1–2 Minutes and Open With a Hook (Dip to Black)
* **Input:** `parseAnalyzeDto` without a cut length; a 90s clip whose transcript has filler, a filler opening and "Gaji 15 juta tapi makan pakai paylater? / Ternyata ini alasannya, cicilan paylater numpuk!"; the same clip without a transcript but with heat; Pass 1 with taxonomy `podcast_talk`; the service with a podcast heatmap peak at 300s; `buildVideoFilterArgs` with `blackout`; render clips with `blackout`, `"x;rm"` and a transition without a hook.
* **Expected:** `cutDuration` undefined; hook `120–129` (the question + answer, tail included); heat-only hook `148–158`; no transcript and no heat → none; every Pass 1 clip has a hook and `blackout`; only finance, podcast_talk and entertainment have `blackout` with 80s parts; the peak becomes `270–350`; the graph fades the hook out at `len − 0.25`, inserts 0.2s of black + `anullsrc` silence, fades the clip in over 0.3s, `concat=n=3`, no `smptehdbars`; the DTO keeps only the allowlisted transition on a clip with a hook.
* **Live check (2026-11-27):** `SJs3dlgs4kg` (PARAWARGA #4, 45 min) → Auto · Podcast / Talk, AI chapters, parts mostly 72–107s with 7–14s hooks. Rendered "Pengeluaran Tidak Penting (Part 1/3)" (85s + 12s hook): 97.0s h264 1080x1920 yuv420p + aac, plays; output 1s vs hook position in the clip PSNR 47.4 dB (vs 12.9 dB at the clip start); frame strip showed hook → warm flash → clip (the flash was replaced by the dip to black afterwards, see TC-32).

### TC-32: Every Recommended Clip Gets Its Own Caption and Hook; Smart Crop on Composite and Blurred-Background Shots
* **Input:** (a) the service with refinement failing and `captionClips` answering for clip 0 and an unknown id; (b) `applyClipCaptions` with a grounded caption + in-range hook, an ungrounded `9000%` caption + out-of-range hook, and a clip without a hook transition; (c) `classifyFrame` with a sharp speaker and a blurred audience face (sharpness 409 vs 10); (d) a speaker at the left edge beside a 95%-flat panel with column bands flat from 480px.
* **Expected:** (a) one `captionClips` call, clip 0 gets its caption; (b) caption cleaned and hook `150–162`; the ungrounded caption keeps the fallback and `9000` is rejected; no hook without a transition; (c) `follow` on the speaker (two sharp faces stay a `duo`); (d) `cam` + `panel`, edge 480, speaker crop inside `[0, 480]`, panel crop inside `[480, 1920]`.
* **Regression (user report 2026-11-27, `7tsAnroKzrM` Part 1/2 of "Sasa (29)…"):** the hook cropped half the speaker and half a whiteboard app; the main part stacked a blurred audience member under the speaker; both captions were the chapter title; the transition was an orange wash. Direct run on the source slices: hook → `speaker over screen panel (2 shots)`, top `0–478` px, bottom `592–1806` px; main → `crop follows the face`.

### TC-33: Hook Headline, Shutter Click, 4:5 Smart Band
* **Input:** `hookTitleText` on a caption with hashtags and an emoji; `buildHookTitleAss` for an 11s hook; `buildVideoFilterArgs` with a blackout hook that has `titleAss`; smart-crop follow layouts.
* **Expected:** hashtags/emoji removed, uppercase; four `Dialogue` lines (gradient over the video's bottom edge, dark text area, gold glow, headline) from 0:00:00.00 to the end of the hook, no `\fad`; letters and numbers only, `(Part 1/3)` / `(part 2 of 4)` dropped; style `Arial Narrow` at 80; the 4-line headline at `\an5\pos(540,1371)`, ending at the bottom 19% (y 1555), with the soft shadow from y=1085; a 5-line headline with a channel pill moves the opaque dark area up to its top (y=1055) and keeps the pill above y=1555; the hook captions file top-aligned (alignment 8, MarginV 170); 3–5 lines with the second-to-last yellow (`&H00D4FF&`); the hook chain crops the video to `1080x1536` at y=96 and pads black to 1920 before its captions; `ass=<clip>_hook.ass` appears once, only in the hook chain, after its captions and before the fade; the blackout's hold uses the `aevalsrc` shutter click; follow segments use `cropW = 864` for 1080p and the 1080x1350 band over a blurred fill.

### TC-35: Channel Credit on the Hook
* **Input:** `channelTagText` with an `@handle`, with a channel id + a name containing `{}`, with nothing; `buildHookTitleAss` with and without a channel tag.
* **Expected:** the handle as is; the name as is (no invented handle); `""`. With a tag, two extra `Dialogue` lines: a yellow (`&H00D4FF&`) rounded `\p1` drawing and the escaped name in black at the same `\pos`; the headline moves up and the pill sits below it, above y = 1555. `buildClipAssFile` with `credit`: the pill on layers 5–6 for the whole clip, centered between y 170 and 260; without `credit`, no pill; with no cues, the file holds only the two credit lines.

### TC-34: Delete a Clip, a Video, or the Whole Library
* **Input:** a temp `OUTPUT_DIR` (never the real `clips/`) with two videos (2 clips, 1 clip) and a non-video folder; `removeClip`, `removeAll`; HTTP `DELETE /api/clips/:videoId/:fileName` with `meta.json`, `..%2Fx.mp4`, a bad video ID and an unknown clip.
* **Expected:** one clip removed from disk and `meta.json`; `meta.json` and unlisted names refused; the last clip removes the folder; `removeAll` removes the 2 video folders and keeps the other; HTTP 400 / 400 / 400 / 404.
* **Live check (2026-11-27, scratch `OUTPUT_DIR`):** delete one clip (4 → 3 cards, badge and library agree), delete the open video ("Delete all 2 clips…"), the trash button on a library card (does not open the video), Cancel on Delete all (nothing removed), Delete all (library empty, button hidden). The real `clips/` kept all 8 videos.

### TC-36: Saved Analyses
* **Input:** `AnalysisService` with fake detection/Gemini and a temp analysis folder (never the real `data/analyses/`); analyze a link, then a second service on the same folder (restart) with the bare video ID; another cut duration; `refresh: true`.
* **Expected:** the first result has no `savedAt`; the second equals it, has `savedAt`, and makes no detection/Gemini calls; `refresh: true` calls them again and returns no `savedAt`. `parseAnalyzeDto` sets `refresh` only for a real `true`.
* **Live check (2026-11-27, scratch `OUTPUT_DIR` and `ANALYSIS_DIR`):** first library click on `7tsAnroKzrM` fetched (~1 min) and wrote `7tsAnroKzrM.json`; after a page reload the same click showed the analysis in 85 ms with "Saved 11/27/2026, 3:49:31 PM" and 65 parts; pasting `https://youtu.be/7tsAnroKzrM` also came from the saved copy; a library clip still played (`video.error === null`, `videoWidth` 1080).

### TC-37: Render Progress Survives a Dropped Connection
* **Unit:** a `JobsService` subscriber gets `initial` first and a `: keep-alive` comment every 15s, and none after the client disconnects (mocked timers).
* **Live check (2026-11-28, scratch `OUTPUT_DIR`, built UI served by the backend through a TCP relay on :3002):** killing the relay mid-render showed "Connection lost, reconnecting..." (no "Render failed", no Retry); restarting it 20s later reconnected by itself, replaced the log without duplicates (including steps made during the outage), and finished with the clip card playing (`video.error === null`, width 1080). Killing and restarting the backend mid-render showed "The server restarted and this render stopped..." with Retry. Note: killing the Vite dev server instead reloads the page (Vite's dev client), so it cannot test this.

### TC-38: Whisper Transcript for a Video Without Subtitles
* **Unit:** (a) `AnalysisService` with no subtitle track and a fake `transcribeVideo` returning cues → `whisperCaptions: true`, no candidate reason "No transcript available"; returning `null` → `whisperCaptions: false`. (b) `CaptionsService` with a saved `.vtt` and no model → the saved cues (two identical lines collapse into one cue); unknown video → `null`; a path-like id → `null`; a video over `MAX_WHISPER_SECONDS` with a model → `null` without running Whisper.

* **Live check (2026-12-01, scratch `OUTPUT_DIR` and `ANALYSIS_DIR`, M2):** `bLT3c2Ak6ck` (59 min, Indonesian, no subtitle track; previously every part was `50/100` "No transcript available") → Whisper took ~7 min, then 12 Gemini chapters, 43 candidates scored 45–91 (24 distinct), `whisperCaptions: true`, and the caption note reads "Captions come from the Whisper transcript of its audio." Rendering part #5 (50s) burned in the Whisper captions with no transcription step in the job log; H.264 High yuv420p 1080x1920 + AAC; plays in the browser (`video.error === null`, width 1080).

### TC-39: Smart 9:16 Opening Split Screen
* **Unit:** (a) `halvesStack(1920, 1080)` = 960x852 rects at x 0 and 960, y 114. (b) Two people close enough for one crop, 3s intro at 2 fps: segments `stack@0` (halves), `follow@2.75`; reason `split screen in the first 3s, crop follows the face (2 shots)`; without the intro one `follow`. (c) Multi-camera clip (close-ups of one person, then a wide shot of two): a 10s intro gives the same layout as no intro (no split over the close-ups; the wide shot is a stack either way). (d) A facecam clip keeps its own stack; no face anywhere → `null` (`blur_bg`). (e) `parseRenderDto`: missing → 0, 999 → 60, `"x"`/negative → 0, `domain` `games`/`music` → 0, unknown domain → kept.
* **Live check (2026-12-10, scratch `OUTPUT_DIR` and `ANALYSIS_DIR`, local `pnpm dev`):** `bWp6V92qLxE` (Auto · Podcast / Talk), first recommended part (90s + 12s hook) with "Split screen for the first 6 s": log `split screen for 6s, then two speakers, stacked (13 shots)`; H.264 High yuv420p 1080x1920 + AAC; plays in the browser (`video.error === null`, width 1080). The toggle hides for other crop modes.
* **Regression (2026-12-10, `r3r5n8yzIB4` 1:02:45–1:03:59, "Orang Bebal" part 1, 10s split):** the first version used the wide shot's two-speaker rects for the whole intro, so clip seconds 0–10 (close-ups of one person) showed wall and the mic arm. With the per-frame check the layout equals the one without the option, and a re-render of the first 20s showed a face in every second of the intro.
* **Switch on the camera cut (2026-12-10, same slice):** before, the layout switched 0.1–0.4s before 8 of the slice's camera cuts (13.25s vs a cut at 13.625s: a stack over a close-up showing the mic arm). With `sceneCuts`, the switches land at 13.63, 17.96, 30.92, 33.88, 39.5, 41, 61.42, 65.63 and 69s, and frames one render frame on either side of each switch show the right crop. A 2 fps contact sheet of the whole re-render had a person in every frame. Unit: a switch between samples at 2.5s and 3.0s goes to a cut at 3.125s, and stays at 2.75s with no cut in the window.


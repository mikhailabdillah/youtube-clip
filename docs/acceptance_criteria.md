# Acceptance Criteria: Project Clipping

This document defines the formal release and verification criteria for **Project Clipping** across functional behavior, video rendering quality, error handling, and operational reliability.

---

## AC-1: Runtime URL Input & 300ms Debounced Preview
* **AC-1.1 (Zero `.env` Link Hardcoding):** Users can supply any YouTube video or live stream URL (`watch?v=`, `youtu.be/`, `/live/`, `/shorts/`, or 11-character video ID) via the Web UI input without editing `.env` or restarting the application.
* **AC-1.2 (Invalid URL Rejection):** Entering malformed URLs, non-YouTube domains, or empty strings immediately displays a clear validation error without spawning `yt-dlp`.
* **AC-1.3 (300ms Debounce):** In the Web UI, pasting or typing a URL waits **300ms** after the last input event before firing `POST /api/v1/videos/analyze`. Rapid edits within 300ms cancel pending requests so only the final URL is analyzed.
* **AC-1.4 (Pre-Download Preview):** Inspection completes without downloading video streams (`--skip-download`) and displays the video title, active detection source (`chapters`, `heatmap`, or `live_chat`), and full list of candidate clips (rank, label, start/end timestamps, duration).

---

## AC-2: Chapter-First Detection & Multi-Part Splitting
* **AC-2.1 (Chapter Priority):** When a video contains `meta.chapters` (1 to $N$ sections), the system selects `chapters` as the primary segmentation source even if `meta.heatmap` is also present or absent.
* **AC-2.2 (Sequential Sub-Splitting):** Each chapter is subdivided from `start_time` to `end_time` into consecutive parts (`Part 1` to `Part M`) matching `cutDurationSeconds` (default `40s`; the Web UI always uses the default, other values are API-only).
* **AC-2.3 (Trailing Remainder Preservation):** When a chapter's length is not an exact multiple of `cutDurationSeconds`, the final part (`Part M`) preserves the exact remaining seconds of that chapter (e.g., `00:00–02:30` split at `40s` yields four clips: `00:00–00:40`, `00:40–01:20`, `01:20–02:00`, and `02:00–02:30` [30s]).
* **AC-2.4 (Micro-Clip Merging):** Any trailing fragment shorter than `3 seconds` is merged into the preceding part rather than emitted as a standalone micro-clip.
* **AC-2.5 (Full Chapter Mode):** Sending `Full Chapter` via the API (`cutDurationSeconds = null`) produces exactly 1 clip per chapter covering its full `[start_time, end_time]` span.

---

## AC-3: Fallback Hierarchy & Empty Metadata Handling
* **AC-3.1 (Heatmap Fallback):** When `meta.chapters` is empty/null and `meta.heatmap` is populated, the system detects local maxima $\ge 0.70$ intensity separated by at least `60s` and pads timestamps cleanly within `[0, videoDuration]`.
* **AC-3.2 (Live Chat Replay Fallback):** When both `meta.chapters` and `meta.heatmap` are empty/null, the system attempts to download `.live_chat.json`, stream-parses it into 10-second buckets with `[1, 2, 1]` smoothing, and extracts top velocity peaks.
* **AC-3.3 (Empty Metadata Message):** When a freshly uploaded video has no chapters, no heatmap, and no live chat replay, the system returns `clips: []` and displays the exact user-facing message: **`"The videos doesnt have metadata yet"`** without crashing or hanging.
* **AC-3.4 (Future AI Hook Readiness):** The peak detection pipeline exposes a modular hook point for future AI/transcript/audio analysis without modifying `VideoProcessorService` or the Web UI / poller callers.

---

## AC-4: Partial Download, 9:16 Video Rendering & File Naming
* **AC-4.1 (Byte-Range Slicing):** `yt-dlp` uses `--download-sections *start-end` (stream copy, no re-encode) so network transfer is proportional to the clip duration rather than the full source video length. The final encode is frame-accurate: the cut lines up within one frame of a `--force-keyframes-at-cuts` reference (PSNR > 40 dB).
* **AC-4.1a (Render Time):** Download time is roughly the clip length (YouTube caps single-stream speed near real time). Encoding a 40s `blur_bg` clip takes ≤ 15s in the Docker image on a 4-vCPU host.
* **AC-4.2 (Output Specification):** Every rendered output file is a valid MP4 (`H.264` High profile, `yuv420p` video + `AAC` audio, `+faststart` moov atom) that plays in Chrome and Safari. `smart`, `blur_bg`, `pad_black` and `center` outputs are exactly **`1080x1920`**; `original` keeps the source aspect ratio.
* **AC-4.3 (Crop Modes):**
  * `smart` (default) keeps the people in frame: a corner facecam renders as facecam (top 1080x960) over gameplay (bottom 1080x960); a single speaker gets a 4:5 crop centered on their face, shown as a 1080x1350 band over a blurred fill of itself, that moves with camera cuts; out-of-focus background faces (an audience) are never treated as a second speaker; a speaker beside a whiteboard/slides/screen panel renders as the speaker (top) over the panel (bottom), split at the panel's edge so neither half shows the other; a slice with no detectable face renders exactly like `blur_bg`. A face-detection failure never fails the render.
  * `blur_bg` overlays the full `16:9` frame centered over a blurred `1080x1920` background layer without distortion.
  * `pad_black` centers the full frame on a black `1080x1920` canvas.
  * `center` mode crops the horizontal center (`ih*(9/16):ih`) and scales cleanly to `1080x1920`.
  * `original` keeps the source dimensions (rounded to even numbers).
* **AC-4.3a (Smart Opening Split):** With Smart 9:16 and "Split screen for the first N s" on, every frame in the clip's first N seconds that shows two people is a split screen (two-speaker stack, else left half over right half) whoever is talking; a frame showing one person keeps the normal crop (never a split of empty background), and after N s the detected layout continues. With the option off, or for a `games`/`music` video, the layout is the same as without the option. *(TC-39)*
* **AC-4.5 (No Audio-Only Clips):** If `yt-dlp` can only deliver audio for a slice, that clip fails with a clear error, no MP4 is written for it, and the other selected clips still render.
* **AC-4.4 (Temporary File Cleanup & Output Filename Format):** Every intermediate `*_raw.mp4` and `.ass` file is deleted after encoding (even if `ffmpeg` throws an error), and downloaded `.vtt` files are deleted right after parsing. Final clips strictly match the naming pattern **`clip_{N}_{chapter}_part-{N}_{datetime}.mp4`**, where:
  * First `{N}` is the 1-based global clip rank (`1..N`).
  * `{chapter}` is the lowercase alphanumeric-and-underscore sanitized chapter slug (or fallback source name such as `heatmap` / `live_chat`).
  * `part-{N}` is the 1-based part number within the chapter (`part-1`, `part-2`, etc.).
  * `{datetime}` is an **all-numeric** 14-digit timestamp (`YYYYMMDDHHmmss`, e.g., `20261125160600`) with zero separators.

---

## AC-6: Burned-In Captions & Custom Styling (v2.2 AC-1.x)
* **AC-6.1 (Extraction & Sync):** With `captionStyle.enabled = true` and a subtitle track, the MP4 shows burned-in captions timed to the source track (cues rebased so the clip starts at `00:00:00`; within ±0.25s of the subtitle timing). *(v2.2 AC-1.1)*
* **AC-6.2 (Font):** A supported font name (`Neue Montreal`, `Liberation Sans`, `DejaVu Sans`, `Montserrat`, `DejaVu Serif`, `DejaVu Sans Mono`) is written exactly into the `.ass` `Style:` line. In Docker, every font except Neue Montreal and Montserrat is installed; those two fall back through fontconfig unless its TTF is added. *(v2.2 AC-1.2)*
* **AC-6.3 (Size):** Normal `80` (default), Large `96`, Extra large `112` set `Fontsize` on the `1080x1920` PlayRes. *(v2.2 AC-1.3)*
* **AC-6.9 (Per-sentence build):** Each caption sentence is fully on screen within ~0.5s of its start: its words land one after another (~60ms apart), each entering with wide letter spacing that closes up as it fades in (120ms); words already shown do not move; every line is in the chosen caption color (no red line).
* **AC-6.10 (Clean text):** Burned-in captions contain no punctuation, emoji or other symbols and no bracketed sound labels (`[Musik]`); `anak-anak`, `don't` and `15.000` are kept as written.
* **AC-6.4 (Color):** Any valid `#RRGGBB` converts to `&H00BBGGRR` (`#FFE600` → `&H0000E6FF`, `#00E5FF` → `&H00FFE500`) with a black 5px outline. *(v2.2 AC-1.4)*
* **AC-6.5 (No-Caption Fallback):** No creator subtitles and no auto-captions (or an `ffmpeg` without libass) → the render completes without error as a clean, uncaptioned clip, and the job log says why. *(v2.2 AC-1.5)*
* **AC-6.6 (Cleanup):** `.vtt`, `.ass`, `*_audio.aac` and `*_raw.mp4` are removed after the render finishes or fails. *(v2.2 AC-1.6)*
* **AC-6.8 (Whisper transcript):** With a Whisper model installed, analyzing a video ≤ 90 min with no subtitle track returns scored candidates with transcript-based reasons (not all `50`, not "No transcript available"), `whisperCaptions: true`, and saves `data/transcripts/<videoId>.vtt`; a later render burns in captions from that file without transcribing again. *(TC-38)*
* **AC-6.7 (Gemini auto-captions):** With `GEMINI_API_KEY` and no subtitle track in the requested language, the clip is rendered with burned-in captions transcribed from its own audio (cues ≤ 7 words, inside the clip, no overlaps), and the job log says Gemini transcribed it. A Gemini failure still produces an uncaptioned clip. *(TC-23)*

---

## AC-7: Summaries, Scoring & Recommended Clips (v2.2 AC-2.x)
* **AC-7.1 (Splitting):** Covered by AC-2.2–AC-2.4 (`ceil(L / D)` parts; a final part under 3s merges into Part M-1). *(v2.2 AC-2.1)*
* **AC-7.2 (Summary & Score):** `POST /api/v1/videos/analyze` returns a summary for every chapter `1..N` and an integer `clipScore` in `0..100` on every candidate in `clips`; `recommendedClips` are picked by score, then listed and ranked `1..N` in video order (by `clipStart`), non-overlapping: at least `TOP_N_CLIPS` topics, plus every other topic with `clipScore ≥ 70` while the total stays at most 10 clips. A recommended chapter part always comes with every other part of that chapter, whatever their scores. *(v2.2 AC-2.2)*
* **AC-7.2a (Finished conversations):** With subtitles and a fixed cut duration, no candidate ends right before a sentence that opens with a continuation word (`tapi`, `dan`, `but`, …) or right after a question, unless that is the chapter end. Reasons never show `Clean sentence finish` / `Dense speech` or filler words. *(TC-20, TC-21)*
* **AC-7.3 (Grounded Gemini Refinement):** When Gemini runs, every returned `clipStart`/`clipEnd` stays inside its parent chapter, and summaries/reasons that mention numbers or tickers absent from the video are replaced by the Pass 1 text. *(v2.2 AC-2.3)*
* **AC-7.5 (Gemini chapters):** With `GEMINI_API_KEY`, analyzing a video that has no creator chapters returns `source: "chapters"`, `chaptersBy: "gemini"`, chapters that start at 0, are ≥ 30s apart and end at the video duration, and a summary per chapter. Changing the cut duration reuses the same chapters (no second Gemini call). If Gemini fails, the response is the heatmap/chat/empty result it would have been without Gemini. *(TC-22)*
* **AC-7.6 (Moments):** A sports, games or music video is never cut into chapter parts: every recommended clip is one event, `before + after` seconds around it (sports 35s), with Gemini's label as its title when Gemini runs, otherwise a heatmap/chat peak. A football highlights video with Gemini lists its goals and big saves by name.
* **AC-7.8 (Game clips):** A games recommendation is ~50–80s long, ends on a finished sentence when there is a transcript, and its rendered MP4 starts with its 2–15s hook, then 0.5s of color bars with a 1 kHz beep, then the full clip (file length = hook + 0.5s + clip).
* **AC-7.10 (Post captions):** Every rendered clip card shows a single-line caption ending in `#shorts` with a working Copy button; a Gemini caption that cites a number not in the source is replaced by the fallback.
* **AC-7.11 (Talk hooks):** A finance, podcast/talk or entertainment video analyzed without a cut length gives parts of about 60–120s, each with a 6–15s hook; the rendered MP4 is hook + 0.2s + clip long and dips to black at the cut; with the row's Hook switch off, it is the clip alone. The hook headline is letters and numbers only (no `(Part 1/3)`) and stays above the bottom 19% of the frame. An auto-dubbed video (several `-orig` caption tracks) is analyzed from its original track's transcript, not a dub's. With Gemini, every recommended clip has its own caption about that clip, not the chapter title.
* **AC-7.9 (Cut tail):** No speech-based cut ends before the last word: the end is at least 0.3s after it, unless the next sentence starts sooner.
* **AC-7.7 (Auto domain):** A Sports/Gaming/Music category video stays in that domain even when its transcript mentions money; a podcast that talks about salaries is `podcast_talk`, not `finance`.
* **AC-7.12 (Library cleanup):** Deleting one clip removes its MP4 and its library entry (the video disappears with its last clip); deleting a video removes its folder; Delete all empties the Saved Library but leaves non-video folders in `OUTPUT_DIR`. Cancelling the confirmation deletes nothing.
* **AC-7.13 (Saved analyses):** Analyzing a video a second time with the same settings, also after a server restart and with another link form (`youtu.be/…`, bare ID), returns the first result without yt-dlp or Gemini calls and shows "Saved <date>". Clicking a Saved Library card shows that analysis next to the clips. Re-analyze fetches again and replaces the saved copy.
* **AC-7.4 (Filename):** Covered by AC-4.4. *(v2.2 AC-2.4)*

---

## AC-5: Background Poller & VPS Operational Reliability
* **AC-5.1 (API Quota Compliance):** Monitoring 1 channel every 5 minutes uses $\le 2$ YouTube Data API v3 quota units per cycle (`playlistItems.list` + `videos.list`), consuming $< 600$ units/day per channel.
* **AC-5.2 (First-Boot Seeding):** On initial startup with an empty `poller-state.json`, existing channel videos are recorded in `processedVideoIds` without triggering downloads.
* **AC-5.3 (Retry Backoff):** Fresh ended live streams lacking metadata are retried up to 6 times at 10-minute intervals before being marked processed.
* **AC-5.4 (Anti-Block & Concurrency):** `yt-dlp` passes `--cookies` when `cookies.txt` exists and routes `--proxy` only on metadata/chat calls (`includeProxy = true`), omitting it on CDN media downloads (`includeProxy = false`). Concurrent download+encode jobs are bounded to **2** across all callers to prevent OOM crashes.
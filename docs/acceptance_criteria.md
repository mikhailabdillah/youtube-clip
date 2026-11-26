# Acceptance Criteria: Project Clipping

This document defines the formal release and verification criteria for **Project Clipping** across functional behavior, video rendering quality, error handling, and operational reliability.

---

## AC-1: Runtime URL Input & 300ms Debounced Preview
* **AC-1.1 (Zero `.env` Link Hardcoding):** Users can supply any YouTube video or live stream URL (`watch?v=`, `youtu.be/`, `/live/`, `/shorts/`, or 11-character video ID) via the Web UI input without editing `.env` or restarting the application.
* **AC-1.2 (Invalid URL Rejection):** Entering malformed URLs, non-YouTube domains, or empty strings immediately displays a clear validation error without spawning `yt-dlp`.
* **AC-1.3 (300ms Debounce):** In the Web UI, pasting or typing a URL waits **300ms** after the last input event before firing `POST /api/inspect`. Rapid edits within 300ms cancel pending requests so only the final URL is inspected.
* **AC-1.4 (Pre-Download Preview):** Inspection completes without downloading video streams (`--skip-download`) and displays the video title, active detection source (`chapters`, `heatmap`, or `live_chat`), and full list of candidate clips (rank, label, start/end timestamps, duration).

---

## AC-2: Chapter-First Detection & Multi-Part Splitting
* **AC-2.1 (Chapter Priority):** When a video contains `meta.chapters` (1 to $N$ sections), the system selects `chapters` as the primary segmentation source even if `meta.heatmap` is also present or absent.
* **AC-2.2 (Sequential Sub-Splitting):** Each chapter is subdivided from `start_time` to `end_time` into consecutive parts (`Part 1` to `Part M`) matching the user-selected `cutDurationSeconds` (`10s`, `20s`, `30s`, `40s`, `60s`).
* **AC-2.3 (Trailing Remainder Preservation):** When a chapter's length is not an exact multiple of `cutDurationSeconds`, the final part (`Part M`) preserves the exact remaining seconds of that chapter (e.g., `00:00–02:30` split at `40s` yields four clips: `00:00–00:40`, `00:40–01:20`, `01:20–02:00`, and `02:00–02:30` [30s]).
* **AC-2.4 (Micro-Clip Merging):** Any trailing fragment shorter than `3 seconds` is merged into the preceding part rather than emitted as a standalone micro-clip.
* **AC-2.5 (Full Chapter Mode):** Selecting `Full Chapter` (`cutDurationSeconds = null`) produces exactly 1 clip per chapter covering its full `[start_time, end_time]` span.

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
* **AC-4.2 (Output Specification):** Every rendered output file is a valid MP4 (`H.264` High profile, `yuv420p` video + `AAC` audio, `+faststart` moov atom) that plays in Chrome and Safari. `blur_bg`, `pad_black` and `center` outputs are exactly **`1080x1920`**; `original` keeps the source aspect ratio.
* **AC-4.3 (Crop Modes):**
  * `blur_bg` (default) overlays the full `16:9` frame centered over a blurred `1080x1920` background layer without distortion.
  * `pad_black` centers the full frame on a black `1080x1920` canvas.
  * `center` mode crops the horizontal center (`ih*(9/16):ih`) and scales cleanly to `1080x1920`.
  * `original` keeps the source dimensions (rounded to even numbers).
* **AC-4.5 (No Audio-Only Clips):** If `yt-dlp` can only deliver audio for a slice, that clip fails with a clear error, no MP4 is written for it, and the other selected clips still render.
* **AC-4.4 (Temporary File Cleanup & Output Filename Format):** Every intermediate `*_raw.mp4` file is deleted after encoding (even if `ffmpeg` throws an error). Final clips strictly match the naming pattern **`clip_{N}_{chapter}_part-{N}_{datetime}.mp4`**, where:
  * First `{N}` is the 1-based global clip rank (`1..N`).
  * `{chapter}` is the lowercase alphanumeric-and-underscore sanitized chapter slug (or fallback source name such as `heatmap` / `live_chat`).
  * `part-{N}` is the 1-based part number within the chapter (`part-1`, `part-2`, etc.).
  * `{datetime}` is an **all-numeric** 14-digit timestamp (`YYYYMMDDHHmmss`, e.g., `20261125160600`) with zero separators.

---

## AC-5: Background Poller & VPS Operational Reliability
* **AC-5.1 (API Quota Compliance):** Monitoring 1 channel every 5 minutes uses $\le 2$ YouTube Data API v3 quota units per cycle (`playlistItems.list` + `videos.list`), consuming $< 600$ units/day per channel.
* **AC-5.2 (First-Boot Seeding):** On initial startup with an empty `poller-state.json`, existing channel videos are recorded in `processedVideoIds` without triggering downloads.
* **AC-5.3 (Retry Backoff):** Fresh ended live streams lacking metadata are retried up to 6 times at 10-minute intervals before being marked processed.
* **AC-5.4 (Anti-Block & Concurrency):** `yt-dlp` passes `--cookies` when `cookies.txt` exists and routes `--proxy` only on metadata/chat calls (`includeProxy = true`), omitting it on CDN media downloads (`includeProxy = false`). Concurrent download+encode jobs are bounded to **2** across all callers to prevent OOM crashes.
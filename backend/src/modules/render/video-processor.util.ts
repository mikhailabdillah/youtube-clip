import type { CropMode } from "../../common/config/config.js";
import type { ClipCandidate } from "../detection/detection.types.js";

export function sanitizeChapterTitle(title?: string): string {
  if (!title) return "";
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
}

/** All-numeric YYYYMMDDHHmmss timestamp. */
export function formatNumericDateTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** clip_{rank}_{chapter}_part-{N}_{datetime}.mp4 (see docs/technical_architecture_data_specification.md §3.3). */
export function buildOutputFilename(clip: ClipCandidate, now = new Date()): string {
  const chapterSlug = sanitizeChapterTitle(clip.chapterTitle ?? clip.source).slice(0, 36) || "clip";
  return `clip_${clip.rank}_${chapterSlug}_part-${clip.partNumber ?? 1}_${formatNumericDateTime(now)}.mp4`;
}

export type RenderStage = "queued" | "downloading" | "transcribing" | "encoding";

/**
 * ffmpeg video filter args for a layout. `assFileName` (relative: ffmpeg runs with cwd = clip folder,
 * which avoids escaping drive colons/backslashes inside the filter string) burns captions on top of
 * the final frame, so in blur_bg they cover both the blurred background and the foreground.
 *
 * `hook` (seconds from the clip start, needs an audio stream): that range is played first as a preview,
 * then the whole clip. It is cut from the finished frames, so it carries the same layout and captions.
 * The caller maps the audio itself only when there is no hook.
 */
export function buildVideoFilterArgs(cropMode: CropMode, assFileName?: string, hook?: { start: number; end: number }): string[] {
  const captions = assFileName ? `,ass=${assFileName}` : "";
  if (cropMode === "blur_bg") {
    // 9:16 mobile canvas: full uncropped video centered with blurred background.
    // Blur at quarter size then upscale: looks the same, ~4x faster than blurring 1080x1920.
    const filterComplex =
      "[0:v]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[bg];" +
      "[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];" +
      `[bg][fg]overlay=(W-w)/2:(H-h)/2${captions}[v]`;
    return hook ? withHook(filterComplex, hook) : ["-filter_complex", filterComplex, "-map", "[v]"];
  }
  const vf =
    cropMode === "pad_black"
      ? // 9:16 mobile canvas: full uncropped video centered with black bars
        "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black"
      : cropMode === "center"
        ? // 9:16 center crop (zooms and crops sides)
          "crop=ih*(9/16):ih:(iw-ow)/2:0,scale=1080:1920:flags=lanczos"
        : // "original": keep source aspect ratio, only force even dimensions for H.264
          "scale=trunc(iw/2)*2:trunc(ih/2)*2";
  return hook ? withHook(`[0:v]${vf}${captions}[v]`, hook) : ["-vf", vf + captions, "-map", "0:v:0"];
}

/** Appends hook + full clip concatenation to a graph whose final video label is [v]. */
function withHook(graph: string, hook: { start: number; end: number }): string[] {
  const t = `start=${hook.start}:end=${hook.end}`;
  return [
    "-filter_complex",
    graph +
      `;[v]setpts=PTS-STARTPTS,split[vh][vm];[vh]trim=${t},setpts=PTS-STARTPTS[hv]` +
      `;[0:a:0]asetpts=PTS-STARTPTS,asplit[ah][am];[ah]atrim=${t},asetpts=PTS-STARTPTS[ha]` +
      ";[hv][ha][vm][am]concat=n=2:v=1:a=1[vo][ao]",
    "-map", "[vo]",
    "-map", "[ao]",
  ];
}

/**
 * Turns a raw execFile failure (whose message embeds the full command line and stderr dump)
 * into one short line for the UI. The full error still goes to the server log.
 */
export function toFriendlyError(step: "Download" | "Encoding", err: any): Error {
  console.error(`[render] ${step} failed:`, err?.message ?? err);
  const stderr = String(err?.stderr ?? err?.message ?? "");
  if (/Sign in to confirm|not a bot/i.test(stderr)) {
    return new Error("YouTube asked for a bot check. Add data/cookies.txt or try again later.");
  }
  if (/HTTP Error 429/i.test(stderr)) return new Error("YouTube is rate-limiting this IP. Try again in a few minutes.");
  if (/HTTP Error 403/i.test(stderr)) return new Error("YouTube refused the download (403). Update yt-dlp and try again.");
  if (/Private video|Video unavailable|members-only/i.test(stderr)) return new Error("This video is private or unavailable.");
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  const detail = (lines.findLast((l) => l.startsWith("ERROR:")) ?? lines.at(-1) ?? "")
    .replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]{11}:\s*)?/, "")
    .slice(0, 140);
  return new Error(`${step} failed${detail ? `: ${detail}` : ""}`);
}

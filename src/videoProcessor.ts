import { execFile } from "node:child_process";
import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { config, formatSeconds, getYtDlpAntiBlockArgs, type CropMode } from "./config.js";
import type { ClipCandidate } from "./peakDetector.js";

const execFileAsync = promisify(execFile);

// Global cap on concurrent download+encode jobs across all web/poller callers (AC-5.4).
const MAX_CONCURRENT_RENDERS = 2;
let activeRenders = 0;
const renderWaiters: Array<() => void> = [];

async function withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (activeRenders >= MAX_CONCURRENT_RENDERS) {
    await new Promise<void>((resolve) => renderWaiters.push(resolve));
  }
  activeRenders++;
  try {
    return await fn();
  } finally {
    activeRenders--;
    renderWaiters.shift()?.();
  }
}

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

async function hasVideoStream(filePath: string): Promise<boolean> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=codec_type",
    "-of", "csv=p=0",
    filePath,
  ]);
  return stdout.trim().length > 0;
}

export type RenderStage = "queued" | "downloading" | "encoding";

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

/**
 * Downloads only the target timestamp slice and renders a browser-playable MP4
 * (H.264 yuv420p + AAC, faststart) in the selected layout.
 */
export async function downloadAndCropClip(
  videoUrl: string,
  videoId: string,
  clip: ClipCandidate,
  cropModeOverride?: CropMode,
  onStage?: (stage: RenderStage) => void
): Promise<string> {
  if (activeRenders >= MAX_CONCURRENT_RENDERS) onStage?.("queued");
  return withRenderSlot(() =>
    renderClip(videoUrl, videoId, clip, cropModeOverride ?? config.cropMode, onStage)
  );
}

async function renderClip(
  videoUrl: string,
  videoId: string,
  clip: ClipCandidate,
  cropMode: CropMode,
  onStage?: (stage: RenderStage) => void
): Promise<string> {
  const videoOutDir = join(config.outputDir, videoId);
  await mkdir(videoOutDir, { recursive: true });

  const finalFilename = buildOutputFilename(clip);
  const finalPath = join(videoOutDir, finalFilename);
  const rawPath = join(videoOutDir, finalFilename.replace(/\.mp4$/, "_raw.mp4"));

  try {
    // 1. Download ONLY the target time window (stream copy, no re-encode: the mp4 edit list keeps
    //    the cut frame-accurate once we encode below, and avoids encoding every clip twice).
    //    Format order: H.264 over plain HTTPS first (Debian's ffmpeg 5.1 decoded 0 video frames
    //    from YouTube's VP9 HLS streams), then any HTTPS, then anything WITH video. Never a bare
    //    `best`: it can resolve to audio-only when YouTube hides video formats.
    onStage?.("downloading");
    await execFileAsync(
      "yt-dlp",
      [
        ...getYtDlpAntiBlockArgs(false), // Skip residential proxy on CDN video chunks
        "--no-warnings",
        "--download-sections",
        `*${formatSeconds(clip.clipStart)}-${formatSeconds(clip.clipEnd)}`,
        "-f",
        "bv*[height<=1080][vcodec^=avc1][protocol=https]+ba[ext=m4a][protocol=https]" +
          "/bv*[height<=1080][protocol=https]+ba[protocol=https]" +
          "/bv*[height<=1080]+ba/b[height<=1080]/b[vcodec!=none]",
        "--merge-output-format",
        "mp4",
        "-o",
        rawPath,
        "--",
        videoUrl,
      ],
      { maxBuffer: 1024 * 1024 * 50 }
    ).catch((err) => {
      throw toFriendlyError("Download", err);
    });

    if (!(await hasVideoStream(rawPath))) {
      throw new Error("YouTube only sent audio for this clip. Update yt-dlp and check that deno is installed.");
    }

    // 2. Render MP4 via ffmpeg
    onStage?.("encoding");
    const ffmpegArgs = ["-y", "-hide_banner", "-loglevel", "error", "-i", rawPath];

    if (cropMode === "blur_bg") {
      // 9:16 mobile canvas: full uncropped video centered with blurred background.
      // Blur at quarter size then upscale: looks the same, ~4x faster than blurring 1080x1920.
      const filterComplex =
        "[0:v]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[bg];" +
        "[0:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg];" +
        "[bg][fg]overlay=(W-w)/2:(H-h)/2[v]";
      ffmpegArgs.push("-filter_complex", filterComplex, "-map", "[v]");
    } else {
      const vf =
        cropMode === "pad_black"
          ? // 9:16 mobile canvas: full uncropped video centered with black bars
            "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black"
          : cropMode === "center"
            ? // 9:16 center crop (zooms and crops sides)
              "crop=ih*(9/16):ih:(iw-ow)/2:0,scale=1080:1920:flags=lanczos"
            : // "original": keep source aspect ratio, only force even dimensions for H.264
              "scale=trunc(iw/2)*2:trunc(ih/2)*2";
      ffmpegArgs.push("-vf", vf, "-map", "0:v:0");
    }

    ffmpegArgs.push(
      "-map", "0:a:0?",
      "-c:v", "libx264",
      "-preset", "veryfast", // vs "fast": ~2x faster, visually equivalent at CRF 22 for short clips
      "-crf", "22",
      // 10-bit / 4:4:4 sources (VP9.2, AV1 HDR) would otherwise yield High 10 / High 4:4:4 H.264,
      // which Chrome/Safari refuse to play.
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "128k",
      "-movflags", "+faststart",
      finalPath
    );

    await execFileAsync("ffmpeg", ffmpegArgs, { maxBuffer: 1024 * 1024 * 50 }).catch((err) => {
      throw toFriendlyError("Encoding", err);
    });
    return finalPath;
  } catch (err) {
    // Never leave a half-written MP4 (no moov atom) behind: it shows up in the library but cannot play.
    await unlink(finalPath).catch(() => {});
    throw err;
  } finally {
    await unlink(rawPath).catch(() => {});
  }
}

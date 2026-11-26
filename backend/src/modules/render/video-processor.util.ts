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

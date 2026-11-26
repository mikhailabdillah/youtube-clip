import { formatSeconds } from "../../common/utils/time.util.js";
import type { CaptionCue } from "../captions/captions.types.js";
import type { ChapterSegment } from "../detection/detection.types.js";

/** Gemini chapters closer together than this are merged into the earlier one. */
export const MIN_AI_CHAPTER_SECONDS = 30;
export const MAX_AI_CHAPTERS = 40;

/** Raw chapter item requested from Gemini. Untrusted: everything goes through sanitizeAiChapters. */
export interface GeminiChapter {
  start: unknown; // "H:MM:SS" / "MM:SS" (or seconds)
  title: unknown;
  summary: unknown;
}

export interface AiChapters {
  chapters: ChapterSegment[];
  summaries: string[]; // Same order as chapters
}

/** About one chapter per 5 minutes, at least 2, at most MAX_AI_CHAPTERS. */
export function targetChapterCount(durationSeconds: number): number {
  return Math.min(MAX_AI_CHAPTERS, Math.max(2, Math.round(durationSeconds / 300)));
}

/** "1:02:03", "02:03", "123" or 123 -> seconds; null when it is not a timestamp. */
export function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const parts = value.trim().split(":");
  if (parts.length > 3 || parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

/** Single-line plain text, control characters removed, capped. */
export function cleanText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Turns Gemini's chapter list into ChapterSegments: valid timestamps inside the video only, sorted,
 * at least MIN_AI_CHAPTER_SECONDS apart, the first one starting at 0, each ending where the next starts.
 */
export function sanitizeAiChapters(raw: unknown, durationSeconds: number): AiChapters | null {
  if (!Array.isArray(raw) || !(durationSeconds > 0)) return null;
  const parsed = raw
    .map((c: GeminiChapter) => ({
      start: parseTimestamp(c?.start),
      title: cleanText(c?.title, 80),
      summary: cleanText(c?.summary, 400),
    }))
    .filter((c): c is { start: number; title: string; summary: string } =>
      c.start !== null && c.start < durationSeconds - MIN_AI_CHAPTER_SECONDS && c.title !== ""
    )
    .sort((a, b) => a.start - b.start);

  const kept: typeof parsed = [];
  for (const c of parsed) {
    const start = kept.length === 0 ? 0 : Math.floor(c.start);
    if (kept.length > 0 && start - kept[kept.length - 1].start < MIN_AI_CHAPTER_SECONDS) continue;
    kept.push({ ...c, start });
    if (kept.length === MAX_AI_CHAPTERS) break;
  }
  if (kept.length === 0) return null;

  return {
    chapters: kept.map((c, i) => ({
      start_time: c.start,
      end_time: kept[i + 1]?.start ?? durationSeconds,
      title: c.title,
    })),
    summaries: kept.map((c) => c.summary),
  };
}

/**
 * Transcript for the chapter prompt: cues grouped into ~blockSeconds lines, each prefixed with its
 * start ("[00:12:30] ..."), so Gemini can only pick timestamps that exist.
 */
export function transcriptForPrompt(cues: CaptionCue[], blockSeconds = 15, maxChars = 400_000): string {
  const lines: string[] = [];
  let blockStart = -Infinity;
  let words: string[] = [];
  const flush = () => {
    if (words.length) lines.push(`[${formatSeconds(blockStart)}] ${words.join(" ")}`);
    words = [];
  };
  for (const cue of cues) {
    if (cue.start - blockStart >= blockSeconds) {
      flush();
      blockStart = cue.start;
    }
    words.push(cue.text.replace(/\s+/g, " ").trim());
  }
  flush();
  // shortcut: very long transcripts (~10h+) are cut at maxChars; chunk them if that ever matters.
  return lines.join("\n").slice(0, maxChars);
}

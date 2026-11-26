import { formatSeconds } from "../../common/utils/time.util.js";
import { MIN_PART_DURATION_SECONDS } from "../detection/clip-builder.util.js";
import type { ClipCandidate } from "../detection/detection.types.js";
import { cleanText, parseTimestamp } from "./ai-chapters.util.js";

/** Two moments closer than this are the same event (a goal and its replay start); the stronger one stays. */
export const MIN_MOMENT_GAP_SECONDS = 20;
export const MAX_AI_MOMENTS = 30;

/** Raw moment item requested from Gemini. Untrusted: everything goes through sanitizeAiMoments. */
export interface GeminiMoment {
  time: unknown; // "HH:MM:SS" when the event happens (the goal, the clutch kill, the chorus)
  label: unknown;
  description: unknown;
  score: unknown;
}

export interface Moment {
  time: number;
  label: string;
  description: string;
  score: number; // 0-100
}

/**
 * Gemini's moment list -> valid timestamps inside the video, labels single-line, scores 0-100, at least
 * MIN_MOMENT_GAP_SECONDS apart (keeping the higher score), sorted by time. Null when nothing is usable.
 */
export function sanitizeAiMoments(raw: unknown, durationSeconds: number): Moment[] | null {
  if (!Array.isArray(raw) || !(durationSeconds > 0)) return null;
  const parsed = raw
    .map((m: GeminiMoment) => {
      const score = Math.round(Number(m?.score));
      return {
        time: parseTimestamp(m?.time),
        label: cleanText(m?.label, 60),
        description: cleanText(m?.description, 200),
        score: Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 50,
      };
    })
    .filter((m): m is Moment => m.time !== null && m.time < durationSeconds && m.label !== "")
    .sort((a, b) => b.score - a.score);

  const kept: Moment[] = [];
  for (const m of parsed) {
    if (kept.some((k) => Math.abs(k.time - m.time) < MIN_MOMENT_GAP_SECONDS)) continue;
    kept.push({ ...m, time: Math.round(m.time) });
    if (kept.length === MAX_AI_MOMENTS) break;
  }
  return kept.length ? kept.sort((a, b) => a.time - b.time) : null;
}

/** [peak - before, peak + after], clamped to the video. */
export function momentRange(peak: number, duration: number, window: { before: number; after: number }): [number, number] {
  const end = duration > 0 ? duration : peak + window.after;
  return [Math.max(0, Math.round(peak - window.before)), Math.min(end, Math.round(peak + window.after))];
}

/** One clip per Gemini moment (source "moments"); the label doubles as the filename's chapter title. */
export function buildMomentClips(moments: Moment[], duration: number, window: { before: number; after: number }): ClipCandidate[] {
  return moments
    .map((m, i): ClipCandidate => {
      const [clipStart, clipEnd] = momentRange(m.time, duration, window);
      return {
        rank: i + 1,
        source: "moments",
        label: m.label,
        chapterTitle: m.label,
        partNumber: 1,
        totalParts: 1,
        peakTimestamp: m.time,
        rawStart: m.time,
        rawEnd: duration,
        clipStart,
        clipEnd,
        duration: clipEnd - clipStart,
        formattedRange: `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}`,
        hypeScore: m.score / 100,
        clipScore: m.score,
        reason: m.description || undefined,
      };
    })
    .filter((c) => c.duration >= MIN_PART_DURATION_SECONDS);
}

/** Heatmap/chat peaks re-cut to the domain's moment window (they were padded for the topic cut length). */
export function rewindowPeaks(clips: ClipCandidate[], duration: number, window: { before: number; after: number }): ClipCandidate[] {
  return clips.map((c) => {
    const [clipStart, clipEnd] = momentRange(c.peakTimestamp, duration, window);
    return { ...c, clipStart, clipEnd, duration: clipEnd - clipStart, formattedRange: `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}` };
  });
}

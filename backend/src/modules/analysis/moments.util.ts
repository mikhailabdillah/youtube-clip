import { formatSeconds } from "../../common/utils/time.util.js";
import { MIN_PART_DURATION_SECONDS } from "../detection/clip-builder.util.js";
import type { ClipCandidate, HookTransition } from "../detection/detection.types.js";
import { cleanText, parseTimestamp } from "./ai-chapters.util.js";
import { cleanPostCaption } from "./post-caption.util.js";
import { cutAfterSentence, findThoughtEnd, sentenceStartAt, type Sentence } from "./conversation.util.js";

/**
 * Seconds kept around an event. `endOnThought`: with a transcript, start on a sentence and end at the
 * cleanest thought end 0.75-1.5 x `after` past the event (plus a 0.3-1s tail), so the talk is finished. `hook`: also mark the
 * 3-10s peak, replayed at the start of the short as a preview.
 */
export interface MomentWindow {
  before: number;
  after: number;
  endOnThought?: boolean;
  hook?: HookTransition; // Mark a hook and cut to the clip with this transition
}

/** Default hook around a peak when Gemini gave none: the peak itself plus a beat of reaction. */
export const DEFAULT_HOOK = { before: 3, after: 5 };
export const MIN_HOOK_SECONDS = 2;
export const MAX_HOOK_SECONDS = 15;

/** Two moments closer than this are the same event (a goal and its replay start); the stronger one stays. */
export const MIN_MOMENT_GAP_SECONDS = 20;
export const MAX_AI_MOMENTS = 30;

/** Raw moment item requested from Gemini. Untrusted: everything goes through sanitizeAiMoments. */
export interface GeminiMoment {
  time: unknown; // "HH:MM:SS" when the event happens (the goal, the clutch kill, the chorus)
  label: unknown;
  description: unknown;
  score: unknown;
  hookStart?: unknown; // The funniest/most exciting 3-10s, replayed as a preview
  hookEnd?: unknown;
  caption?: unknown; // Ready-to-post caption + hashtags
}

export interface Moment {
  time: number;
  label: string;
  description: string;
  score: number; // 0-100
  hookStart?: number;
  hookEnd?: number;
  caption?: string;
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
      const time = parseTimestamp(m?.time);
      const hookStart = parseTimestamp(m?.hookStart);
      const hookEnd = parseTimestamp(m?.hookEnd);
      // A hook must be short and near its event; otherwise the default hook around `time` is used later.
      const hookOk =
        time !== null && hookStart !== null && hookEnd !== null && hookEnd - hookStart >= MIN_HOOK_SECONDS &&
        hookEnd - hookStart <= MAX_HOOK_SECONDS && Math.abs(hookStart - time) <= 30;
      return {
        time,
        label: cleanText(m?.label, 60),
        description: cleanText(m?.description, 200),
        score: Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 50,
        ...(hookOk ? { hookStart: Math.floor(hookStart), hookEnd: Math.ceil(hookEnd) } : {}),
        ...(cleanPostCaption(m?.caption) ? { caption: cleanPostCaption(m?.caption) } : {}),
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
export function momentRange(peak: number, duration: number, window: MomentWindow): [number, number] {
  const end = duration > 0 ? duration : peak + window.after;
  return [Math.max(0, Math.round(peak - window.before)), Math.min(end, Math.round(peak + window.after))];
}

/** One clip per Gemini moment (source "moments"); the label doubles as the filename's chapter title. */
export function buildMomentClips(moments: Moment[], duration: number, window: MomentWindow): ClipCandidate[] {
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
        ...(m.hookStart !== undefined ? { hookStart: m.hookStart, hookEnd: m.hookEnd } : {}),
        ...(m.caption ? { postCaption: m.caption } : {}),
      };
    })
    .filter((c) => c.duration >= MIN_PART_DURATION_SECONDS);
}

/** Heatmap/chat peaks re-cut to the domain's moment window (they were padded for the topic cut length). */
export function rewindowPeaks(clips: ClipCandidate[], duration: number, window: MomentWindow): ClipCandidate[] {
  return clips.map((c) => {
    const [clipStart, clipEnd] = momentRange(c.peakTimestamp, duration, window);
    return { ...c, clipStart, clipEnd, duration: clipEnd - clipStart, formattedRange: `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}` };
  });
}

/**
 * Final range of a moment clip: with `endOnThought` and a transcript, start on the sentence being spoken
 * and end where the talk finishes, 0.75-1.5 x `after` past the event (games: 30-60s, so the clip runs
 * ~1 minute), plus a 0.3-1s tail after the last word. With `hook`, the
 * preview range (Gemini's, else DEFAULT_HOOK around the peak), clamped inside the clip; dropped if too short.
 */
export function fitMoment(clip: ClipCandidate, sentences: Sentence[], window: MomentWindow, duration: number): ClipCandidate {
  const peak = clip.peakTimestamp;
  const videoEnd = duration > 0 ? duration : clip.clipEnd;
  let [clipStart, clipEnd] = [clip.clipStart, clip.clipEnd];
  if (window.endOnThought && sentences.length > 0) {
    clipStart = sentenceStartAt(sentences, clipStart);
    const end = findThoughtEnd(sentences, peak, window.after, videoEnd);
    if (end !== undefined) clipEnd = cutAfterSentence(sentences, end, videoEnd);
  }
  const { hookStart: _hs, hookEnd: _he, hookTransition: _ht, ...rest } = clip;
  const fitted: ClipCandidate = { ...rest, clipStart, clipEnd, duration: clipEnd - clipStart, formattedRange: `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}` };
  if (!window.hook) return fitted;
  const hookStart = Math.max(clipStart, clip.hookStart ?? peak - DEFAULT_HOOK.before);
  const hookEnd = Math.min(clipEnd, clip.hookEnd ?? peak + DEFAULT_HOOK.after);
  return hookEnd - hookStart >= MIN_HOOK_SECONDS ? { ...fitted, hookStart, hookEnd, hookTransition: window.hook } : fitted;
}

/** Hook from an untrusted render request: kept only inside the clip and 2-15s long. */
export function validHook(c: { clipStart: number; clipEnd: number; hookStart?: unknown; hookEnd?: unknown }): { hookStart: number; hookEnd: number } | null {
  const hookStart = Math.max(c.clipStart, Math.floor(Number(c.hookStart)));
  const hookEnd = Math.min(c.clipEnd, Math.ceil(Number(c.hookEnd)));
  const len = hookEnd - hookStart;
  return Number.isFinite(len) && len >= MIN_HOOK_SECONDS && len <= MAX_HOOK_SECONDS ? { hookStart, hookEnd } : null;
}

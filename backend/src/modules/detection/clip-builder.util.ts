import { config } from "../../common/config/config.js";
import { formatSeconds } from "../../common/utils/time.util.js";
import type {
  ChapterSegment,
  ClipCandidate,
  CutDurationSetting,
  DetectionOptions,
  DetectionSource,
  HeatmapSegment,
} from "./detection.types.js";

/**
 * Calculates clipStart, clipEnd, and formattedRange based on PRD v1.1 formulas.
 */
export function calculateCutBounds(
  source: DetectionSource,
  rawStart: number,
  rawEnd: number,
  peakTimestamp: number,
  videoDuration: number,
  cutDuration: CutDurationSetting = 40
): { clipStart: number; clipEnd: number; duration: number; formattedRange: string } {
  let clipStart: number;
  let clipEnd: number;

  if (source === "chapters") {
    // For Chapters:
    // clipStart = Math.floor(chapter.start_time)
    // If Full Chapter: clipEnd = Math.min(videoDuration, Math.ceil(chapter.end_time))
    // If fixed duration D: clipEnd = Math.min(videoDuration, Math.ceil(chapter.end_time), clipStart + D)
    clipStart = Math.floor(rawStart);
    if (cutDuration === "full") {
      clipEnd = Math.min(videoDuration, Math.ceil(rawEnd));
    } else {
      const D = typeof cutDuration === "number" ? cutDuration : 40;
      clipEnd = Math.min(videoDuration, Math.ceil(rawEnd), clipStart + D);
    }
  } else {
    // For Heatmap / Live Chat:
    // Preserve 37.5% / 62.5% lead-in vs follow-through ratio around peakTimestamp:
    // padBefore = Math.round(D * 0.375), padAfter = D - padBefore
    // clipStart = Math.max(0, Math.floor(peakTimestamp - padBefore))
    // clipEnd = Math.min(videoDuration, Math.ceil(peakTimestamp + padAfter))
    const D = typeof cutDuration === "number" ? cutDuration : 40;
    const padBefore = Math.round(D * 0.375);
    const padAfter = D - padBefore;
    clipStart = Math.max(0, Math.floor(peakTimestamp - padBefore));
    clipEnd = Math.min(videoDuration, Math.ceil(peakTimestamp + padAfter));
  }

  // Ensure clipEnd is always strictly greater than clipStart
  if (clipEnd <= clipStart) {
    clipEnd = Math.min(videoDuration, clipStart + 10);
  }

  const duration = clipEnd - clipStart;
  const formattedRange = `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}`;

  return { clipStart, clipEnd, duration, formattedRange };
}

export const MIN_PART_DURATION_SECONDS = 3;

/**
 * Fixed split: sequential parts of D seconds. The last part keeps the remaining seconds; a remainder
 * shorter than MIN_PART_DURATION_SECONDS is merged into the previous part instead of becoming a micro-clip.
 */
export function splitFixed(chStart: number, chEnd: number, D: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  for (let cursor = chStart; cursor < chEnd; cursor += D) {
    const partEnd = Math.min(chEnd, cursor + D);
    if (partEnd - cursor < MIN_PART_DURATION_SECONDS && parts.length > 0) {
      parts[parts.length - 1][1] = partEnd;
    } else {
      parts.push([cursor, partEnd]);
    }
  }
  return parts;
}

/**
 * Subdivides each chapter's [start_time, end_time] span into sequential parts (Part 1..M) of about
 * cutDuration. `split` decides the part edges (the analysis passes a transcript-aware one).
 */
export function buildClipsFromChapters(
  chapters: ChapterSegment[],
  videoDuration: number,
  cutDuration: CutDurationSetting = 40,
  split: (chStart: number, chEnd: number, D: number) => Array<[number, number]> = splitFixed
): ClipCandidate[] {
  const clips: ClipCandidate[] = [];
  let globalRank = 1;

  chapters.forEach((ch, idx) => {
    const chStart = Math.max(0, Math.floor(ch.start_time));
    const chEnd = Math.min(videoDuration, Math.ceil(ch.end_time));
    if (chEnd - chStart < MIN_PART_DURATION_SECONDS) return;

    const title = ch.title && ch.title.trim() ? ch.title.trim() : "Untitled Chapter";
    const D = cutDuration === "full" ? chEnd - chStart : cutDuration > 0 ? cutDuration : 40;

    const parts = split(chStart, chEnd, D);

    parts.forEach(([clipStart, clipEnd], p) => {
      clips.push({
        rank: globalRank++,
        source: "chapters",
        label: parts.length > 1 ? `${title} (Part ${p + 1}/${parts.length})` : title,
        chapterTitle: title,
        chapterIndex: idx + 1,
        partNumber: p + 1,
        totalParts: parts.length,
        peakTimestamp: Math.round((clipStart + clipEnd) / 2),
        rawStart: ch.start_time,
        rawEnd: ch.end_time,
        clipStart,
        clipEnd,
        duration: clipEnd - clipStart,
        formattedRange: `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}`,
        hypeScore: 1.0,
      });
    });
  });

  return clips;
}

/**
 * Filters local maxima and greedily selects top peaks separated by minGapSeconds.
 */
export function findTopHypePeaks(
  segments: HeatmapSegment[],
  videoDuration: number,
  source: "heatmap" | "live_chat",
  opts?: DetectionOptions
): ClipCandidate[] {
  if (segments.length === 0) return [];

  const topNClips = opts?.topNClips ?? config.topNClips;
  const minIntensity = opts?.minIntensity ?? config.minIntensity;
  const minGapSeconds = opts?.minGapSeconds ?? config.minGapSeconds;
  const cutDuration = opts?.cutDuration ?? 40;

  const allMaxima: { peakTime: number; intensity: number }[] = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const val = seg.value;
    const prev = i > 0 ? segments[i - 1].value : 0;
    const next = i < segments.length - 1 ? segments[i + 1].value : 0;

    // Filter local maxima where value >= prev and value >= next
    if (val >= prev && val >= next && val > 0) {
      const peakTime = (seg.start_time + seg.end_time) / 2;
      allMaxima.push({ peakTime, intensity: val });
    }
  }

  allMaxima.sort((a, b) => b.intensity - a.intensity);

  // Filter candidates: prefer peaks >= minIntensity, but adaptively fallback to relative peaks
  let candidates = allMaxima.filter((c) => c.intensity >= minIntensity);
  if (candidates.length === 0 && allMaxima.length > 0) {
    candidates = allMaxima.slice(0, Math.max(topNClips * 2, 5));
  }

  // Greedily pick peaks separated by at least minGapSeconds up to topNClips
  const selected: { peakTime: number; intensity: number }[] = [];
  for (const cand of candidates) {
    if (selected.length >= topNClips) break;
    const tooClose = selected.some(
      (sel) => Math.abs(sel.peakTime - cand.peakTime) < minGapSeconds
    );
    if (!tooClose) {
      selected.push(cand);
    }
  }

  selected.sort((a, b) => a.peakTime - b.peakTime);

  return selected.map((pick, index) => {
    const peakTimestamp = Math.round(pick.peakTime);
    const bounds = calculateCutBounds(
      source,
      peakTimestamp,
      videoDuration,
      peakTimestamp,
      videoDuration,
      cutDuration
    );

    return {
      rank: index + 1,
      source,
      chapterTitle: source,
      partNumber: 1,
      totalParts: 1,
      peakTimestamp,
      rawStart: peakTimestamp,
      rawEnd: videoDuration,
      clipStart: bounds.clipStart,
      clipEnd: bounds.clipEnd,
      duration: bounds.duration,
      formattedRange: bounds.formattedRange,
      hypeScore: Number(pick.intensity.toFixed(3)),
    };
  });
}

import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { config, formatSeconds, getYtDlpAntiBlockArgs } from "./config.js";

const execFileAsync = promisify(execFile);

export interface ChapterSegment {
  start_time: number;
  end_time: number;
  title: string;
}

export interface HeatmapSegment {
  start_time: number;
  end_time: number;
  value: number;
}

export type DetectionSource = "chapters" | "heatmap" | "live_chat";

export interface ClipCandidate {
  rank: number;
  source: DetectionSource;
  label?: string; // Display label, e.g. "Intro (Part 1/4)"
  chapterTitle?: string; // Raw chapter title, or the source name for heatmap/live_chat (used in filenames)
  chapterIndex?: number; // 1-based, chapters only
  partNumber?: number; // 1-based part within the chapter
  totalParts?: number;
  peakTimestamp: number;
  rawStart: number; // Original chapter start or peak center
  rawEnd: number; // Original chapter end or video duration
  clipStart: number;
  clipEnd: number;
  duration: number;
  formattedRange: string;
  hypeScore: number; // 1.0 for chapters; 0.0 - 1.0 for heatmap/live_chat
}

export interface DetectionResult {
  videoId: string;
  title: string;
  duration: number;
  source: DetectionSource | "none";
  message?: string; // "The videos doesnt have metadata yet" when source === "none"
  clips: ClipCandidate[];
  chapters?: ChapterSegment[];
}

export type CutDurationSetting = number | "full";

export interface DetectionOptions {
  topNClips?: number;
  minIntensity?: number;
  minGapSeconds?: number;
  cutDuration?: CutDurationSetting;
}

// [ON HOLD - Future AI Integration]
export interface AiHighlightProvider {
  detectSegments(
    videoUrl: string,
    durationSeconds: number,
    clipDuration: number
  ): Promise<ClipCandidate[]>;
}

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
 * Subdivides each chapter's [start_time, end_time] span into sequential parts of cutDuration
 * (Part 1..M). The last part keeps the remaining seconds; a remainder shorter than
 * MIN_PART_DURATION_SECONDS is merged into the previous part instead of becoming a micro-clip.
 */
export function buildClipsFromChapters(
  chapters: ChapterSegment[],
  videoDuration: number,
  cutDuration: CutDurationSetting = 40
): ClipCandidate[] {
  const clips: ClipCandidate[] = [];
  let globalRank = 1;

  chapters.forEach((ch, idx) => {
    const chStart = Math.max(0, Math.floor(ch.start_time));
    const chEnd = Math.min(videoDuration, Math.ceil(ch.end_time));
    if (chEnd - chStart < MIN_PART_DURATION_SECONDS) return;

    const title = ch.title && ch.title.trim() ? ch.title.trim() : "Untitled Chapter";
    const D = cutDuration === "full" ? chEnd - chStart : cutDuration > 0 ? cutDuration : 40;

    const parts: Array<[number, number]> = [];
    for (let cursor = chStart; cursor < chEnd; cursor += D) {
      const partEnd = Math.min(chEnd, cursor + D);
      if (partEnd - cursor < MIN_PART_DURATION_SECONDS && parts.length > 0) {
        parts[parts.length - 1][1] = partEnd;
      } else {
        parts.push([cursor, partEnd]);
      }
    }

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

/**
 * Downloads and parses .live_chat.json line-by-line via node:readline,
 * buckets message activity into 10-second intervals, applies a 3-bucket moving average,
 * and normalizes to standard HeatmapSegments.
 */
async function extractChatVelocitySegments(
  videoUrl: string
): Promise<HeatmapSegment[]> {
  const tempDir = await mkdtemp(join(tmpdir(), "yt-chat-"));

  try {
    const args = [
      ...getYtDlpAntiBlockArgs(true),
      "--skip-download",
      "--write-subs",
      "--sub-langs",
      "live_chat",
      "-o",
      join(tempDir, "%(id)s"),
      "--",
      videoUrl,
    ];

    try {
      await execFileAsync("yt-dlp", args, { maxBuffer: 1024 * 1024 * 20 });
    } catch {
      return [];
    }

    const files = await readdir(tempDir);
    const chatFile = files.find((f: string) => f.endsWith(".live_chat.json"));
    if (!chatFile) {
      return [];
    }

    const chatPath = join(tempDir, chatFile);
    const rl = createInterface({
      input: createReadStream(chatPath, { encoding: "utf-8" }),
      crlfDelay: Infinity,
    });

    const buckets: Record<number, number> = {};

    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        const replayAction = item.replayChatItemAction;
        if (!replayAction) continue;

        const offsetMs = Number(replayAction.videoOffsetTimeMsec);
        if (isNaN(offsetMs) || offsetMs < 0) continue; // Discard pre-stream lobby

        let weight = 1;
        const actions = replayAction.actions ?? [];
        for (const act of actions) {
          if (act.addLiveChatTickerItemAction) {
            weight = 3;
            break;
          }
        }

        const bucketIdx = Math.floor(offsetMs / 1000 / 10);
        buckets[bucketIdx] = (buckets[bucketIdx] ?? 0) + weight;
      } catch {
        // Skip malformed JSON lines safely
      }
    }

    const indices = Object.keys(buckets).map(Number);
    if (indices.length === 0) return [];

    const maxBucket = Math.max(...indices);
    const counts = new Array<number>(maxBucket + 1).fill(0);
    for (const [idxStr, count] of Object.entries(buckets)) {
      counts[Number(idxStr)] = count;
    }

    // Smooth counts using a 3-bucket weighted moving average:
    // S_i = (C_{i-1} + 2*C_i + C_{i+1}) / 4
    const smoothed = new Array<number>(counts.length);
    let maxS = 0;

    for (let i = 0; i < counts.length; i++) {
      const prev = i > 0 ? counts[i - 1] : 0;
      const curr = counts[i];
      const next = i < counts.length - 1 ? counts[i + 1] : 0;
      const s = (prev + 2 * curr + next) / 4;
      smoothed[i] = s;
      if (s > maxS) maxS = s;
    }

    if (maxS === 0) return [];

    return smoothed.map((s, idx) => ({
      start_time: idx * 10,
      end_time: (idx + 1) * 10,
      value: s / maxS,
    }));
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

// 15-minute preview cache so re-pastes and cut-duration changes don't re-run yt-dlp.
// Only results that produced clips are cached: empty metadata must be re-checked (poller retries every 10m).
const META_CACHE_TTL_MS = 15 * 60 * 1000;
const metaCache = new Map<string, { at: number; meta: any; chat?: HeatmapSegment[] }>();

function cacheMeta(videoUrl: string, meta: any, chat?: HeatmapSegment[]): void {
  const now = Date.now();
  for (const [key, entry] of metaCache) {
    if (now - entry.at >= META_CACHE_TTL_MS) metaCache.delete(key);
  }
  metaCache.set(videoUrl, { at: metaCache.get(videoUrl)?.at ?? now, meta, chat });
}

async function fetchVideoMeta(videoUrl: string): Promise<any> {
  const args = [
    ...getYtDlpAntiBlockArgs(true),
    "--skip-download",
    "--dump-single-json",
    "--no-warnings",
    "--",
    videoUrl,
  ];
  const { stdout } = await execFileAsync("yt-dlp", args, { maxBuffer: 1024 * 1024 * 50 });
  const { id, title, duration, chapters, heatmap } = JSON.parse(stdout);
  return { id, title, duration, chapters, heatmap };
}

/**
 * Detects highlight segments following the strict PRD v1.1 hierarchy:
 * Tier 1: meta.chapters (Categories 1..N)
 * Tier 2: meta.heatmap (Most Replayed Heatmap)
 * Tier 3: live_chat velocity (Ended live streams)
 * Tier 4: Empty State ("The videos doesnt have metadata yet")
 */
export async function detectHypeClips(
  videoUrl: string,
  opts?: DetectionOptions
): Promise<DetectionResult> {
  const cached = metaCache.get(videoUrl);
  const isFresh = cached && Date.now() - cached.at < META_CACHE_TTL_MS;
  const meta = isFresh ? cached.meta : await fetchVideoMeta(videoUrl);
  const videoId = String(meta.id ?? "");
  const title = String(meta.title ?? "Unknown Video");
  const duration = Number(meta.duration ?? 0);
  const cutDuration = opts?.cutDuration ?? 40;

  // Tier 1: Video Chapters (meta.chapters)
  if (Array.isArray(meta.chapters) && meta.chapters.length > 0) {
    const chapters: ChapterSegment[] = meta.chapters.map((c: any) => ({
      start_time: Number(c.start_time ?? 0),
      end_time: Number(c.end_time ?? duration),
      title: String(c.title ?? "Untitled Chapter").trim(),
    }));

    const clips = buildClipsFromChapters(chapters, duration, cutDuration);
    cacheMeta(videoUrl, meta);

    return {
      videoId,
      title,
      duration,
      source: "chapters",
      chapters,
      clips,
    };
  }

  // Tier 2: Most Replayed Heatmap (meta.heatmap)
  if (Array.isArray(meta.heatmap) && meta.heatmap.length > 0) {
    const segments: HeatmapSegment[] = meta.heatmap.map((h: any) => ({
      start_time: Number(h.start_time),
      end_time: Number(h.end_time),
      value: Number(h.value),
    }));

    const clips = findTopHypePeaks(segments, duration, "heatmap", opts);
    if (clips.length > 0) {
      cacheMeta(videoUrl, meta);
      return {
        videoId,
        title,
        duration,
        source: "heatmap",
        clips,
      };
    }
  }

  // Tier 3: Live Chat Replay Velocity
  const chatSegments = (isFresh && cached.chat) || (await extractChatVelocitySegments(videoUrl));
  if (chatSegments.length > 0) {
    cacheMeta(videoUrl, meta, chatSegments);
    const fallbackDuration = duration || chatSegments[chatSegments.length - 1].end_time;
    const clips = findTopHypePeaks(chatSegments, fallbackDuration, "live_chat", opts);
    if (clips.length > 0) {
      return {
        videoId,
        title,
        duration: fallbackDuration,
        source: "live_chat",
        clips,
      };
    }
  }

  // Tier 4: Empty Metadata State
  return {
    videoId,
    title,
    duration,
    source: "none",
    message: "The videos doesnt have metadata yet",
    clips: [],
  };
}

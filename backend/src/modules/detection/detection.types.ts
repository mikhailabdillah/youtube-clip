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

export type DetectionSource = "chapters" | "heatmap" | "live_chat" | "moments"; // moments: Gemini-found events (analysis only)

/** Hook -> clip cut: TV color bars + beep (games), or a warm light-leak flash (talk/entertainment). */
export const HOOK_TRANSITIONS = ["bars", "light_leak"] as const;
export type HookTransition = (typeof HOOK_TRANSITIONS)[number];

export interface ClipCandidate {
  rank: number;
  source: DetectionSource;
  label?: string; // Display label, e.g. "Intro (Part 1/4)"
  chapterTitle?: string; // Raw chapter title, the moment label, or the source name for heatmap/live_chat (used in filenames)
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
  postCaption?: string; // Ready-to-post caption + hashtags (Gemini, else buildPostCaption)
  hookStart?: number; // Optional 2-15s preview inside [clipStart, clipEnd], played again at the start
  hookEnd?: number;
  hookTransition?: HookTransition; // Cut between the hook and the clip (default "bars")
  clipScore?: number; // 0-100 integer, set by the analysis module
  reason?: string; // Why it scored that way, e.g. "Topic: saham, gaji • Clean sentence finish"
}

/** Extra yt-dlp metadata used by analysis (taxonomy, transcript language, heat per chapter). */
export interface VideoContext {
  categories: string[];
  tags: string[];
  description: string;
  captionLanguages: string[]; // Best first: creator subs, then the "<lang>-orig" auto track
  heatmap: HeatmapSegment[];
}

export interface DetectionResult {
  videoId: string;
  title: string;
  duration: number;
  source: DetectionSource | "none";
  message?: string; // "The videos doesnt have metadata yet" when source === "none"
  clips: ClipCandidate[];
  chapters?: ChapterSegment[];
  context?: VideoContext;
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

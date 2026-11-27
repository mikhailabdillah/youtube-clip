import type { DetectionSource } from "../detection/detection.types.js";

export interface VideoClipMeta {
  rank: number;
  label?: string;
  peakTime: number;
  intensity: number;
  clipStart: number;
  clipEnd: number;
  duration: number;
  formattedRange: string;
  source: DetectionSource;
  hookStart?: number; // Played first as a preview; the file is (hookEnd - hookStart) longer than `duration`
  hookEnd?: number;
  postCaption?: string; // Ready-to-post caption + hashtags
  fileName: string;
  url: string;
}

export interface ProcessedVideoResult {
  videoId: string;
  title: string;
  videoUrl: string;
  thumbnailUrl: string;
  processedAt: string;
  source: DetectionSource;
  clips: VideoClipMeta[];
}

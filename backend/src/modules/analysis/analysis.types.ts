import type { ClipCandidate, DetectionResult } from "../detection/detection.types.js";

export const DOMAINS = [
  "sports",
  "games",
  "music",
  "finance",
  "tech",
  "news",
  "podcast_talk",
  "education",
  "entertainment",
] as const;
export type Domain = (typeof DOMAINS)[number];

export interface Taxonomy {
  domain: Domain;
  subTopic: string;
  overridden: boolean; // true when the user picked the domain (domainOverride)
}

export interface ChapterSummary {
  chapterIndex: number; // 1-based
  title: string;
  formattedRange: string;
  durationSeconds: number;
  summary: string;
}

/**
 * How a domain recommends clips. "topic": whole chapters, split into parts (talk, lessons, shows).
 * "moment": one short clip around each peak (goal, clutch, chorus), no chapters or parts.
 */
export type RecommendMode = "topic" | "moment";

/** Relative weight of each Pass 1 signal. Signals without data (no transcript / no heat) drop out. */
export interface ScoreWeights {
  speech: number; // words per second
  boundary: number; // starts/ends on a sentence or pause
  topic: number; // chapter keyword alignment
  heat: number; // Most Replayed heatmap / chat velocity
}

/** POST /api/v1/videos/analyze response. `clips` is every candidate (all chapter parts), each with clipScore. */
export interface AnalyzeResult extends Omit<DetectionResult, "context"> {
  taxonomy: Taxonomy | null;
  hasCaptions: boolean;
  availableCaptionLanguages: string[]; // Best first; the UI defaults to [0]
  videoSummary: string;
  chapterSummaries: ChapterSummary[];
  recommendedClips: ClipCandidate[]; // Top N by clipScore, sorted by clipStart, rank 1..N
  scoredBy: "manual" | "gemini";
  chaptersBy: "creator" | "gemini" | null; // "gemini" = generated because the video had none (FR-7.5)
  aiCaptions: boolean; // Gemini transcribes clips whose video has no subtitles (FR-6.5)
  whisperCaptions: boolean; // No subtitles: the transcript (and clip captions) come from Whisper
  savedAt?: string; // ISO time the result was first saved; set only when served from data/analyses/
}

/** Structured output requested from Gemini (Pass 2). Everything is re-validated before use. */
export interface GeminiRefinement {
  subTopic?: string;
  videoSummary?: string;
  chapterSummaries?: Array<{ chapterIndex: number; summary: string }>;
  clips?: Array<{ id: number; clipScore: number; clipStart: number; clipEnd: number; reason: string; caption?: string; hookStart?: number; hookEnd?: number }>;
}

/** One answer of GeminiService.captionClips (untrusted: see applyClipCaptions). */
export interface GeminiClipCaption {
  id: number;
  caption?: unknown;
  hookStart?: unknown;
  hookEnd?: unknown;
}

/** Per-video facts that Gemini output is checked against (verifyGroundedClaims). */
export interface KnowledgeGraph {
  video: { title: string; domain: Domain; subTopic: string };
  chapters: Array<{ chapterIndex: number; title: string; start: number; end: number; keywords: string[] }>;
  entities: string[];
  numbers: string[]; // Normalized (digits only) numbers that appear in the source
  vocabulary: Set<string>; // Every source token, lowercased; not sent to Gemini
}

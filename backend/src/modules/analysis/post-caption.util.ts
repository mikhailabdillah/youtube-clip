import { cleanText } from "./ai-chapters.util.js";
import type { Domain } from "./analysis.types.js";

/** Longest caption kept (TikTok/Shorts allow more, but a short caption reads better on a phone). */
export const MAX_POST_CAPTION_CHARS = 300;

const DOMAIN_HASHTAG: Record<Domain, string> = {
  sports: "#sports",
  games: "#gaming",
  music: "#music",
  finance: "#finance",
  tech: "#tech",
  news: "#news",
  podcast_talk: "#podcast",
  education: "#education",
  entertainment: "#entertainment",
};

/** Caption text from Gemini or a render request: single line, control characters removed, capped. */
export function cleanPostCaption(value: unknown): string | undefined {
  return typeof value === "string" ? cleanText(value, MAX_POST_CAPTION_CHARS) || undefined : undefined;
}

/**
 * Fallback caption when Gemini wrote none: the clip title (or the video title for an unlabeled peak),
 * then the domain hashtag, up to two topic keywords as hashtags, and #shorts.
 */
export function buildPostCaption(input: { label?: string; videoTitle: string; domain: Domain; keywords: string[] }): string {
  const title = (input.label || input.videoTitle).trim();
  const tags = [
    DOMAIN_HASHTAG[input.domain],
    ...input.keywords.map((k) => `#${k.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")}`).filter((t) => t.length > 3).slice(0, 2),
    "#shorts",
  ];
  return cleanText(`${title} ${[...new Set(tags)].join(" ")}`, MAX_POST_CAPTION_CHARS);
}

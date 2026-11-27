import type { CaptionCue } from "../captions/captions.types.js";
import { MIN_PART_DURATION_SECONDS } from "../detection/clip-builder.util.js";
import type { ChapterSegment, ClipCandidate } from "../detection/detection.types.js";
import type { ChapterSummary, GeminiClipCaption, GeminiRefinement, KnowledgeGraph, Taxonomy } from "./analysis.types.js";
import { cleanPostCaption } from "./post-caption.util.js";
import { validHook } from "./moments.util.js";
import { cueText, extractKeywords, parentBounds, pickRecommended, tokenize, withRange } from "./analysis.util.js";

/** Gemini may move a clip edge at most this far from its Pass 1 position. */
export const MAX_EDGE_SHIFT_SECONDS = 15;

/** "500.000", "500,000" and "500000" are the same claim. */
export function normalizeNumber(raw: string): string {
  return raw.replace(/[.,]/g, "").replace(/^0+(?=\d)/, "");
}

const NUMBER_PATTERN = /\d+(?:[.,]\d+)*/g;
const TICKER_PATTERN = /\$?\b[A-Z][A-Z0-9]{1,5}\b/g;

export function buildKnowledgeGraph(input: {
  title: string;
  description: string;
  taxonomy: Taxonomy;
  chapters: ChapterSegment[];
  chapterKeywords: string[][];
  cues: CaptionCue[] | null;
}): KnowledgeGraph {
  const transcript = cueText(input.cues, 0, Infinity);
  const chapterTitles = input.chapters.map((c) => c.title).join(" ");
  const source = [input.title, input.description, chapterTitles, transcript].join(" ");
  return {
    video: { title: input.title, domain: input.taxonomy.domain, subTopic: input.taxonomy.subTopic },
    chapters: input.chapters.map((c, i) => ({
      chapterIndex: i + 1,
      title: c.title,
      start: Math.floor(c.start_time),
      end: Math.ceil(c.end_time),
      keywords: input.chapterKeywords[i] ?? [],
    })),
    entities: [...new Set([...extractKeywords(`${input.title} ${chapterTitles}`, 10), ...extractKeywords(transcript, 15)])],
    numbers: [...new Set((source.match(NUMBER_PATTERN) ?? []).map(normalizeNumber))],
    vocabulary: new Set(tokenize(source)),
  };
}

/**
 * Flags numbers and ticker-like ALL-CAPS tokens in generated text that never appear in the video's
 * own title, description, chapters or transcript (hallucinated stats, prices, tickers).
 */
export function verifyGroundedClaims(text: string, kg: KnowledgeGraph): { grounded: boolean; unsupported: string[] } {
  const numbers = new Set(kg.numbers);
  const unsupported = [
    ...(text.match(NUMBER_PATTERN) ?? []).filter((n) => !numbers.has(normalizeNumber(n))),
    ...(text.match(TICKER_PATTERN) ?? []).filter((t) => !kg.vocabulary.has(t.replace(/^\$/, "").toLowerCase())),
  ];
  return { grounded: unsupported.length === 0, unsupported };
}

export interface RefinedAnalysis {
  subTopic: string;
  videoSummary: string;
  chapterSummaries: ChapterSummary[];
  recommendedClips: ClipCandidate[];
  rejected: string[]; // Ungrounded claims that were dropped (logged)
  captionedKeys: string[]; // clipKey of every recommended clip whose caption Gemini wrote here
}

/** Identity of a candidate across Pass 1, Pass 2 and the recommended list (objects get copied). */
export const clipKey = (c: ClipCandidate) => `${c.chapterIndex ?? "-"}:${c.partNumber ?? 1}:${c.rawStart}`;

/**
 * Applies GeminiService.captionClips answers to `clips` (answer id = index): a caption only when its
 * numbers/tickers are grounded (cleaned), a hook only for clips that have a hook transition and only
 * inside the clip (validHook). Returns new clips in the same order and the rejected claims.
 */
export function applyClipCaptions(
  clips: ClipCandidate[],
  answers: GeminiClipCaption[],
  kg: KnowledgeGraph
): { clips: ClipCandidate[]; rejected: string[] } {
  const rejected: string[] = [];
  const out = [...clips];
  for (const a of answers) {
    const c = Number.isInteger(a?.id) ? out[a.id] : undefined;
    if (!c) continue;
    const text = typeof a.caption === "string" ? a.caption : "";
    const check = verifyGroundedClaims(text, kg);
    if (!check.grounded) rejected.push(...check.unsupported);
    const caption = check.grounded ? cleanPostCaption(text) : undefined;
    const hook =
      c.hookTransition && Number(a.hookStart) >= c.clipStart && Number(a.hookEnd) <= c.clipEnd + 1
        ? validHook({ clipStart: c.clipStart, clipEnd: c.clipEnd, hookStart: a.hookStart, hookEnd: a.hookEnd })
        : null;
    out[a.id] = { ...c, ...(caption ? { postCaption: caption } : {}), ...(hook ?? {}) };
  }
  return { clips: out, rejected };
}

/** "#a #b #shorts" from a caption, in order, without duplicates. */
function hashtagsOf(caption?: string): string {
  return [...new Set(caption?.match(/#[\p{L}\p{N}_]+/gu) ?? [])].join(" ");
}

/**
 * Merges Gemini's Pass 2 output into Pass 1. Anything ungrounded falls back to Pass 1; clip edges are
 * clamped inside the parent chapter (and within MAX_EDGE_SHIFT_SECONDS of Pass 1); scores to 0..100.
 */
export function applyRefinement(
  pass1: { subTopic: string; videoSummary: string; chapterSummaries: ChapterSummary[]; clips: ClipCandidate[]; recommendedClips: ClipCandidate[] },
  refinement: GeminiRefinement,
  kg: KnowledgeGraph,
  opts: { topN: number; videoDuration: number }
): RefinedAnalysis {
  const rejected: string[] = [];
  const grounded = (text: unknown): text is string => {
    if (typeof text !== "string" || !text.trim()) return false;
    const check = verifyGroundedClaims(text, kg);
    if (!check.grounded) rejected.push(...check.unsupported);
    return check.grounded;
  };

  const videoSummary = grounded(refinement.videoSummary) ? refinement.videoSummary.trim() : pass1.videoSummary;
  const subTopic = grounded(refinement.subTopic) ? refinement.subTopic.trim() : pass1.subTopic;

  const chapterSummaries = pass1.chapterSummaries.map((cs) => {
    const refined = refinement.chapterSummaries?.find((r) => r.chapterIndex === cs.chapterIndex);
    return refined && grounded(refined.summary) ? { ...cs, summary: refined.summary.trim() } : cs;
  });

  const refinedClips: ClipCandidate[] = [];
  for (const r of refinement.clips ?? []) {
    const base = Number.isInteger(r?.id) ? pass1.clips[r.id] : undefined;
    if (!base) continue;
    const [chStart, chEnd] = parentBounds(base, opts.videoDuration);
    const lo = Math.max(chStart, base.clipStart - MAX_EDGE_SHIFT_SECONDS);
    const hi = Math.min(chEnd, base.clipEnd + MAX_EDGE_SHIFT_SECONDS);
    const start = Number.isFinite(r.clipStart) ? Math.min(hi, Math.max(lo, Math.floor(r.clipStart))) : base.clipStart;
    const end = Number.isFinite(r.clipEnd) ? Math.min(hi, Math.max(lo, Math.ceil(r.clipEnd))) : base.clipEnd;
    const { hookStart: _hs, hookEnd: _he, ...ranged } = end - start >= MIN_PART_DURATION_SECONDS ? withRange(base, start, end) : base;
    const score = Math.round(Number(r.clipScore));
    // Gemini's hook if it lies inside the final range, else Pass 1's (clamped to the moved edges).
    const geminiHook =
      base.hookTransition && Number(r.hookStart) >= ranged.clipStart && Number(r.hookEnd) <= ranged.clipEnd + 1
        ? validHook({ clipStart: ranged.clipStart, clipEnd: ranged.clipEnd, hookStart: r.hookStart, hookEnd: r.hookEnd })
        : null;
    const hook =
      geminiHook ??
      (base.hookStart !== undefined
        ? validHook({ clipStart: ranged.clipStart, clipEnd: ranged.clipEnd, hookStart: base.hookStart, hookEnd: base.hookEnd })
        : null);
    refinedClips.push({
      ...ranged,
      ...(hook ?? {}),
      clipScore: Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : base.clipScore,
      reason: grounded(r.reason) ? r.reason.trim() : base.reason,
      // Numbers/tickers in the caption must be in the source too; else keep the Pass 1 caption.
      postCaption: (grounded(r.caption) && cleanPostCaption(r.caption)) || base.postCaption,
    });
  }

  // Gemini returns a subset: the other parts of a picked chapter come from Pass 1.
  const refinedKeys = new Set(refinedClips.map((c) => `${c.chapterIndex}:${c.partNumber}`));
  const pool = [...refinedClips, ...pass1.clips.filter((c) => !refinedKeys.has(`${c.chapterIndex}:${c.partNumber}`))];
  const picked = refinedClips.length ? pickRecommended(refinedClips, opts.topN, { pool }) : pass1.recommendedClips;
  // Parts Gemini did not caption borrow the hashtags Gemini wrote for another part of their chapter.
  const chapterTags = new Map<number, string>();
  for (const c of refinedClips) {
    const tags = c.postCaption !== pass1.clips.find((p) => p.chapterIndex === c.chapterIndex && p.partNumber === c.partNumber)?.postCaption
      ? hashtagsOf(c.postCaption) : "";
    if (c.chapterIndex !== undefined && tags && !chapterTags.has(c.chapterIndex)) chapterTags.set(c.chapterIndex, tags);
  }
  const recommendedClips = picked.map((c) => {
    const tags = c.chapterIndex !== undefined && !refinedKeys.has(`${c.chapterIndex}:${c.partNumber}`) ? chapterTags.get(c.chapterIndex) : undefined;
    return tags ? { ...c, postCaption: cleanPostCaption(`${c.label ?? c.chapterTitle ?? ""} ${tags}`) ?? c.postCaption } : c;
  });
  const captionedKeys = refinedClips.filter((c) => c.postCaption !== pass1.clips.find((p) => clipKey(p) === clipKey(c))?.postCaption).map(clipKey);
  return { subTopic, videoSummary, chapterSummaries, recommendedClips, rejected, captionedKeys };
}

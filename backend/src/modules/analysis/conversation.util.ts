import type { CaptionCue } from "../captions/captions.types.js";

/** One spoken sentence with estimated timing (word times are interpolated inside a cue). */
export interface Sentence {
  start: number;
  end: number;
  text: string;
}

const SENTENCE_END = /[.!?…]["')\]]?$/;
// A pause this long ends a sentence even without punctuation (auto-captions rarely have any).
const PAUSE_SECONDS = 0.7;

// A sentence opening with one of these carries the previous thought on ("Tapi ...", "Because ...").
const CONTINUES = new Set(
  `tapi tetapi namun dan terus lalu karena soalnya makanya sehingga padahal atau apalagi bahkan kayak misalnya
  contohnya yaitu yakni bukan but and or because so which like also`.split(/\s+/)
);
// A thought that ends on one of these is unfinished ("... karena", "... to").
const DANGLES = new Set(
  [...CONTINUES, ..."yang untuk di ke dari dengan bahwa kalau kalo the a an to of with that".split(/\s+/)]
);
// A sentence opening with one of these starts a new point, so the previous one is a strong place to stop.
const NEW_POINT = new Set("nah oke okay pertanyaannya sekarang selanjutnya berikutnya intinya anyway alright now next".split(/\s+/));

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Splits cues into sentences on punctuation (when the track has any) and on pauses. */
export function buildSentences(cues: CaptionCue[]): Sentence[] {
  const punctuated = cues.some((c) => /[.!?…]/.test(c.text));
  const out: Sentence[] = [];
  let buffer: string[] = [];
  let start = 0;
  const flush = (end: number) => {
    if (buffer.length) out.push({ start, end, text: buffer.join(" ") });
    buffer = [];
  };
  cues.forEach((cue, i) => {
    const tokens = cue.text.split(/\s+/).filter(Boolean);
    const at = (j: number) => cue.start + ((cue.end - cue.start) * j) / tokens.length;
    tokens.forEach((token, j) => {
      if (!buffer.length) start = at(j);
      buffer.push(token);
      if (punctuated && SENTENCE_END.test(token)) flush(at(j + 1));
    });
    const next = cues[i + 1];
    if (!next || next.start - cue.end >= PAUSE_SECONDS) flush(cue.end);
  });
  return out;
}

/** How cleanly the conversation stops after sentence i: 0 = mid-thought, higher = better. */
export function endQuality(sentences: Sentence[], i: number): number {
  const current = sentences[i];
  const next = sentences[i + 1];
  if (!next) return 3;
  // A question waits for its answer; a trailing comma or connector means the thought goes on.
  if (/[?,;:]["')\]]?$/.test(current.text)) return 0;
  if (DANGLES.has(words(current.text).at(-1) ?? "")) return 0;
  const opener = words(next.text)[0] ?? "";
  if (CONTINUES.has(opener)) return 0;
  return 1 + Number(NEW_POINT.has(opener)) + Number(next.start - current.end >= PAUSE_SECONDS);
}

/**
 * Where a clip starting at `from` should end so the speaker finishes the thought: the cleanest
 * sentence end within [0.75, 1.5] x target, nearest to the target on ties. Never leaves less than
 * half a target before `hardEnd` (the chapter/video end), so no micro-part follows.
 */
export function findThoughtEnd(sentences: Sentence[], from: number, target: number, hardEnd: number): number | undefined {
  const lo = from + target * 0.75;
  const hi = hardEnd - from <= target * 1.5 ? hardEnd : Math.min(from + target * 1.5, hardEnd - target * 0.5);
  const goal = from + target;
  let best: number | undefined;
  let bestQuality = 0;
  sentences.forEach((s, i) => {
    if (s.end < lo || s.end > hi) return;
    const q = endQuality(sentences, i);
    if (q > bestQuality || (q > 0 && q === bestQuality && Math.abs(s.end - goal) < Math.abs(best! - goal))) {
      best = s.end;
      bestQuality = q;
    }
  });
  return best;
}

/** Silence kept after the last word so the cut never clips it. */
export const END_TAIL_SECONDS = 0.3;

/**
 * Whole-second cut just after speech ends at `end`: ceil(end + 0.3), i.e. 0.3-1.3s of tail, but never
 * past the start of the next sentence/cue (`nextStart`) beyond the unavoidable rounding up, nor `hardEnd`.
 */
export function cutAfter(end: number, nextStart: number | undefined, hardEnd: number): number {
  const withTail = Math.ceil(end + END_TAIL_SECONDS);
  const cut = nextStart !== undefined && nextStart < withTail ? Math.max(Math.ceil(end), Math.floor(nextStart)) : withTail;
  return Math.min(hardEnd, cut);
}

/** cutAfter for a sentence end from findThoughtEnd. */
export function cutAfterSentence(sentences: Sentence[], end: number, hardEnd: number): number {
  return cutAfter(end, sentences.find((s) => s.start >= end)?.start, hardEnd);
}

/** Splits [chStart, chEnd] into parts of about `target` seconds that each end on a finished thought. */
export function splitAtThoughts(sentences: Sentence[], chStart: number, chEnd: number, target: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let cursor = chStart;
  while (chEnd - cursor > target * 1.5) {
    const end = findThoughtEnd(sentences, cursor, target, chEnd);
    // No clean ending in range (e.g. one long unpunctuated run): fall back to the fixed cut.
    const cut = end === undefined ? cursor + target : cutAfterSentence(sentences, end, chEnd);
    parts.push([cursor, cut]);
    cursor = cut;
  }
  parts.push([cursor, chEnd]);
  return parts;
}

/** Start of the sentence that is being spoken at `t` (if it began at most `maxBack` seconds earlier). */
export function sentenceStartAt(sentences: Sentence[], t: number, maxBack = 5): number {
  const s = sentences.find((x) => x.end > t);
  return s && s.start <= t && t - s.start <= maxBack ? Math.floor(s.start) : t;
}

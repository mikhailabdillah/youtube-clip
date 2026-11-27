import { formatSeconds } from "../../common/utils/time.util.js";
import type { CaptionCue } from "../captions/captions.types.js";
import { buildClipsFromChapters, MIN_PART_DURATION_SECONDS } from "../detection/clip-builder.util.js";
import type {
  ChapterSegment,
  ClipCandidate,
  CutDurationSetting,
  HeatmapSegment,
  VideoContext,
} from "../detection/detection.types.js";
import type { ChapterSummary, Domain, RecommendMode, ScoreWeights, Taxonomy } from "./analysis.types.js";
import type { HookTransition } from "../detection/detection.types.js";
import { fitMoment, MAX_HOOK_SECONDS, type MomentWindow } from "./moments.util.js";
import { buildPostCaption } from "./post-caption.util.js";
import { DOMAINS } from "./analysis.types.js";
import {
  buildSentences,
  cutAfter,
  cutAfterSentence,
  endQuality,
  findThoughtEnd,
  type Sentence,
  sentenceStartAt,
  splitAtThoughts,
} from "./conversation.util.js";

// English + Indonesian filler words (the main audience); everything else counts as a keyword candidate.
const STOPWORDS = new Set(
  `the and but for with from that this these those you your yours they them their there here what which who whom
  when where why how are was were been being have has had does did will would can could should just like really very
  yeah okay oke not yes about into out over more most some any all also than too get got going gonna know think want
  one two thing things lot because then its it's i'm don't that's we're you're dan yang di ke dari ini itu aku gue gua
  lo lu kamu kita kami dia mereka ada tidak nggak gak enggak aja juga sih kan nah jadi tapi kalau kalo udah sudah belum
  bisa mau buat untuk dengan atau karena terus lagi akan pada dalam seperti sama saya anda apa siapa mana gimana kenapa
  banget dong deh loh tuh nih eee emang memang kayak gitu gini begitu begini punya bilang tahu tau ya oh eh ah hmm
  harus banyak lebih sekarang kayaknya mungkin berapa nanti soalnya misalnya pokoknya tahun doang cuma cuman iya
  adalah bersama berarti orang sejak tiba mesti barang sebuah para hal bahwa oleh saat ketika setelah sebelum masih
  pernah selalu semua setiap sendiri tetap hanya paling sangat cukup baru lalu kemudian pun lah kah nya gw elo ngga
  kok biar supaya agar namun tadi tadinya dasarnya sebenarnya bener benar beneran sampai sampe dulu kali kalian ia
  satu dua tiga empat lima pertama kedua ketiga dibilang ngomong ngomongin kek mah toh wah lho sana sini situ yaitu
  yakni tersebut macam terhadap antara melalui menjadi jadinya dilakuin bikin make made said say says well right see
  look way much many even still back now actually basically literally something someone everyone bukan entar ntar
  jelas`.split(/\s+/)
);

export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Most frequent non-filler words (>= 3 letters, not pure numbers) said at least `minCount` times.
 * `weight` boosts distinctive words (e.g. rare in other chapters) over ones said everywhere.
 */
export function extractKeywords(text: string, n = 5, minCount = 1, weight: (word: string) => number = () => 1): string[] {
  const counts = new Map<string, number>();
  for (const t of tokenize(text)) {
    if (t.length < 3 || STOPWORDS.has(t) || /^\d+$/.test(t)) continue;
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, c]) => c >= minCount)
    .map(([w, c]): [string, number] => [w, c * weight(w)])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([w]) => w);
}

/** Spoken text of the cues overlapping [start, end]. */
export function cueText(cues: CaptionCue[] | null, start: number, end: number): string {
  if (!cues) return "";
  return cues
    .filter((c) => c.end > start && c.start < end)
    .map((c) => c.text.replace(/\n/g, " "))
    .join(" ");
}

/**
 * Extractive summary: the two sentences (or ~25-word windows, since auto-captions often lack
 * punctuation) with the highest keyword density, kept in spoken order.
 */
export function summarizeText(text: string, maxChars = 240): string {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const keywords = new Set(extractKeywords(text, 8));
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => s.split(/\s+/).length >= 5);
  const units =
    sentences.length >= 3
      ? sentences
      : Array.from({ length: Math.ceil(words.length / 25) }, (_, i) => words.slice(i * 25, i * 25 + 25).join(" "));
  const best = units
    .map((u, i) => {
      const tokens = tokenize(u);
      return { u: u.trim(), i, s: tokens.filter((t) => keywords.has(t)).length / Math.sqrt(tokens.length || 1) };
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, 2)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.u)
    .join(" ");
  return best.length > maxChars ? `${best.slice(0, maxChars - 1).trimEnd()}…` : best;
}

// ---------------------------------------------------------------------------------------------
// Domain taxonomy (FR-3.3): controlled domains, how to detect them, and how to score clips in them.
// ---------------------------------------------------------------------------------------------

export interface DomainRubric {
  categories: string[]; // YouTube categories that point to this domain
  keywords: string[]; // Words specific to the domain: everyday words ("money", "main", "story") match everything
  weights: ScoreWeights;
  ontology: string;
  mode: RecommendMode;
  moment?: MomentWindow; // "moment" mode: how much to keep around the event
  partSeconds?: number; // "topic" mode: target part length when the request sets none (else 40)
  hook?: HookTransition; // Topic mode: give every part a hook preview, cut to the clip with this transition
}

const words = (list: string) => list.trim().split(/\s+/);

export const DOMAIN_RUBRICS: Record<Domain, DomainRubric> = {
  sports: {
    categories: ["Sports"],
    keywords: words(`football soccer goal goals gol striker goalkeeper kiper penalty penalti offside corner freekick
      hattrick league liga pertandingan sepakbola bola futsal basket basketball nba badminton bulutangkis motogp
      formula f1 ufc tinju boxing tournament championship juara highlights`),
    weights: { speech: 10, boundary: 10, topic: 20, heat: 60 },
    ontology:
      "Entities: teams, players, match events. Best clips: goals, great saves, near misses, skills, red cards, decisive plays with the crowd or commentator reaction.",
    mode: "moment",
    moment: { before: 15, after: 20 }, // build-up, then the celebration/replay
  },
  games: {
    categories: ["Gaming"],
    keywords: words(`gaming gameplay gamer boss ranked clutch speedrun respawn minecraft valorant fortnite roblox
      mobile legends mlbb pubg dota genshin gta esports mabar noob`),
    weights: { speech: 10, boundary: 10, topic: 20, heat: 60 },
    ontology: "Entities: games, players, in-game events. Best clips: clutch plays, big wins, epic fails, funny reactions.",
    mode: "moment",
    // ~1 minute: the set-up, the moment, and the streamer's reaction until they finish talking (30-60s after).
    moment: { before: 20, after: 40, endOnThought: true, hook: "bars" },
  },
  music: {
    categories: ["Music"],
    keywords: words(`song lagu music musik concert konser cover lyrics lirik album remix acoustic akustik karaoke
      chorus reff band singer penyanyi`),
    weights: { speech: 5, boundary: 15, topic: 10, heat: 70 },
    ontology: "Entities: songs, artists, performances. Best clips: the chorus, a drop, a high note, the crowd singing along.",
    mode: "moment",
    moment: { before: 10, after: 20 },
  },
  finance: {
    categories: [],
    keywords: words(`stock stocks saham invest investing investment investor investasi crypto bitcoin kripto dividend
      dividen portfolio portofolio trading trader reksadana obligasi inflation inflasi ihsg emiten nasdaq forex`),
    weights: { speech: 25, boundary: 30, topic: 35, heat: 10 },
    ontology:
      "Entities: tickers, assets, amounts, rates, people's financial situations. Best clips: one clear question and answer, concrete advice, numbers stated by the speaker. Never invent figures.",
    mode: "topic",
    partSeconds: 80,
    hook: "light_leak",
  },
  tech: {
    categories: ["Science & Technology"],
    keywords: words(`coding software programming programmer developer typescript javascript python smartphone laptop
      gadget chip processor database startup teknologi unboxing review android iphone`),
    weights: { speech: 25, boundary: 30, topic: 35, heat: 10 },
    ontology: "Entities: products, tools, companies, technical concepts. Best clips: a single concept explained end to end, a demo result, a strong opinion.",
    mode: "topic",
  },
  news: {
    categories: ["News & Politics"],
    keywords: words(`news berita politics politik election pemilu pilkada government pemerintah president presiden
      minister menteri dpr parliament policy kebijakan undang korupsi kpk polri breaking`),
    weights: { speech: 25, boundary: 35, topic: 30, heat: 10 },
    ontology: "Entities: people, institutions, laws, events. Best clips: one claim or argument stated completely, a key quote, a clear explanation of what happened.",
    mode: "topic",
  },
  podcast_talk: {
    categories: ["People & Blogs"],
    keywords: words(`podcast episode guest interview ngobrol obrolan bincang tamu wawancara`),
    weights: { speech: 30, boundary: 35, topic: 25, heat: 10 },
    ontology: "Entities: hosts, guests, stories, opinions. Best clips: a complete story or hot take with a clean ending.",
    mode: "topic",
    // 1-2 minute parts (0.75-1.5 x 80s at thought ends), each opening with its strongest 6-15s.
    partSeconds: 80,
    hook: "light_leak",
  },
  education: {
    categories: ["Education", "Howto & Style"],
    keywords: words(`tutorial lesson course lecture belajar materi pelajaran kuliah mahasiswa`),
    weights: { speech: 25, boundary: 35, topic: 30, heat: 10 },
    ontology: "Entities: concepts, steps, examples. Best clips: one idea or step explained completely.",
    mode: "topic",
  },
  entertainment: {
    categories: ["Entertainment", "Comedy", "Film & Animation", "Pets & Animals", "Travel & Events"],
    keywords: words(`prank reaction react vlog challenge comedy komedi lucu standup sketch`),
    weights: { speech: 20, boundary: 20, topic: 20, heat: 40 },
    ontology: "Entities: people, bits, reactions. Best clips: punchlines, reactions, surprising moments.",
    mode: "topic",
    partSeconds: 80,
    hook: "light_leak",
  },
};

/** Categories uploaders rarely pick by accident; the generic ones (People & Blogs, Entertainment) count less. */
const STRONG_CATEGORIES = new Set(["Sports", "Gaming", "Music"]);

/**
 * Picks the domain with the strongest evidence: YouTube category, keyword hits in the title/tags/chapter
 * titles, and keyword density in the transcript (hits per 1,000 words). The transcript is capped so a few
 * words in passing (a transfer fee in a match) cannot outweigh a Sports/Gaming/Music category.
 * Defaults to entertainment.
 */
export function classifyDomain(
  meta: { title: string; categories: string[]; tags: string[]; description: string; chapterTitles: string[] },
  transcript: string
): Taxonomy {
  const metaTokens = tokenize([meta.title, ...meta.tags, ...meta.chapterTitles].join(" "));
  const bodyTokens = tokenize(transcript || meta.description);
  let domain: Domain = "entertainment";
  let bestScore = 0;
  for (const d of DOMAINS) {
    const rubric = DOMAIN_RUBRICS[d];
    const keywords = new Set(rubric.keywords);
    const matched = meta.categories.filter((c) => rubric.categories.includes(c));
    const category = matched.length === 0 ? 0 : matched.some((c) => STRONG_CATEGORIES.has(c)) ? 8 : 3;
    const metaHits = Math.min(4, metaTokens.filter((t) => keywords.has(t)).length);
    const bodyRate = bodyTokens.length ? (bodyTokens.filter((t) => keywords.has(t)).length * 1000) / bodyTokens.length : 0;
    const score = category + metaHits * 1.5 + Math.min(6, bodyRate);
    if (score > bestScore) {
      bestScore = score;
      domain = d;
    }
  }
  const subTopic = extractKeywords([meta.title, ...meta.chapterTitles].join(" "), 3)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ");
  return { domain, subTopic: subTopic || meta.categories[0] || "", overridden: false };
}

// ---------------------------------------------------------------------------------------------
// Pass 1 scoring (FR-3.2): deterministic 0-100 score per candidate window.
// ---------------------------------------------------------------------------------------------

const SENTENCE_END = /[.!?…]["')\]]?$/;

/** True when speech pauses after cue i: sentence punctuation, a >= 0.3s gap, or the last cue. */
function pausesAfter(cues: CaptionCue[], i: number): boolean {
  const next = cues[i + 1];
  return SENTENCE_END.test(cues[i].text) || !next || next.start - cues[i].end >= 0.3;
}

/** [start, end] the clip must stay inside: its chapter, or the whole video for heatmap/chat peaks. */
export function parentBounds(clip: ClipCandidate, videoDuration: number): [number, number] {
  const end = videoDuration > 0 ? videoDuration : clip.clipEnd;
  return clip.source === "chapters"
    ? [Math.max(0, Math.floor(clip.rawStart)), Math.min(end, Math.ceil(clip.rawEnd))]
    : [0, end];
}

export function withRange(clip: ClipCandidate, clipStart: number, clipEnd: number): ClipCandidate {
  return {
    ...clip,
    clipStart,
    clipEnd,
    duration: clipEnd - clipStart,
    formattedRange: `${formatSeconds(clipStart)} - ${formatSeconds(clipEnd)}`,
  };
}

export function scoreCandidate(
  clip: ClipCandidate,
  ctx: {
    cues: CaptionCue[] | null;
    sentences?: Sentence[]; // buildSentences(cues), passed in to avoid rebuilding per candidate
    topicKeywords: string[];
    heatmap: HeatmapSegment[];
    weights: ScoreWeights;
  }
): { clipScore: number; reason: string } {
  const signals: Array<[weight: number, value: number]> = [];
  const reasons: string[] = [];
  const { cues, weights } = ctx;

  if (cues && cues.length > 0) {
    const inWindow = cues.filter((c) => c.end > clip.clipStart && c.start < clip.clipEnd);
    const tokens = tokenize(inWindow.map((c) => c.text).join(" "));
    const speech = Math.min(1, tokens.length / Math.max(1, clip.clipEnd - clip.clipStart) / 2.5);

    // Clean edges: no sentence cut in half, and the last sentence finishes the thought.
    const sentences = ctx.sentences ?? buildSentences(cues);
    const straddles = (t: number) => sentences.some((s) => s.start < t - 1 && s.end > t + 1);
    const last = sentences.findLastIndex((s) => s.end <= clip.clipEnd + 1);
    const startOk = !straddles(clip.clipStart);
    const endOk = !straddles(clip.clipEnd) && (last < 0 || endQuality(sentences, last) > 0);

    const tokenSet = new Set(tokens);
    const matched = ctx.topicKeywords.filter((k) => tokenSet.has(k));
    const topic = ctx.topicKeywords.length ? matched.length / ctx.topicKeywords.length : 0;

    signals.push([weights.speech, speech], [weights.boundary, (Number(startOk) + Number(endOk)) / 2], [weights.topic, topic]);
    // Speech density and clean edges only feed the score; the reason names what the clip is about.
    if (matched.length) reasons.push(`Topic: ${matched.slice(0, 3).join(", ")}`);
    else if (inWindow.length) reasons.push(`"${quoteOpening(inWindow.map((c) => c.text).join(" "))}"`);
  }

  const heat =
    clip.source !== "chapters"
      ? clip.hypeScore
      : ctx.heatmap.length
        ? Math.max(0, ...ctx.heatmap.filter((h) => h.end_time > clip.clipStart && h.start_time < clip.clipEnd).map((h) => h.value))
        : undefined;
  if (heat !== undefined) {
    signals.push([weights.heat, heat]);
    if (heat >= 0.7) reasons.push(clip.source === "live_chat" ? "Chat spike" : "Replay peak");
  }

  const totalWeight = signals.reduce((sum, [w]) => sum + w, 0);
  // No transcript and no heat data: nothing to rank on, every candidate ties at 50.
  const clipScore = totalWeight
    ? Math.round((100 * signals.reduce((sum, [w, v]) => sum + w * v, 0)) / totalWeight)
    : 50;
  return {
    clipScore: Math.min(100, Math.max(0, clipScore)),
    reason: reasons.join(" • ") || (cues ? "Few transcript signals" : "No transcript available"),
  };
}

/** The first ~10 spoken words, as a preview of what the clip is about. */
function quoteOpening(text: string, maxWords = 10): string {
  const w = text.replace(/\s+/g, " ").trim().split(" ");
  return w.length > maxWords ? `${w.slice(0, maxWords).join(" ")}…` : w.join(" ");
}

/** Moves each edge to the nearest subtitle pause within `maxShift` seconds, never outside `bounds`. */
export function snapToPauses(
  clip: ClipCandidate,
  cues: CaptionCue[] | null,
  [lo, hi]: [number, number],
  maxShift = 2
): ClipCandidate {
  if (!cues || cues.length === 0) return clip;
  const nearest = (points: number[], t: number) =>
    points.filter((p) => Math.abs(p - t) <= maxShift).sort((a, b) => Math.abs(a - t) - Math.abs(b - t))[0];
  const starts = cues.filter((_, i) => i === 0 || pausesAfter(cues, i - 1)).map((c) => c.start);
  const ends = cues.filter((_, i) => pausesAfter(cues, i)).map((c) => c.end);
  const s = nearest(starts, clip.clipStart);
  const e = nearest(ends, clip.clipEnd);
  // Whole seconds: the slice download (--download-sections) and caption rebasing both use these values.
  const clipStart = Math.max(lo, s === undefined ? clip.clipStart : Math.floor(s));
  const clipEnd = e === undefined ? Math.min(hi, clip.clipEnd) : cutAfter(e, cues.find((c) => c.start >= e)?.start, hi);
  return clipEnd - clipStart >= MIN_PART_DURATION_SECONDS ? withRange(clip, clipStart, clipEnd) : clip;
}

/** Recommended clips: every non-overlapping topic scoring at least this, up to MAX_RECOMMENDED_CLIPS clips. */
export const MIN_RECOMMENDED_SCORE = 70;
export const MAX_RECOMMENDED_CLIPS = 10;

/**
 * Picks topics (a chapter, or a single heatmap/chat peak) by their best clipScore, skipping ones that
 * overlap an already-picked clip, and recommends every part of a picked chapter, low-scoring parts
 * included, so a "Part 1/2" never comes without its "Part 2/2". Always `minCount` (TOP_N_CLIPS) topics
 * when there are enough, then every other topic scoring >= minScore while the clip total stays within
 * maxCount. Parts come from `pool` (default: `clips`). Returned in video order, ranked 1..n.
 * Parts that share a boundary second are not an overlap.
 */
export function pickRecommended(
  clips: ClipCandidate[],
  minCount: number,
  { pool = clips, maxCount = MAX_RECOMMENDED_CLIPS, minScore = MIN_RECOMMENDED_SCORE }: { pool?: ClipCandidate[]; maxCount?: number; minScore?: number } = {}
): ClipCandidate[] {
  const sorted = [...clips].sort((a, b) => (b.clipScore ?? 0) - (a.clipScore ?? 0) || a.clipStart - b.clipStart);
  const partsOf = (c: ClipCandidate): ClipCandidate[] => {
    if (c.chapterIndex === undefined) return [c];
    const byPart = new Map<number | undefined, ClipCandidate>();
    for (const p of pool) {
      if (p.chapterIndex !== c.chapterIndex || p.partNumber === c.partNumber) continue;
      // The winner may be snapped/refined a few seconds into a neighbour: trim the neighbour to its edge.
      const start = p.clipStart < c.clipStart ? p.clipStart : Math.max(p.clipStart, c.clipEnd);
      const end = p.clipStart < c.clipStart ? Math.min(p.clipEnd, c.clipStart) : p.clipEnd;
      if (end - start >= MIN_PART_DURATION_SECONDS) byPart.set(p.partNumber, start === p.clipStart && end === p.clipEnd ? p : withRange(p, start, end));
    }
    byPart.set(c.partNumber, c); // the scored (snapped/refined) version of the part that won
    return [...byPart.values()];
  };
  const picked: ClipCandidate[] = [];
  const chapters = new Set<number>();
  let topics = 0;
  for (const c of sorted) {
    if (topics >= minCount && (c.clipScore ?? 0) < minScore) break;
    if (c.chapterIndex !== undefined && chapters.has(c.chapterIndex)) continue;
    if (picked.some((p) => c.clipStart < p.clipEnd - 1 && p.clipStart < c.clipEnd - 1)) continue;
    const parts = partsOf(c);
    if (topics >= minCount && picked.length + parts.length > maxCount) continue; // a smaller topic may still fit
    if (c.chapterIndex !== undefined) chapters.add(c.chapterIndex);
    picked.push(...parts);
    topics++;
  }
  // Picked by score, shown (and ranked) in video order.
  picked.sort((a, b) => a.clipStart - b.clipStart);
  return picked.map((c, i) => ({ ...c, rank: i + 1 }));
}

export interface Pass1Input {
  title: string;
  duration: number;
  chapters?: ChapterSegment[];
  clips: ClipCandidate[];
  cues: CaptionCue[] | null;
  context?: VideoContext;
  domainOverride?: Domain | null;
  taxonomy?: Taxonomy; // Already decided (Gemini or classifyDomain); otherwise classified here
  cutDuration?: CutDurationSetting;
  topN: number; // Minimum number of recommended clips (TOP_N_CLIPS)
}

export interface Pass1Result {
  taxonomy: Taxonomy;
  videoSummary: string;
  chapterSummaries: ChapterSummary[];
  clips: ClipCandidate[]; // every candidate, scored
  recommendedClips: ClipCandidate[];
  videoKeywords: string[];
  chapterKeywords: string[][];
}

/** Summarize every chapter first, then score every candidate against its chapter (FR-3.1, FR-3.2 Pass 1). */
export function buildPass1Analysis(input: Pass1Input): Pass1Result {
  const { cues, context } = input;
  const chapters = input.chapters ?? [];
  const transcript = cueText(cues, 0, Infinity);
  const chapterTitles = chapters.map((c) => c.title);

  const taxonomy = input.taxonomy ?? classifyDomain(
    {
      title: input.title,
      categories: context?.categories ?? [],
      tags: context?.tags ?? [],
      description: context?.description ?? "",
      chapterTitles,
    },
    transcript
  );
  if (input.domainOverride && !input.taxonomy) {
    taxonomy.domain = input.domainOverride;
    taxonomy.overridden = true;
  }

  const chapterTexts = chapters.map((c) => cueText(cues, c.start_time, c.end_time));
  // Chapter topic words: said at least twice in the chapter, weighted toward words other chapters don't use.
  const chapterFreq = new Map<string, number>();
  for (const text of chapterTexts) for (const t of new Set(tokenize(text))) chapterFreq.set(t, (chapterFreq.get(t) ?? 0) + 1);
  const distinct = (w: string) => Math.log(1 + chapters.length / (chapterFreq.get(w) ?? 1));
  const chapterKeywords = chapters.map((c, i) => [
    ...new Set([...extractKeywords(c.title, 3), ...extractKeywords(chapterTexts[i], 5, 2, distinct)]),
  ].slice(0, 6));
  const videoKeywords = transcript
    ? extractKeywords(transcript, 8, 2)
    : extractKeywords([input.title, ...chapterTitles].join(" "), 8);

  const chapterSummaries: ChapterSummary[] = chapters.map((c, i) => {
    const start = Math.max(0, Math.floor(c.start_time));
    const end = Math.ceil(c.end_time);
    return {
      chapterIndex: i + 1,
      title: c.title,
      formattedRange: `${formatSeconds(start)} - ${formatSeconds(end)}`,
      durationSeconds: end - start,
      summary: summarizeText(chapterTexts[i]) || "No transcript for this chapter.",
    };
  });

  const more = chapters.length > 3 ? "…" : "";
  const videoSummary = transcript
    ? `${chapters.length ? `${chapters.length} chapters. ` : ""}Topics: ${videoKeywords.slice(0, 5).join(", ")}. ${summarizeText(transcript, 200)}`
    : chapters.length
      ? `${chapters.length} chapters: ${chapterTitles.slice(0, 3).join("; ")}${more}`
      : input.title;

  // With a transcript, cut parts at finished thoughts instead of every N seconds (Full Chapter keeps the chapter).
  const sentences = cues ? buildSentences(cues) : [];
  const cutDuration = input.cutDuration ?? 40;
  // Moments (goals, clutch plays) keep their peak window: only topic parts are re-cut at thoughts.
  const fitted = sentences.length > 0 && cutDuration !== "full" && DOMAIN_RUBRICS[taxonomy.domain].mode === "topic";
  const momentWindow = DOMAIN_RUBRICS[taxonomy.domain].moment;
  const candidates = fitted
    ? fitToThoughts(input, sentences, cutDuration)
    : momentWindow
      ? input.clips.map((c) => (c.chapterIndex === undefined ? fitMoment(c, sentences, momentWindow, input.duration) : c))
      : input.clips;

  const weights = DOMAIN_RUBRICS[taxonomy.domain].weights;
  const clips = candidates.map((clip) => ({
    ...clip,
    postCaption:
      clip.postCaption ??
      buildPostCaption({
        label: clip.label,
        videoTitle: input.title,
        domain: taxonomy.domain,
        keywords: clip.chapterIndex ? chapterKeywords[clip.chapterIndex - 1] ?? videoKeywords : videoKeywords,
      }),
    // Gemini watched the video to find (and score) these moments; the transcript signals can't judge a goal.
    ...(clip.source === "moments" ? { clipScore: clip.clipScore, reason: clip.reason } : scoreCandidate(clip, {
      cues,
      sentences,
      topicKeywords: clip.chapterIndex ? chapterKeywords[clip.chapterIndex - 1] ?? videoKeywords : videoKeywords,
      heatmap: context?.heatmap ?? [],
      weights,
    })),
  }));

  // Talk/entertainment: every part opens with its strongest few seconds (Gemini may replace it in Pass 2).
  const hookTransition = DOMAIN_RUBRICS[taxonomy.domain].hook;
  if (hookTransition && DOMAIN_RUBRICS[taxonomy.domain].mode === "topic") {
    clips.forEach((clip, i) => {
      const keywords = clip.chapterIndex ? chapterKeywords[clip.chapterIndex - 1] ?? videoKeywords : videoKeywords;
      const hook = pickTalkHook(clip, sentences, keywords, context?.heatmap ?? []);
      if (hook) clips[i] = { ...clip, ...hook, hookTransition };
    });
  }

  // Snap before picking so the overlap check sees the final ranges. Fitted parts already end on a thought.
  const recommendedClips = pickRecommended(
    fitted ? clips : clips.map((c) => snapToPauses(c, cues, parentBounds(c, input.duration))),
    input.topN
  );

  return { taxonomy, videoSummary, chapterSummaries, clips, recommendedClips, videoKeywords, chapterKeywords };
}

/** A talk hook is at least this long, and never starts in the clip's first seconds (that would just repeat the opening). */
export const MIN_TALK_HOOK_SECONDS = 6;
const HOOK_SKIP_OPENING_SECONDS = 5;

/**
 * The strongest 6-15s inside a clip, replayed as its hook: whole sentences (ending with the 0.3-1s tail),
 * scored by topic keywords said, a question or exclamation (+2), and Most Replayed heat (x3). Without a
 * transcript: the hottest heatmap point inside the clip, +-5s. Null when neither exists.
 */
export function pickTalkHook(
  clip: ClipCandidate,
  sentences: Sentence[],
  keywords: string[],
  heatmap: HeatmapSegment[]
): { hookStart: number; hookEnd: number } | null {
  const heatAt = (a: number, b: number) =>
    Math.max(0, ...heatmap.filter((h) => h.end_time > a && h.start_time < b).map((h) => h.value));
  const inside = sentences.filter((s) => s.start >= clip.clipStart + HOOK_SKIP_OPENING_SECONDS && s.end <= clip.clipEnd);
  const topic = new Set(keywords.map((k) => k.toLowerCase()));
  let best: { start: number; end: number; score: number } | undefined;
  inside.forEach((first, i) => {
    let j = i;
    while (j + 1 < inside.length && inside[j].end - first.start < MIN_TALK_HOOK_SECONDS) j++;
    const end = inside[j].end;
    if (end - first.start < MIN_TALK_HOOK_SECONDS || end - first.start > MAX_HOOK_SECONDS - 2) return; // room for whole-second rounding + tail
    const window = inside.slice(i, j + 1);
    const text = window.map((s) => s.text).join(" ");
    const score =
      tokenize(text).filter((t) => topic.has(t)).length +
      (window.some((s) => /[?!]["')\]]?$/.test(s.text)) ? 2 : 0) +
      heatAt(first.start, end) * 3;
    if (!best || score > best.score) best = { start: first.start, end, score };
  });
  if (best) {
    const next = sentences.find((s) => s.start >= best!.end)?.start;
    return { hookStart: Math.floor(best.start), hookEnd: cutAfter(best.end, next, clip.clipEnd) };
  }
  const hot = heatmap
    .filter((h) => h.start_time >= clip.clipStart + HOOK_SKIP_OPENING_SECONDS && h.end_time <= clip.clipEnd)
    .sort((a, b) => b.value - a.value)[0];
  if (!hot) return null;
  const mid = Math.round((hot.start_time + hot.end_time) / 2);
  const hookStart = Math.max(clip.clipStart, mid - 5);
  const hookEnd = Math.min(clip.clipEnd, mid + 5);
  return hookEnd - hookStart >= MIN_TALK_HOOK_SECONDS ? { hookStart, hookEnd } : null;
}

/**
 * Re-cuts candidates so each one ends where the speaker finishes a thought (FR-7.2a):
 * chapter parts are re-split at thought ends; heatmap/chat peaks start at the sentence being spoken
 * and end at the next finished thought.
 */
function fitToThoughts(input: Pass1Input, sentences: Sentence[], target: number): ClipCandidate[] {
  if (input.clips[0]?.source === "chapters" && input.chapters?.length) {
    return buildClipsFromChapters(input.chapters, input.duration, target, (start, end, D) =>
      splitAtThoughts(sentences, start, end, D)
    );
  }
  return input.clips.map((clip) => {
    const videoEnd = input.duration > 0 ? input.duration : clip.clipEnd;
    const start = sentenceStartAt(sentences, clip.clipStart);
    const end = findThoughtEnd(sentences, start, target, videoEnd);
    return withRange(clip, start, end === undefined ? clip.clipEnd : cutAfterSentence(sentences, end, videoEnd));
  });
}

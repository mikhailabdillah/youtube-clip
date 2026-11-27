import { GoogleGenAI, MediaResolution, type GenerateContentParameters, type GenerateContentResponse, type Part } from "@google/genai";
import { config } from "../../common/config/config.js";
import { formatSeconds } from "../../common/utils/time.util.js";
import { sanitizeTranscribedCues } from "../captions/caption-builder.util.js";
import type { CaptionCue } from "../captions/captions.types.js";
import { cleanText, sanitizeAiChapters, targetChapterCount, transcriptForPrompt, type AiChapters } from "./ai-chapters.util.js";
import type { ClipCandidate } from "../detection/detection.types.js";
import {
  DOMAINS,
  type ChapterSummary,
  type Domain,
  type GeminiClipCaption,
  type GeminiRefinement,
  type KnowledgeGraph,
} from "./analysis.types.js";
import { cueText, DOMAIN_RUBRICS, MAX_RECOMMENDED_CLIPS, parentBounds } from "./analysis.util.js";
import { MAX_EDGE_SHIFT_SECONDS } from "./grounding.util.js";
import { MAX_AI_MOMENTS, sanitizeAiMoments, type Moment } from "./moments.util.js";

/** Only the best Pass 1 candidates go to Gemini: bounds prompt size and cost on long videos. */
const MAX_CANDIDATES = 40;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    subTopic: { type: "string" },
    videoSummary: { type: "string" },
    chapterSummaries: {
      type: "array",
      items: {
        type: "object",
        properties: { chapterIndex: { type: "integer" }, summary: { type: "string" } },
        required: ["chapterIndex", "summary"],
      },
    },
    clips: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          clipScore: { type: "integer", minimum: 0, maximum: 100 },
          clipStart: { type: "number" },
          clipEnd: { type: "number" },
          reason: { type: "string" },
          caption: { type: "string" },
          hookStart: { type: "number" },
          hookEnd: { type: "number" },
        },
        required: ["id", "clipScore", "clipStart", "clipEnd", "reason", "caption"],
      },
    },
  },
  required: ["videoSummary", "chapterSummaries", "clips"],
};

const CHAPTERS_SCHEMA = {
  type: "object",
  properties: {
    chapters: {
      type: "array",
      items: {
        type: "object",
        properties: { start: { type: "string" }, title: { type: "string" }, summary: { type: "string" } },
        required: ["start", "title", "summary"],
      },
    },
  },
  required: ["chapters"],
};

const CAPTION_RULE =
  "caption: a ready-to-post caption for this short, in the language spoken in the video: one punchy line (max 120 characters) that makes people want to watch without giving the ending away, then 3-5 relevant hashtags ending with #shorts. Only facts from the video; no invented names, numbers or scores.";
const HOOK_RULE =
  "hookStart/hookEnd (seconds, same timeline as clipStart): the most compelling 6-13 seconds inside the clip range, whole sentences from its transcript (the key question, a punchline or a surprising statement). It is replayed at the very start of the short as a preview, so it must hook people on its own. Never the clip's first 5 seconds.";

const CAPTIONS_SCHEMA = {
  type: "object",
  properties: {
    clips: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          caption: { type: "string" },
          hookStart: { type: "number" },
          hookEnd: { type: "number" },
        },
        required: ["id", "caption"],
      },
    },
  },
  required: ["clips"],
};

const DOMAIN_SCHEMA = {
  type: "object",
  properties: { domain: { type: "string", enum: [...DOMAINS] } },
  required: ["domain"],
};

const MOMENTS_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    moments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          time: { type: "string" },
          label: { type: "string" },
          description: { type: "string" },
          score: { type: "integer", minimum: 0, maximum: 100 },
          hookStart: { type: "string" },
          hookEnd: { type: "string" },
          caption: { type: "string" },
        },
        required: ["time", "label", "description", "score"],
      },
    },
  },
  required: ["summary", "moments"],
};

const TRANSCRIPT_SCHEMA = {
  type: "object",
  properties: {
    cues: {
      type: "array",
      items: {
        type: "object",
        properties: { start: { type: "number" }, end: { type: "number" }, text: { type: "string" } },
        required: ["start", "end", "text"],
      },
    },
  },
  required: ["cues"],
};

/** Inline request limit is 20 MB; 32 kbps AAC stays under this for clips up to ~1 hour. */
const MAX_INLINE_AUDIO_BYTES = 15 * 1024 * 1024;

/** Statuses where another model may still answer: retired (404), out of quota (429), overloaded or down (5xx). */
const FALLBACK_STATUSES = new Set([404, 429, 500, 502, 503, 504]);

/** Calls `call` with each model in order until one answers; other errors (bad request, timeout) stop at once. */
export async function withModelFallback<T>(models: string[], call: (model: string) => Promise<T>): Promise<T> {
  for (const [i, model] of models.entries()) {
    try {
      return await call(model);
    } catch (err) {
      const status = (err as { status?: number }).status ?? 0;
      if (i === models.length - 1 || !FALLBACK_STATUSES.has(status)) throw err;
      console.warn(`[gemini] ${model} failed (${status}), trying ${models[i + 1]}.`);
    }
  }
  throw new Error("No Gemini model configured (GEMINI_MODEL is empty).");
}

/** Pass 2 (FR-3.2): optional Gemini refinement. Disabled without GEMINI_API_KEY; any failure keeps Pass 1. */
export class GeminiService {
  private readonly ai = config.geminiApiKey ? new GoogleGenAI({ apiKey: config.geminiApiKey }) : null;

  get enabled(): boolean {
    return this.ai !== null;
  }

  private generate(models: string[], params: Omit<GenerateContentParameters, "model">): Promise<GenerateContentResponse> {
    // One quick SDK retry on the same model (it only retries when retryOptions is set), then the next model.
    const httpOptions = { retryOptions: { attempts: 2 }, ...params.config?.httpOptions };
    return withModelFallback(models, (model) =>
      this.ai!.models.generateContent({ ...params, model, config: { ...params.config, httpOptions } }),
    );
  }

  async refine(input: {
    kg: KnowledgeGraph;
    videoSummary: string;
    chapterSummaries: ChapterSummary[];
    clips: ClipCandidate[];
    cues: CaptionCue[] | null;
    topN: number;
    videoDuration: number;
  }): Promise<GeminiRefinement | null> {
    if (!this.ai) return null;
    const { kg, topN } = input;
    const rubric = DOMAIN_RUBRICS[kg.video.domain];
    const wantsHook = rubric.mode === "topic" && !!rubric.hook;

    const candidates = input.clips
      .map((clip, id) => ({ clip, id }))
      .sort((a, b) => (b.clip.clipScore ?? 0) - (a.clip.clipScore ?? 0))
      .slice(0, MAX_CANDIDATES)
      .map(({ clip, id }) => {
        const [chapterStart, chapterEnd] = parentBounds(clip, input.videoDuration);
        return {
          id,
          label: clip.label ?? clip.chapterTitle ?? clip.source,
          chapterIndex: clip.chapterIndex,
          chapterStart,
          chapterEnd,
          clipStart: clip.clipStart,
          clipEnd: clip.clipEnd,
          pass1Score: clip.clipScore,
          // Hook domains need timestamps to pick the hook seconds; others keep the short plain excerpt.
          ...(wantsHook && input.cues
            ? { transcript: transcriptForPrompt(input.cues.filter((c) => c.end > clip.clipStart && c.start < clip.clipEnd), 5, 1500) }
            : { excerpt: cueText(input.cues, clip.clipStart, clip.clipEnd).slice(0, 400) }),
        };
      });

    const { vocabulary: _vocabulary, ...graph } = kg;
    const systemInstruction = [
      "You refine short-form (9:16) clip recommendations for one YouTube video.",
      "Use only facts present in knowledgeGraph, chapterSummaries and the candidate excerpts. Never invent names, tickers, prices, scores, dates or statistics.",
      `Score each candidate 0-100 for how well it works as a standalone short in the "${kg.video.domain}" domain. Rubric: ${DOMAIN_RUBRICS[kg.video.domain].ontology}`,
      `You may move clipStart/clipEnd by up to ${MAX_EDGE_SHIFT_SECONDS} seconds so the clip ends where the speaker finishes the thought (never on an unanswered question or before a "but"/"tapi" that continues it), but both must stay within the candidate's chapterStart..chapterEnd.`,
      `Return your best ${Math.max(topN, MAX_RECOMMENDED_CLIPS)} candidates in "clips", referenced by id, each with your score.`,
      "Write subTopic (2-4 words), videoSummary, every chapter summary and each reason in English, one or two short sentences each.",
      CAPTION_RULE,
      ...(wantsHook
        ? [
            HOOK_RULE,
          ]
        : []),
    ].join("\n");

    try {
      const response = await this.generate(config.geminiModels, {
        contents: JSON.stringify({
          knowledgeGraph: { ...graph, numbers: graph.numbers.slice(0, 100) },
          videoSummary: input.videoSummary,
          chapterSummaries: input.chapterSummaries,
          candidates,
        }),
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseJsonSchema: RESPONSE_SCHEMA,
          temperature: 0.2,
          httpOptions: { timeout: 60_000 },
        },
      });
      return JSON.parse(response.text ?? "null") as GeminiRefinement | null;
    } catch (err) {
      console.warn("[analysis] Gemini refinement failed, keeping Pass 1 scores:", (err as Error).message);
      return null;
    }
  }

  /**
   * FR-7.5: chapters for a video that has none. Reads the transcript when there is one (cheap, exact
   * timestamps); otherwise Gemini watches the public YouTube URL at low frame rate and resolution.
   * Returns null on any failure (the caller keeps the heatmap/chat result).
   */
  async generateChapters(input: {
    videoUrl: string;
    title: string;
    duration: number;
    cues: CaptionCue[] | null;
  }): Promise<AiChapters | null> {
    if (!this.ai) return null;
    const target = targetChapterCount(input.duration);
    const fromTranscript = !!input.cues?.length;
    const systemInstruction = [
      "You split one YouTube video into chapters, like the chapter list a creator adds to the description.",
      `Start a new chapter where the topic changes. Aim for about ${target} chapters (fewer if the video stays on one topic).`,
      `The first chapter starts at 00:00:00. "start" is HH:MM:SS within 0..${formatSeconds(input.duration)}` +
        (fromTranscript ? ", copied from the transcript line where the topic begins." : "."),
      "title: 2-8 words in the language spoken in the video. summary: one or two short sentences in English.",
      "Use only what is said or shown in the video. Never invent names, numbers, prices, dates or statistics.",
    ].join("\n");
    const header = `Video title: ${input.title}\nDuration: ${formatSeconds(input.duration)}`;
    const contents: Part[] = fromTranscript
      ? [{ text: `${header}\nTranscript:\n${transcriptForPrompt(input.cues!)}` }]
      : [
          // ~45 tokens/s at 0.2 fps + low resolution: a 3-hour stream fits in one request.
          { fileData: { fileUri: input.videoUrl, mimeType: "video/*" }, videoMetadata: { fps: 0.2 } },
          { text: header },
        ];

    try {
      const response = await this.generate(config.geminiModels, {
        contents,
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseJsonSchema: CHAPTERS_SCHEMA,
          temperature: 0.2,
          ...(fromTranscript ? {} : { mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW }),
          httpOptions: { timeout: fromTranscript ? 120_000 : 300_000 },
        },
      });
      const chapters = sanitizeAiChapters(JSON.parse(response.text ?? "null")?.chapters, input.duration);
      if (!chapters) console.warn("[analysis] Gemini returned no usable chapters.");
      return chapters;
    } catch (err) {
      console.warn("[analysis] Gemini chapter generation failed:", (err as Error).message);
      return null;
    }
  }

  /**
   * Caption (and, for hook domains, the hook seconds) for recommended clips Pass 2 did not cover: the
   * other parts of a chapter, or every clip when refinement failed. Answers are untrusted (applyClipCaptions).
   */
  async captionClips(input: {
    title: string;
    domain: Domain;
    clips: ClipCandidate[];
    cues: CaptionCue[] | null;
    wantsHook: boolean;
  }): Promise<GeminiClipCaption[] | null> {
    if (!this.ai || input.clips.length === 0) return null;
    const clips = input.clips.map((clip, id) => ({
      id,
      label: clip.label ?? clip.chapterTitle,
      clipStart: clip.clipStart,
      clipEnd: clip.clipEnd,
      transcript: input.cues
        ? transcriptForPrompt(input.cues.filter((c) => c.end > clip.clipStart && c.start < clip.clipEnd), 5, 1500)
        : "",
    }));
    const systemInstruction = [
      `You write the post for each short clip cut from one ${input.domain} YouTube video ("${input.title}"). Return one entry per clip id.`,
      CAPTION_RULE,
      "Each clip is a different moment: make every caption about what is said in that clip's transcript, not the chapter title.",
      ...(input.wantsHook ? [HOOK_RULE] : []),
    ].join("\n");
    try {
      const response = await this.generate(config.geminiModels, {
        contents: JSON.stringify({ clips }),
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseJsonSchema: CAPTIONS_SCHEMA,
          temperature: 0.3,
          httpOptions: { timeout: 60_000 },
        },
      });
      const parsed = JSON.parse(response.text ?? "null")?.clips;
      return Array.isArray(parsed) ? parsed : null;
    } catch (err) {
      console.warn("[analysis] Gemini clip captions failed, keeping fallback captions:", (err as Error).message);
      return null;
    }
  }

  /**
   * Domain from the video's metadata and the start of its transcript (text only, cheap). The answer is
   * checked against DOMAINS; null on any failure (the caller keeps classifyDomain's answer).
   */
  async classifyDomain(input: {
    title: string;
    categories: string[];
    tags: string[];
    description: string;
    chapterTitles: string[];
    transcript: string;
  }): Promise<Domain | null> {
    if (!this.ai) return null;
    const systemInstruction = [
      "Classify one YouTube video into exactly one domain:",
      "sports (matches, highlights, athletes), games (gameplay, streams of video games), music (songs, performances, covers),",
      "finance (investing, markets, personal money advice), tech (gadgets, software, science and technology),",
      "news (news, politics, law, current affairs commentary), podcast_talk (conversations, interviews, talk shows),",
      "education (lessons, tutorials, how-to), entertainment (comedy, vlogs, reactions, challenges, anything else).",
      "Pick what the video is mainly about, not a topic mentioned in passing.",
    ].join("\n");
    try {
      const response = await this.generate(config.geminiModels, {
        contents: JSON.stringify({
          title: input.title,
          categories: input.categories,
          tags: input.tags.slice(0, 20),
          chapterTitles: input.chapterTitles.slice(0, 20),
          description: input.description.slice(0, 600),
          transcriptStart: input.transcript.slice(0, 3000),
        }),
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseJsonSchema: DOMAIN_SCHEMA,
          temperature: 0,
          httpOptions: { timeout: 30_000 },
        },
      });
      const domain = JSON.parse(response.text ?? "null")?.domain;
      return (DOMAINS as readonly string[]).includes(domain) ? (domain as Domain) : null;
    } catch (err) {
      console.warn("[analysis] Gemini domain classification failed:", (err as Error).message);
      return null;
    }
  }

  /**
   * "Moment" domains (sports, games, music): Gemini watches the video and lists the events worth a short
   * (goals, saves, clutch plays, the chorus) with the second they happen. Null on any failure (the caller
   * falls back to heatmap/chat peaks).
   */
  async findMoments(input: {
    videoUrl: string;
    title: string;
    duration: number;
    domain: Domain;
    cues: CaptionCue[] | null;
  }): Promise<{ summary: string; moments: Moment[] } | null> {
    if (!this.ai) return null;
    const systemInstruction = [
      `You pick the highlight moments of one ${input.domain} YouTube video for vertical shorts.`,
      `What counts: ${DOMAIN_RUBRICS[input.domain].ontology}`,
      `List up to ${MAX_AI_MOMENTS} moments, best first. "time" is HH:MM:SS within 0..${formatSeconds(input.duration)}: the second the event itself happens (the ball crossing the line, the kill, the first word of the chorus), not the build-up or the replay. A replay of an earlier moment is not a new moment.`,
      "label: 2-6 words naming the event in the language spoken in the video, e.g. \"Gol Marselino 23'\", \"Great save\", \"1v4 clutch\". description: one short English sentence.",
      "score 0-100: how strong it is as a standalone short (a goal or a clutch ace ~90, a near miss ~60, routine play ~20).",
      "hookStart/hookEnd (HH:MM:SS, 3-10 seconds, within 30 seconds of time): the funniest or most exciting bit of the moment on its own (the punchline, the kill, the scream). It is replayed at the very start of the short as a preview, so it must make sense without context.",
      "caption: a ready-to-post caption for this short, in the language spoken in the video: one punchy line (max 120 characters) that makes people want to watch without giving the ending away, then 3-5 relevant hashtags ending with #shorts. Only facts from the video; no invented names, numbers or scores.",
      "summary: one or two short English sentences on what happens in the video.",
      "Use only what is shown or said in the video. Never invent names, scores, dates or statistics.",
    ].join("\n");
    const header = `Video title: ${input.title}\nDuration: ${formatSeconds(input.duration)}`;
    const transcript = input.cues?.length ? `\nTranscript (commentary):\n${transcriptForPrompt(input.cues, 15, 100_000)}` : "";
    // Events last seconds: watch at 1 fps on shorter videos, 0.25 fps on long streams (~2 or ~1 hour budget).
    const fps = input.duration <= 1800 ? 1 : 0.25;
    try {
      const response = await this.generate(config.geminiModels, {
        contents: [
          { fileData: { fileUri: input.videoUrl, mimeType: "video/*" }, videoMetadata: { fps } },
          { text: header + transcript },
        ],
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseJsonSchema: MOMENTS_SCHEMA,
          temperature: 0.2,
          mediaResolution: MediaResolution.MEDIA_RESOLUTION_LOW,
          httpOptions: { timeout: 300_000 },
        },
      });
      const parsed = JSON.parse(response.text ?? "null");
      const moments = sanitizeAiMoments(parsed?.moments, input.duration);
      if (!moments) {
        console.warn("[analysis] Gemini returned no usable moments.");
        return null;
      }
      return { summary: cleanText(parsed?.summary, 400), moments };
    } catch (err) {
      console.warn("[analysis] Gemini moment detection failed:", (err as Error).message);
      return null;
    }
  }

  /**
   * FR-6.5: captions for a clip whose video has no subtitle track. `audio` is the clip's mono AAC (ADTS);
   * cue times come back relative to the clip start. Returns null on any failure (clip renders uncaptioned).
   */
  async transcribeAudio(audio: Buffer, clipDuration: number): Promise<CaptionCue[] | null> {
    if (!this.ai) return null;
    if (audio.length > MAX_INLINE_AUDIO_BYTES) {
      console.warn(`[render] Clip audio is ${Math.round(audio.length / 1e6)} MB, too long to transcribe inline.`);
      return null;
    }
    const systemInstruction = [
      "Transcribe the speech in this audio clip word for word, in the language spoken. Do not translate or summarize.",
      "Return one segment per sentence or clause as spoken (split long sentences at natural pauses).",
      `start/end are seconds from the start of the audio (one decimal), when the first word starts and the last word ends, in order, within 0..${clipDuration}.`,
      "Skip music and silence. No speaker labels and no sound descriptions.",
    ].join("\n");
    try {
      const response = await this.generate(config.geminiTranscribeModels, {
        contents: [
          { inlineData: { data: audio.toString("base64"), mimeType: "audio/aac" } },
          { text: `The clip is ${Math.round(clipDuration)} seconds long.` },
        ],
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseJsonSchema: TRANSCRIPT_SCHEMA,
          temperature: 0,
          httpOptions: { timeout: 180_000 },
        },
      });
      const cues = sanitizeTranscribedCues(JSON.parse(response.text ?? "null")?.cues, clipDuration);
      return cues.length > 0 ? cues : null;
    } catch (err) {
      console.warn("[render] Gemini transcription failed:", (err as Error).message);
      return null;
    }
  }
}

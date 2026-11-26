import { GoogleGenAI, MediaResolution, type Part } from "@google/genai";
import { config } from "../../common/config/config.js";
import { formatSeconds } from "../../common/utils/time.util.js";
import { sanitizeTranscribedCues } from "../captions/caption-builder.util.js";
import type { CaptionCue } from "../captions/captions.types.js";
import { sanitizeAiChapters, targetChapterCount, transcriptForPrompt, type AiChapters } from "./ai-chapters.util.js";
import type { ClipCandidate } from "../detection/detection.types.js";
import type { ChapterSummary, GeminiRefinement, KnowledgeGraph } from "./analysis.types.js";
import { cueText, DOMAIN_RUBRICS, MAX_RECOMMENDED_CLIPS, parentBounds } from "./analysis.util.js";
import { MAX_EDGE_SHIFT_SECONDS } from "./grounding.util.js";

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
        },
        required: ["id", "clipScore", "clipStart", "clipEnd", "reason"],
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

/** Pass 2 (FR-3.2): optional Gemini refinement. Disabled without GEMINI_API_KEY; any failure keeps Pass 1. */
export class GeminiService {
  private readonly ai = config.geminiApiKey ? new GoogleGenAI({ apiKey: config.geminiApiKey }) : null;

  get enabled(): boolean {
    return this.ai !== null;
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
          excerpt: cueText(input.cues, clip.clipStart, clip.clipEnd).slice(0, 400),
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
    ].join("\n");

    try {
      const response = await this.ai.models.generateContent({
        model: config.geminiModel,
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
      const response = await this.ai.models.generateContent({
        model: config.geminiModel,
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
      const response = await this.ai.models.generateContent({
        model: config.geminiTranscribeModel,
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

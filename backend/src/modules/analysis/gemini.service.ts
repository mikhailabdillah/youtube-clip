import { GoogleGenAI } from "@google/genai";
import { config } from "../../common/config/config.js";
import type { CaptionCue } from "../captions/captions.types.js";
import type { ClipCandidate } from "../detection/detection.types.js";
import type { ChapterSummary, GeminiRefinement, KnowledgeGraph } from "./analysis.types.js";
import { cueText, DOMAIN_RUBRICS, parentBounds } from "./analysis.util.js";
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
      `You may move clipStart/clipEnd by up to ${MAX_EDGE_SHIFT_SECONDS} seconds to land on sentence boundaries, but both must stay within the candidate's chapterStart..chapterEnd.`,
      `Return the best ${topN} candidates in "clips", referenced by id.`,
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
}

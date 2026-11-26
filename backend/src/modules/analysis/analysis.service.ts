import { config } from "../../common/config/config.js";
import type { CaptionsService } from "../captions/captions.service.js";
import type { DetectionService } from "../detection/detection.service.js";
import type { YoutubeDlService } from "../youtube/youtube-dl.service.js";
import { resolveInput } from "../youtube/youtube-url.util.js";
import type { AnalyzeResult } from "./analysis.types.js";
import { buildPass1Analysis } from "./analysis.util.js";
import type { AnalyzeDto } from "./dto/analyze.dto.js";
import type { GeminiService } from "./gemini.service.js";
import { applyRefinement, buildKnowledgeGraph } from "./grounding.util.js";

/**
 * POST /api/v1/videos/analyze: detect candidates (chapters -> heatmap -> chat), summarize every chapter
 * from the transcript, score every candidate 0-100, then optionally refine with Gemini.
 */
export class AnalysisService {
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;
  // Cut-duration and domain changes re-analyze; caching keeps a toggle back from re-calling Gemini.
  private readonly cache = new Map<string, { at: number; result: AnalyzeResult }>();

  constructor(
    private readonly detection: DetectionService,
    private readonly youtubeDl: YoutubeDlService,
    private readonly captions: CaptionsService,
    private readonly gemini: GeminiService
  ) {}

  async analyze({ url, cutDuration, domainOverride }: AnalyzeDto): Promise<AnalyzeResult> {
    const resolution = await resolveInput(url);
    let targetUrl = resolution.resolvedUrl;
    if (resolution.type === "channel") {
      const channelVideos = await this.youtubeDl.fetchChannelLatestVideoIds(resolution.resolvedUrl, 1);
      if (channelVideos.length === 0) throw new Error("No accessible videos found for this channel.");
      targetUrl = `https://www.youtube.com/watch?v=${channelVideos[0].videoId}`;
    }

    const detection = await this.detection.detectHypeClips(targetUrl, { cutDuration });
    const { context, ...base } = detection;
    const languages = context?.captionLanguages ?? [];
    const empty: AnalyzeResult = {
      ...base,
      taxonomy: null,
      hasCaptions: languages.length > 0,
      availableCaptionLanguages: languages,
      videoSummary: "",
      chapterSummaries: [],
      recommendedClips: [],
      scoredBy: "manual",
    };
    if (detection.source === "none" || detection.clips.length === 0) return empty;

    const now = Date.now();
    for (const [k, entry] of this.cache) {
      if (now - entry.at >= AnalysisService.CACHE_TTL_MS) this.cache.delete(k);
    }
    const cacheKey = `${detection.videoId}|${cutDuration}|${domainOverride ?? ""}`;
    const hit = this.cache.get(cacheKey);
    if (hit) return hit.result;

    // Canonical URL so the render step reuses this download from the captions cache.
    const videoUrl = `https://www.youtube.com/watch?v=${detection.videoId}`;
    const cues = languages.length ? await this.captions.getCues(videoUrl, languages[0]) : null;
    const topN = config.topNClips;

    const pass1 = buildPass1Analysis({
      title: detection.title,
      duration: detection.duration,
      chapters: detection.chapters,
      clips: detection.clips,
      cues,
      context,
      domainOverride,
      topN,
    });

    const result: AnalyzeResult = {
      ...empty,
      clips: pass1.clips,
      taxonomy: pass1.taxonomy,
      videoSummary: pass1.videoSummary,
      chapterSummaries: pass1.chapterSummaries,
      recommendedClips: pass1.recommendedClips,
    };

    if (this.gemini.enabled) {
      const kg = buildKnowledgeGraph({
        title: detection.title,
        description: context?.description ?? "",
        taxonomy: pass1.taxonomy,
        chapters: detection.chapters ?? [],
        chapterKeywords: pass1.chapterKeywords,
        cues,
      });
      const refinement = await this.gemini.refine({
        kg,
        videoSummary: pass1.videoSummary,
        chapterSummaries: pass1.chapterSummaries,
        clips: pass1.clips,
        cues,
        topN,
        videoDuration: detection.duration,
      });
      if (refinement) {
        const refined = applyRefinement(
          { ...pass1, subTopic: pass1.taxonomy.subTopic },
          refinement,
          kg,
          { topN, videoDuration: detection.duration }
        );
        if (refined.rejected.length) {
          console.warn(`[analysis] Dropped ungrounded Gemini claims for ${detection.videoId}:`, refined.rejected.slice(0, 10));
        }
        result.taxonomy = { ...pass1.taxonomy, subTopic: refined.subTopic };
        result.videoSummary = refined.videoSummary;
        result.chapterSummaries = refined.chapterSummaries;
        result.recommendedClips = refined.recommendedClips;
        result.scoredBy = "gemini";
      }
    }

    this.cache.set(cacheKey, { at: now, result });
    return result;
  }
}

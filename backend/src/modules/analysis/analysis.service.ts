import { config } from "../../common/config/config.js";
import type { CaptionsService } from "../captions/captions.service.js";
import { buildClipsFromChapters } from "../detection/clip-builder.util.js";
import type { DetectionService } from "../detection/detection.service.js";
import type { YoutubeDlService } from "../youtube/youtube-dl.service.js";
import { resolveInput } from "../youtube/youtube-url.util.js";
import type { AiChapters } from "./ai-chapters.util.js";
import type { AnalyzeResult } from "./analysis.types.js";
import { buildPass1Analysis, MAX_RECOMMENDED_CLIPS } from "./analysis.util.js";
import type { AnalyzeDto } from "./dto/analyze.dto.js";
import type { GeminiService } from "./gemini.service.js";
import { applyRefinement, buildKnowledgeGraph, verifyGroundedClaims } from "./grounding.util.js";

/**
 * POST /api/v1/videos/analyze: detect candidates (chapters -> heatmap -> chat), let Gemini write chapters
 * when the video has none, summarize every chapter from the transcript, score every candidate 0-100,
 * then optionally refine with Gemini.
 */
export class AnalysisService {
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;
  // Cut-duration and domain changes re-analyze; caching keeps a toggle back from re-calling Gemini.
  private readonly cache = new Map<string, { at: number; result: AnalyzeResult }>();
  // Per video, so a cut-duration or domain change does not ask Gemini for chapters again. Failures are not cached.
  private readonly aiChapterCache = new Map<string, { at: number; value: AiChapters }>();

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

    // Heatmap/chat tiers: enough peaks to fill the recommended list, not just TOP_N_CLIPS.
    const detection = await this.detection.detectHypeClips(targetUrl, { cutDuration, topNClips: MAX_RECOMMENDED_CLIPS });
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
      chaptersBy: detection.source === "chapters" ? "creator" : null,
      aiCaptions: this.gemini.enabled,
    };
    const wantsAiChapters = detection.source !== "chapters" && this.gemini.enabled && detection.duration > 0;
    if (!wantsAiChapters && (detection.source === "none" || detection.clips.length === 0)) return empty;

    const now = Date.now();
    for (const cache of [this.cache, this.aiChapterCache]) {
      for (const [k, entry] of cache) if (now - entry.at >= AnalysisService.CACHE_TTL_MS) cache.delete(k);
    }
    const cacheKey = `${detection.videoId}|${cutDuration}|${domainOverride ?? ""}`;
    const hit = this.cache.get(cacheKey);
    if (hit) return hit.result;

    // Canonical URL so the render step reuses this download from the captions cache.
    const videoUrl = `https://www.youtube.com/watch?v=${detection.videoId}`;
    const cues = languages.length ? await this.captions.getCues(videoUrl, languages[0]) : null;

    // FR-7.5: no creator chapters -> Gemini chapters; heat still feeds the scores. Failure keeps the tier result.
    let chapters = detection.chapters;
    let clips = detection.clips;
    let aiChapters: AiChapters | null = null;
    if (wantsAiChapters) {
      aiChapters = this.aiChapterCache.get(detection.videoId)?.value ?? null;
      if (!aiChapters) {
        aiChapters = await this.gemini.generateChapters({ videoUrl, title: detection.title, duration: detection.duration, cues });
        if (aiChapters) this.aiChapterCache.set(detection.videoId, { at: now, value: aiChapters });
      }
      if (aiChapters) {
        chapters = aiChapters.chapters;
        clips = buildClipsFromChapters(chapters, detection.duration, cutDuration);
      }
    }
    if (clips.length === 0) return empty;
    if (aiChapters) {
      Object.assign(empty, { source: "chapters", chapters, clips, message: undefined, chaptersBy: "gemini" });
    }

    const topN = config.topNClips;

    const pass1 = buildPass1Analysis({
      title: detection.title,
      duration: detection.duration,
      chapters,
      clips,
      cues,
      context,
      domainOverride,
      cutDuration,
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
        chapters: chapters ?? [],
        chapterKeywords: pass1.chapterKeywords,
        cues,
      });
      // Gemini chapter summaries replace the extractive ones. With a transcript they must be grounded in it;
      // without one, Gemini watched the video itself and there is no text to check against.
      if (aiChapters) {
        result.chapterSummaries = result.chapterSummaries.map((ch, i) => {
          const summary = aiChapters!.summaries[i];
          return summary && (!cues || verifyGroundedClaims(summary, kg).grounded) ? { ...ch, summary } : ch;
        });
      }
      const refinement = await this.gemini.refine({
        kg,
        videoSummary: pass1.videoSummary,
        chapterSummaries: result.chapterSummaries,
        clips: pass1.clips,
        cues,
        topN,
        videoDuration: detection.duration,
      });
      if (refinement) {
        const refined = applyRefinement(
          { ...pass1, chapterSummaries: result.chapterSummaries, subTopic: pass1.taxonomy.subTopic },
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

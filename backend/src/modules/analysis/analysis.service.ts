import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../../common/config/config.js";
import type { CaptionsService } from "../captions/captions.service.js";
import { buildClipsFromChapters, findTopHypePeaks } from "../detection/clip-builder.util.js";
import type { DetectionService } from "../detection/detection.service.js";
import type { YoutubeDlService } from "../youtube/youtube-dl.service.js";
import { isValidVideoId, resolveInput } from "../youtube/youtube-url.util.js";
import type { AiChapters } from "./ai-chapters.util.js";
import type { AnalyzeResult, Domain, Taxonomy } from "./analysis.types.js";
import { buildPass1Analysis, classifyDomain, cueText, DOMAIN_RUBRICS, MAX_RECOMMENDED_CLIPS } from "./analysis.util.js";
import type { AnalyzeDto } from "./dto/analyze.dto.js";
import type { GeminiService } from "./gemini.service.js";
import { applyClipCaptions, applyRefinement, buildKnowledgeGraph, clipKey, verifyGroundedClaims } from "./grounding.util.js";

/** Most recommended clips captioned in the follow-up Gemini request (bounds prompt size). */
const MAX_CAPTION_CLIPS = 20;
import { buildMomentClips, rewindowPeaks, type Moment } from "./moments.util.js";

/**
 * POST /api/v1/videos/analyze: detect candidates (chapters -> heatmap -> chat), pick the domain, then
 * - "topic" domains: let Gemini write chapters when the video has none, cut them into parts;
 * - "moment" domains (sports, games, music): one short clip per event Gemini finds, or per heatmap/chat peak;
 * summarize every chapter from the transcript, score every candidate 0-100, then optionally refine with Gemini.
 * Results with clips are saved to data/analyses/<videoId>.json and served from there until `refresh`.
 */
export class AnalysisService {
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;
  // Per video, so a cut-duration or domain change does not ask Gemini for chapters again. Failures are not cached.
  private readonly aiChapterCache = new Map<string, { at: number; value: AiChapters }>();
  private readonly aiDomainCache = new Map<string, { at: number; value: Domain }>();
  private readonly aiMomentCache = new Map<string, { at: number; value: { summary: string; moments: Moment[] } }>();

  constructor(
    private readonly detection: DetectionService,
    private readonly youtubeDl: YoutubeDlService,
    private readonly captions: CaptionsService,
    private readonly gemini: GeminiService,
    private readonly savedDir = config.analysisDir
  ) {}

  async analyze({ url, cutDuration, domainOverride, refresh }: AnalyzeDto): Promise<AnalyzeResult> {
    const resolution = await resolveInput(url);
    let targetUrl = resolution.resolvedUrl;
    let videoId = resolution.videoId;
    if (resolution.type === "channel") {
      const channelVideos = await this.youtubeDl.fetchChannelLatestVideoIds(resolution.resolvedUrl, 1);
      if (channelVideos.length === 0) throw new Error("No accessible videos found for this channel.");
      videoId = channelVideos[0].videoId;
      targetUrl = `https://www.youtube.com/watch?v=${videoId}`;
    }
    // Same link, cut duration and domain as before: answer from disk, no yt-dlp or Gemini call.
    const variant = `${cutDuration ?? "auto"}|${domainOverride ?? ""}`;
    if (!refresh && isValidVideoId(videoId)) {
      const saved = (await this.readSaved(videoId))[variant];
      if (saved) return { ...saved.result, savedAt: saved.savedAt };
    }

    // Heatmap/chat tiers: enough peaks to fill the recommended list, not just TOP_N_CLIPS.
    const detection = await this.detection.detectHypeClips(targetUrl, { cutDuration: cutDuration ?? 40, topNClips: MAX_RECOMMENDED_CLIPS });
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
      whisperCaptions: false,
    };
    const canUseGemini = this.gemini.enabled && detection.duration > 0;
    if (!canUseGemini && (detection.source === "none" || detection.clips.length === 0)) return empty;

    const now = Date.now();
    for (const cache of [this.aiChapterCache, this.aiDomainCache, this.aiMomentCache] as Map<string, { at: number }>[]) {
      for (const [k, entry] of cache) if (now - entry.at >= AnalysisService.CACHE_TTL_MS) cache.delete(k);
    }
    // Canonical URL so the render step reuses this download from the captions cache.
    const videoUrl = `https://www.youtube.com/watch?v=${detection.videoId}`;
    // No subtitle track (new upload, auto-captions not ready): Whisper transcribes the audio, so scoring,
    // summaries and finished-thought cuts still have text. Saved to disk; the render reuses it.
    const subtitles = languages.length ? await this.captions.getCues(videoUrl, languages[0]) : null;
    const cues = subtitles ?? (await this.captions.transcribeVideo(detection.videoId, detection.duration));
    empty.whisperCaptions = !subtitles && !!cues;

    // Domain first: it decides how clips are cut. User override > Gemini > keyword classifier.
    const meta = {
      title: detection.title,
      categories: context?.categories ?? [],
      tags: context?.tags ?? [],
      description: context?.description ?? "",
      chapterTitles: (detection.chapters ?? []).map((c) => c.title),
    };
    const transcript = cueText(cues, 0, Infinity);
    const taxonomy: Taxonomy = classifyDomain(meta, transcript);
    if (domainOverride) {
      Object.assign(taxonomy, { domain: domainOverride, overridden: true });
    } else if (canUseGemini) {
      let aiDomain = this.aiDomainCache.get(detection.videoId)?.value ?? null;
      if (!aiDomain) {
        aiDomain = await this.gemini.classifyDomain({ ...meta, transcript });
        if (aiDomain) this.aiDomainCache.set(detection.videoId, { at: now, value: aiDomain });
      }
      if (aiDomain) taxonomy.domain = aiDomain;
    }
    const rubric = DOMAIN_RUBRICS[taxonomy.domain];

    // Part length: the request's, else the domain's (talk/entertainment run 1-2 minutes), else 40s.
    const cut = cutDuration ?? rubric.partSeconds ?? 40;
    let chapters = detection.chapters;
    let clips = detection.clips;
    if (rubric.mode === "topic" && cut !== (cutDuration ?? 40) && typeof cut === "number") {
      clips =
        detection.source === "chapters" && chapters
          ? buildClipsFromChapters(chapters, detection.duration, cut)
          : rewindowPeaks(clips, detection.duration, { before: Math.round(cut * 0.375), after: cut - Math.round(cut * 0.375) });
    }
    let aiChapters: AiChapters | null = null;
    let aiMoments: { summary: string; moments: Moment[] } | null = null;

    if (rubric.mode === "moment" && rubric.moment) {
      // Moments: a clip around each event, never chapter parts. Gemini watches for events; else heat peaks.
      if (canUseGemini) {
        aiMoments = this.aiMomentCache.get(detection.videoId)?.value ?? null;
        if (!aiMoments) {
          aiMoments = await this.gemini.findMoments({ videoUrl, title: detection.title, duration: detection.duration, domain: taxonomy.domain, cues });
          if (aiMoments) this.aiMomentCache.set(detection.videoId, { at: now, value: aiMoments });
        }
      }
      const peaks =
        detection.source === "heatmap" || detection.source === "live_chat"
          ? detection.clips
          : findTopHypePeaks(context?.heatmap ?? [], detection.duration, "heatmap", { topNClips: MAX_RECOMMENDED_CLIPS });
      const momentClips = aiMoments
        ? buildMomentClips(aiMoments.moments, detection.duration, rubric.moment)
        : rewindowPeaks(peaks, detection.duration, rubric.moment);
      // No events and no peaks: creator chapters are still better than nothing.
      if (momentClips.length > 0) {
        clips = momentClips;
        Object.assign(empty, { source: clips[0].source, clips, message: undefined });
      }
    } else if (detection.source !== "chapters" && canUseGemini) {
      // FR-7.5: no creator chapters -> Gemini chapters; heat still feeds the scores. Failure keeps the tier result.
      aiChapters = this.aiChapterCache.get(detection.videoId)?.value ?? null;
      if (!aiChapters) {
        aiChapters = await this.gemini.generateChapters({ videoUrl, title: detection.title, duration: detection.duration, cues });
        if (aiChapters) this.aiChapterCache.set(detection.videoId, { at: now, value: aiChapters });
      }
      if (aiChapters) {
        chapters = aiChapters.chapters;
        clips = buildClipsFromChapters(chapters, detection.duration, cut);
        Object.assign(empty, { source: "chapters", chapters, clips, message: undefined, chaptersBy: "gemini" });
      }
    }
    if (clips.length === 0) return empty;

    const topN = config.topNClips;

    const pass1 = buildPass1Analysis({
      title: detection.title,
      duration: detection.duration,
      chapters,
      clips,
      cues,
      context,
      taxonomy,
      cutDuration: cut,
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
      if (aiMoments) {
        // Gemini already watched the video and scored each moment; a text-only second pass adds nothing.
        result.videoSummary = aiMoments.summary || result.videoSummary;
        result.scoredBy = "gemini";
        await this.save(detection.videoId, variant, result);
        return result;
      }
      let captioned = new Set<string>();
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
        captioned = new Set(refined.captionedKeys);
      }

      // Every recommended clip gets Gemini's caption (and hook): parts Pass 2 did not return, or all of them
      // if it failed. One request, at most MAX_CAPTION_CLIPS clips; the rest keep their fallback.
      const missing = result.recommendedClips
        .map((clip, i) => ({ clip, i }))
        .filter(({ clip }) => !captioned.has(clipKey(clip)))
        .slice(0, MAX_CAPTION_CLIPS);
      const answers = missing.length
        ? await this.gemini.captionClips({
            title: detection.title,
            domain: pass1.taxonomy.domain,
            clips: missing.map((m) => m.clip),
            cues,
            wantsHook: rubric.mode === "topic" && !!rubric.hook,
          })
        : null;
      if (answers) {
        const applied = applyClipCaptions(missing.map((m) => m.clip), answers, kg);
        if (applied.rejected.length) console.warn(`[analysis] Dropped ungrounded Gemini captions for ${detection.videoId}:`, applied.rejected.slice(0, 10));
        missing.forEach((m, j) => (result.recommendedClips[m.i] = applied.clips[j]));
      }
    }

    await this.save(detection.videoId, variant, result);
    return result;
  }

  /** Saved results for one video, keyed by `${cutDuration}|${domainOverride}`. Missing or broken file: none. */
  private async readSaved(videoId: string): Promise<Record<string, { savedAt: string; result: AnalyzeResult }>> {
    return readFile(join(this.savedDir, `${videoId}.json`), "utf-8")
      .then((raw) => JSON.parse(raw))
      .catch(() => ({}));
  }

  /** Saving is best effort: a disk error only logs, the analysis is still returned. */
  private async save(videoId: string, variant: string, result: AnalyzeResult): Promise<void> {
    if (!isValidVideoId(videoId)) return;
    try {
      const all = await this.readSaved(videoId);
      all[variant] = { savedAt: new Date().toISOString(), result };
      await mkdir(this.savedDir, { recursive: true });
      await writeFile(join(this.savedDir, `${videoId}.json`), JSON.stringify(all), "utf-8");
    } catch (err) {
      console.warn(`[analysis] Could not save the analysis of ${videoId}:`, (err as Error).message);
    }
  }
}

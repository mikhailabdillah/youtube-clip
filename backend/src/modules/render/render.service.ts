import { basename } from "node:path";
import { config, type CropMode } from "../../common/config/config.js";
import { defaultCaptionStyleFor } from "../captions/caption-builder.util.js";
import type { CaptionsService } from "../captions/captions.service.js";
import type { CaptionStyleOptions } from "../captions/captions.types.js";
import type { GeminiService } from "../analysis/gemini.service.js";
import type { DetectionService } from "../detection/detection.service.js";
import type { ClipCandidate, DetectionOptions, DetectionSource } from "../detection/detection.types.js";
import type { ProgressCallback } from "../jobs/jobs.types.js";
import type { LibraryService } from "../library/library.service.js";
import type { ProcessedVideoResult, VideoClipMeta } from "../library/library.types.js";
import { resolveInput } from "../youtube/youtube-url.util.js";
import type { YoutubeDlService } from "../youtube/youtube-dl.service.js";
import type { ProcessDto } from "./dto/render.dto.js";
import type { ClipCaptions, VideoProcessorService } from "./video-processor.service.js";

export interface ProcessOptions extends DetectionOptions {
  cropMode?: CropMode;
}

/** Renders a batch of clips (one failure doesn't stop the rest) and records them in the library. */
export class RenderService {
  constructor(
    private readonly videoProcessor: VideoProcessorService,
    private readonly library: LibraryService,
    private readonly detection: DetectionService,
    private readonly youtubeDl: YoutubeDlService,
    private readonly captionsService: CaptionsService,
    private readonly gemini: GeminiService
  ) {}

  /**
   * Loads the caption track once per batch. No track -> the Whisper transcript the analysis saved, else
   * Gemini transcribes each clip (when configured).
   * No track and no Gemini, or no libass -> undefined + a job-log line, never a failure.
   */
  private async loadCaptions(
    videoId: string,
    videoUrl: string,
    style: CaptionStyleOptions,
    log: (message: string) => void
  ): Promise<ClipCaptions | undefined> {
    if (!style.enabled) return undefined;
    const skip = (reason: string) => {
      console.warn(`[render] ${reason}`);
      log(reason);
      return undefined;
    };
    if (!(await this.videoProcessor.hasLibass())) {
      return skip("Captions skipped: this ffmpeg build has no libass (ass filter). Rendering without captions.");
    }
    const cues = (await this.captionsService.getCues(videoUrl, style.language)) ?? (await this.captionsService.savedTranscript(videoId));
    if (cues) return { cues, style };
    if (!this.gemini.enabled) return skip(`No "${style.language}" subtitles for this video. Rendering without captions.`);
    log(`No "${style.language}" subtitles for this video: Gemini will transcribe each clip.`);
    return {
      cues: null,
      style,
      transcribe: async (audio, clipDuration) => {
        const result = await this.gemini.transcribeAudio(audio, clipDuration);
        if (!result) log("Gemini could not transcribe this clip. Rendering it without captions.");
        return result;
      },
    };
  }

  /** Renders the selected candidates into MP4s. */
  async renderSelectedClips(
    videoId: string,
    title: string,
    clipsToRender: ClipCandidate[],
    cropModeOverride?: CropMode,
    onProgress?: ProgressCallback,
    captionStyle: CaptionStyleOptions = defaultCaptionStyleFor(),
    splitIntroSeconds = 0 // Smart 9:16: split screen for the first N seconds of each clip (0 = off)
  ): Promise<ProcessedVideoResult> {
    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const source: DetectionSource = clipsToRender[0]?.source ?? "heatmap";

    onProgress?.({
      stage: "rendering",
      message: `Rendering ${clipsToRender.length} clip(s) via ${source}...`,
      progressPercent: 10,
      details: { title, clipsCount: clipsToRender.length, source },
    });

    let lastPercent = 10; // Caption log lines keep the bar where the current clip has it.
    const log = (message: string) => onProgress?.({ stage: "rendering", message, progressPercent: lastPercent });
    log("Loading subtitles and the channel name (can take a minute)...");
    const captions = await this.loadCaptions(videoId, videoUrl, captionStyle, log);
    const channelTag = await this.detection.getChannelTag(videoUrl); // credit on the hook headline
    const renderedClips: VideoClipMeta[] = [];
    const failures: string[] = [];

    for (let i = 0; i < clipsToRender.length; i++) {
      const clip = clipsToRender[i];
      const n = clipsToRender.length;
      // Each clip owns an equal slice of 10..95%: downloading takes ~70% of it, encoding the rest.
      const pct = (fraction: number) => 10 + Math.round(((i + fraction) / n) * 85);
      const name = `Clip ${i + 1}/${n}${clip.label ? ` "${clip.label}"` : ""}`;
      const stageText = {
        queued: { at: 0, text: "waiting for a free render slot" },
        downloading: { at: 0, text: `downloading ${clip.formattedRange} (about as long as the clip itself)` },
        transcribing: { at: 0.6, text: "transcribing audio with Gemini for captions" },
        encoding: { at: 0.7, text: "encoding video" },
      } as const;

      let outputPath: string;
      try {
        outputPath = await this.videoProcessor.downloadAndCropClip(videoUrl, videoId, clip, cropModeOverride, (stage) => {
          lastPercent = pct(stageText[stage].at);
          onProgress?.({
            stage: "rendering",
            message: `${name}: ${stageText[stage].text}...`,
            progressPercent: lastPercent,
            details: { currentRank: clip.rank, total: n, renderStage: stage },
          });
        },
          captions,
          channelTag,
          splitIntroSeconds
        );
      } catch (err) {
        failures.push(`Clip ${i + 1}: ${(err as Error).message}`);
        onProgress?.({
          stage: "rendering",
          message: `${name} failed: ${(err as Error).message}`,
          progressPercent: pct(1),
          details: { currentRank: clip.rank, total: n, failed: true },
        });
        continue;
      }
      onProgress?.({
        stage: "rendering",
        message: `${name} done.`,
        progressPercent: pct(1),
        details: { currentRank: clip.rank, total: n },
      });
      const fileName = basename(outputPath);

      renderedClips.push({
        rank: clip.rank,
        label: clip.label,
        peakTime: clip.peakTimestamp,
        intensity: clip.hypeScore,
        clipStart: clip.clipStart,
        clipEnd: clip.clipEnd,
        duration: clip.duration,
        formattedRange: clip.formattedRange,
        source: clip.source,
        ...(clip.hookStart !== undefined ? { hookStart: clip.hookStart, hookEnd: clip.hookEnd } : {}),
        ...(clip.postCaption ? { postCaption: clip.postCaption } : {}),
        fileName,
        url: `/clips/${videoId}/${fileName}`,
      });
    }

    if (renderedClips.length === 0) {
      // Keep the job error short: the UI shows it verbatim; per-clip details are already in the log.
      throw new Error(
        failures.length > 1 ? `All ${failures.length} clips failed. ${failures[0]}` : failures[0] || "No clips were rendered"
      );
    }

    const result: ProcessedVideoResult = {
      videoId,
      title,
      videoUrl,
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      processedAt: new Date().toISOString(),
      source,
      clips: renderedClips,
    };

    await this.library.saveRenderResult(result);

    onProgress?.({
      stage: "completed",
      message: failures.length
        ? `Rendered ${renderedClips.length} of ${clipsToRender.length} clip(s); ${failures.length} failed.`
        : `Successfully rendered ${renderedClips.length} clip(s)!`,
      progressPercent: 100,
      details: result,
    });

    return result;
  }

  /** Legacy one-shot flow: detect, then render the top N candidates. */
  async processSingleVideo(
    videoId: string,
    options: ProcessOptions = {},
    onProgress?: ProgressCallback
  ): Promise<ProcessedVideoResult> {
    const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

    onProgress?.({
      stage: "detecting",
      message: "Extracting metadata (Chapters, Heatmap, or Live Chat)...",
      progressPercent: 20,
      details: { videoId },
    });

    const detection = await this.detection.detectHypeClips(videoUrl, options);

    if (detection.source === "none" || detection.clips.length === 0) {
      const msg = detection.message || "The videos doesnt have metadata yet";
      onProgress?.({
        stage: "error",
        message: msg,
        progressPercent: 100,
        details: { videoId, title: detection.title },
      });
      throw new Error(msg);
    }

    const clipsToRender = detection.clips.slice(0, options.topNClips ?? config.topNClips);
    return this.renderSelectedClips(
      videoId,
      detection.title,
      clipsToRender,
      options.cropMode,
      onProgress,
      defaultCaptionStyleFor(detection.context?.captionLanguages)
    );
  }

  /** POST /api/process: resolve a video or channel input, then detect + render its top clips. */
  async processInput(dto: ProcessDto, onProgress: ProgressCallback): Promise<ProcessedVideoResult[]> {
    onProgress({ stage: "resolving", message: "Resolving YouTube target...", progressPercent: 10 });
    const resolution = await resolveInput(dto.input);

    let videoIds: string[];
    if (resolution.type === "channel") {
      onProgress({ stage: "resolving", message: "Finding recent videos from channel...", progressPercent: 15 });
      const channelVideos = await this.youtubeDl.fetchChannelLatestVideoIds(resolution.resolvedUrl, 1);
      if (channelVideos.length === 0) throw new Error("No accessible videos found for this channel.");
      videoIds = channelVideos.map((v) => v.videoId);
    } else {
      videoIds = [resolution.videoId!];
    }

    const results: ProcessedVideoResult[] = [];
    for (const videoId of videoIds) {
      results.push(
        await this.processSingleVideo(
          videoId,
          { cropMode: dto.cropMode, topNClips: dto.topNClips, minIntensity: dto.minIntensity },
          onProgress
        )
      );
    }
    return results;
  }
}

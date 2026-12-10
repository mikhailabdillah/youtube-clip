import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { config, getYtDlpAntiBlockArgs, type CropMode } from "../../common/config/config.js";
import { execFileAsync } from "../../common/utils/exec.util.js";
import { formatSeconds } from "../../common/utils/time.util.js";
import { buildClipAssFile, buildHookTitleAss, hookTitleText, sliceCuesForClip } from "../captions/caption-builder.util.js";
import { DEFAULT_CAPTION_STYLE, type CaptionCue, type CaptionStyleOptions } from "../captions/captions.types.js";
import type { ClipCandidate } from "../detection/detection.types.js";
import type { FaceDetectorService } from "./face-detector.service.js";
import { buildOutputFilename, buildVideoFilterArgs, toFriendlyError, type Layout, type RenderStage } from "./video-processor.util.js";

/**
 * Captions to burn into a clip: the video's full cue list (sliced per clip here) and the style.
 * `cues: null` + `transcribe`: the video has no subtitles, so each clip's audio is transcribed (Gemini).
 */
export interface ClipCaptions {
  cues: CaptionCue[] | null;
  style: CaptionStyleOptions;
  transcribe?: (audio: Buffer, clipDuration: number) => Promise<CaptionCue[] | null>;
}

/** Slice download (yt-dlp) + encode (ffmpeg). One instance per process so the render cap is global. */
/** Hook captions sit at the top of the hook video, this far from the top (of 1920): below the Shorts/TikTok top bar. */
const HOOK_CAPTION_TOP = 170;

export class VideoProcessorService {
  // Global cap on concurrent download+encode jobs across all web/poller callers (AC-5.4).
  private static readonly MAX_CONCURRENT_RENDERS = 2;
  private activeRenders = 0;
  private readonly renderWaiters: Array<() => void> = [];

  constructor(private readonly faceDetector: FaceDetectorService) {}

  private async withRenderSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.activeRenders >= VideoProcessorService.MAX_CONCURRENT_RENDERS) {
      await new Promise<void>((resolve) => this.renderWaiters.push(resolve));
    }
    this.activeRenders++;
    try {
      return await fn();
    } finally {
      this.activeRenders--;
      this.renderWaiters.shift()?.();
    }
  }

  private libass?: Promise<boolean>;

  /** Whether this ffmpeg build has the `ass` filter (Homebrew's ffmpeg 9 ships without libass). Checked once. */
  hasLibass(): Promise<boolean> {
    this.libass ??= execFileAsync("ffmpeg", ["-hide_banner", "-filters"]).then(
      ({ stdout }) => /\sass\s+V->V/.test(stdout),
      () => false
    );
    return this.libass;
  }

  private async hasAudio(filePath: string): Promise<boolean> {
    const { stdout } = await execFileAsync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0", filePath]);
    return stdout.trim() !== "";
  }

  /** Frame size of the first video stream, or null when the file has no video (audio-only slice). */
  private async probeVideoSize(filePath: string): Promise<{ width: number; height: number } | null> {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height",
      "-of", "csv=p=0",
      filePath,
    ]);
    const [width, height] = stdout.trim().split(",").map(Number);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  /**
   * Downloads only the target timestamp slice and renders a browser-playable MP4
   * (H.264 yuv420p + AAC, faststart) in the selected layout.
   */
  async downloadAndCropClip(
    videoUrl: string,
    videoId: string,
    clip: ClipCandidate,
    cropModeOverride?: CropMode,
    onStage?: (stage: RenderStage) => void,
    captions?: ClipCaptions,
    channelTag?: string,
    splitIntroSeconds = 0
  ): Promise<string> {
    if (this.activeRenders >= VideoProcessorService.MAX_CONCURRENT_RENDERS) onStage?.("queued");
    return this.withRenderSlot(() =>
      this.renderClip(videoUrl, videoId, clip, cropModeOverride ?? config.cropMode, onStage, captions, channelTag, splitIntroSeconds)
    );
  }

  private async renderClip(
    videoUrl: string,
    videoId: string,
    clip: ClipCandidate,
    cropMode: CropMode,
    onStage?: (stage: RenderStage) => void,
    captions?: ClipCaptions,
    channelTag?: string,
    splitIntroSeconds = 0
  ): Promise<string> {
    const videoOutDir = join(config.outputDir, videoId);
    await mkdir(videoOutDir, { recursive: true });

    const finalFilename = buildOutputFilename(clip);
    const finalPath = join(videoOutDir, finalFilename);
    const rawPath = join(videoOutDir, finalFilename.replace(/\.mp4$/, "_raw.mp4"));
    const assPath = join(videoOutDir, finalFilename.replace(/\.mp4$/, ".ass"));
    const hookAssPath = join(videoOutDir, finalFilename.replace(/\.mp4$/, "_hook.ass"));
    const hookCapPath = join(videoOutDir, finalFilename.replace(/\.mp4$/, "_hookcap.ass"));
    const audioPath = join(videoOutDir, finalFilename.replace(/\.mp4$/, "_audio.aac"));

    try {
      // 1. Download ONLY the target time window (stream copy, no re-encode: the mp4 edit list keeps
      //    the cut frame-accurate once we encode below, and avoids encoding every clip twice).
      //    Format order: H.264 over plain HTTPS first (Debian's ffmpeg 5.1 decoded 0 video frames
      //    from YouTube's VP9 HLS streams), then any HTTPS, then anything WITH video. Never a bare
      //    `best`: it can resolve to audio-only when YouTube hides video formats.
      onStage?.("downloading");
      await execFileAsync(
        "yt-dlp",
        [
          ...getYtDlpAntiBlockArgs(false), // Skip residential proxy on CDN video chunks
          "--no-warnings",
          "--download-sections",
          `*${formatSeconds(clip.clipStart)}-${formatSeconds(clip.clipEnd)}`,
          "-f",
          "bv*[height<=1080][vcodec^=avc1][protocol=https]+ba[ext=m4a][protocol=https]" +
            "/bv*[height<=1080][protocol=https]+ba[protocol=https]" +
            "/bv*[height<=1080]+ba/b[height<=1080]/b[vcodec!=none]",
          "--merge-output-format",
          "mp4",
          "-o",
          rawPath,
          "--",
          videoUrl,
        ],
        { maxBuffer: 1024 * 1024 * 50 }
      ).catch((err) => {
        throw toFriendlyError("Download", err);
      });

      const frame = await this.probeVideoSize(rawPath);
      if (!frame) {
        throw new Error("YouTube only sent audio for this clip. Update yt-dlp and check that deno is installed.");
      }

      // 2. Captions: slice + rebase this clip's cues (written to a sibling .ass file in step 3, removed in `finally`).
      let assFileName: string | undefined;
      let clipCues = captions?.cues ? sliceCuesForClip(captions.cues, clip.clipStart, clip.clipEnd) : [];
      if (captions && !captions.cues && captions.transcribe) {
        onStage?.("transcribing");
        clipCues = (await this.transcribeClip(rawPath, audioPath, clip.duration, captions.transcribe)) ?? [];
      }

      // 3. Render MP4 via ffmpeg
      onStage?.("encoding");
      let layout: Layout = cropMode === "smart" ? "blur_bg" : cropMode;
      if (cropMode === "smart") {
        const smart = await this.faceDetector.smartLayout(rawPath, frame, splitIntroSeconds);
        console.info(`[smart-crop] ${finalFilename}: ${smart?.reason ?? "no stable face, blur_bg"}`);
        if (smart) layout = smart;
      }
      // Hook preview: replayed before the clip, joined by its transition (color bars or dip to black). Needs audio to concat; a silent slice skips it.
      const hasHook = clip.hookStart !== undefined && clip.hookEnd !== undefined && (await this.hasAudio(rawPath));
      // Headline over the hook: the post caption without hashtags + the channel credit (needs libass, like captions).
      let titleAss: string | undefined;
      let hookCaptionsAss: string | undefined;
      const title = clip.postCaption ? hookTitleText(clip.postCaption) : "";
      // `original` keeps the source frame: match its aspect so libass does not stretch the text.
      const playRes = cropMode === "original" ? { width: Math.round((1920 * frame.width) / frame.height), height: 1920 } : undefined;
      if (hasHook && title && (await this.hasLibass())) {
        await writeFile(hookAssPath, buildHookTitleAss(title, clip.hookEnd! - clip.hookStart!, playRes, channelTag), "utf-8");
        titleAss = basename(hookAssPath);
        // The speech captions move to the top of the hook video, away from the headline below it.
        if (captions && clipCues.length > 0) {
          await writeFile(hookCapPath, buildClipAssFile(clipCues, { ...captions.style, marginBottom: HOOK_CAPTION_TOP }, playRes, 8), "utf-8");
          hookCaptionsAss = basename(hookCapPath);
        }
      }
      // Channel credit: the headline carries it; without one, a small pill at the top of the whole clip.
      const credit = !titleAss && channelTag && (await this.hasLibass()) ? { tag: channelTag, duration: clip.duration } : undefined;
      if (clipCues.length > 0 || credit) {
        await writeFile(assPath, buildClipAssFile(clipCues, captions?.style ?? DEFAULT_CAPTION_STYLE, playRes, 2, credit), "utf-8");
        assFileName = basename(assPath);
      }
      const hook = hasHook
        ? {
            start: clip.hookStart! - clip.clipStart,
            end: clip.hookEnd! - clip.clipStart,
            input: rawPath,
            frame,
            transition: clip.hookTransition,
            titleAss,
            captionsAss: hookCaptionsAss,
          }
        : undefined;
      const ffmpegArgs = ["-y", "-hide_banner", "-loglevel", "error", "-i", rawPath, ...buildVideoFilterArgs(layout, assFileName, hook)];
      if (!hook) ffmpegArgs.push("-map", "0:a:0?");

      ffmpegArgs.push(
        "-c:v", "libx264",
        "-preset", "veryfast", // vs "fast": ~2x faster, visually equivalent at CRF 22 for short clips
        "-crf", "22",
        // 10-bit / 4:4:4 sources (VP9.2, AV1 HDR) would otherwise yield High 10 / High 4:4:4 H.264,
        // which Chrome/Safari refuse to play.
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "128k",
        "-movflags", "+faststart",
        finalPath
      );

      await execFileAsync("ffmpeg", ffmpegArgs, { cwd: videoOutDir, maxBuffer: 1024 * 1024 * 50 }).catch((err) => {
        throw toFriendlyError("Encoding", err);
      });
      return finalPath;
    } catch (err) {
      // Never leave a half-written MP4 (no moov atom) behind: it shows up in the library but cannot play.
      await unlink(finalPath).catch(() => {});
      throw err;
    } finally {
      await unlink(rawPath).catch(() => {});
      await unlink(`${rawPath}.part`).catch(() => {}); // yt-dlp's partial file when the download was aborted
      await unlink(assPath).catch(() => {});
      await unlink(hookAssPath).catch(() => {});
      await unlink(hookCapPath).catch(() => {});
      await unlink(audioPath).catch(() => {});
    }
  }

  /** Mono 16 kHz 32 kbps AAC of the downloaded slice (~4 KB/s), handed to `transcribe`. Never throws. */
  private async transcribeClip(
    rawPath: string,
    audioPath: string,
    clipDuration: number,
    transcribe: NonNullable<ClipCaptions["transcribe"]>
  ): Promise<CaptionCue[] | null> {
    try {
      await execFileAsync("ffmpeg", [
        "-y", "-hide_banner", "-loglevel", "error",
        "-i", rawPath,
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "32k", "-f", "adts",
        audioPath,
      ]);
      return await transcribe(await readFile(audioPath), clipDuration);
    } catch (err) {
      console.warn("[render] Could not extract clip audio for transcription:", (err as Error).message);
      return null;
    }
  }
}

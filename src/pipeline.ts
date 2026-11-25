import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { config, CropMode, getYtDlpAntiBlockArgs } from "./config.js";
import {
  ClipCandidate,
  DetectionOptions,
  DetectionResult,
  DetectionSource,
  detectHypeClips,
} from "./peakDetector.js";
import { downloadAndCropClip } from "./videoProcessor.js";

const execFileAsync = promisify(execFile);

export interface ProcessOptions extends DetectionOptions {
  cropMode?: CropMode;
}

export interface VideoClipMeta {
  rank: number;
  label?: string;
  peakTime: number;
  intensity: number;
  clipStart: number;
  clipEnd: number;
  duration: number;
  formattedRange: string;
  source: DetectionSource;
  fileName: string;
  url: string;
}

export interface ProcessedVideoResult {
  videoId: string;
  title: string;
  videoUrl: string;
  thumbnailUrl: string;
  processedAt: string;
  source: DetectionSource;
  clips: VideoClipMeta[];
}

export interface PipelineProgressEvent {
  stage: "resolving" | "detecting" | "rendering" | "completed" | "error";
  message: string;
  progressPercent: number;
  details?: any;
}

const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

export function isValidVideoId(id: unknown): id is string {
  return typeof id === "string" && VIDEO_ID_RE.test(id);
}

function videoResult(videoId: string | null | undefined) {
  if (!isValidVideoId(videoId)) throw new Error("Invalid YouTube URL or video ID");
  return {
    type: "video" as const,
    videoId,
    resolvedUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/**
 * Parses user input into a video or channel. Anything that is not a recognizable YouTube
 * URL / ID / handle is rejected here, before yt-dlp is ever spawned (AC-1.2).
 */
export async function resolveInput(input: string): Promise<{
  type: "video" | "channel";
  videoId?: string;
  channelId?: string;
  resolvedUrl: string;
}> {
  const trimmed = input.trim();

  if (VIDEO_ID_RE.test(trimmed)) return videoResult(trimmed);

  if (/^UC[a-zA-Z0-9_-]{22}$/.test(trimmed)) {
    return { type: "channel", channelId: trimmed, resolvedUrl: `https://www.youtube.com/channel/${trimmed}` };
  }

  if (/^@[\w.-]{3,30}$/.test(trimmed)) {
    return { type: "channel", resolvedUrl: `https://www.youtube.com/${trimmed}` };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid YouTube URL or video ID");
  }

  const host = url.hostname.toLowerCase();
  const isYouTube = host === "youtube.com" || host.endsWith(".youtube.com");
  if (!["http:", "https:"].includes(url.protocol) || (!isYouTube && host !== "youtu.be")) {
    throw new Error("Only YouTube links are supported");
  }

  if (host === "youtu.be") return videoResult(url.pathname.split("/")[1]);

  const vParam = url.searchParams.get("v");
  if (vParam) return videoResult(vParam);

  const [, first, second] = url.pathname.split("/");
  if (first === "live" || first === "shorts") return videoResult(second);

  if (first?.startsWith("@") || first === "channel") {
    return { type: "channel", resolvedUrl: `https://www.youtube.com${url.pathname}` };
  }

  throw new Error("Invalid YouTube URL or video ID");
}

/**
 * Resolves video IDs from a channel URL or handle.
 */
export async function fetchChannelLatestVideoIds(
  channelUrl: string,
  limit = 1
): Promise<{ videoId: string; title?: string }[]> {
  const args = [
    ...getYtDlpAntiBlockArgs(true),
    "--flat-playlist",
    "--print",
    "%(id)s %(title)s",
    "--playlist-items",
    `1-${limit}`,
    "--",
    channelUrl.endsWith("/videos") ? channelUrl : `${channelUrl}/videos`,
  ];

  try {
    const { stdout } = await execFileAsync("yt-dlp", args, {
      maxBuffer: 1024 * 1024 * 10,
    });
    const lines = stdout.split("\n").filter(Boolean);
    return lines.map((line) => {
      const parts = line.split(" ");
      const videoId = parts[0];
      const title = parts.slice(1).join(" ");
      return { videoId, title };
    });
  } catch (err) {
    console.error(`Failed to fetch videos for channel ${channelUrl}:`, err);
    throw new Error(`Unable to fetch videos from channel: ${(err as Error).message}`);
  }
}

/**
 * Inspects a video and returns metadata & candidate segments (FR-1 & Tier 1-4).
 */
export async function inspectVideo(
  input: string,
  options: DetectionOptions = {}
): Promise<DetectionResult> {
  const resolution = await resolveInput(input);
  let targetUrl = resolution.resolvedUrl;

  if (resolution.type === "channel") {
    const channelVideos = await fetchChannelLatestVideoIds(resolution.resolvedUrl, 1);
    if (channelVideos.length === 0) {
      throw new Error("No accessible videos found for this channel.");
    }
    targetUrl = `https://www.youtube.com/watch?v=${channelVideos[0].videoId}`;
  }

  return detectHypeClips(targetUrl, options);
}

/**
 * Renders an array of selected ClipCandidates into 9:16 vertical videos.
 */
export async function renderSelectedClips(
  videoId: string,
  title: string,
  clipsToRender: ClipCandidate[],
  cropModeOverride?: CropMode,
  onProgress?: (event: PipelineProgressEvent) => void
): Promise<ProcessedVideoResult> {
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const videoOutDir = join(config.outputDir, videoId);
  await mkdir(videoOutDir, { recursive: true });

  const source: DetectionSource = clipsToRender[0]?.source ?? "heatmap";

  onProgress?.({
    stage: "rendering",
    message: `Rendering ${clipsToRender.length} clip(s) via ${source}...`,
    progressPercent: 10,
    details: { title, clipsCount: clipsToRender.length, source },
  });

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
      encoding: { at: 0.7, text: "encoding video" },
    } as const;

    let outputPath: string;
    try {
      outputPath = await downloadAndCropClip(videoUrl, videoId, clip, cropModeOverride, (stage) =>
        onProgress?.({
          stage: "rendering",
          message: `${name}: ${stageText[stage].text}...`,
          progressPercent: pct(stageText[stage].at),
          details: { currentRank: clip.rank, total: n, renderStage: stage },
        })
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

  // Append to meta.json so earlier renders of this video stay in the library.
  const metaPath = join(videoOutDir, "meta.json");
  const previous: VideoClipMeta[] = await readFile(metaPath, "utf-8")
    .then((raw) => (JSON.parse(raw) as ProcessedVideoResult).clips ?? [])
    .catch(() => []);
  const saved = { ...result, clips: [...previous, ...renderedClips] };
  await writeFile(metaPath, JSON.stringify(saved, null, 2), "utf-8");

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

/**
 * Backward compatibility: processes a single YouTube video end-to-end.
 */
export async function processSingleVideo(
  videoId: string,
  options: ProcessOptions = {},
  onProgress?: (event: PipelineProgressEvent) => void
): Promise<ProcessedVideoResult> {
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;

  onProgress?.({
    stage: "detecting",
    message: "Extracting metadata (Chapters, Heatmap, or Live Chat)...",
    progressPercent: 20,
    details: { videoId },
  });

  const detection = await detectHypeClips(videoUrl, options);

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
  return renderSelectedClips(videoId, detection.title, clipsToRender, options.cropMode, onProgress);
}

/**
 * Loads all previously processed video metadata from disk.
 */
export async function getAllProcessedVideos(): Promise<ProcessedVideoResult[]> {
  const clipsDir = config.outputDir;
  try {
    const entries = await readdir(clipsDir, { withFileTypes: true });
    const results: ProcessedVideoResult[] = [];

    for (const ent of entries) {
      if (ent.isDirectory()) {
        const metaPath = join(clipsDir, ent.name, "meta.json");
        try {
          const raw = await readFile(metaPath, "utf-8");
          const meta = JSON.parse(raw) as ProcessedVideoResult;
          results.push(meta);
        } catch {
          // Folder without meta.json, skip
        }
      }
    }

    results.sort(
      (a, b) => new Date(b.processedAt).getTime() - new Date(a.processedAt).getTime()
    );

    return results;
  } catch {
    return [];
  }
}

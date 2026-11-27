import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { getYtDlpAntiBlockArgs } from "../../common/config/config.js";
import { execFileAsync } from "../../common/utils/exec.util.js";
import { channelTagText, listCaptionLanguages } from "../captions/caption-builder.util.js";
import { buildClipsFromChapters, findTopHypePeaks } from "./clip-builder.util.js";
import type {
  ChapterSegment,
  DetectionOptions,
  DetectionResult,
  HeatmapSegment,
  VideoContext,
} from "./detection.types.js";

/** Tiered segment detection (chapters -> heatmap -> live chat -> empty) with a 15-minute preview cache. */
export class DetectionService {
  // Only results that produced clips are cached: empty metadata must be re-checked (poller retries every 10m).
  private static readonly META_CACHE_TTL_MS = 15 * 60 * 1000;
  private readonly metaCache = new Map<string, { at: number; meta: any; chat?: HeatmapSegment[] }>();

  private cacheMeta(videoUrl: string, meta: any, chat?: HeatmapSegment[]): void {
    const now = Date.now();
    for (const [key, entry] of this.metaCache) {
      if (now - entry.at >= DetectionService.META_CACHE_TTL_MS) this.metaCache.delete(key);
    }
    this.metaCache.set(videoUrl, { at: this.metaCache.get(videoUrl)?.at ?? now, meta, chat });
  }

  private async fetchVideoMeta(videoUrl: string): Promise<any> {
    const args = [
      ...getYtDlpAntiBlockArgs(true),
      "--skip-download",
      "--dump-single-json",
      "--no-warnings",
      "--",
      videoUrl,
    ];
    const { stdout } = await execFileAsync("yt-dlp", args, { maxBuffer: 1024 * 1024 * 50 });
    const m = JSON.parse(stdout);
    // Keep only what we use: the full dump (formats, every auto-translated caption URL) is megabytes.
    return {
      id: m.id,
      title: m.title,
      duration: m.duration,
      chapters: m.chapters,
      heatmap: m.heatmap,
      categories: m.categories,
      tags: m.tags,
      description: typeof m.description === "string" ? m.description.slice(0, 5000) : "",
      captionLanguages: listCaptionLanguages(m.subtitles, m.automatic_captions, m.language),
      channelTag: channelTagText(m.uploader_id, m.channel ?? m.uploader),
    };
  }

  /** Source-channel credit for the hook (cached metadata, else one yt-dlp call). "" when unknown; never throws. */
  async getChannelTag(videoUrl: string): Promise<string> {
    const meta = this.metaCache.get(videoUrl)?.meta ?? (await this.fetchVideoMeta(videoUrl).catch(() => null));
    return typeof meta?.channelTag === "string" ? meta.channelTag : "";
  }

  /**
   * Detects highlight segments following the strict PRD v1.1 hierarchy:
   * Tier 1: meta.chapters (Categories 1..N)
   * Tier 2: meta.heatmap (Most Replayed Heatmap)
   * Tier 3: live_chat velocity (Ended live streams)
   * Tier 4: Empty State ("The videos doesnt have metadata yet")
   */
  async detectHypeClips(
    videoUrl: string,
    opts?: DetectionOptions
  ): Promise<DetectionResult> {
    const cached = this.metaCache.get(videoUrl);
    const isFresh = cached && Date.now() - cached.at < DetectionService.META_CACHE_TTL_MS;
    const meta = isFresh ? cached.meta : await this.fetchVideoMeta(videoUrl);
    const videoId = String(meta.id ?? "");
    const title = String(meta.title ?? "Unknown Video");
    const duration = Number(meta.duration ?? 0);
    const cutDuration = opts?.cutDuration ?? 40;
    const heatmap: HeatmapSegment[] = Array.isArray(meta.heatmap)
      ? meta.heatmap.map((h: any) => ({
          start_time: Number(h.start_time),
          end_time: Number(h.end_time),
          value: Number(h.value),
        }))
      : [];
    const context: VideoContext = {
      categories: Array.isArray(meta.categories) ? meta.categories.map(String) : [],
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
      description: String(meta.description ?? ""),
      captionLanguages: Array.isArray(meta.captionLanguages) ? meta.captionLanguages : [],
      heatmap,
    };

    // Tier 1: Video Chapters (meta.chapters)
    if (Array.isArray(meta.chapters) && meta.chapters.length > 0) {
      const chapters: ChapterSegment[] = meta.chapters.map((c: any) => ({
        start_time: Number(c.start_time ?? 0),
        end_time: Number(c.end_time ?? duration),
        title: String(c.title ?? "Untitled Chapter").trim(),
      }));

      const clips = buildClipsFromChapters(chapters, duration, cutDuration);
      this.cacheMeta(videoUrl, meta);

      return {
        videoId,
        title,
        duration,
        source: "chapters",
        chapters,
        clips,
        context,
      };
    }

    // Tier 2: Most Replayed Heatmap (meta.heatmap)
    if (heatmap.length > 0) {
      const clips = findTopHypePeaks(heatmap, duration, "heatmap", opts);
      if (clips.length > 0) {
        this.cacheMeta(videoUrl, meta);
        return {
          videoId,
          title,
          duration,
          source: "heatmap",
          clips,
          context,
        };
      }
    }

    // Tier 3: Live Chat Replay Velocity
    const chatSegments = (isFresh && cached.chat) || (await this.extractChatVelocitySegments(videoUrl));
    if (chatSegments.length > 0) {
      this.cacheMeta(videoUrl, meta, chatSegments);
      const fallbackDuration = duration || chatSegments[chatSegments.length - 1].end_time;
      const clips = findTopHypePeaks(chatSegments, fallbackDuration, "live_chat", opts);
      if (clips.length > 0) {
        return {
          videoId,
          title,
          duration: fallbackDuration,
          source: "live_chat",
          clips,
          context,
        };
      }
    }

    // Tier 4: Empty Metadata State
    return {
      videoId,
      title,
      duration,
      source: "none",
      message: "The videos doesnt have metadata yet",
      clips: [],
      context,
    };
  }

  /**
   * Downloads and parses .live_chat.json line-by-line via node:readline,
   * buckets message activity into 10-second intervals, applies a 3-bucket moving average,
   * and normalizes to standard HeatmapSegments.
   */
  private async extractChatVelocitySegments(
    videoUrl: string
  ): Promise<HeatmapSegment[]> {
    const tempDir = await mkdtemp(join(tmpdir(), "yt-chat-"));

    try {
      const args = [
        ...getYtDlpAntiBlockArgs(true),
        "--skip-download",
        "--write-subs",
        "--sub-langs",
        "live_chat",
        "-o",
        join(tempDir, "%(id)s"),
        "--",
        videoUrl,
      ];

      try {
        await execFileAsync("yt-dlp", args, { maxBuffer: 1024 * 1024 * 20 });
      } catch {
        return [];
      }

      const files = await readdir(tempDir);
      const chatFile = files.find((f: string) => f.endsWith(".live_chat.json"));
      if (!chatFile) {
        return [];
      }

      const chatPath = join(tempDir, chatFile);
      const rl = createInterface({
        input: createReadStream(chatPath, { encoding: "utf-8" }),
        crlfDelay: Infinity,
      });

      const buckets: Record<number, number> = {};

      for await (const line of rl) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          const replayAction = item.replayChatItemAction;
          if (!replayAction) continue;

          const offsetMs = Number(replayAction.videoOffsetTimeMsec);
          if (isNaN(offsetMs) || offsetMs < 0) continue; // Discard pre-stream lobby

          let weight = 1;
          const actions = replayAction.actions ?? [];
          for (const act of actions) {
            if (act.addLiveChatTickerItemAction) {
              weight = 3;
              break;
            }
          }

          const bucketIdx = Math.floor(offsetMs / 1000 / 10);
          buckets[bucketIdx] = (buckets[bucketIdx] ?? 0) + weight;
        } catch {
          // Skip malformed JSON lines safely
        }
      }

      const indices = Object.keys(buckets).map(Number);
      if (indices.length === 0) return [];

      const maxBucket = Math.max(...indices);
      const counts = new Array<number>(maxBucket + 1).fill(0);
      for (const [idxStr, count] of Object.entries(buckets)) {
        counts[Number(idxStr)] = count;
      }

      // Smooth counts using a 3-bucket weighted moving average:
      // S_i = (C_{i-1} + 2*C_i + C_{i+1}) / 4
      const smoothed = new Array<number>(counts.length);
      let maxS = 0;

      for (let i = 0; i < counts.length; i++) {
        const prev = i > 0 ? counts[i - 1] : 0;
        const curr = counts[i];
        const next = i < counts.length - 1 ? counts[i + 1] : 0;
        const s = (prev + 2 * curr + next) / 4;
        smoothed[i] = s;
        if (s > maxS) maxS = s;
      }

      if (maxS === 0) return [];

      return smoothed.map((s, idx) => ({
        start_time: idx * 10,
        end_time: (idx + 1) * 10,
        value: s / maxS,
      }));
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

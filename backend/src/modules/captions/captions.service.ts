import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getYtDlpAntiBlockArgs } from "../../common/config/config.js";
import { execFileAsync } from "../../common/utils/exec.util.js";
import { cleanCues, parseVtt } from "./caption-builder.util.js";
import type { CaptionCue } from "./captions.types.js";

/** Downloads and parses subtitle tracks. Shared by analysis (transcript) and render (burned-in captions). */
export class CaptionsService {
  private static readonly CACHE_TTL_MS = 15 * 60 * 1000;
  private readonly cache = new Map<string, { at: number; cues: CaptionCue[] | null }>();

  /** Cached for 15 minutes so analysis and the following render share one download. */
  async getCues(videoUrl: string, language: string): Promise<CaptionCue[] | null> {
    const key = `${videoUrl}|${language}`;
    const now = Date.now();
    for (const [k, entry] of this.cache) {
      if (now - entry.at >= CaptionsService.CACHE_TTL_MS) this.cache.delete(k);
    }
    const hit = this.cache.get(key);
    if (hit) return hit.cues;

    try {
      const cues = await this.downloadVideoSubtitles(videoUrl, language);
      this.cache.set(key, { at: now, cues });
      return cues;
    } catch (err) {
      // Not cached: a 429 or bot check now should not hide captions for the next 15 minutes.
      console.warn(`[captions] Subtitle download failed (${language}):`, (err as Error).message);
      return null;
    }
  }

  /**
   * Creator subtitles (--write-subs) win over auto-captions (--write-auto-subs) for the same language.
   * Returns null when the video has no track in `language`. The .vtt lives in a temp dir removed here.
   */
  async downloadVideoSubtitles(videoUrl: string, language: string): Promise<CaptionCue[] | null> {
    const tempDir = await mkdtemp(join(tmpdir(), "yt-subs-"));
    try {
      await execFileAsync(
        "yt-dlp",
        [
          ...getYtDlpAntiBlockArgs(true),
          "--skip-download",
          "--write-subs",
          "--write-auto-subs",
          "--sub-langs",
          language,
          "--sub-format",
          "vtt",
          "--no-warnings",
          "-o",
          join(tempDir, "subs"),
          "--",
          videoUrl,
        ],
        { maxBuffer: 1024 * 1024 * 20 }
      );
      const vttFile = (await readdir(tempDir)).find((f) => f.endsWith(".vtt"));
      if (!vttFile) return null;
      const cues = cleanCues(parseVtt(await readFile(join(tempDir, vttFile), "utf-8")));
      return cues.length > 0 ? cues : null;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

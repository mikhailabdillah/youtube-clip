import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { config } from "../../common/config/config.js";
import { isValidVideoId } from "../youtube/youtube-url.util.js";
import type { ProcessedVideoResult, VideoClipMeta } from "./library.types.js";

/** Owns clips/<videoId>/ folders and their meta.json library index. */
export class LibraryService {
  /** Absolute folder for a video's clips (callers must pass a validated videoId). */
  videoDir(videoId: string): string {
    return resolve(config.outputDir, videoId);
  }

  /** All rendered videos, newest first. Folders without meta.json are skipped. */
  async findAll(): Promise<ProcessedVideoResult[]> {
    try {
      const entries = await readdir(config.outputDir, { withFileTypes: true });
      const results: ProcessedVideoResult[] = [];

      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        try {
          const raw = await readFile(join(config.outputDir, ent.name, "meta.json"), "utf-8");
          results.push(JSON.parse(raw) as ProcessedVideoResult);
        } catch {
          // Folder without meta.json, skip
        }
      }

      return results.sort(
        (a, b) => new Date(b.processedAt).getTime() - new Date(a.processedAt).getTime()
      );
    } catch {
      return [];
    }
  }

  /** Appends newly rendered clips to meta.json so earlier renders of this video stay in the library. */
  async saveRenderResult(result: ProcessedVideoResult): Promise<void> {
    const dir = this.videoDir(result.videoId);
    await mkdir(dir, { recursive: true });
    const metaPath = join(dir, "meta.json");
    const previous: VideoClipMeta[] = await readFile(metaPath, "utf-8")
      .then((raw) => (JSON.parse(raw) as ProcessedVideoResult).clips ?? [])
      .catch(() => []);
    const saved = { ...result, clips: [...previous, ...result.clips] };
    await writeFile(metaPath, JSON.stringify(saved, null, 2), "utf-8");
  }

  /**
   * Deletes one rendered clip (MP4 + its meta.json entry). The last clip takes the folder with it.
   * `fileName` must be listed in this video's meta.json, so only library files can be removed.
   * Returns false when the video or the clip is not in the library.
   */
  async removeClip(videoId: string, fileName: string): Promise<boolean> {
    const dir = this.videoDir(videoId);
    const metaPath = join(dir, "meta.json");
    const meta = await readFile(metaPath, "utf-8")
      .then((raw) => JSON.parse(raw) as ProcessedVideoResult)
      .catch(() => null);
    if (!meta || !meta.clips.some((c) => c.fileName === fileName)) return false;
    await rm(join(dir, fileName), { force: true });
    const clips = meta.clips.filter((c) => c.fileName !== fileName);
    if (clips.length === 0) await rm(dir, { recursive: true, force: true });
    else await writeFile(metaPath, JSON.stringify({ ...meta, clips }, null, 2), "utf-8");
    return true;
  }

  /** Deletes every video folder in the library (folders named like a video ID only). Returns how many. */
  async removeAll(): Promise<number> {
    const entries = await readdir(config.outputDir, { withFileTypes: true }).catch(() => []);
    const videos = entries.filter((e) => e.isDirectory() && isValidVideoId(e.name));
    for (const e of videos) await rm(join(config.outputDir, e.name), { recursive: true, force: true });
    return videos.length;
  }

  /** Deletes a video's folder. Returns false when it does not exist. */
  async remove(videoId: string): Promise<boolean> {
    const dir = this.videoDir(videoId);
    if (!existsSync(dir)) return false;
    await rm(dir, { recursive: true, force: true });
    return true;
  }
}

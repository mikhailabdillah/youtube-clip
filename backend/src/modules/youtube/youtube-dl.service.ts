import { getYtDlpAntiBlockArgs } from "../../common/config/config.js";
import { execFileAsync } from "../../common/utils/exec.util.js";

/** yt-dlp lookups that don't need a YouTube Data API key. */
export class YoutubeDlService {
  /** Latest video IDs of a channel URL or handle. */
  async fetchChannelLatestVideoIds(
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
}

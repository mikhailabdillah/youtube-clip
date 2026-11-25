import "dotenv/config";
import { existsSync, statSync } from "node:fs";

function parseChannelIds(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export type CropMode = "blur_bg" | "pad_black" | "original" | "center";

export const config = {
  youtubeApiKey: process.env.YOUTUBE_API_KEY ?? "",
  targetChannelIds: parseChannelIds(process.env.TARGET_CHANNEL_IDS),
  stateFile: process.env.STATE_FILE ?? "./data/poller-state.json",
  outputDir: process.env.OUTPUT_DIR ?? "./clips",
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MINUTES ?? 5) * 60 * 1000,

  // Peak detection settings
  topNClips: Number(process.env.TOP_N_CLIPS ?? 3),
  minIntensity: Number(process.env.MIN_HYPE_INTENSITY ?? 0.7),
  minGapSeconds: Number(process.env.MIN_GAP_SECONDS ?? 60),
  padBeforeSeconds: Number(process.env.PAD_BEFORE_SECONDS ?? 15),
  padAfterSeconds: Number(process.env.PAD_AFTER_SECONDS ?? 25),

  // Rendering settings - defaults to "blur_bg" (9:16 mobile canvas without cropping)
  cropMode: ((process.env.CROP_MODE as CropMode) || "blur_bg") as CropMode,

  // Optional anti-block settings
  cookiesPath: process.env.YTDLP_COOKIES_PATH ?? "./data/cookies.txt",
  proxyUrl: process.env.YTDLP_PROXY_URL ?? "",
};

export function getYtDlpAntiBlockArgs(includeProxy = true): string[] {
  const args: string[] = [
    "--sleep-requests", "1.5",
    "--min-sleep-interval", "2",
    "--max-sleep-interval", "5",
    "--force-ipv4",
  ];

  if (config.cookiesPath && existsSync(config.cookiesPath)) {
    try {
      if (statSync(config.cookiesPath).size > 0) {
        args.push("--cookies", config.cookiesPath);
      }
    } catch {
      // Ignore if stat fails
    }
  }

  if (includeProxy && config.proxyUrl) {
    args.push("--proxy", config.proxyUrl);
  }

  return args;
}

export function formatSeconds(totalSeconds: number): string {
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = Math.floor(totalSeconds % 60);
  return [hrs, mins, secs].map((v) => String(v).padStart(2, "0")).join(":");
}
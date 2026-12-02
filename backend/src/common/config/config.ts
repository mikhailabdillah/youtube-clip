import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Repo root (backend/src|dist/common/config -> ../../../..). Data paths and .env resolve from here,
// so `pnpm --filter backend dev` (cwd = backend/) still uses ./clips, ./data and ./.env at the root.
export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
dotenv.config({ path: resolve(ROOT_DIR, ".env"), quiet: true });

const fromRoot = (p: string) => resolve(ROOT_DIR, p);

// Homebrew's `ffmpeg` has no libass (no captions, no hook headline); its keg-only `ffmpeg-full` does.
// When it is installed, every ffmpeg/ffprobe child process uses it. FFMPEG_DIR overrides the location.
const ffmpegDir = process.env.FFMPEG_DIR ?? "/opt/homebrew/opt/ffmpeg-full/bin";
if (existsSync(resolve(ffmpegDir, "ffmpeg")) && !(process.env.PATH ?? "").split(":").includes(ffmpegDir)) {
  process.env.PATH = `${ffmpegDir}:${process.env.PATH ?? ""}`;
}

function parseChannelIds(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

export type CropMode = "smart" | "blur_bg" | "pad_black" | "original" | "center";

export const config = {
  youtubeApiKey: process.env.YOUTUBE_API_KEY ?? "",
  targetChannelIds: parseChannelIds(process.env.TARGET_CHANNEL_IDS),
  port: Number(process.env.PORT ?? 3000),
  stateFile: fromRoot(process.env.STATE_FILE ?? "data/poller-state.json"),
  outputDir: fromRoot(process.env.OUTPUT_DIR ?? "clips"),
  // Saved analyses (one JSON per video), so a pasted link or a library video is not fetched again.
  analysisDir: fromRoot(process.env.ANALYSIS_DIR ?? "data/analyses"),
  // Whisper transcripts (one .vtt per video) of videos without subtitles; reused by analysis and render.
  transcriptDir: fromRoot("data/transcripts"),
  // whisper.cpp model for videos without subtitles. Missing file = Whisper off (the Gemini per-clip fallback stays).
  whisperModel: fromRoot(process.env.WHISPER_MODEL ?? "data/models/ggml-large-v3-turbo-q5_0.bin"),
  frontendDistDir: fromRoot("frontend/dist"),
  pollIntervalMs: Number(process.env.POLL_INTERVAL_MINUTES ?? 5) * 60 * 1000,

  // Peak detection settings
  topNClips: Number(process.env.TOP_N_CLIPS ?? 3),
  minIntensity: Number(process.env.MIN_HYPE_INTENSITY ?? 0.7),
  minGapSeconds: Number(process.env.MIN_GAP_SECONDS ?? 60),
  padBeforeSeconds: Number(process.env.PAD_BEFORE_SECONDS ?? 15),
  padAfterSeconds: Number(process.env.PAD_AFTER_SECONDS ?? 25),

  // Rendering settings - defaults to "smart" (9:16 framed on the detected people; blur_bg when none)
  cropMode: ((process.env.CROP_MODE as CropMode) || "smart") as CropMode,

  // Optional Gemini refinement of clip scores/summaries (Pass 2). Empty key = deterministic Pass 1 only.
  geminiApiKey: process.env.GEMINI_API_KEY ?? "",
  // `gemini-flash-latest` started returning 404 (2026-11-26); pinned names keep working until Google retires them.
  // Comma-separated, primary first: the next model is tried when one is overloaded (503), out of quota (429) or retired (404).
  geminiModels: modelList(process.env.GEMINI_MODEL || "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash"),
  // Clip captions: Flash Lite kept segments within ~1s of the audio; gemini-3.5-flash drifted 3-5s early, so only Lite models here.
  geminiTranscribeModels: modelList(process.env.GEMINI_TRANSCRIBE_MODEL || "gemini-3.5-flash-lite,gemini-3.1-flash-lite"),

  // Optional anti-block settings
  cookiesPath: fromRoot(process.env.YTDLP_COOKIES_PATH ?? "data/cookies.txt"),
  proxyUrl: process.env.YTDLP_PROXY_URL ?? "",
};

function modelList(value: string): string[] {
  return value.split(",").map((m) => m.trim()).filter(Boolean);
}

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

import type { CropMode } from "../../../common/config/config.js";
import { BadRequestException } from "../../../common/exceptions/http.exception.js";
import type { ClipCandidate } from "../../detection/detection.types.js";
import { isValidVideoId } from "../../youtube/youtube-url.util.js";

const CROP_MODES: CropMode[] = ["blur_bg", "pad_black", "original", "center"];

export interface RenderDto {
  videoId: string;
  title: string;
  clips: ClipCandidate[];
  cropMode: CropMode;
}

export interface ProcessDto {
  input: string;
  cropMode: CropMode;
  topNClips?: number;
  minIntensity?: number;
}

export function parseCropMode(value: unknown): CropMode {
  return CROP_MODES.includes(value as CropMode) ? (value as CropMode) : "blur_bg";
}

/** Validates POST /api/render. Clip bounds come from the browser, so they are coerced before reaching yt-dlp/ffmpeg args. */
export function parseRenderDto(body: any): RenderDto {
  const { videoId, title, clips, cropMode } = body ?? {};
  // videoId becomes a folder name: the regex also blocks path traversal ("../../x").
  if (!isValidVideoId(videoId) || !Array.isArray(clips) || clips.length === 0) {
    throw new BadRequestException("Invalid videoId or empty clips array");
  }

  const safeClips: ClipCandidate[] = clips.map((c: any) => {
    const clipStart = Math.max(0, Math.floor(Number(c?.clipStart)));
    const clipEnd = Math.ceil(Number(c?.clipEnd));
    return { ...c, rank: Math.max(1, Math.floor(Number(c?.rank)) || 1), clipStart, clipEnd, duration: clipEnd - clipStart };
  });
  if (safeClips.some((c) => !Number.isFinite(c.clipStart) || !Number.isFinite(c.clipEnd) || c.clipEnd <= c.clipStart)) {
    throw new BadRequestException("Invalid clip time range");
  }

  return { videoId, title: typeof title === "string" && title ? title : videoId, clips: safeClips, cropMode: parseCropMode(cropMode) };
}

/** Validates POST /api/process (legacy one-shot endpoint). */
export function parseProcessDto(body: any): ProcessDto {
  const { input, cropMode, topNClips, minIntensity } = body ?? {};
  if (typeof input !== "string" || !input.trim()) {
    throw new BadRequestException("Missing required 'input' field");
  }
  return {
    input: input.trim(),
    cropMode: parseCropMode(cropMode),
    topNClips: topNClips ? Number(topNClips) : undefined,
    minIntensity: minIntensity ? Number(minIntensity) : undefined,
  };
}

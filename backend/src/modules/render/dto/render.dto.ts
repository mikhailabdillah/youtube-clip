import type { CropMode } from "../../../common/config/config.js";
import { BadRequestException } from "../../../common/exceptions/http.exception.js";
import {
  DEFAULT_CAPTION_STYLE,
  SUPPORTED_CAPTION_FONTS,
  type CaptionStyleOptions,
} from "../../captions/captions.types.js";
import { HOOK_TRANSITIONS, type ClipCandidate } from "../../detection/detection.types.js";
import { validHook } from "../../analysis/moments.util.js";
import { cleanPostCaption } from "../../analysis/post-caption.util.js";
import { DOMAINS, type Domain } from "../../analysis/analysis.types.js";
import { isValidVideoId } from "../../youtube/youtube-url.util.js";

const CROP_MODES: CropMode[] = ["smart", "blur_bg", "pad_black", "original", "center"];

export interface RenderDto {
  videoId: string;
  title: string;
  clips: ClipCandidate[];
  cropMode: CropMode;
  captionStyle: CaptionStyleOptions;
  splitIntroSeconds: number; // Smart 9:16 opening split screen, whole seconds; 0 = off
}

/** Longest opening split screen a client may ask for. */
export const MAX_SPLIT_INTRO_SECONDS = 60;
/** No opening split for these domains: gameplay/performance footage keeps the detected facecam layout. */
export const NO_SPLIT_INTRO_DOMAINS: readonly Domain[] = ["games", "music"];

export interface ProcessDto {
  input: string;
  cropMode: CropMode;
  topNClips?: number;
  minIntensity?: number;
}

export function parseCropMode(value: unknown): CropMode {
  return CROP_MODES.includes(value as CropMode) ? (value as CropMode) : "smart";
}

/**
 * captionStyle from the browser. Font and language end up in the .ass file and yt-dlp args, so both are
 * allowlisted; colors may be anything (hexToAssColor falls back to white/black on invalid input).
 */
export function parseCaptionStyle(raw: any): CaptionStyleOptions {
  const d = DEFAULT_CAPTION_STYLE;
  if (!raw || typeof raw !== "object") return { ...d };
  const int = (v: unknown, min: number, max: number, fallback: number) => {
    const n = v === null || v === undefined || v === "" ? NaN : Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const color = (v: unknown, fallback: string) => (typeof v === "string" ? v.slice(0, 9) : fallback);
  return {
    enabled: raw.enabled !== false,
    // Plain language codes only: yt-dlp treats --sub-langs as a regex.
    language:
      typeof raw.language === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(raw.language) ? raw.language : d.language,
    fontFamily: SUPPORTED_CAPTION_FONTS.includes(raw.fontFamily) ? raw.fontFamily : d.fontFamily,
    fontSize: int(raw.fontSize, 24, 160, d.fontSize),
    primaryColorHex: color(raw.primaryColorHex, d.primaryColorHex),
    outlineColorHex: color(raw.outlineColorHex, d.outlineColorHex),
    outlineWidth: int(raw.outlineWidth, 0, 12, d.outlineWidth),
    marginBottom: int(raw.marginBottom, 0, 1600, d.marginBottom),
  };
}

/** Validates POST /api/v1/clips/render. Clip bounds come from the browser, so they are coerced before reaching yt-dlp/ffmpeg args. */
export function parseRenderDto(body: any): RenderDto {
  const { videoId, title, clips, cropMode, captionStyle, splitIntroSeconds, domain } = body ?? {};
  // videoId becomes a folder name: the regex also blocks path traversal ("../../x").
  if (!isValidVideoId(videoId) || !Array.isArray(clips) || clips.length === 0) {
    throw new BadRequestException("Invalid videoId or empty clips array");
  }

  const safeClips: ClipCandidate[] = clips.map((c: any) => {
    const clipStart = Math.max(0, Math.floor(Number(c?.clipStart)));
    const clipEnd = Math.ceil(Number(c?.clipEnd));
    // Spec clients may send only `label` ("Intro (Part 2/4)"): recover the chapter name for the filename.
    const chapterTitle =
      typeof c?.chapterTitle === "string" && c.chapterTitle
        ? c.chapterTitle
        : typeof c?.label === "string"
          ? c.label.replace(/\s*\(Part \d+\/\d+\)$/, "")
          : undefined;
    // The hook reaches the ffmpeg filter graph: keep it only as whole seconds inside the clip.
    const { hookStart: _hs, hookEnd: _he, hookTransition: _ht, postCaption: _pc, ...rest } = c ?? {};
    const postCaption = cleanPostCaption(c?.postCaption);
    const hook = validHook({ clipStart, clipEnd, hookStart: c?.hookStart, hookEnd: c?.hookEnd });
    return {
      ...rest,
      ...(postCaption ? { postCaption } : {}),
      ...(hook ?? {}),
      // Allowlisted: it picks a branch of the filter graph.
      ...(hook && HOOK_TRANSITIONS.includes(c?.hookTransition) ? { hookTransition: c.hookTransition } : {}),
      chapterTitle,
      rank: Math.max(1, Math.floor(Number(c?.rank)) || 1),
      clipStart,
      clipEnd,
      duration: clipEnd - clipStart,
    };
  });
  if (safeClips.some((c) => !Number.isFinite(c.clipStart) || !Number.isFinite(c.clipEnd) || c.clipEnd <= c.clipStart)) {
    throw new BadRequestException("Invalid clip time range");
  }

  return {
    videoId,
    title: typeof title === "string" && title ? title : videoId,
    clips: safeClips,
    cropMode: parseCropMode(cropMode),
    captionStyle: parseCaptionStyle(captionStyle),
    // `domain` is the analyzed (or overridden) domain the UI shows; unknown values count as none.
    splitIntroSeconds:
      DOMAINS.includes(domain) && NO_SPLIT_INTRO_DOMAINS.includes(domain)
        ? 0
        : Math.min(MAX_SPLIT_INTRO_SECONDS, Math.max(0, Math.round(Number(splitIntroSeconds)) || 0)),
  };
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

import { DEFAULT_CAPTION_STYLE, type CaptionCue, type CaptionStyleOptions } from "./captions.types.js";

/** YouTube auto-caption transition cues last ~10ms; anything under this is dropped. */
export const MIN_CUE_SECONDS = 0.15;

/**
 * Converts "#RRGGBB" (or "#RGB") into ASS "&H00BBGGRR" (BGR byte order, opaque alpha).
 * Falls back to `fallback` when the input is not a valid hex color.
 */
export function hexToAssColor(hex: unknown, fallback = "&H00FFFFFF"): string {
  const clean = String(hex ?? "").trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return fallback;
  const r = full.slice(0, 2).toUpperCase();
  const g = full.slice(2, 4).toUpperCase();
  const b = full.slice(4, 6).toUpperCase();
  return `&H00${b}${g}${r}`;
}

function parseTimestamp(value: string): number {
  const m = value.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{3})/);
  if (!m) return NaN;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

function cleanLine(line: string): string {
  return line
    .replace(/<[^>]+>/g, "") // inline word timings (<00:01:02.300>) and <c> formatting tags
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Parses WebVTT text into cues with tags stripped. Lines are kept, separated by "\n". */
export function parseVtt(vtt: string): CaptionCue[] {
  const cues: CaptionCue[] = [];
  // Split on truly empty lines only: YouTube puts a " " line between the timing line and the text.
  for (const block of vtt.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n");
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;
    const [rawStart, rawEnd] = lines[timingIdx].split("-->");
    const start = parseTimestamp(rawStart);
    const end = parseTimestamp(rawEnd ?? "");
    if (!(end > start)) continue;
    const text = lines.slice(timingIdx + 1).map(cleanLine).filter(Boolean).join("\n");
    if (text) cues.push({ start, end, text });
  }
  return cues;
}

/**
 * Turns YouTube's rolling 2-line auto-captions into one cue per new line:
 * drops micro transition cues (< 0.15s), drops lines the previous cue already showed,
 * and merges adjacent cues with identical text. Creator subtitles pass through unchanged.
 */
export function cleanCues(cues: CaptionCue[]): CaptionCue[] {
  const out: CaptionCue[] = [];
  let previousLines: string[] = [];
  for (const cue of cues) {
    if (cue.end - cue.start < MIN_CUE_SECONDS) continue;
    const lines = cue.text.split("\n");
    const fresh = lines.filter((l) => !previousLines.includes(l));
    previousLines = lines;
    const text = fresh.join("\n");
    const last = out.at(-1);
    if (last && (fresh.length === 0 || last.text === text)) {
      // Nothing new on screen: keep showing the previous cue until this one ends.
      last.end = Math.max(last.end, cue.end);
    } else if (fresh.length > 0) {
      out.push({ start: cue.start, end: cue.end, text });
    }
  }
  return out;
}

/** Keeps cues overlapping [clipStart, clipEnd] and rebases them so the clip starts at 0. */
export function sliceCuesForClip(cues: CaptionCue[], clipStart: number, clipEnd: number): CaptionCue[] {
  return cues
    .filter((c) => c.end > clipStart && c.start < clipEnd)
    .map((c) => ({
      text: c.text,
      start: Math.max(0, c.start - clipStart),
      end: Math.min(clipEnd - clipStart, c.end - clipStart),
    }));
}

/** ASS time: H:MM:SS.cc (centiseconds). */
export function formatAssTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(cs / 360000)}:${pad(Math.floor(cs / 6000) % 60)}:${pad(Math.floor(cs / 100) % 60)}.${pad(cs % 100)}`;
}

/** Spoken text must not open libass override blocks ({\b1}) or line-break escapes. */
function escapeAssText(text: string): string {
  return text
    .replace(/\\/g, "/") // "\N", "\h" are libass escapes; look-alike glyphs are missing from most fonts
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .split("\n")
    .join("\\N");
}

/**
 * Builds the .ass file for one clip. `cues` must already be rebased to the clip (sliceCuesForClip).
 * PlayRes defaults to the 1080x1920 canvas; pass the source frame size for the `original` layout
 * so text is not stretched.
 */
export function buildClipAssFile(
  cues: CaptionCue[],
  style: CaptionStyleOptions,
  playRes: { width: number; height: number } = { width: 1080, height: 1920 }
): string {
  const primaryAss = hexToAssColor(style.primaryColorHex, "&H00FFFFFF");
  const outlineAss = hexToAssColor(style.outlineColorHex, "&H00000000");

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playRes.width}
PlayResY: ${playRes.height}
WrapStyle: 1
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${style.fontFamily},${style.fontSize},${primaryAss},&H000000FF,${outlineAss},&H80000000,-1,0,0,0,100,100,0,0,1,${style.outlineWidth},2,2,80,80,${style.marginBottom},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = cues.map(
    (c) => `Dialogue: 0,${formatAssTime(c.start)},${formatAssTime(c.end)},Default,,0,0,0,,${escapeAssText(c.text)}`
  );
  return header + events.join("\n") + "\n";
}

/**
 * Caption languages for the UI, best first: creator subtitles, then the auto-caption track in the
 * video's spoken language ("xx-orig"). The video's own language is moved to the front.
 */
export function listCaptionLanguages(
  subtitles: Record<string, unknown> | undefined,
  automaticCaptions: Record<string, unknown> | undefined,
  videoLanguage?: string
): string[] {
  const manual = Object.keys(subtitles ?? {}).filter((k) => k !== "live_chat");
  const auto = Object.keys(automaticCaptions ?? {})
    .filter((k) => k.endsWith("-orig"))
    .map((k) => k.slice(0, -"-orig".length));
  const langs = [...new Set([...manual, ...auto])];
  const preferred = videoLanguage ? langs.find((l) => l === videoLanguage || l.startsWith(`${videoLanguage}-`)) : undefined;
  return preferred ? [preferred, ...langs.filter((l) => l !== preferred)] : langs;
}

/** Default style for renders without a UI choice (poller, /api/process): captions in the video's own language. */
export function defaultCaptionStyleFor(captionLanguages?: string[]): CaptionStyleOptions {
  return { ...DEFAULT_CAPTION_STYLE, language: captionLanguages?.[0] ?? DEFAULT_CAPTION_STYLE.language };
}

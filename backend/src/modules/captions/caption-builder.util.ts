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
  playRes: { width: number; height: number } = { width: 1080, height: 1920 },
  alignment: 2 | 8 = 2, // 2 = bottom-center (MarginV from the bottom), 8 = top-center (MarginV from the top)
  credit?: { tag: string; duration: number } // small channel pill at the top for the whole clip (clips without a hook headline)
): string {
  const primaryAss = hexToAssColor(style.primaryColorHex, "&H00FFFFFF");
  const outlineAss = hexToAssColor(style.outlineColorHex, "&H00000000");

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playRes.width}
PlayResY: ${playRes.height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${style.fontFamily},${style.fontSize},${primaryAss},&H000000FF,${outlineAss},&H80000000,-1,0,0,0,100,100,0,0,1,${style.outlineWidth},2,${alignment},80,80,${style.marginBottom},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  // Lines are wrapped here (WrapStyle 2) so they keep the same breaks while words appear.
  const maxChars = Math.max(8, Math.floor((playRes.width - 160) / (style.fontSize * 0.45))); // Neue Montreal bold averages ~0.45em
  // Word events overlap, so they are pinned (\pos) where the style's alignment and margin would put them.
  const y = alignment === 2 ? playRes.height - style.marginBottom : style.marginBottom;
  const anchor = `{\\an${alignment}\\pos(${Math.round(playRes.width / 2)},${y})}`;
  const events = cues.flatMap((c) => captionWordEvents(c, maxChars, Math.round(style.fontSize * 0.5), anchor));
  if (credit?.tag) {
    // Centered just below the Shorts/TikTok top bar (170px of 1920), above the captions' layer.
    const fontSize = Math.round(playRes.width * 0.028);
    const end = formatAssTime(credit.duration);
    const cy = Math.round(playRes.height * (170 / 1920) + pillHeight(fontSize) / 2);
    for (const [i, text] of channelPillEvents(credit.tag, Math.round(playRes.width / 2), cy, fontSize).entries()) {
      events.push(`Dialogue: ${5 + i},0:00:00.00,${end},Default,,0,0,0,,${text}`);
    }
  }
  return header + events.join("\n") + "\n";
}

/**
 * Caption line as drawn: letters and numbers only. Sound labels ("[Musik]") go entirely; other symbols
 * (punctuation, emoji, "♪", ">>") become spaces, except joiners inside words ("anak-anak", "don't") and
 * separators inside numbers ("15.000").
 */
export function captionDisplayText(line: string): string {
  return line
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/(?<=[\p{L}\p{N}])(['’-])(?=[\p{L}\p{N}])|(?<=\p{N})([.,])(?=\p{N})|[^\p{L}\p{M}\p{N}\s]/gu, (_m, joiner, separator) => joiner ?? separator ?? " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Reference (r3r5n8yzIB4, stepped frame by frame): the whole sentence builds in ~0.3-0.5s from the cue
// start, a word every 1-2 frames, each sharpening from a blur in 2-3 frames. Not paced to the speech.
export const WORD_STAGGER_MS = 60;
export const WORD_ENTER_MS = 120;

/**
 * One cue -> one Dialogue per word, all ending with the cue. Word k's event starts k staggers after the
 * cue and draws the whole laid-out cue with only word k visible, entering with wide letter spacing and
 * a blur that close up while it fades in. Every event carries the same text at the same `\pos`, so the
 * words line up and libass never stacks them as colliding events. The entering word's line also gets an
 * invisible copy of that word at each end (the left one animates like the word), which keeps the
 * centered line's visible text in place while the spacing shrinks.
 */
function captionWordEvents(cue: CaptionCue, maxChars: number, spread: number, anchor: string): string[] {
  // The source's own line breaks are dropped: rolling auto-captions split mid-sentence.
  const lines = balancedWrap(captionDisplayText(cue.text), maxChars);
  const words = lines.flatMap((line, li) => line.split(" ").map((word, wi) => ({ li, glyphs: (wi > 0 ? " " : "") + escapeAssText(word) })));
  if (words.length === 0) return [];
  // Long sentences in short cues: squeeze the build into the first 40% of the cue.
  const stagger = Math.min(WORD_STAGGER_MS / 1000, ((cue.end - cue.start) * 0.4) / words.length);
  const end = formatAssTime(cue.end);
  const hidden = "{\\alpha&HFF&\\fsp0\\blur0}";
  const enter = `{\\alpha&HFF&\\fsp${spread}\\blur6\\t(0,${WORD_ENTER_MS},0.5,\\alpha&H00&\\fsp0\\blur0)}`;
  return words.map((entering, k) => {
    const text = lines
      .map((_, li) => {
        const body = words.map((w, i) => (w.li !== li ? "" : (i === k ? enter : hidden) + w.glyphs)).join("");
        if (entering.li !== li) return body;
        // Same glyphs at both ends; the space goes inside the line (libass trims spaces at line ends).
        const leftCopy = entering.glyphs.startsWith(" ") ? entering.glyphs.slice(1) + " " : entering.glyphs;
        return `${enter.replace("\\alpha&H00&", "\\alpha&HFF&")}${leftCopy}${body}${hidden}${entering.glyphs}`;
      })
      .join("\\N");
    return `Dialogue: 0,${formatAssTime(cue.start + k * stagger)},${end},Default,,0,0,0,,${anchor}${text}`;
  });
}

/** Hook headline (reference: a TikTok podcast clipper): yellow like the reference's highlighted line. */
const HOOK_TITLE_YELLOW = "&H00D4FF&"; // #FFD400 as ASS BGR
// Condensed bold like the reference. macOS has Arial Narrow; in Docker, fontconfig's metric aliases map it to
// Liberation Sans Narrow (fonts-liberation).
const HOOK_TITLE_FONT = "Arial Narrow";
const HOOK_PILL_FONT = "Liberation Sans"; // textWidthEm estimates this regular width for the pill

/**
 * Post caption -> headline text, uppercase: hashtags and part markers ("(Part 1/3)", from chapter-title
 * captions) removed, then letters and numbers only, like the burned-in captions (`captionDisplayText`).
 */
export function hookTitleText(postCaption: string): string {
  const text = postCaption
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .replace(/[([]?\s*\bpart\s*\d+\s*(?:\/|of|dari)\s*\d+\s*[)\]]?/giu, " ");
  return captionDisplayText(text).toUpperCase();
}

/** Greedy word wrap at `maxChars` per line. */
export function wrapWords(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(" ").filter(Boolean)) {
    const last = lines[lines.length - 1];
    if (last !== undefined && (last + " " + word).length <= maxChars) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/** Fewest lines of at most `maxChars`, filled evenly (no one-word last line when it can be helped). */
export function balancedWrap(text: string, maxChars: number): string[] {
  const count = wrapWords(text, maxChars).length;
  for (let width = Math.ceil(text.length / Math.max(1, count)); width < maxChars; width++) {
    const lines = wrapWords(text, width);
    if (lines.length <= count) return lines;
  }
  return wrapWords(text, maxChars);
}

/**
 * Credit for the source channel (yt-dlp metadata, YouTube-supplied): the "@handle" from `uploader_id`,
 * else the channel's display name as is (never a made-up handle). "" when neither is usable.
 */
export function channelTagText(uploaderId: unknown, channel: unknown): string {
  if (typeof uploaderId === "string" && /^@[\w.-]{1,40}$/.test(uploaderId)) return uploaderId;
  return typeof channel === "string" ? channel.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) : "";
}

/** Approximate advance width (in ems) of bold sans text, to size the tag's pill around it. */
function textWidthEm(text: string): number {
  let em = 0;
  for (const ch of text) em += /[iljtfI.,:;'!|() ]/.test(ch) ? 0.3 : /[mwMW@]/.test(ch) ? 0.9 : /[A-Z0-9]/.test(ch) ? 0.68 : 0.58;
  return em;
}

const pillHeight = (fontSize: number) => Math.round(fontSize * 0.85) * 2; // even, so the end radius is whole

/** Yellow rounded pill with `tag` (escaped) in black bold, centered at (cx, cy): [drawing, label] event texts. */
function channelPillEvents(tag: string, cx: number, cy: number, fontSize: number): [string, string] {
  const h = pillHeight(fontSize);
  const w = Math.round(textWidthEm(tag) * fontSize + fontSize * 1.4);
  // Straight top/bottom, semicircle ends (bezier, 0.5523 = circle constant).
  const r = h / 2;
  const k = Math.round(r * 0.5523);
  const path = `m ${r} 0 l ${w - r} 0 b ${w - r + k} 0 ${w} ${r - k} ${w} ${r} b ${w} ${r + k} ${w - r + k} ${h} ${w - r} ${h} l ${r} ${h} b ${r - k} ${h} 0 ${r + k} 0 ${r} b 0 ${r - k} ${r - k} 0 ${r} 0`;
  return [
    `{\\an5\\pos(${cx},${cy})\\p1\\bord0\\shad0\\c${HOOK_TITLE_YELLOW}}${path}{\\p0}`,
    `{\\an5\\pos(${cx},${cy})\\fn${HOOK_PILL_FONT}\\b1\\fs${fontSize}\\bord0\\shad0\\c&H000000&}${escapeAssText(tag)}`,
  ];
}

/** Share of the frame height the hook's video keeps on top; the rest is the dark headline area (reference: ~80/20). */
export const HOOK_VIDEO_SHARE = 0.8;
/** Bottom share of the frame the headline stays out of (the platforms' caption and buttons): 365px of 1920. */
export const HOOK_BOTTOM_SHARE = 0.19;
const HOOK_GLOW = "&H003A4D&"; // dark gold #4D3A00 (ASS BGR), the warm tint at the bottom of the reference

/**
 * `.ass` for the hook preview, laid out like the reference: the video fills the top HOOK_VIDEO_SHARE (the
 * render crops it there and pads black below), a gradient fades the video's bottom edge into the dark text
 * area with a warm glow at the very bottom, and the headline (bold, uppercase, white with an outline) is
 * centered in that area above the bottom HOOK_BOTTOM_SHARE. The second-to-last line (the last when there are two) is yellow. With
 * `channelTag`, a yellow pill crediting the source channel sits under the headline. Shown from the first
 * frame (no fade-in: players and platforms use frame 1 as the cover).
 */
export function buildHookTitleAss(
  text: string,
  durationSeconds: number,
  playRes: { width: number; height: number } = { width: 1080, height: 1920 },
  channelTag = ""
): string {
  const { width: w, height: h } = playRes;
  let size = Math.round(w * 0.074);
  let lines = balancedWrap(text, 20);
  if (lines.length > 4) {
    size = Math.round(w * 0.06);
    lines = balancedWrap(text, 25);
  }
  if (lines.length > 5) lines = [...lines.slice(0, 4), `${lines[4].replace(/[.,!?]*$/, "")}…`];
  const yellow = lines.length >= 3 ? lines.length - 2 : lines.length === 2 ? 1 : -1;
  const body = lines.map((l, i) => (i === yellow ? `{\\c${HOOK_TITLE_YELLOW}}${escapeAssText(l)}{\\c&HFFFFFF&}` : escapeAssText(l))).join("\\N");
  const end = formatAssTime(durationSeconds);
  const dialogue = (layer: number, text: string) => `Dialogue: ${layer},0:00:00.00,${end},Hook,,0,0,0,,${text}`;
  const videoBottom = Math.round(h * HOOK_VIDEO_SHARE);
  // The headline (+ the tag's pill) is centered in the band below the video, clear of the bottom 19% where
  // TikTok/Reels put their caption and buttons.
  const bottom = h - Math.round(h * HOOK_BOTTOM_SHARE);
  const bandCenter = (videoBottom + bottom) / 2;
  const textH = lines.length * size * 1.15;
  const tagSize = Math.round(w * 0.04);
  const pillH = pillHeight(tagSize);
  const gap = Math.round(size * 0.8); // reference: a clear gap between the headline and the pill
  const blockH = textH + (channelTag ? gap + pillH : 0);
  const top = Math.min(bandCenter - blockH / 2, bottom - blockH);
  // The solid dark area starts at the headline's top when a tall headline reaches over the video.
  const darkTop = Math.min(videoBottom - 90, Math.round(top));
  const textY = Math.round(top + textH / 2);
  const cx = Math.round(w / 2);
  const tag = channelTag
    ? channelPillEvents(channelTag, cx, Math.round(top + textH + gap + pillH / 2), tagSize)
        .map((t, i) => `\n${dialogue(1 + i, t)}`)
        .join("")
    : "";
  // Rectangles from y to below the frame, 300px past both sides (so the blur never lightens the corners);
  // \blur softens their top edge into a gradient.
  const rect = (y: number, color: string, alpha: string, blur: number) =>
    `{\\an7\\pos(-300,${y})\\p1\\bord0\\shad0\\c${color}\\alpha${alpha}\\blur${blur}}m 0 0 l ${w + 600} 0 l ${w + 600} ${h - y + 300} l 0 ${h - y + 300}{\\p0}`;
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Hook,${HOOK_TITLE_FONT},${size},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2.5,2,8,40,40,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${dialogue(0, rect(Math.round(darkTop + 90 - h * 0.1), "&H000000&", "&H80&", 80))}
${dialogue(0, rect(darkTop, "&H000000&", "&H00&", 40))}
${dialogue(0, rect(Math.round(h * 0.88), HOOK_GLOW, "&H30&", 120))}
${dialogue(1, `{\\an5\\pos(${cx},${textY})}${body}`)}${tag}
`;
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
  // Uploaders tag a region ("en-US") while YouTube keys the tracks by language ("en"): fall back to the base code.
  const base = videoLanguage?.split("-")[0];
  const matches = (code?: string) => (l: string) => !!code && (l === code || l.startsWith(`${code}-`));
  const preferred = langs.find(matches(videoLanguage)) ?? langs.find(matches(base));
  return preferred ? [preferred, ...langs.filter((l) => l !== preferred)] : langs;
}

/** Default style for renders without a UI choice (poller, /api/process): captions in the video's own language. */
export function defaultCaptionStyleFor(captionLanguages?: string[]): CaptionStyleOptions {
  return { ...DEFAULT_CAPTION_STYLE, language: captionLanguages?.[0] ?? DEFAULT_CAPTION_STYLE.language };
}

/** Burned-in caption cues from transcription hold at most this many words. */
export const MAX_WORDS_PER_CUE = 7;

/**
 * Gemini transcription segments (untrusted, seconds from the clip start) -> caption cues: valid numbers
 * only, clamped to the clip, single-line text, sorted, no overlaps, no micro-cues. Segments longer than
 * MAX_WORDS_PER_CUE are split evenly, with time shared by character count. Gemini times sentences
 * better than short phrases (asked for 1-8 words it drifted 3-5s early), so splitting happens here.
 */
export function sanitizeTranscribedCues(raw: unknown, clipDuration: number): CaptionCue[] {
  if (!Array.isArray(raw)) return [];
  const segments = raw
    .map((c: any) => ({
      start: Math.max(0, Number(c?.start)),
      end: Math.min(clipDuration, Number(c?.end)),
      text: String(c?.text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 1000),
    }))
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.text !== "")
    .sort((a, b) => a.start - b.start);

  const out: CaptionCue[] = [];
  for (const seg of segments) {
    const start = Math.max(seg.start, out.at(-1)?.end ?? 0);
    if (seg.end - start < MIN_CUE_SECONDS) continue;
    const words = seg.text.split(" ");
    const chunks = Math.ceil(words.length / MAX_WORDS_PER_CUE);
    const size = Math.ceil(words.length / chunks);
    const texts = Array.from({ length: chunks }, (_, i) => words.slice(i * size, (i + 1) * size).join(" "));
    const perChar = (seg.end - start) / texts.reduce((n, t) => n + t.length, 0);
    let t = start;
    for (const text of texts) {
      const end = t + text.length * perChar;
      out.push({ start: Math.round(t * 100) / 100, end: Math.round(end * 100) / 100, text });
      t = end;
    }
  }
  return out;
}

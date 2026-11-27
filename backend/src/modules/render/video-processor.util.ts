import type { CropMode } from "../../common/config/config.js";
import { HOOK_VIDEO_SHARE } from "../captions/caption-builder.util.js";
import type { ClipCandidate, HookTransition } from "../detection/detection.types.js";
import type { SmartLayout } from "./smart-crop.util.js";

export function sanitizeChapterTitle(title?: string): string {
  if (!title) return "";
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
}

/** All-numeric YYYYMMDDHHmmss timestamp. */
export function formatNumericDateTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** clip_{rank}_{chapter}_part-{N}_{datetime}.mp4 (see docs/technical_architecture_data_specification.md §3.3). */
export function buildOutputFilename(clip: ClipCandidate, now = new Date()): string {
  const chapterSlug = sanitizeChapterTitle(clip.chapterTitle ?? clip.source).slice(0, 36) || "clip";
  return `clip_${clip.rank}_${chapterSlug}_part-${clip.partNumber ?? 1}_${formatNumericDateTime(now)}.mp4`;
}

export type RenderStage = "queued" | "downloading" | "transcribing" | "encoding";

/** What gets rendered: a fixed crop mode, or the layout `smart` picked for this clip (it falls back to blur_bg). */
export type Layout = Exclude<CropMode, "smart"> | SmartLayout;

/**
 * ffmpeg args after `-i <raw>` for a layout. `assFileName` (relative: ffmpeg runs with cwd = clip folder,
 * which avoids escaping drive colons/backslashes inside the filter string) burns captions on top of
 * the final frame, so in blur_bg they cover both the blurred background and the foreground.
 *
 * `hook` (seconds from the clip start, needs an audio stream): that range is played first as a preview,
 * then the whole clip, joined by `hook.transition`: "bars" = a TV color-bars card with a 1 kHz beep
 * (HOOK_TRANSITION_SECONDS, adds 0.5s); "blackout" = the hook fades to black over BLACKOUT_OUT_SECONDS,
 * BLACKOUT_HOLD_SECONDS of black with a camera-shutter click, then the clip fades in over BLACKOUT_IN_SECONDS (audio 0.15s). The hook
 * is read as a second input (`-ss start -t len -i <input>`, the same raw file) with the same layout and
 * captions: splitting one stream instead made ffmpeg 5.1 queue every frame before the hook in memory
 * (~4 GB for 23s of 1080x1920 at 60 fps) and the Docker render got killed. `frame` is the source size
 * (the bars must match the output size). The caller maps the audio itself only when there is no hook.
 */
export function buildVideoFilterArgs(
  cropMode: Layout,
  assFileName?: string,
  hook?: {
    start: number;
    end: number;
    input: string;
    frame: { width: number; height: number };
    transition?: HookTransition;
    titleAss?: string; // Headline .ass (relative, like assFileName), burned into the hook only
  }
): string[] {
  const captions = assFileName ? `,ass=${assFileName}` : "";
  if (!hook) {
    return isGraph(cropMode)
      ? ["-filter_complex", layoutGraph(cropMode, 0, captions, "v"), "-map", "[v]"]
      : ["-vf", layoutFilter(cropMode) + captions, "-map", "0:v:0"];
  }
  const even = (n: number) => n - (n % 2);
  const size = cropMode === "original" ? `${even(hook.frame.width)}x${even(hook.frame.height)}` : "1080x1920";
  const d = HOOK_TRANSITION_SECONDS;
  // One sample rate/layout for all three audio segments, so concat never has to guess.
  const audioFormat = "aformat=sample_rates=48000:channel_layouts=stereo";
  // Input 1 starts at `hook.start`: shift it back so the clip-relative captions line up, then reset to 0.
  const title = hook.titleAss ? `,ass=${hook.titleAss}` : "";
  // With a headline, the hook's video keeps HOOK_VIDEO_SHARE of the 9:16 frame, moved to the bottom; the black
  // band above holds the text. A follow-only layout is cut 60% above / 40% below: its band (y 285–1635) stays
  // whole and only ~55px of its blurred fill is left on top, under the gradient. Others (stacks start with the
  // speaker at y 0) are cut 1/4 above.
  const videoH = even(1920 * HOOK_VIDEO_SHARE);
  const followOnly = typeof cropMode === "object" && cropMode.segments.every((s) => s.kind === "follow");
  const reframe = hook.titleAss && cropMode !== "original" ? `,crop=1080:${videoH}:0:${even((1920 - videoH) * (followOnly ? 0.6 : 0.25))},pad=1080:1920:0:${1920 - videoH}:black` : "";
  const hookTail = `,setpts=PTS+${hook.start}/TB${reframe}${captions},setpts=PTS-STARTPTS,setsar=1${title}`;
  const clipTail = `${captions},setpts=PTS-STARTPTS,setsar=1`;
  const len = hook.end - hook.start;
  const graph = (
    hook.transition === "blackout"
      ? [
          // Dip to black: hook fades out, a moment of black and silence, the clip fades in.
          layoutGraph(cropMode, 1, `${hookTail},fade=t=out:st=${Math.max(0, len - BLACKOUT_OUT_SECONDS)}:d=${BLACKOUT_OUT_SECONDS}`, "hv", hook.start),
          `color=c=black:s=${size}:r=30:d=${BLACKOUT_HOLD_SECONDS},setsar=1[blk]`,
          layoutGraph(cropMode, 0, `${clipTail},fade=t=in:st=0:d=${BLACKOUT_IN_SECONDS}`, "vm"),
          `[1:a:0]asetpts=PTS-STARTPTS,${audioFormat},afade=t=out:st=${Math.max(0, len - BLACKOUT_OUT_SECONDS)}:d=${BLACKOUT_OUT_SECONDS}[ha]`,
          `${SHUTTER_CLICK}:d=${BLACKOUT_HOLD_SECONDS},highpass=f=1500,${audioFormat}[sil]`,
          `[0:a:0]asetpts=PTS-STARTPTS,${audioFormat},afade=t=in:d=0.15[am]`,
          "[hv][ha][blk][sil][vm][am]concat=n=3:v=1:a=1[vo][ao]",
        ]
      : [
          layoutGraph(cropMode, 1, hookTail, "hv", hook.start),
          `smptehdbars=size=${size}:rate=30:duration=${d},setsar=1[bars]`,
          layoutGraph(cropMode, 0, clipTail, "vm"),
          `[1:a:0]asetpts=PTS-STARTPTS,${audioFormat}[ha]`,
          `sine=frequency=1000:sample_rate=48000:duration=${d},${audioFormat}[beep]`,
          `[0:a:0]asetpts=PTS-STARTPTS,${audioFormat}[am]`,
          "[hv][ha][bars][beep][vm][am]concat=n=3:v=1:a=1[vo][ao]",
        ]
  ).join(";");
  return [
    "-ss", String(hook.start),
    "-t", String(hook.end - hook.start),
    "-i", hook.input,
    "-filter_complex", graph,
    "-map", "[vo]",
    "-map", "[ao]",
  ];
}

/** Color-bars card between the hook and the clip, like a TV channel switch. */
export const HOOK_TRANSITION_SECONDS = 0.5;

/** Blackout (finance/talk/entertainment): hook fades to black, holds, the clip fades in. Adds the hold. */
export const BLACKOUT_OUT_SECONDS = 0.25;
export const BLACKOUT_HOLD_SECONDS = 0.2;
export const BLACKOUT_IN_SECONDS = 0.3;
/**
 * Camera-shutter "click-clack" played during the black hold: two decaying white-noise bursts 60ms apart
 * (generated, no sound file). Commas inside the expression are escaped for the filtergraph parser.
 */
const SHUTTER_CLICK =
  "aevalsrc=exprs='0.8*(2*random(0)-1)*(exp(-t*350)+0.6*exp(-(t-0.06)*450)*gte(t\\,0.06))':s=48000";

const isGraph = (layout: Layout) => layout === "blur_bg" || typeof layout === "object";

/** Single-chain layouts (pad_black, center, original). */
function layoutFilter(cropMode: Exclude<CropMode, "smart" | "blur_bg">): string {
  return cropMode === "pad_black"
    ? // 9:16 mobile canvas: full uncropped video centered with black bars
      "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black"
    : cropMode === "center"
      ? // 9:16 center crop (zooms and crops sides)
        "crop=ih*(9/16):ih:(iw-ow)/2:0,scale=1080:1920:flags=lanczos"
      : // "original": keep source aspect ratio, only force even dimensions for H.264
        "scale=trunc(iw/2)*2:trunc(ih/2)*2";
}

/**
 * Layout graph from input `i`'s video to `[out]`, with `tail` (captions, timestamps) appended.
 * `t0`: clip time of the input's first frame (the hook input starts at the hook), for smart timelines.
 */
function layoutGraph(cropMode: Layout, i: number, tail: string, out: string, t0 = 0): string {
  if (!isGraph(cropMode)) return `[${i}:v]${layoutFilter(cropMode as Exclude<CropMode, "smart" | "blur_bg">)}${tail}[${out}]`;
  const n = i === 0 ? "" : i; // the no-hook graph keeps its original [bg]/[fg] labels
  if (typeof cropMode === "object") return smartGraph(cropMode, `[${i}:v]`, n, tail, `[${out}]`, t0);
  // 9:16 mobile canvas: full uncropped video centered with blurred background.
  // Blur at quarter size then upscale: looks the same, ~4x faster than blurring 1080x1920.
  return (
    `[${i}:v]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[bg${n}];` +
    `[${i}:v]scale=1080:1920:force_original_aspect_ratio=decrease[fg${n}];` +
    `[bg${n}][fg${n}]overlay=(W-w)/2:(H-h)/2${tail}[${out}]`
  );
}

/**
 * Smart 9:16 timeline: `follow` = 4:5 crop whose x jumps per segment (crop's x is evaluated per frame), as a
 * 1080x1350 band over a blurred fill of itself,
 * `stack` = top/bottom 9:8 crops in a vstack. With both, the stack is overlaid only during its segments.
 * Expression commas are escaped (`\,`) so the filtergraph parser does not split filters there.
 */
function smartGraph(layout: SmartLayout, input: string, n: string | number, tail: string, out: string, t0: number): string {
  const t = (start: number) => +(start - t0).toFixed(2);
  const segs = layout.segments;
  const follows = segs.filter((s) => s.kind === "follow");
  const stackGraph = (from: string, to: string) =>
    `${from}split=2[st${n}][sb${n}];` +
    `[st${n}]${cropTo(layout.stack!.top)},scale=1080:960:flags=lanczos,setsar=1[top${n}];` +
    `[sb${n}]${cropTo(layout.stack!.bottom)},scale=1080:960:flags=lanczos,setsar=1[bot${n}];` +
    `[top${n}][bot${n}]vstack${to}`;
  if (follows.length === 0) return stackGraph(input, `${tail}${out}`);

  // x per segment (a stack segment keeps the previous follow x), as nested if(lt(t,start),prev,...).
  let x = follows[0].x;
  const xs = segs.map((s) => ({ start: t(s.start), x: (x = s.kind === "follow" ? s.x : x) }));
  let xExpr = String(xs[xs.length - 1].x);
  for (let k = xs.length - 1; k > 0; k--) {
    if (xs[k].x !== xs[k - 1].x) xExpr = `if(lt(t\\,${xs[k].start})\\,${xs[k - 1].x}\\,${xExpr})`;
  }
  // The 4:5 crop as a 1080x1350 band centered over a blurred, zoomed fill of itself.
  const followGraph = (from: string, to: string) =>
    `${from}crop=${layout.cropW}:${layout.height}:${xExpr}:0,split=2[fa${n}][fb${n}];` +
    `[fa${n}]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[fbg${n}];` +
    `[fb${n}]scale=1080:1350:flags=lanczos[ffg${n}];` +
    `[fbg${n}][ffg${n}]overlay=0:285,setsar=1${to}`;
  if (follows.length === segs.length) return followGraph(input, `${tail}${out}`);

  const enable = segs
    .map((s, k) => (s.kind !== "stack" ? "" : k + 1 < segs.length ? `between(t\\,${t(s.start)}\\,${t(segs[k + 1].start)})` : `gte(t\\,${t(s.start)})`))
    .filter(Boolean)
    .join("+");
  return (
    `${input}split=2[sf${n}][ss${n}];` +
    followGraph(`[sf${n}]`, `[fo${n}]`) +
    ";" +
    stackGraph(`[ss${n}]`, `[so${n}]`) +
    `;[fo${n}][so${n}]overlay=0:0:enable=${enable}${tail}${out}`
  );
}

const cropTo = (r: { x: number; y: number; w: number; h: number }) => `crop=${r.w}:${r.h}:${r.x}:${r.y}`;

/**
 * Turns a raw execFile failure (whose message embeds the full command line and stderr dump)
 * into one short line for the UI. The full error still goes to the server log.
 */
export function toFriendlyError(step: "Download" | "Encoding", err: any): Error {
  console.error(`[render] ${step} failed:`, err?.message ?? err);
  const stderr = String(err?.stderr ?? err?.message ?? "");
  if (/Sign in to confirm|not a bot/i.test(stderr)) {
    return new Error("YouTube asked for a bot check. Add data/cookies.txt or try again later.");
  }
  if (/HTTP Error 429/i.test(stderr)) return new Error("YouTube is rate-limiting this IP. Try again in a few minutes.");
  if (/HTTP Error 403/i.test(stderr)) return new Error("YouTube refused the download (403). Update yt-dlp and try again.");
  if (/Private video|Video unavailable|members-only/i.test(stderr)) return new Error("This video is private or unavailable.");
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  const detail = (lines.findLast((l) => l.startsWith("ERROR:")) ?? lines.at(-1) ?? "")
    .replace(/^ERROR:\s*(\[[^\]]+\]\s*)?([\w-]{11}:\s*)?/, "")
    .slice(0, 140);
  return new Error(`${step} failed${detail ? `: ${detail}` : ""}`);
}

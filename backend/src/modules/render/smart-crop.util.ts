/**
 * Smart 9:16 (pure part): decodes YuNet face detections on frames sampled through the clip and turns
 * them into a timeline of layouts. The ONNX run lives in FaceDetectorService, the ffmpeg graph in
 * video-processor.util.ts.
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
}

/** Crop rect in source pixels (even ints, inside the frame). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A timeline for one clip. `follow` segments: a full-height 9:16 crop (`cropW` wide) at `x`, so the crop
 * jumps with camera cuts. `stack` segments: `stack.top` (facecam or left speaker) over `stack.bottom`
 * (gameplay or right speaker), each 9:8 scaled to 1080x960. Segment `start`s are seconds from the clip start.
 */
export interface SmartLayout {
  cropW: number;
  height: number;
  segments: Array<{ start: number } & ({ kind: "follow"; x: number } | { kind: "stack" })>;
  stack?: { top: Rect; bottom: Rect };
  reason: string;
}

/** YuNet 2023mar has a fixed 640x640 input; frames are scaled to fit and padded right/bottom. */
export const YUNET_SIZE = 640;
/** Real faces (even a 50px facecam) scored >= 0.84 on test footage; textured backgrounds ~0.75. */
const SCORE_THRESHOLD = 0.8;
const NMS_IOU = 0.3;

/**
 * Turns YuNet's per-stride outputs (`cls_8`, `obj_8`, `bbox_8`, ...) into boxes in model pixels.
 * score = sqrt(cls * obj); box center = (cell + offset) * stride, size = exp(d) * stride.
 */
export function decodeYunet(outputs: Record<string, Float32Array>): Box[] {
  const boxes: Box[] = [];
  for (const stride of [8, 16, 32]) {
    const cols = YUNET_SIZE / stride;
    const cls = outputs[`cls_${stride}`];
    const obj = outputs[`obj_${stride}`];
    const bbox = outputs[`bbox_${stride}`];
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(clamp(cls[i], 0, 1) * clamp(obj[i], 0, 1));
      if (score < SCORE_THRESHOLD) continue;
      const cx = ((i % cols) + bbox[i * 4]) * stride;
      const cy = (Math.floor(i / cols) + bbox[i * 4 + 1]) * stride;
      const w = Math.exp(bbox[i * 4 + 2]) * stride;
      const h = Math.exp(bbox[i * 4 + 3]) * stride;
      boxes.push({ x: cx - w / 2, y: cy - h / 2, w, h, score });
    }
  }
  const kept: Box[] = [];
  for (const b of boxes.sort((a, b) => b.score - a.score)) {
    if (kept.every((k) => iou(k, b) < NMS_IOU)) kept.push(b);
  }
  return kept;
}

type Shot =
  | { kind: "cam"; face: Box } // small face near a side: facecam over gameplay
  | { kind: "duo"; a: Box; b: Box } // two similar faces too far apart for one crop (a = left)
  | { kind: "follow"; cx: number }; // crop centered on this x

/** What one sampled frame shows; null = no usable face. */
export function classifyFrame(faces: Box[], width: number, height: number): Shot | null {
  const cropW = (height * 9) / 16;
  const [main, second] = faces.filter((f) => f.h >= height * 0.03).sort((a, b) => b.w * b.h - a.w * a.h);
  if (!main) return null;
  const cx = (b: Box) => b.x + b.w / 2;
  if (second && second.w * second.h >= 0.4 * main.w * main.h) {
    const left = Math.min(main.x, second.x);
    const right = Math.max(main.x + main.w, second.x + second.w);
    if (right - left < cropW * 0.8) return { kind: "follow", cx: (left + right) / 2 };
    const [a, b] = main.x < second.x ? [main, second] : [second, main];
    return { kind: "duo", a, b };
  }
  if (main.h < height * 0.14 && (cx(main) < width * 0.3 || cx(main) > width * 0.7)) return { kind: "cam", face: main };
  return { kind: "follow", cx: cx(main) };
}

/**
 * Layout timeline from the faces of frames sampled every 1/`fps` seconds; null = no face anywhere
 * (or a source that is already portrait), so the caller falls back to blur_bg.
 */
export function chooseSmartLayout(frames: Box[][], fps: number, width: number, height: number): SmartLayout | null {
  const cropW = even((height * 9) / 16);
  if (cropW >= width) return null;
  const shots = frames.map((faces) => classifyFrame(faces, width, height));
  const first = shots.find((s) => s !== null);
  if (!first) return null;

  // One stack layout per clip (one ffmpeg chain): the more common of facecam / duo. Shots of the other
  // kind follow their biggest face instead.
  const cams = shots.filter((s) => s?.kind === "cam") as Extract<Shot, { kind: "cam" }>[];
  const duos = shots.filter((s) => s?.kind === "duo") as Extract<Shot, { kind: "duo" }>[];
  const stackKind = cams.length + duos.length === 0 ? null : cams.length >= duos.length ? "cam" : "duo";
  const stack =
    stackKind === "cam"
      ? { top: faceCrop(medianBox(cams.map((s) => s.face)), width, height, 0.2), bottom: region(width / 2, height / 2, height, width, height) }
      : stackKind === "duo"
        ? { top: faceCrop(medianBox(duos.map((s) => s.a)), width, height, 0.4), bottom: faceCrop(medianBox(duos.map((s) => s.b)), width, height, 0.4) }
        : undefined;
  const big = (s: Exclude<Shot, { kind: "follow" }>): Box => (s.kind === "cam" ? s.face : s.a.w * s.a.h >= s.b.w * s.b.h ? s.a : s.b);
  const toKey = (s: Shot) =>
    s.kind === stackKind ? { kind: "stack" as const } : { kind: "follow" as const, cx: s.kind === "follow" ? s.cx : big(s).x + big(s).w / 2 };

  // Frames without a face keep the previous layout (the first ones take the first face's).
  let last = toKey(first);
  const keys = shots.map((s) => (last = s ? toKey(s) : last));
  const same = (a: ReturnType<typeof toKey>, b: ReturnType<typeof toKey>) =>
    a.kind === b.kind && (a.kind === "stack" || Math.abs(a.cx - (b as { cx: number }).cx) < width * 0.1);

  // Segments: switch only when the change holds for 2 samples (one odd frame is a false detection or a
  // flash cut); the switch lands halfway between the samples, closest to where the camera cut was.
  const segs: Array<{ start: number; keys: ReturnType<typeof toKey>[] }> = [{ start: 0, keys: [keys[0]] }];
  for (let i = 1; i < keys.length; i++) {
    const cur = segs[segs.length - 1];
    if (same(cur.keys[0], keys[i]) || !(keys[i + 1] && same(keys[i], keys[i + 1]))) cur.keys.push(keys[i]);
    else segs.push({ start: round2((i - 0.5) / fps), keys: [keys[i]] });
  }
  const segments = segs.map((s) =>
    s.keys[0].kind === "stack"
      ? { start: s.start, kind: "stack" as const }
      : { start: s.start, kind: "follow" as const, x: evenPos(clamp(median(s.keys.map((k) => (k as { cx: number }).cx)) - cropW / 2, 0, width - cropW)) }
  );
  const kinds = new Set(segments.map((s) => s.kind));
  const reason =
    kinds.has("stack") && stackKind === "cam"
      ? "facecam over gameplay"
      : kinds.has("stack")
        ? "two speakers, stacked"
        : "crop follows the face";
  return {
    cropW,
    height: even(height),
    segments,
    ...(kinds.has("stack") && { stack }),
    reason: `${reason}${segments.length > 1 ? ` (${segments.length} shots)` : ""}`,
  };
}

/** 9:8 crop around a face (head and shoulders: 3x the face height, at least `minShare` of the frame). */
function faceCrop(face: Box, width: number, height: number, minShare: number): Rect {
  const h = clamp(face.h * 3, height * minShare, height);
  // Face a little above the middle, like a framed shot.
  return region(face.x + face.w / 2, face.y + face.h / 2 + h * 0.1, h, width, height);
}

/** 9:8 rect of height `h` centered on (cx, cy), shrunk to fit and moved inside the frame. */
function region(cx: number, cy: number, h: number, width: number, height: number): Rect {
  let w = (h * 9) / 8;
  if (w > width) [w, h] = [width, (width * 8) / 9];
  w = even(w);
  h = even(Math.min(h, height));
  return { x: evenPos(clamp(cx - w / 2, 0, width - w)), y: evenPos(clamp(cy - h / 2, 0, height - h)), w, h };
}

function iou(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const inter = ix * iy;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

const medianBox = (boxes: Box[]): Box => ({
  x: median(boxes.map((b) => b.x)),
  y: median(boxes.map((b) => b.y)),
  w: median(boxes.map((b) => b.w)),
  h: median(boxes.map((b) => b.h)),
  score: median(boxes.map((b) => b.score)),
});
const evenPos = (n: number) => Math.floor(n / 2) * 2;
const even = (n: number) => Math.max(2, evenPos(n)); // sizes: never 0
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const round2 = (n: number) => Math.round(n * 100) / 100;

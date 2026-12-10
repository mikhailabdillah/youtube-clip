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
  sharpness?: number; // Laplacian variance inside the box: in-focus faces ~300-550, blurred audience ~10
}

/** Share of flat 8x8 blocks (luma stddev < 6) in the frame's left/middle/right thirds. Camera shots ~0.55. */
export interface FrameFlatness {
  left: number;
  mid: number;
  right: number;
  columns?: number[]; // Flat share per 8px column band, left to right (finds a panel's edge)
  bandPx?: number; // Source pixels per column band
}

/** A face below this share of the frame's sharpest face is out of focus (background, audience): ignored. */
const MIN_SHARPNESS_SHARE = 0.25;
/** The side away from a face counts as a screen/whiteboard panel at this flatness (camera shots ~0.55). */
const PANEL_FLATNESS = 0.8;

/** Crop rect in source pixels (even ints, inside the frame). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A timeline for one clip. `follow` segments: a full-height 4:5 crop (`cropW` wide) at `x`, shown as a
 * 1080x1350 band over a blurred fill of itself (FOLLOW_ASPECT), so the crop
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

/**
 * Width/height of the `follow` crop. 4:5 (not a full-height 9:16) keeps more of the shot: it is shown as a
 * 1080x1350 band in the middle of the 9:16 frame over a blurred, zoomed copy of itself (like the reference).
 */
export const FOLLOW_ASPECT = 4 / 5;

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
  | { kind: "cam"; face: Box; panel?: boolean } // face near a side over gameplay, or beside a flat screen/whiteboard
  | { kind: "duo"; a: Box; b: Box } // two similar faces too far apart for one crop (a = left)
  | { kind: "follow"; cx: number }; // crop centered on this x

/** What one sampled frame shows; null = no usable face. */
export function classifyFrame(faces: Box[], width: number, height: number, flat?: FrameFlatness): Shot | null {
  const cropW = height * FOLLOW_ASPECT;
  const [main, second] = people(faces, height);
  if (!main) return null;
  const cx = (b: Box) => b.x + b.w / 2;
  if (second && second.w * second.h >= 0.4 * main.w * main.h) {
    const left = Math.min(main.x, second.x);
    const right = Math.max(main.x + main.w, second.x + second.w);
    if (right - left < cropW * 0.8) return { kind: "follow", cx: (left + right) / 2 };
    const [a, b] = main.x < second.x ? [main, second] : [second, main];
    return { kind: "duo", a, b };
  }
  const left = cx(main) < width * 0.3;
  const right = cx(main) > width * 0.7;
  if (main.h < height * 0.14 && (left || right)) return { kind: "cam", face: main };
  // A speaker at the edge beside a flat panel (whiteboard, slides, screen share): a 9:16 crop on the face
  // would cut the panel in half, so stack the speaker over the panel instead.
  const away = flat && (left ? (flat.mid + flat.right) / 2 : right ? (flat.left + flat.mid) / 2 : 0);
  if (away && away >= PANEL_FLATNESS) return { kind: "cam", face: main, panel: true };
  return { kind: "follow", cx: cx(main) };
}

/**
 * Layout timeline from the faces of frames sampled every 1/`fps` seconds; null = no face anywhere
 * (or a source that is already portrait), so the caller falls back to blur_bg.
 * `splitIntroSeconds` > 0: the clip opens with a split screen for that long, whoever talks; faces in
 * those frames are ignored. The split is the clip's detected stack, else the left half over the right half.
 */
/** Faces that count as people, biggest first: not tiny, not out of focus (background, audience). */
function people(faces: Box[], height: number): Box[] {
  const sharpest = Math.max(0, ...faces.map((f) => f.sharpness ?? 0));
  return faces
    .filter((f) => f.h >= height * 0.03 && (f.sharpness === undefined || f.sharpness >= sharpest * MIN_SHARPNESS_SHARE))
    .sort((a, b) => b.w * b.h - a.w * a.h);
}

export function chooseSmartLayout(
  frames: Box[][],
  fps: number,
  width: number,
  height: number,
  flatness: FrameFlatness[] = [],
  splitIntroSeconds = 0,
  cuts: number[] = []
): SmartLayout | null {
  const cropW = even(height * FOLLOW_ASPECT);
  if (cropW >= width) return null;
  const shots = frames.map((faces, i) => classifyFrame(faces, width, height, flatness[i]));
  const first = shots.find((s) => s !== null);
  if (!first) return null;

  // One stack layout per clip (one ffmpeg chain): the more common of facecam / duo. Shots of the other
  // kind follow their biggest face instead.
  const cams = shots.filter((s) => s?.kind === "cam") as Extract<Shot, { kind: "cam" }>[];
  const duos = shots.filter((s) => s?.kind === "duo") as Extract<Shot, { kind: "duo" }>[];
  const stackKind = cams.length + duos.length === 0 ? null : cams.length >= duos.length ? "cam" : "duo";
  // Speaker beside a panel: the speaker on top (kept on their side of the panel edge), the panel below.
  const camFace = cams.length ? medianBox(cams.map((s) => s.face)) : undefined;
  const panelSide = cams.filter((s) => s.panel).length * 2 > cams.length;
  const edges = shots.flatMap((s, i) => (s?.kind === "cam" && s.panel ? [panelEdge(s.face, flatness[i], width)] : []));
  const edge = median(edges.filter((e): e is number => e !== undefined));
  const stack =
    stackKind === "cam"
      ? panelSide && edge !== undefined
        ? panelStack(camFace!, edge, width, height)
        : { top: faceCrop(camFace!, width, height, 0.2), bottom: region(width / 2, height / 2, height, width, height) }
      : stackKind === "duo"
        ? { top: faceCrop(medianBox(duos.map((s) => s.a)), width, height, 0.4), bottom: faceCrop(medianBox(duos.map((s) => s.b)), width, height, 0.4) }
        : undefined;
  const big = (s: Exclude<Shot, { kind: "follow" }>): Box => (s.kind === "cam" ? s.face : s.a.w * s.a.h >= s.b.w * s.b.h ? s.a : s.b);
  const toKey = (s: Shot) =>
    s.kind === stackKind ? { kind: "stack" as const } : { kind: "follow" as const, cx: s.kind === "follow" ? s.cx : big(s).x + big(s).w / 2 };

  // Opening split: during the first seconds a frame is split whoever is talking, but only when each half
  // shows a person (the clip's two-speaker stack, else left/right halves). A fixed split over a close-up
  // camera cut would show wall; those frames keep the normal layout. A facecam stack already is a split.
  const intro = stackKind === "cam" ? 0 : Math.ceil(splitIntroSeconds * fps); // frame i is sampled at i / fps
  const split = stack ?? halvesStack(width, height);
  const holds = (r: Rect, f: Box) => f.x + f.w / 2 >= r.x && f.x + f.w / 2 <= r.x + r.w && f.y + f.h / 2 >= r.y && f.y + f.h / 2 <= r.y + r.h;
  const splitFits = (faces: Box[]) => {
    const p = people(faces, height);
    const top = p.find((f) => holds(split.top, f));
    return !!top && p.some((f) => f !== top && holds(split.bottom, f));
  };
  const forced = frames.map((faces, i) => i < intro && splitFits(faces));

  // Frames without a face keep the previous layout (the first ones take the first face's).
  let last = toKey(first);
  const keys = shots.map((s, i) => (last = forced[i] ? { kind: "stack" as const } : s ? toKey(s) : last));
  const same = (a: ReturnType<typeof toKey>, b: ReturnType<typeof toKey>) =>
    a.kind === b.kind && (a.kind === "stack" || Math.abs(a.cx - (b as { cx: number }).cx) < width * 0.1);

  // Segments: switch only when the change holds for 2 samples (one odd frame is a false detection or a
  // flash cut). The switch lands on the camera cut between the two samples (`cuts`, from ffmpeg's scene
  // score); a 2 fps sample can show a frame up to half an interval after its nominal time, hence the window
  // end. No cut there (a pan, a slow change): halfway between the samples.
  const switchAt = (i: number) => {
    const mid = (i - 0.5) / fps;
    const cut = cuts.filter((c) => c >= (i - 1) / fps && c <= (i + 0.5) / fps).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
    return round2(cut ?? mid);
  };
  const segs: Array<{ start: number; keys: ReturnType<typeof toKey>[] }> = [{ start: 0, keys: [keys[0]] }];
  for (let i = 1; i < keys.length; i++) {
    const cur = segs[segs.length - 1];
    if (same(cur.keys[0], keys[i]) || !(keys[i + 1] && same(keys[i], keys[i + 1]))) cur.keys.push(keys[i]);
    else segs.push({ start: switchAt(i), keys: [keys[i]] });
  }
  const segments: SmartLayout["segments"] = segs.map((s) =>
    s.keys[0].kind === "stack"
      ? { start: s.start, kind: "stack" as const }
      : { start: s.start, kind: "follow" as const, x: evenPos(clamp(median(s.keys.map((k) => (k as { cx: number }).cx)) - cropW / 2, 0, width - cropW)) }
  );
  const stacked = segments.some((s) => s.kind === "stack");
  const reason =
    stacked && stackKind === "cam"
      ? panelSide
        ? "speaker over screen panel"
        : "facecam over gameplay"
      : stacked && stackKind === "duo"
        ? "two speakers, stacked"
        : "crop follows the face";
  // Mention the intro only when it split a frame that would not have been anyway.
  const introText = forced.some((f, i) => f && shots[i]?.kind !== stackKind) ? `split screen in the first ${splitIntroSeconds}s, ` : "";
  return {
    cropW,
    height: even(height),
    segments,
    ...(stacked && { stack: split }),
    reason: `${introText}${reason}${segments.length > 1 ? ` (${segments.length} shots)` : ""}`,
  };
}

/** Left half of the frame over the right half, each the largest centered 9:8 rect that fits its half. */
export function halvesStack(width: number, height: number): { top: Rect; bottom: Rect } {
  const w = even(Math.min(width / 2, (height * 9) / 8));
  const h = even(Math.min(height, (w * 8) / 9));
  const y = evenPos((height - h) / 2);
  return {
    top: { x: evenPos((width / 2 - w) / 2), y, w, h },
    bottom: { x: evenPos(width / 2 + (width / 2 - w) / 2), y, w, h },
  };
}

/**
 * Source x where the flat panel begins beside `face`: the first run of 3 column bands (24 model px) that
 * are >= 85% flat, scanning away from the face. Undefined when there is no clear edge.
 */
export function panelEdge(face: Box, flat: FrameFlatness | undefined, width: number): number | undefined {
  const cols = flat?.columns;
  const band = flat?.bandPx;
  if (!cols || !band) return undefined;
  const isFlat = (i: number) => (cols[i] ?? 0) >= 0.85;
  if (face.x + face.w / 2 < width / 2) {
    for (let i = Math.ceil((face.x + face.w) / band); i + 2 < cols.length; i++) {
      if (isFlat(i) && isFlat(i + 1) && isFlat(i + 2)) return i * band;
    }
  } else {
    for (let i = Math.floor(face.x / band) - 1; i - 2 >= 0; i--) {
      if (isFlat(i) && isFlat(i - 1) && isFlat(i - 2)) return (i + 1) * band;
    }
  }
  return undefined;
}

/** Speaker (head and shoulders, inside their side of `edge`) over the panel (as much of it as fits 9:8). */
function panelStack(face: Box, edge: number, width: number, height: number): { top: Rect; bottom: Rect } {
  const faceLeft = face.x + face.w / 2 < width / 2;
  const [lo, hi] = faceLeft ? [0, edge] : [edge, width];
  const [plo, phi] = faceLeft ? [edge, width] : [0, edge];
  const th = even(Math.min(clamp(face.h * 3, height * 0.2, height), ((hi - lo) * 8) / 9));
  const tw = even((th * 9) / 8);
  const top = {
    x: evenPos(clamp(face.x + face.w / 2 - tw / 2, lo, hi - tw)),
    y: evenPos(clamp(face.y + face.h / 2 + th * 0.1 - th / 2, 0, height - th)),
    w: tw,
    h: th,
  };
  const bw = even(Math.min((height * 9) / 8, phi - plo));
  const bh = even(Math.min(height, (bw * 8) / 9));
  return { top, bottom: { x: evenPos(plo + (phi - plo - bw) / 2), y: evenPos((height - bh) / 2), w: bw, h: bh } };
}

/** Luma (mean of B, G, R) of a `size` x `size` BGR frame. */
export function toGray(bgr: Uint8Array, size: number): Float32Array {
  const gray = new Float32Array(size * size);
  for (let i = 0; i < gray.length; i++) gray[i] = (bgr[i * 3] + bgr[i * 3 + 1] + bgr[i * 3 + 2]) / 3;
  return gray;
}

/** Variance of the 4-neighbour Laplacian inside `box` (model pixels): high = in focus. */
export function sharpnessIn(gray: Float32Array, size: number, box: { x: number; y: number; w: number; h: number }): number {
  const x0 = Math.max(1, Math.round(box.x)), x1 = Math.min(size - 1, Math.round(box.x + box.w));
  const y0 = Math.max(1, Math.round(box.y)), y1 = Math.min(size - 1, Math.round(box.y + box.h));
  let n = 0, sum = 0, sq = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * size + x;
      const l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - size] - gray[i + size];
      n++;
      sum += l;
      sq += l * l;
    }
  }
  return n ? sq / n - (sum / n) ** 2 : 0;
}

/** Share of flat 8x8 blocks (luma stddev < 6) per third of the `w` x `h` content area of a padded frame. */
export function flatnessOf(gray: Float32Array, size: number, w: number, h: number): FrameFlatness {
  const third = (from: number, to: number) => {
    let flat = 0, n = 0;
    for (let by = 0; by + 8 <= h; by += 8) {
      for (let bx = from; bx + 8 <= to; bx += 8) {
        let sum = 0, sq = 0;
        for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) {
          const g = gray[y * size + x];
          sum += g;
          sq += g * g;
        }
        n++;
        if (sq / 64 - (sum / 64) ** 2 < 36) flat++;
      }
    }
    return n ? flat / n : 0;
  };
  const a = Math.round(w / 3), b = Math.round((2 * w) / 3);
  const columns = Array.from({ length: Math.floor(w / 8) }, (_, i) => third(i * 8, i * 8 + 8));
  return { left: third(0, a), mid: third(a, b), right: third(b, w), columns };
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
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]; // undefined when empty
const round2 = (n: number) => Math.round(n * 100) / 100;

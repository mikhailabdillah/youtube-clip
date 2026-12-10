import { resolve } from "node:path";
import type { InferenceSession } from "onnxruntime-node";
import { ROOT_DIR } from "../../common/config/config.js";
import { execFileAsync, streamRecords } from "../../common/utils/exec.util.js";
import {
  chooseSmartLayout,
  decodeYunet,
  flatnessOf,
  sharpnessIn,
  toGray,
  YUNET_SIZE,
  type Box,
  type FrameFlatness,
  type SmartLayout,
} from "./smart-crop.util.js";

/** OpenCV Zoo's YuNet face detector (Apache-2.0), committed next to the backend. */
const MODEL_PATH = resolve(ROOT_DIR, "backend/models/face_detection_yunet_2023mar.onnx");
/** 2 samples/s: a camera cut is followed within ~0.25s. ~10ms per frame on CPU. */
const SAMPLE_FPS = 2;

/** Finds the people in a downloaded slice for the `smart` crop mode. One instance per process (one ONNX session). */
export class FaceDetectorService {
  private session?: Promise<InferenceSession>;

  /** Layout timeline for the slice, or null (no face, portrait source, or detection failed): use blur_bg. Never throws. */
  async smartLayout(
    videoPath: string,
    frame: { width: number; height: number },
    splitIntroSeconds = 0
  ): Promise<SmartLayout | null> {
    try {
      const ort = await import("onnxruntime-node");
      const session = await (this.session ??= ort.InferenceSession.create(MODEL_PATH));
      const k = Math.min(YUNET_SIZE / frame.width, YUNET_SIZE / frame.height);
      const scale = `scale=${Math.round(frame.width * k)}:${Math.round(frame.height * k)}`;
      const args = [
        "-hide_banner", "-loglevel", "error",
        "-i", videoPath,
        "-vf", `fps=${SAMPLE_FPS},${scale},pad=${YUNET_SIZE}:${YUNET_SIZE}:0:0:black`,
        "-f", "rawvideo", "-pix_fmt", "bgr24", "pipe:1",
      ];
      const cuts = sceneCuts(videoPath);
      const frames: Box[][] = [];
      const flatness: FrameFlatness[] = [];
      const [contentW, contentH] = [Math.round(frame.width * k), Math.round(frame.height * k)];
      for await (const bgr of streamRecords("ffmpeg", args, YUNET_SIZE * YUNET_SIZE * 3)) {
        const out = await session.run({ input: new ort.Tensor("float32", toChw(bgr), [1, 3, YUNET_SIZE, YUNET_SIZE]) });
        const data = Object.fromEntries(Object.entries(out).map(([name, t]) => [name, t.data as Float32Array]));
        // Sharpness (drops blurred background faces) and flatness (finds whiteboard/screen panels) on the model frame.
        const gray = toGray(bgr, YUNET_SIZE);
        flatness.push({ ...flatnessOf(gray, YUNET_SIZE, contentW, contentH), bandPx: 8 / k });
        // Back to source pixels (the frame was scaled by k and padded right/bottom).
        frames.push(
          decodeYunet(data).map((b) => ({
            x: b.x / k,
            y: b.y / k,
            w: b.w / k,
            h: b.h / k,
            score: b.score,
            sharpness: sharpnessIn(gray, YUNET_SIZE, b),
          }))
        );
      }
      return chooseSmartLayout(frames, SAMPLE_FPS, frame.width, frame.height, flatness, splitIntroSeconds, await cuts);
    } catch (err) {
      this.session = undefined; // retry the model load next time (e.g. a transient read error)
      console.warn("[smart-crop] Face detection failed, using blur_bg:", (err as Error).message);
      return null;
    }
  }
}

/** Camera cut times (s) in the slice, from ffmpeg's scene score on a small copy; [] if that fails (the layout then switches between samples). */
async function sceneCuts(videoPath: string): Promise<number[]> {
  const args = ["-hide_banner", "-nostats", "-i", videoPath, "-an", "-vf", "scale=320:-2,select='gt(scene,0.3)',showinfo", "-f", "null", "-"];
  try {
    const { stderr } = await execFileAsync("ffmpeg", args, { maxBuffer: 1024 * 1024 * 20 });
    return [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]));
  } catch {
    return [];
  }
}

/** Interleaved BGR bytes -> planar float CHW (YuNet takes raw 0-255 BGR, no normalization). */
function toChw(bgr: Buffer): Float32Array {
  const n = YUNET_SIZE * YUNET_SIZE;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    out[i] = bgr[i * 3];
    out[n + i] = bgr[i * 3 + 1];
    out[2 * n + i] = bgr[i * 3 + 2];
  }
  return out;
}

import assert from "node:assert";
import test from "node:test";
import { chooseSmartLayout, classifyFrame, decodeYunet, type Box, type SmartLayout } from "../src/modules/render/smart-crop.util.js";
import { buildVideoFilterArgs } from "../src/modules/render/video-processor.util.js";

const face = (x: number, y: number, w: number, h: number): Box => ({ x, y, w, h, score: 0.9 });
const W = 1920;
const H = 1080;
const host = face(1300, 300, 250, 300);
const facecam = face(1650, 780, 90, 110);

test("smart crop: no face anywhere or a portrait source falls back (null = blur_bg)", () => {
  assert.strictEqual(chooseSmartLayout([[], []], 2, W, H), null);
  assert.strictEqual(chooseSmartLayout([[face(400, 600, 200, 250)]], 2, 1080, 1920), null);
});

test("smart crop: one podcast host -> 9:16 crop centered on the face, kept inside the frame", () => {
  const layout = chooseSmartLayout([[host], [host], []], 2, W, H);
  assert.deepStrictEqual(layout, { cropW: 606, height: 1080, segments: [{ start: 0, kind: "follow", x: 1122 }], reason: "crop follows the face" });
  const edge = chooseSmartLayout([[face(1800, 300, 110, 300)]], 2, W, H);
  assert.strictEqual(edge?.segments[0].kind === "follow" && edge.segments[0].x, W - 606);
});

test("smart crop: small facecam in a corner -> facecam on top, gameplay below", () => {
  const layout = chooseSmartLayout([[facecam], [facecam], [face(900, 100, 60, 70), facecam]], 2, W, H)!;
  assert.deepStrictEqual(layout.segments, [{ start: 0, kind: "stack" }]);
  assert.strictEqual(layout.reason, "facecam over gameplay");
  const { top, bottom } = layout.stack!;
  assert.ok(top.x <= 1650 && top.x + top.w >= 1740 && top.y + top.h <= H && top.x + top.w <= W);
  assert.strictEqual(Math.round((top.w / top.h) * 8), 9);
  assert.deepStrictEqual(bottom, { x: 352, y: 0, w: 1214, h: 1080 });
});

test("classifyFrame: two speakers far apart are a duo (left first); close together share one crop", () => {
  const apart = classifyFrame([face(1400, 300, 200, 240), face(300, 320, 180, 220)], W, H);
  assert.ok(apart?.kind === "duo" && apart.a.x === 300);
  assert.deepStrictEqual(classifyFrame([face(800, 300, 150, 180), face(1000, 320, 140, 170)], W, H), { kind: "follow", cx: 970 });
  assert.strictEqual(classifyFrame([face(10, 10, 20, 20)], W, H), null, "tiny background faces are ignored");
});

test("smart crop timeline: the crop follows camera cuts, ignores one odd frame, holds through faceless frames", () => {
  const left = face(300, 300, 250, 300);
  // 2 fps: host right for 2s, one false detection, a faceless frame, then a cut to a guest on the left.
  const frames = [[host], [host], [left], [host], [], [left], [left], [left]];
  const layout = chooseSmartLayout(frames, 2, W, H)!;
  assert.deepStrictEqual(layout.segments, [
    { start: 0, kind: "follow", x: 1122 },
    { start: 2.25, kind: "follow", x: 122 },
  ]);
  assert.strictEqual(layout.reason, "crop follows the face (2 shots)");
});

test("decodeYunet: score = sqrt(cls*obj), boxes from cell offsets, duplicates merged", () => {
  const outputs: Record<string, Float32Array> = {};
  for (const s of [8, 16, 32]) {
    const n = (640 / s) ** 2;
    outputs[`cls_${s}`] = new Float32Array(n);
    outputs[`obj_${s}`] = new Float32Array(n);
    outputs[`bbox_${s}`] = new Float32Array(n * 4);
  }
  // Cell (row 2, col 3) at stride 32, plus a near-duplicate at stride 16, plus one below the threshold.
  const i32 = 2 * 20 + 3;
  outputs.cls_32[i32] = 0.9;
  outputs.obj_32[i32] = 1;
  outputs.bbox_32.set([0.5, 0.5, Math.log(2), Math.log(2)], i32 * 4);
  const i16 = 5 * 40 + 7;
  outputs.cls_16[i16] = 0.85;
  outputs.obj_16[i16] = 0.85;
  outputs.bbox_16.set([0, 0, Math.log(4), Math.log(4)], i16 * 4);
  outputs.cls_8[0] = 0.75; // textured background: ~0.75, below the 0.8 threshold
  outputs.obj_8[0] = 0.75;
  const boxes = decodeYunet(outputs);
  assert.strictEqual(boxes.length, 1);
  const b = boxes[0];
  assert.ok(Math.abs(b.score - Math.sqrt(0.9)) < 1e-6);
  assert.deepStrictEqual([b.x, b.y, b.w, b.h].map((v) => Math.round(v)), [80, 48, 64, 64]);
});

test("smart layouts in the ffmpeg args", () => {
  const follow: SmartLayout = { cropW: 606, height: 1080, segments: [{ start: 0, kind: "follow", x: 1122 }, { start: 2.25, kind: "follow", x: 122 }], reason: "" };
  // Crop x is a per-frame expression; commas escaped for the filtergraph parser.
  assert.deepStrictEqual(buildVideoFilterArgs(follow, "c.ass").slice(0, 4), [
    "-filter_complex",
    "[0:v]crop=606:1080:if(lt(t\\,2.25)\\,1122\\,122):0,scale=1080:1920:flags=lanczos,setsar=1,ass=c.ass[v]",
    "-map",
    "[v]",
  ]);

  const stack = { top: { x: 1600, y: 700, w: 320, h: 284 }, bottom: { x: 352, y: 0, w: 1214, h: 1080 } };
  const camOnly = buildVideoFilterArgs({ cropW: 606, height: 1080, segments: [{ start: 0, kind: "stack" }], stack, reason: "" }, "c.ass")[1];
  assert.ok(camOnly.startsWith("[0:v]split=2[st][sb];[st]crop=320:284:1600:700,scale=1080:960"));
  assert.ok(camOnly.endsWith("[top][bot]vstack,ass=c.ass[v]"));

  // Mixed: the stack is overlaid on the follow crop only during its segments. The hook input starts at
  // clip second 2, so its times shift by -2.
  const mixed: SmartLayout = {
    cropW: 606,
    height: 1080,
    segments: [{ start: 0, kind: "follow", x: 100 }, { start: 4, kind: "stack" }, { start: 9, kind: "follow", x: 500 }],
    stack,
    reason: "",
  };
  const main = buildVideoFilterArgs(mixed)[1];
  assert.ok(main.includes("crop=606:1080:if(lt(t\\,9)\\,100\\,500):0"));
  assert.ok(main.endsWith("[fo][so]overlay=0:0:enable=between(t\\,4\\,9)[v]"));
  const hook = buildVideoFilterArgs(mixed, undefined, { start: 2, end: 6, input: "raw.mp4", frame: { width: W, height: H } })[7];
  assert.ok(hook.includes("[1:v]split=2[sf1][ss1]") && hook.includes("if(lt(t\\,7)\\,100\\,500)"));
  assert.ok(hook.includes("[fo1][so1]overlay=0:0:enable=between(t\\,2\\,7),setpts=PTS+2/TB"));
});

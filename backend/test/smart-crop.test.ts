import assert from "node:assert";
import test from "node:test";
import { parseRenderDto } from "../src/modules/render/dto/render.dto.js";
import { chooseSmartLayout, classifyFrame, decodeYunet, flatnessOf, halvesStack, panelEdge, sharpnessIn, type Box, type SmartLayout } from "../src/modules/render/smart-crop.util.js";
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

test("smart crop: one podcast host -> 4:5 crop centered on the face, kept inside the frame", () => {
  const layout = chooseSmartLayout([[host], [host], []], 2, W, H);
  assert.deepStrictEqual(layout, { cropW: 864, height: 1080, segments: [{ start: 0, kind: "follow", x: 992 }], reason: "crop follows the face" });
  const edge = chooseSmartLayout([[face(1800, 300, 110, 300)]], 2, W, H);
  assert.strictEqual(edge?.segments[0].kind === "follow" && edge.segments[0].x, W - 864);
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
    { start: 0, kind: "follow", x: 992 },
    { start: 2.25, kind: "follow", x: 0 },
  ]);
  assert.strictEqual(layout.reason, "crop follows the face (2 shots)");
});

test("smart crop timeline: a switch lands on the detected camera cut, else halfway between samples", () => {
  const frames = [...Array.from({ length: 6 }, () => [host]), ...Array.from({ length: 6 }, () => [face(200, 300, 250, 300)])];
  // Samples 5 (2.5s) and 6 (3.0s) differ: halfway is 2.75s; a cut at 3.125s (real numbers from r3r5n8yzIB4:
  // the 2 fps sample can show a frame up to 0.25s later) wins; a cut outside the window is ignored.
  assert.strictEqual(chooseSmartLayout(frames, 2, W, H)!.segments[1].start, 2.75);
  assert.strictEqual(chooseSmartLayout(frames, 2, W, H, [], 0, [1.2, 3.125, 8])!.segments[1].start, 3.13);
  assert.strictEqual(chooseSmartLayout(frames, 2, W, H, [], 0, [1.2, 3.4])!.segments[1].start, 2.75);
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
    // 4:5 crop shown as a 1080x1350 band over a blurred fill of itself; captions on top of both.
    "[0:v]crop=606:1080:if(lt(t\\,2.25)\\,1122\\,122):0,split=2[fa][fb];[fa]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:2,scale=1080:1920[fbg];[fb]scale=1080:1350:flags=lanczos[ffg];[fbg][ffg]overlay=0:285,setsar=1,ass=c.ass[v]",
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

test("smart crop: out-of-focus background faces are not a second speaker (real numbers from 7tsAnroKzrM)", () => {
  // Speaker sharpness ~400, blurred audience ~8: before, a blurred audience face became the bottom of a stack.
  const speaker = { ...face(800, 250, 170, 280), sharpness: 409 };
  const audience = { ...face(1500, 400, 120, 195), sharpness: 10 };
  assert.deepStrictEqual(classifyFrame([speaker, audience], W, H), { kind: "follow", cx: 885 });
  // Two sharp speakers far apart are still a duo.
  assert.strictEqual(classifyFrame([speaker, { ...audience, sharpness: 300 }], W, H)?.kind, "duo");
});

test("smart crop: a speaker beside a whiteboard/screen panel -> speaker on top, panel below, split at the panel edge", () => {
  // Speaker at the left edge (cx ~0.13, h ~0.23), the rest a flat whiteboard (92-95% flat blocks).
  const speaker = { ...face(180, 300, 150, 250), sharpness: 300 };
  const columns = Array.from({ length: 80 }, (_, i) => (i < 20 ? 0.4 : 0.95)); // 24 source px per band: edge at 480
  const flat = { left: 0.55, mid: 0.92, right: 0.95, columns, bandPx: 24 };
  assert.deepStrictEqual(classifyFrame([speaker], W, H, flat), { kind: "cam", face: speaker, panel: true });
  assert.strictEqual(classifyFrame([speaker], W, H, { left: 0.55, mid: 0.56, right: 0.56 })?.kind, "follow", "a normal shot is not a panel");
  assert.strictEqual(panelEdge(speaker, flat, W), 480);

  const layout = chooseSmartLayout([[speaker], [speaker], [speaker]], 2, W, H, [flat, flat, flat])!;
  assert.match(layout.reason, /speaker over screen panel/);
  const { top, bottom } = layout.stack!;
  assert.ok(top.x >= 0 && top.x + top.w <= 480, "the speaker crop stays left of the panel edge");
  assert.ok(Math.abs(top.w / top.h - 9 / 8) < 0.02);
  assert.ok(bottom.x >= 480 && bottom.x + bottom.w <= W, "the panel crop stays right of it");
});

test("smart crop measurements: Laplacian sharpness and flat-block share", () => {
  const size = 64;
  const flatGray = new Float32Array(size * size).fill(200);
  const checker = Float32Array.from({ length: size * size }, (_, i) => ((i % size) + Math.floor(i / size)) % 2 ? 255 : 0);
  const box = { x: 8, y: 8, w: 32, h: 32 };
  assert.strictEqual(sharpnessIn(flatGray, size, box), 0);
  assert.ok(sharpnessIn(checker, size, box) > 1000);
  const f = flatnessOf(flatGray, size, 48, 48);
  assert.deepStrictEqual([f.left, f.mid, f.right, f.columns?.length], [1, 1, 1, 6]);
  assert.strictEqual(flatnessOf(checker, size, 48, 48).mid, 0);
});

test("TC-39: opening split screen only where each half shows a person", () => {
  const halves = halvesStack(W, H);
  assert.deepStrictEqual(halves, { top: { x: 0, y: 114, w: 960, h: 852 }, bottom: { x: 960, y: 114, w: 960, h: 852 } });

  // Two people close enough for one crop: normally followed together; in a 3s intro (frames 0-5 at 2 fps)
  // split into left over right, then the shared crop from the first sample after the intro.
  const pair = [face(700, 300, 200, 250), face(1100, 300, 200, 250)];
  const layout = chooseSmartLayout(Array.from({ length: 10 }, () => pair), 2, W, H, [], 3)!;
  assert.deepStrictEqual(layout.segments, [{ start: 0, kind: "stack" }, { start: 2.75, kind: "follow", x: 568 }]);
  assert.deepStrictEqual(layout.stack, halves);
  assert.strictEqual(layout.reason, "split screen in the first 3s, crop follows the face (2 shots)");
  assert.deepStrictEqual(chooseSmartLayout(Array.from({ length: 10 }, () => pair), 2, W, H)?.segments, [{ start: 0, kind: "follow", x: 568 }]);

  // Multi-camera podcast (r3r5n8yzIB4): close-ups of one person, a wide shot with both later. The split
  // rects come from the wide shot, so on the close-ups they would show wall: those frames are not split.
  const left = face(250, 280, 200, 260);
  const right = face(1250, 280, 200, 260);
  const multicam = [...Array.from({ length: 8 }, () => [host]), ...Array.from({ length: 6 }, () => [left, right]), ...Array.from({ length: 6 }, () => [host])];
  assert.deepStrictEqual(chooseSmartLayout(multicam, 2, W, H, [], 10), chooseSmartLayout(multicam, 2, W, H));
  // The wide shot inside the intro is split (it already is without the option).
  assert.strictEqual(chooseSmartLayout(multicam, 2, W, H, [], 10)!.segments.find((s) => s.start === 3.75)?.kind, "stack");

  // A facecam clip keeps its own stack; no face anywhere is still blur_bg.
  assert.deepStrictEqual(chooseSmartLayout(Array.from({ length: 10 }, () => [facecam]), 2, W, H, [], 3)?.segments, [{ start: 0, kind: "stack" }]);
  assert.strictEqual(chooseSmartLayout(Array.from({ length: 30 }, () => []), 2, W, H, [], 10), null);
});

test("TC-39: render request clamps the split seconds and skips it for Games and Music", () => {
  const body = (extra: object) => ({ videoId: "abcdefghijk", clips: [{ clipStart: 0, clipEnd: 30 }], ...extra });
  assert.strictEqual(parseRenderDto(body({})).splitIntroSeconds, 0);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: 10, domain: "podcast_talk" })).splitIntroSeconds, 10);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: 999 })).splitIntroSeconds, 60);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: "x" })).splitIntroSeconds, 0);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: -5 })).splitIntroSeconds, 0);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: 10, domain: "games" })).splitIntroSeconds, 0);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: 10, domain: "music" })).splitIntroSeconds, 0);
  assert.strictEqual(parseRenderDto(body({ splitIntroSeconds: 10, domain: "../x" })).splitIntroSeconds, 10);
});

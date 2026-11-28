import assert from "node:assert";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { EventEmitter } from "node:events";
import { AppModule } from "../src/app.module.js";
import { JobsService, SSE_KEEPALIVE_MS } from "../src/modules/jobs/jobs.service.js";

// Boots the real module graph on a random port; none of these requests reach yt-dlp or ffmpeg.
let base = "";
let close: () => void;

before(async () => {
  const server = new AppModule().createHttpApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
after(() => close());

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("POST /api/v1/videos/analyze rejects non-YouTube input as 200 + message (UI contract)", async () => {
  const res = await post("/api/v1/videos/analyze", { url: "--exec=whoami", cutDurationSeconds: 40 });
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.strictEqual(data.source, "none");
  assert.strictEqual(data.message, "Invalid YouTube URL or video ID");
  assert.deepStrictEqual(data.recommendedClips, []);
  assert.deepStrictEqual(data.chapterSummaries, []);
});

test("POST /api/v1/videos/analyze without url is a 400 from the exception filter", async () => {
  const res = await post("/api/v1/videos/analyze", {});
  assert.strictEqual(res.status, 400);
  assert.deepStrictEqual(await res.json(), { error: "Missing required 'url' field" });
});

test("pre-v1 /api/inspect and /api/render are gone", async () => {
  assert.strictEqual((await post("/api/inspect", { url: "dQw4w9WgXcQ" })).status, 404);
  assert.strictEqual((await post("/api/render", { videoId: "dQw4w9WgXcQ", clips: [] })).status, 404);
});

test("POST /api/v1/clips/render validates videoId and clip ranges", async () => {
  assert.strictEqual((await post("/api/v1/clips/render", { videoId: "../../x", clips: [{}] })).status, 400);
  const bad = await post("/api/v1/clips/render", { videoId: "dQw4w9WgXcQ", clips: [{ clipStart: 10, clipEnd: 5 }] });
  assert.strictEqual(bad.status, 400);
  assert.deepStrictEqual(await bad.json(), { error: "Invalid clip time range" });
});

test("DELETE /api/clips/:videoId/:fileName rejects bad names and unknown clips", async () => {
  const del = (path: string) => fetch(`${base}${path}`, { method: "DELETE" }).then((r) => r.status);
  assert.strictEqual(await del("/api/clips/dQw4w9WgXcQ/meta.json"), 400, "only .mp4 names");
  assert.strictEqual(await del("/api/clips/dQw4w9WgXcQ/..%2Fx.mp4"), 400);
  assert.strictEqual(await del("/api/clips/not-an-id/clip.mp4"), 400);
  assert.strictEqual(await del("/api/clips/zzzzzzzzzzz/clip_1.mp4"), 404, "not in the library");
});

test("DELETE /api/clips/.. is rejected (path traversal)", async () => {
  // Raw path on purpose: fetch()/URL would normalize ".." away before sending.
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(`${base}/api/clips/x`, { method: "DELETE", path: "/api/clips/.." }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject).end();
  });
  assert.strictEqual(status, 400);
});

test("unknown jobs and routes are JSON 404s", async () => {
  assert.strictEqual((await fetch(`${base}/api/jobs/nope`)).status, 404);
  const res = await fetch(`${base}/api/does-not-exist`);
  assert.strictEqual(res.status, 404);
  assert.deepStrictEqual(await res.json(), { error: "Route not found" });
});

test("job stream: a keep-alive comment every 15s while the client listens, none after it leaves", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const jobs = new JobsService();
  const job = jobs.start("x", "queued", () => new Promise(() => {})); // a render that is still running
  const writes: string[] = [];
  const req = new EventEmitter();
  const res = { setHeader() {}, flushHeaders() {}, write: (chunk: string) => writes.push(chunk) };
  jobs.subscribe(job, req as any, res as any);
  const pings = () => writes.filter((w) => w.startsWith(":")).length;
  t.mock.timers.tick(SSE_KEEPALIVE_MS * 2);
  assert.strictEqual(pings(), 2);
  assert.ok(writes[0].startsWith("event: initial")); // a reconnect gets the whole job first
  req.emit("close");
  t.mock.timers.tick(SSE_KEEPALIVE_MS * 2);
  assert.strictEqual(pings(), 2);
});

import assert from "node:assert";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Never touch the real clips/: point the library at a temp folder before the config module loads.
const root = await mkdtemp(join(tmpdir(), "clipper-library-"));
process.env.OUTPUT_DIR = root;
const { config } = await import("../src/common/config/config.js");
const { LibraryService } = await import("../src/modules/library/library.service.js");
assert.strictEqual(config.outputDir, root);

async function addVideo(videoId: string, files: string[]) {
  const dir = join(root, videoId);
  await mkdir(dir, { recursive: true });
  for (const f of files) await writeFile(join(dir, f), "mp4");
  const meta = { videoId, title: videoId, processedAt: new Date().toISOString(), clips: files.map((fileName, i) => ({ rank: i + 1, fileName })) };
  await writeFile(join(dir, "meta.json"), JSON.stringify(meta));
}

test("library: delete one clip, a whole video, or everything", async () => {
  const lib = new LibraryService();
  await addVideo("aaaaaaaaaaa", ["clip_1.mp4", "clip_2.mp4"]);
  await addVideo("bbbbbbbbbbb", ["clip_1.mp4"]);
  await mkdir(join(root, "keep-me"), { recursive: true }); // left alone by "delete everything"

  // One clip: file and meta.json entry go; the other clip stays.
  assert.strictEqual(await lib.removeClip("aaaaaaaaaaa", "clip_1.mp4"), true);
  assert.ok(!existsSync(join(root, "aaaaaaaaaaa", "clip_1.mp4")));
  const meta = JSON.parse(await readFile(join(root, "aaaaaaaaaaa", "meta.json"), "utf-8"));
  assert.deepStrictEqual(meta.clips.map((c: { fileName: string }) => c.fileName), ["clip_2.mp4"]);
  // Only files listed in meta.json can be removed.
  assert.strictEqual(await lib.removeClip("aaaaaaaaaaa", "meta.json"), false);
  assert.strictEqual(await lib.removeClip("aaaaaaaaaaa", "clip_1.mp4"), false);
  // The last clip takes the folder with it.
  assert.strictEqual(await lib.removeClip("aaaaaaaaaaa", "clip_2.mp4"), true);
  assert.ok(!existsSync(join(root, "aaaaaaaaaaa")));

  // Everything: every video folder, nothing else.
  await addVideo("ccccccccccc", ["clip_1.mp4"]);
  assert.strictEqual(await lib.removeAll(), 2);
  assert.deepStrictEqual(await lib.findAll(), []);
  assert.ok(existsSync(join(root, "keep-me")));
});

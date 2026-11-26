import assert from "node:assert";
import test from "node:test";
import { buildClipsFromChapters, calculateCutBounds } from "../src/modules/detection/clip-builder.util.js";
import { buildOutputFilename, sanitizeChapterTitle, toFriendlyError } from "../src/modules/render/video-processor.util.js";
import { resolveInput } from "../src/modules/youtube/youtube-url.util.js";

test("calculateCutBounds for heatmap with ratio 37.5% lead and 62.5% trail", () => {
  const bounds = calculateCutBounds("heatmap", 100, 300, 100, 300, 40);
  assert.strictEqual(bounds.clipStart, 85);
  assert.strictEqual(bounds.clipEnd, 125);
  assert.strictEqual(bounds.duration, 40);
  assert.strictEqual(bounds.formattedRange, "00:01:25 - 00:02:05");
});

test("calculateCutBounds for heatmap clamped at video start (0s)", () => {
  const bounds = calculateCutBounds("heatmap", 5, 300, 5, 300, 40);
  assert.strictEqual(bounds.clipStart, 0);
  assert.strictEqual(bounds.clipEnd, 30);
});

test("calculateCutBounds for chapters with 40s cut time", () => {
  const bounds = calculateCutBounds("chapters", 60, 180, 120, 300, 40);
  assert.strictEqual(bounds.clipStart, 60);
  assert.strictEqual(bounds.clipEnd, 100);
  assert.strictEqual(bounds.duration, 40);
});

test("calculateCutBounds for chapters with full chapter cut time", () => {
  const bounds = calculateCutBounds("chapters", 60, 180, 120, 300, "full");
  assert.strictEqual(bounds.clipStart, 60);
  assert.strictEqual(bounds.clipEnd, 180);
  assert.strictEqual(bounds.duration, 120);
});

test("buildClipsFromChapters: 00:00 to 02:30 subdivided into 40s parts with remaining 30s final part", () => {
  const chapters = [
    {
      start_time: 0,
      end_time: 150, // 02:30
      title: "Intro",
    },
  ];

  const clips = buildClipsFromChapters(chapters, 300, 40);

  assert.strictEqual(clips.length, 4);

  // Part 1: 00:00 - 00:40 (40s)
  assert.strictEqual(clips[0].rank, 1);
  assert.strictEqual(clips[0].label, "Intro (Part 1/4)");
  assert.strictEqual(clips[0].clipStart, 0);
  assert.strictEqual(clips[0].clipEnd, 40);
  assert.strictEqual(clips[0].duration, 40);
  assert.strictEqual(clips[0].formattedRange, "00:00:00 - 00:00:40");

  // Part 2: 00:40 - 01:20 (40s)
  assert.strictEqual(clips[1].rank, 2);
  assert.strictEqual(clips[1].label, "Intro (Part 2/4)");
  assert.strictEqual(clips[1].clipStart, 40);
  assert.strictEqual(clips[1].clipEnd, 80);
  assert.strictEqual(clips[1].duration, 40);
  assert.strictEqual(clips[1].formattedRange, "00:00:40 - 00:01:20");

  // Part 3: 01:20 - 02:00 (40s)
  assert.strictEqual(clips[2].rank, 3);
  assert.strictEqual(clips[2].label, "Intro (Part 3/4)");
  assert.strictEqual(clips[2].clipStart, 80);
  assert.strictEqual(clips[2].clipEnd, 120);
  assert.strictEqual(clips[2].duration, 40);
  assert.strictEqual(clips[2].formattedRange, "00:01:20 - 00:02:00");

  // Part 4: 02:00 - 02:30 (30s)
  assert.strictEqual(clips[3].rank, 4);
  assert.strictEqual(clips[3].label, "Intro (Part 4/4)");
  assert.strictEqual(clips[3].clipStart, 120);
  assert.strictEqual(clips[3].clipEnd, 150);
  assert.strictEqual(clips[3].duration, 30);
  assert.strictEqual(clips[3].formattedRange, "00:02:00 - 00:02:30");
});

test("buildClipsFromChapters: full chapter setting keeps single clip", () => {
  const chapters = [
    {
      start_time: 0,
      end_time: 150,
      title: "Intro",
    },
  ];

  const clips = buildClipsFromChapters(chapters, 300, "full");
  assert.strictEqual(clips.length, 1);
  assert.strictEqual(clips[0].label, "Intro");
  assert.strictEqual(clips[0].clipStart, 0);
  assert.strictEqual(clips[0].clipEnd, 150);
  assert.strictEqual(clips[0].duration, 150);
});

test("buildClipsFromChapters: sequential ranks across multiple chapters", () => {
  const chapters = [
    { start_time: 0, end_time: 80, title: "Intro" }, // 2 parts (40s each)
    { start_time: 80, end_time: 170, title: "Main Topic" }, // 3 parts (40s, 40s, 10s)
  ];

  const clips = buildClipsFromChapters(chapters, 200, 40);
  assert.strictEqual(clips.length, 5);
  assert.deepStrictEqual(
    clips.map((c) => ({ rank: c.rank, label: c.label, duration: c.duration })),
    [
      { rank: 1, label: "Intro (Part 1/2)", duration: 40 },
      { rank: 2, label: "Intro (Part 2/2)", duration: 40 },
      { rank: 3, label: "Main Topic (Part 1/3)", duration: 40 },
      { rank: 4, label: "Main Topic (Part 2/3)", duration: 40 },
      { rank: 5, label: "Main Topic (Part 3/3)", duration: 10 },
    ]
  );
});

test("sanitizeChapterTitle produces clean snake_case filenames", () => {
  assert.strictEqual(
    sanitizeChapterTitle("01. Introduction: Why AI Matters?!"),
    "01_introduction_why_ai_matters"
  );
  assert.strictEqual(
    sanitizeChapterTitle("Special @#$% Characters & Spaces"),
    "special_characters_spaces"
  );
  assert.strictEqual(
    sanitizeChapterTitle(""),
    ""
  );
  assert.strictEqual(
    sanitizeChapterTitle("Intro (Part 1)"),
    "intro_part_1"
  );
  assert.strictEqual(
    sanitizeChapterTitle("Intro (Part 4)"),
    "intro_part_4"
  );
});

test("TC-01: filenames follow clip_{N}_{chapter}_part-{N}_{datetime}.mp4", () => {
  const clips = buildClipsFromChapters([{ start_time: 0, end_time: 150, title: "Intro" }], 600, 40);
  const at = new Date(2026, 10, 25, 16, 6, 0);
  assert.deepStrictEqual(
    clips.map((c) => buildOutputFilename(c, at)),
    [
      "clip_1_intro_part-1_20261125160600.mp4",
      "clip_2_intro_part-2_20261125160600.mp4",
      "clip_3_intro_part-3_20261125160600.mp4",
      "clip_4_intro_part-4_20261125160600.mp4",
    ]
  );
  assert.match(buildOutputFilename(clips[0]), /^clip_\d+_[a-z0-9_]+_part-\d+_\d{14}\.mp4$/);
});

test("TC-02: rank is global, part number resets per chapter", () => {
  const chapters = [
    { start_time: 0, end_time: 25, title: "Warm Up" },
    { start_time: 25, end_time: 45, title: "Main Topic" },
  ];
  const at = new Date(2026, 10, 25, 16, 6, 0);
  assert.deepStrictEqual(
    buildClipsFromChapters(chapters, 600, 10).map((c) => [buildOutputFilename(c, at), c.duration]),
    [
      ["clip_1_warm_up_part-1_20261125160600.mp4", 10],
      ["clip_2_warm_up_part-2_20261125160600.mp4", 10],
      ["clip_3_warm_up_part-3_20261125160600.mp4", 5],
      ["clip_4_main_topic_part-1_20261125160600.mp4", 10],
      ["clip_5_main_topic_part-2_20261125160600.mp4", 10],
    ]
  );
  const full = buildClipsFromChapters(chapters, 600, "full");
  assert.deepStrictEqual(full.map((c) => [c.label, c.formattedRange]), [
    ["Warm Up", "00:00:00 - 00:00:25"],
    ["Main Topic", "00:00:25 - 00:00:45"],
  ]);
});

test("TC-03: remainder shorter than 3s merges into the previous part", () => {
  const clips = buildClipsFromChapters([{ start_time: 0, end_time: 42, title: "Outro" }], 600, 20);
  assert.deepStrictEqual(
    clips.map((c) => [c.label, c.clipStart, c.clipEnd]),
    [
      ["Outro (Part 1/2)", 0, 20],
      ["Outro (Part 2/2)", 20, 42],
    ]
  );
});

test("chapters shorter than 3s are skipped", () => {
  const clips = buildClipsFromChapters(
    [
      { start_time: 0, end_time: 2, title: "Blip" },
      { start_time: 2, end_time: 30, title: "Real" },
    ],
    600,
    40
  );
  assert.deepStrictEqual(clips.map((c) => [c.rank, c.label, c.chapterIndex]), [[1, "Real", 2]]);
});

test("TC-07: resolveInput extracts IDs and rejects non-YouTube input", async () => {
  for (const input of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
    "https://youtu.be/dQw4w9WgXcQ?si=abc123",
    "https://www.youtube.com/live/dQw4w9WgXcQ?feature=share",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "dQw4w9WgXcQ",
  ]) {
    assert.strictEqual((await resolveInput(input)).videoId, "dQw4w9WgXcQ", input);
  }
  assert.strictEqual((await resolveInput("@SomeChannel")).type, "channel");
  for (const bad of ["https://vimeo.com/123456", "--exec=whoami", "", "https://evilyoutube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=../../etc"]) {
    await assert.rejects(resolveInput(bad), undefined, bad);
  }
});

test("toFriendlyError turns raw yt-dlp/ffmpeg failures into one short line", () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    const ytdlp = { message: "Command failed: yt-dlp ...", stderr: "WARNING: x\nERROR: [youtube] 7tsAnroKzrM: Requested format is not available\n" };
    assert.strictEqual(toFriendlyError("Download", ytdlp).message, "Download failed: Requested format is not available");
    assert.match(toFriendlyError("Download", { stderr: "ERROR: Sign in to confirm you're not a bot" }).message, /bot check/);
    const ff = { stderr: "x".repeat(500) };
    assert.ok(toFriendlyError("Encoding", ff).message.length <= 160);
  } finally {
    console.error = quiet;
  }
});

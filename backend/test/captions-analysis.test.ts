import assert from "node:assert";
import test from "node:test";
import { parseAnalyzeDto } from "../src/modules/analysis/dto/analyze.dto.js";
import { buildPass1Analysis, classifyDomain, scoreCandidate } from "../src/modules/analysis/analysis.util.js";
import { applyRefinement, buildKnowledgeGraph, verifyGroundedClaims } from "../src/modules/analysis/grounding.util.js";
import {
  buildClipAssFile,
  cleanCues,
  hexToAssColor,
  listCaptionLanguages,
  parseVtt,
  sliceCuesForClip,
} from "../src/modules/captions/caption-builder.util.js";
import { DEFAULT_CAPTION_STYLE } from "../src/modules/captions/captions.types.js";
import { buildClipsFromChapters } from "../src/modules/detection/clip-builder.util.js";
import { parseCaptionStyle } from "../src/modules/render/dto/render.dto.js";
import { buildOutputFilename, buildVideoFilterArgs } from "../src/modules/render/video-processor.util.js";

// YouTube auto-caption shape: rolling 2-line cues, inline word timings, 10ms transition cues.
// Built from lines: the space-only lines (" ") are significant and editors strip them from literals.
const ROLLING_VTT = [
  "WEBVTT",
  "Kind: captions",
  "Language: en",
  "",
  "00:00:40.000 --> 00:00:42.000 align:start position:0%",
  " ",
  "So<00:00:40.500><c> the</c><00:00:41.000><c> market</c>",
  "",
  "00:00:42.000 --> 00:00:42.010 align:start position:0%",
  "So the market",
  " ",
  "",
  "00:00:42.010 --> 00:00:45.000 align:start position:0%",
  "So the market",
  "dropped<00:00:43.000><c> today.</c>",
  "",
  "00:00:45.000 --> 00:00:45.010 align:start position:0%",
  "dropped today.",
  " ",
  "",
  "00:01:20.000 --> 00:01:25.000",
  "After the clip {ends}",
  "",
].join("\n");

test("v2.2 TC-02: an 82s chapter at 40s yields 40s + 42s (no 2s micro-part)", () => {
  const clips = buildClipsFromChapters([{ start_time: 0, end_time: 82, title: "Intro" }], 300, 40);
  assert.deepStrictEqual(clips.map((c) => c.duration), [40, 42]);
});

test("v2.2 TC-11: rank 1, chapter Intro, part 1 at 2026-11-26 09:21:00", () => {
  const [clip] = buildClipsFromChapters([{ start_time: 0, end_time: 40, title: "Intro" }], 300, 40);
  assert.strictEqual(buildOutputFilename(clip, new Date(2026, 10, 26, 9, 21, 0)), "clip_1_intro_part-1_20261126092100.mp4");
});

test("VTT parsing strips tags, drops micro cues and rolling duplicates", () => {
  const cues = cleanCues(parseVtt(ROLLING_VTT));
  assert.deepStrictEqual(cues, [
    { start: 40, end: 42, text: "So the market" },
    { start: 42.01, end: 45, text: "dropped today." },
    { start: 80, end: 85, text: "After the clip {ends}" },
  ]);
});

test("cleanCues merges adjacent cues with identical text", () => {
  const merged = cleanCues([
    { start: 0, end: 1, text: "Hello" },
    { start: 1, end: 2, text: "Hello" },
  ]);
  assert.deepStrictEqual(merged, [{ start: 0, end: 2, text: "Hello" }]);
});

test("TC-12 (v2.2 TC-03): cues for clip 40-80 are rebased to start at 00:00:00", () => {
  const cues = sliceCuesForClip(cleanCues(parseVtt(ROLLING_VTT)), 40, 80);
  assert.deepStrictEqual(
    cues.map((c) => [c.start, c.end].map((t) => Math.round(t * 100) / 100)),
    [
      [0, 2],
      [2.01, 5],
    ]
  );
  const ass = buildClipAssFile(cues, DEFAULT_CAPTION_STYLE);
  assert.match(ass, /PlayResX: 1080\nPlayResY: 1920/);
  // Bottom-center (Alignment 2) with MarginV 340, default white Liberation Sans 64
  assert.match(ass, /Style: Default,Liberation Sans,64,&H00FFFFFF,&H000000FF,&H00000000,.*,1,5,2,2,80,80,340,1\n/);
  assert.match(ass, /Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,So the market/);
});

test("TC-13 (v2.2 TC-04): custom font, size and color land in the Style line", () => {
  const ass = buildClipAssFile([], { ...DEFAULT_CAPTION_STYLE, fontFamily: "DejaVu Serif", fontSize: 80, primaryColorHex: "#FFE600" });
  assert.ok(ass.includes("Style: Default,DejaVu Serif,80,&H0000E6FF,"));
});

test("TC-14 (v2.2 TC-05): hexToAssColor converts RGB to BGR and falls back on bad input", () => {
  assert.strictEqual(hexToAssColor("#FFE600"), "&H0000E6FF");
  assert.strictEqual(hexToAssColor("#00E5FF"), "&H00FFE500");
  assert.strictEqual(hexToAssColor("#f00"), "&H000000FF");
  assert.strictEqual(hexToAssColor("not-a-color"), "&H00FFFFFF");
  assert.strictEqual(hexToAssColor(undefined, "&H00000000"), "&H00000000");
});

test("spoken braces and line breaks cannot become libass override tags", () => {
  const ass = buildClipAssFile([{ start: 0, end: 1, text: "a {\\b1} b\nline two" }], DEFAULT_CAPTION_STYLE);
  assert.ok(ass.includes(",,a \\{/b1\\} b\\Nline two"));
});

test("TC-15/TC-16 (v2.2 TC-06/07): ass= only when captions exist, after the blur_bg overlay", () => {
  const blur = buildVideoFilterArgs("blur_bg", "clip_1.ass");
  assert.ok(blur[1].includes("[bg][fg]overlay=(W-w)/2:(H-h)/2,ass=clip_1.ass[v]"));
  assert.ok(!buildVideoFilterArgs("blur_bg")[1].includes("ass="));
  assert.deepStrictEqual(buildVideoFilterArgs("center", "x.ass").slice(0, 2), [
    "-vf",
    "crop=ih*(9/16):ih:(iw-ow)/2:0,scale=1080:1920:flags=lanczos,ass=x.ass",
  ]);
  assert.ok(!buildVideoFilterArgs("pad_black")[1].includes("ass="));
});

test("listCaptionLanguages: creator subs + original auto track, video language first", () => {
  assert.deepStrictEqual(
    listCaptionLanguages({ en: [], live_chat: [] }, { "id-orig": [], id: [], fr: [] }, "id"),
    ["id", "en"]
  );
  assert.deepStrictEqual(listCaptionLanguages(undefined, undefined, "en"), []);
});

test("parseCaptionStyle allowlists font + language and clamps numbers", () => {
  const style = parseCaptionStyle({
    fontFamily: "Arial,1,&H00FF0000", // would inject extra .ass Style fields
    language: "en.*", // yt-dlp --sub-langs is a regex
    fontSize: 9999,
    outlineWidth: "abc",
    enabled: false,
    primaryColorHex: "#00FF88",
  });
  assert.strictEqual(style.fontFamily, "Liberation Sans");
  assert.strictEqual(style.language, "en");
  assert.strictEqual(style.fontSize, 160);
  assert.strictEqual(style.outlineWidth, 5);
  assert.strictEqual(style.enabled, false);
  assert.strictEqual(style.primaryColorHex, "#00FF88");
  assert.deepStrictEqual(parseCaptionStyle(undefined), DEFAULT_CAPTION_STYLE);
  assert.strictEqual(parseCaptionStyle({ language: "pt-BR" }).language, "pt-BR");
});

test("parseAnalyzeDto: null cutDurationSeconds = Full Chapter, unknown domain ignored", () => {
  assert.deepStrictEqual(parseAnalyzeDto({ url: " x ", cutDurationSeconds: null, domainOverride: "finance" }), {
    url: "x",
    cutDuration: "full",
    domainOverride: "finance",
  });
  assert.deepStrictEqual(parseAnalyzeDto({ url: "x", cutDurationSeconds: 1, domainOverride: "nope" }), {
    url: "x",
    cutDuration: 40,
    domainOverride: null,
  });
});

// Two chapters with a transcript: chapter 1 talks about stocks, chapter 2 is filler.
const chapters = [
  { start_time: 0, end_time: 80, title: "Stock market basics" },
  { start_time: 80, end_time: 160, title: "Random chat" },
];
const cues = Array.from({ length: 80 }, (_, i) => ({
  start: i * 2,
  end: i * 2 + 2,
  text: i < 40 ? `The stock market and dividend investing explained part ${i}.` : "um yeah so like okay",
}));

test("TC-17 (v2.2 TC-09): summaries for every chapter and integer 0-100 scores inside chapter bounds", () => {
  const clips = buildClipsFromChapters(chapters, 160, 40);
  const result = buildPass1Analysis({
    title: "Investing 101",
    duration: 160,
    chapters,
    clips,
    cues,
    context: { categories: ["Education"], tags: ["stocks"], description: "", captionLanguages: ["en"], heatmap: [] },
    topN: 2,
  });

  assert.strictEqual(result.taxonomy.domain, "finance");
  assert.deepStrictEqual(result.chapterSummaries.map((c) => c.chapterIndex), [1, 2]);
  assert.ok(result.chapterSummaries.every((c) => c.summary.length > 0));
  assert.ok(result.clips.every((c) => Number.isInteger(c.clipScore) && c.clipScore! >= 0 && c.clipScore! <= 100));

  const rec = result.recommendedClips;
  assert.strictEqual(rec.length, 2);
  assert.deepStrictEqual(rec.map((c) => c.rank), [1, 2]);
  assert.ok(rec[0].clipScore! >= rec[1].clipScore!);
  assert.ok(rec.every((c) => c.chapterIndex === 1), "the on-topic chapter wins");
  assert.ok(rec.every((c) => c.clipStart >= 0 && c.clipEnd <= 80));
  assert.match(rec[0].reason!, /Topic: /);
});

test("scoreCandidate without transcript or heat ties at 50; heatmap peaks score by intensity", () => {
  const [clip] = buildClipsFromChapters([{ start_time: 0, end_time: 40, title: "x" }], 40, 40);
  const weights = { speech: 25, boundary: 25, topic: 25, heat: 25 };
  assert.strictEqual(scoreCandidate(clip, { cues: null, topicKeywords: [], heatmap: [], weights }).clipScore, 50);
  const hot = scoreCandidate(clip, { cues: null, topicKeywords: [], heatmap: [{ start_time: 0, end_time: 10, value: 0.9 }], weights });
  assert.deepStrictEqual(hot, { clipScore: 90, reason: "Replay peak" });
});

test("classifyDomain: YouTube category alone picks the domain when nothing else matches", () => {
  const t = classifyDomain({ title: "Ranked grind", categories: ["Gaming"], tags: [], description: "", chapterTitles: [] }, "");
  assert.strictEqual(t.domain, "games");
});

test("TC-18: verifyGroundedClaims flags numbers and tickers absent from the video", () => {
  const kg = buildKnowledgeGraph({
    title: "BBCA dividend talk",
    description: "",
    taxonomy: { domain: "finance", subTopic: "", overridden: false },
    chapters: [],
    chapterKeywords: [],
    cues: [{ start: 0, end: 1, text: "salary is 6 juta and savings 500.000" }],
  });
  assert.deepStrictEqual(verifyGroundedClaims("BBCA pays out; salary 6 juta, saved 500,000.", kg), { grounded: true, unsupported: [] });
  assert.deepStrictEqual(verifyGroundedClaims("Buy $TSLA for a 42% gain", kg).unsupported, ["42", "$TSLA"]);
});

test("TC-18: Gemini refinement stays inside the parent chapter and drops ungrounded text", () => {
  const clips = buildClipsFromChapters(chapters, 160, 40).map((c) => ({ ...c, clipScore: 50, reason: "pass1" }));
  const kg = buildKnowledgeGraph({
    title: "Investing 101",
    description: "",
    taxonomy: { domain: "finance", subTopic: "Stocks", overridden: false },
    chapters,
    chapterKeywords: [[], []],
    cues,
  });
  const pass1 = {
    subTopic: "Stocks",
    videoSummary: "pass1 summary",
    chapterSummaries: [{ chapterIndex: 1, title: "a", formattedRange: "", durationSeconds: 80, summary: "pass1 ch1" }],
    clips,
    recommendedClips: clips.slice(0, 1),
  };
  const refined = applyRefinement(
    pass1,
    {
      videoSummary: "Covers 9000 tickers including NVDA.", // ungrounded -> Pass 1 kept
      chapterSummaries: [{ chapterIndex: 1, summary: "Explains the stock market and dividend investing." }],
      clips: [
        { id: 1, clipScore: 150, clipStart: 30, clipEnd: 95, reason: "Strong explanation" }, // chapter 1 is 0-80
        { id: 99, clipScore: 99, clipStart: 0, clipEnd: 10, reason: "unknown id" },
      ],
    },
    kg,
    { topN: 3, videoDuration: 160 }
  );
  assert.strictEqual(refined.videoSummary, "pass1 summary");
  assert.strictEqual(refined.chapterSummaries[0].summary, "Explains the stock market and dividend investing.");
  assert.strictEqual(refined.recommendedClips.length, 1);
  const [clip] = refined.recommendedClips;
  assert.deepStrictEqual([clip.clipStart, clip.clipEnd, clip.clipScore, clip.rank], [30, 80, 100, 1]);
  assert.ok(refined.rejected.includes("9000"));
});

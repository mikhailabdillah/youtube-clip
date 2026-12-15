import assert from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAnalyzeDto } from "../src/modules/analysis/dto/analyze.dto.js";
import { parseTimestamp, sanitizeAiChapters, transcriptForPrompt } from "../src/modules/analysis/ai-chapters.util.js";
import { AnalysisService } from "../src/modules/analysis/analysis.service.js";
import { RenderService } from "../src/modules/render/render.service.js";
import {
  buildPass1Analysis,
  classifyDomain,
  DOMAIN_RUBRICS,
  pickTalkHook,
  extractKeywords,
  MAX_RECOMMENDED_CLIPS,
  pickRecommended,
  scoreCandidate,
} from "../src/modules/analysis/analysis.util.js";
import { buildMomentClips, fitMoment, sanitizeAiMoments, validHook } from "../src/modules/analysis/moments.util.js";
import { parseRenderDto } from "../src/modules/render/dto/render.dto.js";
import { buildPostCaption, cleanPostCaption } from "../src/modules/analysis/post-caption.util.js";
import { buildSentences, cutAfter, splitAtThoughts } from "../src/modules/analysis/conversation.util.js";
import { applyClipCaptions, applyRefinement, buildKnowledgeGraph, verifyGroundedClaims } from "../src/modules/analysis/grounding.util.js";
import {
  balancedWrap,
  buildClipAssFile,
  captionDisplayText,
  buildHookTitleAss,
  channelTagText,
  hookTitleText,
  wrapWords,
  cleanCues,
  hexToAssColor,
  listCaptionLanguages,
  parseVtt,
  sanitizeTranscribedCues,
  sliceCuesForClip,
} from "../src/modules/captions/caption-builder.util.js";
import { DEFAULT_CAPTION_STYLE } from "../src/modules/captions/captions.types.js";
import { CaptionsService, MAX_WHISPER_SECONDS } from "../src/modules/captions/captions.service.js";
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
  // Bottom-center (Alignment 2) with MarginV 700 (just below the middle), default white Neue Montreal 80
  assert.match(ass, /Style: Default,Neue Montreal,80,&H00FFFFFF,&H000000FF,&H00000000,.*,1,5,2,2,80,80,700,1\n/);
  // The sentence builds fast from the cue start (a word every 60ms) and every word holds until the cue ends at 2s,
  // pinned bottom-center 700px above the bottom.
  assert.match(ass, /Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,\{\\an2\\pos\(540,1220\)\}.*\\t\(0,120,0.5,\\alpha&H00&\\fsp0\\blur0\)\}So\{/);
  assert.match(ass, /Dialogue: 0,0:00:00.06,0:00:02.00,Default,.*\{\\alpha&HFF&\\fsp0\\blur0\}So\{\\alpha&HFF&\\fsp40\\blur6\\t[^}]*\} the\{/);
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
  assert.ok(!ass.includes("{\\b1}") && !ass.includes("\\{"), "braces are symbols: dropped from captions");
  assert.ok(ass.split("\n").filter((l) => l.startsWith("Dialogue:")).every((l) => !l.includes("\\N")), "short cue: one line");
});

test("captions show letters and numbers only: no symbols, emoji or sound labels", () => {
  assert.strictEqual(
    captionDisplayText("[Musik] >> Gaji 15.000, anak-anak gak sih?! 🔥 don't ♪ (50%) and/or"),
    "Gaji 15.000 anak-anak gak sih don't 50 and or"
  );
  assert.strictEqual(captionDisplayText("Ternyata ini alasannya…"), "Ternyata ini alasannya");
  assert.strictEqual(captionDisplayText("[Tepuk tangan] ♪♪"), "");
  const ass = buildClipAssFile([{ start: 0, end: 1, text: "[Musik]" }, { start: 1, end: 2, text: "oke!" }], DEFAULT_CAPTION_STYLE);
  const events = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.strictEqual(events.length, 1, "a cue with nothing left to show is dropped");
  assert.ok(events[0].endsWith("{\\alpha&HFF&\\fsp0\\blur0}oke") && !events[0].includes("!"));
});

test("captions build per sentence: words land 60ms apart from the cue start and hold to its end, one color", () => {
  // A narrow frame wraps "one two three" into two lines (about 8 chars each at 80px).
  const ass = buildClipAssFile([{ start: 1, end: 3, text: "one two\nthree" }], DEFAULT_CAPTION_STYLE, { width: 460, height: 1920 });
  const events = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.strictEqual(events.length, 3, "one event per word");
  assert.deepStrictEqual(events.map((l) => l.split(",").slice(1, 3)), [
    ["0:00:01.00", "0:00:03.00"],
    ["0:00:01.06", "0:00:03.00"],
    ["0:00:01.12", "0:00:03.00"],
  ]);
  const enter = "{\\alpha&HFF&\\fsp40\\blur6\\t(0,120,0.5,\\alpha&H00&\\fsp0\\blur0)}";
  const hidden = "{\\alpha&HFF&\\fsp0\\blur0}";
  const [line1, line2] = events[1].split(",,").pop()!.split("\\N");
  // Each event draws only its own word; "two" sits between invisible copies of itself (left one animated) so the
  // line keeps its place while the spacing closes. Same anchor in every event, so all words line up.
  assert.strictEqual(line1, `{\\an2\\pos(230,1220)}{\\alpha&HFF&\\fsp40\\blur6\\t(0,120,0.5,\\alpha&HFF&\\fsp0\\blur0)}two ${hidden}one${enter} two${hidden} two`);
  assert.strictEqual(line2, `${hidden}three`, "no red last line");
  assert.ok(events[2].endsWith(`{\\alpha&HFF&\\fsp40\\blur6\\t(0,120,0.5,\\alpha&HFF&\\fsp0\\blur0)}three${enter}three${hidden}three`));
  // A long sentence in a short cue builds within its first 40%.
  const rushed = buildClipAssFile([{ start: 0, end: 1, text: "a b c d e f g h i j" }], DEFAULT_CAPTION_STYLE).split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.strictEqual(rushed.at(-1)!.split(",")[1], "0:00:00.36");
  // Long text is wrapped here, never by libass, so breaks don't move while words appear.
  assert.match(ass, /WrapStyle: 2/);
  const long = buildClipAssFile([{ start: 0, end: 4, text: "karena gua ngerasa hidup kosong banget" }], DEFAULT_CAPTION_STYLE);
  assert.ok(long.includes("ngerasa\\N"), "balanced: karena gua ngerasa / hidup kosong banget");
  // Source line breaks are ignored: one rolling cue "Ini dunia ada penciptanya\nenggak" makes two even lines.
  const rolling = buildClipAssFile([{ start: 0, end: 3, text: "Ini dunia ada penciptanya\nenggak" }], DEFAULT_CAPTION_STYLE);
  const rollingEvents = rolling.split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.ok(rollingEvents.every((l) => l.split("\\N").length === 2) && rollingEvents.at(-1)!.includes(" ada\\N"));
  assert.deepStrictEqual(balancedWrap("aa bb cc dd ee", 12), ["aa bb cc", "dd ee"]);
  assert.ok(long.split("\n").filter((l) => l.startsWith("Dialogue:")).every((l) => l.split("\\N").length === 2));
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
  // Auto-dubbed video (2Bw2W8qjvoQ): one "-orig" track per dub, the uploader's "en-US" matches the original's "en".
  // It used to fall back to the first key, so analysis read the Arabic dub's captions.
  assert.deepStrictEqual(
    listCaptionLanguages(undefined, { "ar-orig": [], "bn-orig": [], "en-orig": [], "id-orig": [] }, "en-US"),
    ["en", "ar", "bn", "id"]
  );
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
  assert.strictEqual(style.fontFamily, "Neue Montreal");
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
    refresh: false,
  });
  assert.deepStrictEqual(parseAnalyzeDto({ url: "x", cutDurationSeconds: 1, domainOverride: "nope", refresh: "yes" }), {
    url: "x",
    cutDuration: 40,
    domainOverride: null,
    refresh: false, // only a real `true` skips the saved analysis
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
    topN: 1,
  });

  assert.strictEqual(result.taxonomy.domain, "finance");
  assert.deepStrictEqual(result.chapterSummaries.map((c) => c.chapterIndex), [1, 2]);
  assert.ok(result.chapterSummaries.every((c) => c.summary.length > 0));
  assert.ok(result.clips.every((c) => Number.isInteger(c.clipScore) && c.clipScore! >= 0 && c.clipScore! <= 100));

  // One topic (the on-topic chapter), recommended with every one of its parts.
  const rec = result.recommendedClips;
  assert.ok(rec.length >= 2);
  assert.deepStrictEqual(rec.map((c) => c.partNumber), Array.from({ length: rec[0].totalParts! }, (_, i) => i + 1));
  assert.deepStrictEqual(rec.map((c) => c.rank), rec.map((_, i) => i + 1));
  assert.ok(rec[0].clipStart < rec[1].clipStart, "recommended clips are in video order");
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
  // Part 2/2 won; Part 1/2 comes along from Pass 1, trimmed to where the refined part now starts.
  assert.strictEqual(refined.recommendedClips.length, 2);
  const [part1, clip] = refined.recommendedClips;
  assert.deepStrictEqual([part1.partNumber, part1.clipStart, part1.clipEnd, part1.rank], [1, 0, 30, 1]);
  assert.deepStrictEqual([clip.clipStart, clip.clipEnd, clip.clipScore, clip.rank], [30, 80, 100, 2]);
  assert.ok(refined.rejected.includes("9000"));
});

test("TC-19: recommended clips are every strong candidate, not a fixed TOP_N_CLIPS", () => {
  const parts = buildClipsFromChapters(
    Array.from({ length: 20 }, (_, i) => ({ start_time: i * 40, end_time: i * 40 + 40, title: `Chapter ${i}` })),
    800,
    40
  );
  const scored = (score: (i: number) => number) => parts.map((c, i) => ({ ...c, clipScore: score(i) }));

  // 12 strong + 8 weak candidates: all strong ones up to the cap, not just 3.
  const many = pickRecommended(scored((i) => (i < 12 ? 90 - i : 40)), 3);
  assert.strictEqual(many.length, MAX_RECOMMENDED_CLIPS);
  assert.ok(many.every((c) => c.clipScore! >= 70));
  // 5 strong: exactly those 5.
  assert.strictEqual(pickRecommended(scored((i) => (i < 5 ? 80 : 30)), 3).length, 5);
  // Nothing strong: still the TOP_N_CLIPS minimum.
  assert.strictEqual(pickRecommended(scored(() => 20), 3).length, 3);
  // Neighbouring parts that share a boundary second are not an overlap.
  const adjacent = [
    { ...parts[0], clipStart: 0, clipEnd: 41, clipScore: 90 },
    { ...parts[1], clipStart: 40, clipEnd: 80, clipScore: 90 },
  ];
  assert.strictEqual(pickRecommended(adjacent, 1).length, 2);
  // Picked by score, returned in time order and ranked that way.
  const ordered = pickRecommended(scored((i) => (i === 15 ? 95 : i === 2 ? 85 : i === 9 ? 75 : 10)), 3);
  assert.deepStrictEqual(ordered.map((c) => c.clipStart), [80, 360, 600]);
  assert.deepStrictEqual(ordered.map((c) => c.rank), [1, 2, 3]);

  // A picked chapter brings all its parts, even weak ones; the cap counts clips, not just topics.
  const long = buildClipsFromChapters(
    [
      { start_time: 0, end_time: 120, title: "Langkah 1" },
      { start_time: 120, end_time: 200, title: "Langkah 2" },
      { start_time: 200, end_time: 240, title: "Outro" },
    ],
    240,
    40
  ).map((c) => ({ ...c, clipScore: c.chapterIndex === 1 && c.partNumber === 1 ? 90 : c.chapterIndex === 2 && c.partNumber === 2 ? 85 : 20 }));
  const whole = pickRecommended(long, 1);
  assert.deepStrictEqual(whole.map((c) => [c.chapterIndex, c.partNumber, c.totalParts]), [[1, 1, 3], [1, 2, 3], [1, 3, 3], [2, 1, 2], [2, 2, 2]]);
  assert.deepStrictEqual(whole.map((c) => c.rank), [1, 2, 3, 4, 5]);
  assert.strictEqual(pickRecommended(long, 1, { maxCount: 4 }).length, 3, "Langkah 2 would go past the cap");
});

// "Langkah 2" pattern from a real video: a sentence end that is NOT the end of the thought ("Tapi ..." follows),
// a question that waits for its answer, and "Nah," opening the next point. Each cue is one 4s sentence.
const talk = [
  "Tapi ada hal kedua yang mesti dilakuin.",
  "Kita mesti menjalankan kampanye untuk mengingatkan publik.",
  "Undang-undang ini percuma karena enggak punya gigi.",
  "Kampanye itu harus dilakukan dan gua ngerti.",
  "Ada banyak banget yang mesti diperjuangkan.",
  "Kebebasan berpendapat juga mesti diperjuangkan.", // ends at 24s
  "Tapi kita juga punya ini.", // continues -> never cut before it
  "Apa iya kita mau bilang ini enggak perlu?", // question -> never cut after it
  "Perlu diperjuangkan oleh aktivis yang mendorong isu ini.", // ends at 36s
  "Nah, kalau kampanyenya jalan, semoga kita dapat undang-undang yang bagus.",
  "Bukan yang sekedar dijadikan alat dagangan.",
  "Itu harapan kita bersama.",
  "Sampai ketemu di video berikutnya.",
].map((text, i) => ({ start: i * 4, end: i * 4 + 4, text }));

test("TC-20: clip parts end where the speaker finishes the thought, read from the subtitles", () => {
  const sentences = buildSentences(talk);
  assert.strictEqual(sentences.length, talk.length);

  // Target 24s: the fixed cut would stop at 24s, right before "Tapi kita juga punya ini."
  const parts = splitAtThoughts(sentences, 0, 52, 24);
  assert.deepStrictEqual(parts[0], [0, 36], "ends after the answer, before 'Nah,' starts the next point");
  assert.ok(!parts.some(([, end]) => end === 24 || end === 32), "never before 'Tapi' or after an open question");
  assert.deepStrictEqual(parts.at(-1)![1], 52);

  // Mid-cue sentence ends count too: "... isu ini. Nah, kalau" splits inside the cue.
  const [s1, s2] = buildSentences([{ start: 0, end: 6, text: "mendorong isu ini. Nah, kalau" }]);
  assert.deepStrictEqual([s1.text, s2.text, s1.end], ["mendorong isu ini.", "Nah, kalau", 3.6]); // 3 of 5 words into a 6s cue

  // The cut keeps 0.3-1s of silence after the last word, but never runs into the next sentence.
  assert.strictEqual(cutAfter(10.2, 12, 60), 11);
  assert.strictEqual(cutAfter(10.8, 12.5, 60), 12);
  assert.strictEqual(cutAfter(10.8, 11.4, 60), 11);
  assert.strictEqual(cutAfter(10.2, 10.2, 60), 11, "back-to-back speech: only the unavoidable rounding up");
  assert.strictEqual(cutAfter(59.9, undefined, 60), 60);

  // End to end: Pass 1 re-cuts the fixed 24s chapter parts at the finished thought.
  const chapter = [{ start_time: 0, end_time: 52, title: "Langkah 2: kampanye publik" }];
  const result = buildPass1Analysis({
    title: "Kampanye",
    duration: 52,
    chapters: chapter,
    clips: buildClipsFromChapters(chapter, 52, 24),
    cues: talk,
    cutDuration: 24,
    topN: 1,
  });
  assert.deepStrictEqual([result.clips[0].clipStart, result.clips[0].clipEnd], [0, 36]);
});

test("TC-21: topic reasons skip filler words and internal scoring labels", () => {
  // "adalah", "bersama", "dijawab": filler or said once; "kampanye" is the real topic.
  const text = "Ini adalah pertanyaan yang mesti dijawab oleh kita bersama. Kampanye publik. Kampanye ini penting. Kita bersama.";
  const keywords = extractKeywords(text, 5, 2);
  assert.deepStrictEqual(keywords, ["kampanye"]);

  const chapter = [{ start_time: 0, end_time: 52, title: "Langkah 2: kampanye publik" }];
  const result = buildPass1Analysis({
    title: "Kampanye",
    duration: 52,
    chapters: chapter,
    clips: buildClipsFromChapters(chapter, 52, 24),
    cues: talk,
    cutDuration: 24,
    topN: 2,
  });
  for (const clip of result.clips) {
    assert.doesNotMatch(clip.reason!, /Clean sentence finish|Dense speech|adalah|bersama/);
  }
  assert.match(result.clips[0].reason!, /Topic: .*kampanye/);
});

test("TC-22: Gemini chapters are sanitized: valid times only, sorted, >= 30s apart, first at 0, contiguous", () => {
  assert.strictEqual(parseTimestamp("1:02:03"), 3723);
  assert.strictEqual(parseTimestamp("02:03"), 123);
  assert.strictEqual(parseTimestamp("12:3x"), null);
  assert.strictEqual(parseTimestamp(-4), null);

  const ai = sanitizeAiChapters(
    [
      { start: "00:05:00", title: "Second topic", summary: "Talks about B." },
      { start: "00:00:07", title: "Intro", summary: "Opens the show." },
      { start: "00:05:20", title: "Too close", summary: "x" }, // < 30s after 5:00
      { start: "nonsense", title: "Bad time", summary: "x" },
      { start: "00:09:50", title: "Too late", summary: "x" }, // inside the last 30s
      { start: "00:07:00", title: "  Third\n topic\u0007 ", summary: "Talks about C." },
      { start: "00:08:00", title: "", summary: "untitled" },
    ],
    600
  );
  assert.deepStrictEqual(ai, {
    chapters: [
      { start_time: 0, end_time: 300, title: "Intro" },
      { start_time: 300, end_time: 420, title: "Second topic" },
      { start_time: 420, end_time: 600, title: "Third topic" },
    ],
    summaries: ["Opens the show.", "Talks about B.", "Talks about C."],
  });
  assert.strictEqual(sanitizeAiChapters("not a list", 600), null);
  assert.strictEqual(sanitizeAiChapters([{ start: "0:00", title: "A", summary: "" }], 0), null);

  const prompt = transcriptForPrompt([
    { start: 0, end: 2, text: "hello there" },
    { start: 5, end: 7, text: "general\nkenobi" },
    { start: 16, end: 18, text: "next block" },
  ]);
  assert.strictEqual(prompt, "[00:00:00] hello there general kenobi\n[00:00:16] next block");
});

/** Detection with no creator chapters (heatmap tier), Gemini faked. */
function fakeAnalysis(
  aiChapters: unknown,
  ai: { domain?: string | null; moments?: unknown; captions?: unknown; transcript?: Array<{ start: number; end: number; text: string }> } = {},
  savedDir = mkdtempSync(join(tmpdir(), "clipper-analyses-")) // never the real data/analyses/
) {
  const detection = {
    videoId: "abcdefghijk",
    title: "Stream",
    duration: 600,
    source: "heatmap",
    clips: [
      { rank: 1, source: "heatmap", chapterTitle: "heatmap", peakTimestamp: 300, rawStart: 300, rawEnd: 600,
        clipStart: 285, clipEnd: 325, duration: 40, formattedRange: "00:04:45 - 00:05:25", hypeScore: 0.9 },
    ],
    context: { categories: [], tags: [], description: "", captionLanguages: [], heatmap: [] },
  };
  const calls: string[] = [];
  const gemini = {
    enabled: true,
    classifyDomain: async () => (calls.push("domain"), ai.domain ?? null),
    findMoments: async () => (calls.push("moments"), ai.moments ?? null),
    generateChapters: async () => (calls.push("chapters"), aiChapters),
    refine: async () => (calls.push("refine"), null),
    captionClips: async () => (calls.push("captions"), ai.captions ?? null),
  };
  const service = new AnalysisService(
    { detectHypeClips: async () => detection } as any,
    {} as any,
    { getCues: async () => null, transcribeVideo: async () => ai.transcript ?? null } as any,
    gemini as any,
    savedDir
  );
  return { service, calls, savedDir };
}

test("a pasted link is analyzed once: later pastes (and restarts) read data/analyses/, refresh fetches again", async () => {
  const chapters = sanitizeAiChapters([{ start: "0:00", title: "Intro", summary: "Opens." }, { start: "5:00", title: "Main", summary: "Talk." }], 600);
  const url = "https://youtu.be/abcdefghijk";
  const { service, calls, savedDir } = fakeAnalysis(chapters);
  const first = await service.analyze({ url, cutDuration: 40, domainOverride: null });
  assert.strictEqual(first.savedAt, undefined);
  const callsAfterFirst = calls.length;

  // A new service on the same folder = a server restart. Same link and settings: no detection, no Gemini.
  const restarted = fakeAnalysis(chapters, {}, savedDir);
  const again = await restarted.service.analyze({ url: "abcdefghijk", cutDuration: 40, domainOverride: null });
  assert.ok(again.savedAt && !Number.isNaN(Date.parse(again.savedAt)));
  assert.strictEqual(JSON.stringify({ ...again, savedAt: undefined }), JSON.stringify(first));
  assert.strictEqual(restarted.calls.length, 0);

  // Other settings are their own entry; refresh skips the saved one and overwrites it.
  await service.analyze({ url, cutDuration: "full", domainOverride: null });
  const refreshed = await restarted.service.analyze({ url, cutDuration: 40, domainOverride: null, refresh: true });
  assert.strictEqual(refreshed.savedAt, undefined);
  assert.ok(restarted.calls.length > 0);
  assert.ok(calls.length > callsAfterFirst);
});

test("no subtitle track: the Whisper transcript feeds scoring and is flagged for the caption note", async () => {
  const transcript = Array.from({ length: 60 }, (_, i) => ({ start: i * 10, end: i * 10 + 9, text: `Kalimat nomor ${i} tentang kasus ini.` }));
  const withWhisper = await fakeAnalysis(null, { transcript }).service.analyze({ url: "abcdefghijk", cutDuration: 40, domainOverride: null });
  assert.strictEqual(withWhisper.whisperCaptions, true);
  assert.ok(withWhisper.clips.every((c) => c.reason !== "No transcript available"));
  const without = await fakeAnalysis(null).service.analyze({ url: "abcdefghijk", cutDuration: 40, domainOverride: null });
  assert.strictEqual(without.whisperCaptions, false);
});

test("Whisper transcripts: saved .vtt is reused without transcribing; off without a model or for bad ids and long videos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clipper-transcripts-"));
  writeFileSync(join(dir, "abcdefghijk.vtt"), "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n Halo semua.\n\n00:00:03.000 --> 00:00:05.000\n Halo semua.\n");
  const service = new CaptionsService(dir, join(dir, "no-model.bin"));
  assert.strictEqual(service.whisperEnabled, false);
  // Whisper's repeated lines collapse into one cue (cleanCues).
  assert.deepStrictEqual(await service.transcribeVideo("abcdefghijk", 600), [{ start: 1, end: 5, text: "Halo semua." }]);
  assert.strictEqual(await service.transcribeVideo("zzzzzzzzzzz", 600), null);
  assert.strictEqual(await service.savedTranscript("../etc/pass"), null);
  const enabled = new CaptionsService(dir, join(dir, "abcdefghijk.vtt")); // any existing file turns Whisper on
  assert.strictEqual(await enabled.transcribeVideo("zzzzzzzzzzz", MAX_WHISPER_SECONDS + 1), null);
});

test("TC-22: a video without chapters gets Gemini chapters; Gemini failing keeps the heatmap result", async () => {
  const ai = sanitizeAiChapters(
    [
      { start: "0:00", title: "Intro", summary: "Opens the show." },
      { start: "5:00", title: "Main topic", summary: "The main discussion." },
    ],
    600
  );
  const { service, calls } = fakeAnalysis(ai);
  const result = await service.analyze({ url: "https://www.youtube.com/watch?v=abcdefghijk", cutDuration: 40, domainOverride: null });
  assert.strictEqual(result.source, "chapters");
  assert.strictEqual(result.chaptersBy, "gemini");
  assert.strictEqual(result.message, undefined);
  assert.deepStrictEqual(result.chapterSummaries.map((c) => c.summary), ["Opens the show.", "The main discussion."]);
  assert.ok(result.clips.length >= 2 && result.clips.every((c) => c.source === "chapters" && c.chapterIndex));
  // A different cut duration re-splits the same chapters without asking Gemini again.
  await service.analyze({ url: "https://www.youtube.com/watch?v=abcdefghijk", cutDuration: "full", domainOverride: null });
  assert.deepStrictEqual(calls.filter((c) => c === "chapters"), ["chapters"]);

  const failed = await fakeAnalysis(null).service.analyze({
    url: "https://www.youtube.com/watch?v=abcdefghijk",
    cutDuration: 40,
    domainOverride: null,
  });
  assert.strictEqual(failed.source, "heatmap");
  assert.strictEqual(failed.chaptersBy, null);
  assert.strictEqual(failed.clips[0].source, "heatmap");
});

test("TC-23: Gemini transcription cues are clamped to the clip, sorted, de-overlapped and single-line", () => {
  assert.deepStrictEqual(
    sanitizeTranscribedCues(
      [
        { start: 3, end: 5.5, text: "second\ncue" },
        { start: -1, end: 3.2, text: "first" },
        { start: 5, end: 5.1, text: "micro after overlap fix" },
        { start: 8, end: 12, text: "runs past the end" },
        { start: "x", end: 2, text: "bad time" },
        { start: 6, end: 7, text: "   " },
      ],
      10
    ),
    [
      { start: 0, end: 3.2, text: "first" },
      { start: 3.2, end: 5.5, text: "second cue" },
      { start: 8, end: 10, text: "runs past the end" },
    ]
  );
  assert.deepStrictEqual(sanitizeTranscribedCues({ cues: [] }, 10), []);

  // Sentence segments are split into <= 7-word cues; time is shared by character count.
  const split = sanitizeTranscribedCues([{ start: 1, end: 8, text: "aa bb cc dd ee ff gg hh ii jj kk ll mm nn" }], 10);
  assert.deepStrictEqual(split, [
    { start: 1, end: 4.5, text: "aa bb cc dd ee ff gg" },
    { start: 4.5, end: 8, text: "hh ii jj kk ll mm nn" },
  ]);
});

test("TC-23: no subtitle track + Gemini -> each clip is transcribed; a failed transcription only logs", async () => {
  const seen: Array<unknown> = [];
  const messages: string[] = [];
  const render = new RenderService(
    {
      hasLibass: async () => true,
      downloadAndCropClip: async (_u: string, _v: string, clip: any, _c: any, _s: any, captions: any) => {
        seen.push(captions.cues, await captions.transcribe(Buffer.from("aac"), clip.duration));
        return "/tmp/clip_1_x_part-1_20261126000000.mp4";
      },
    } as any,
    { saveRenderResult: async () => {} } as any,
    { getChannelTag: async () => "" } as any,
    {} as any,
    { getCues: async () => null, savedTranscript: async () => null } as any,
    { enabled: true, transcribeAudio: async () => null } as any
  );
  const clip = { rank: 1, source: "chapters", label: "Intro", peakTimestamp: 5, rawStart: 0, rawEnd: 10,
    clipStart: 0, clipEnd: 10, duration: 10, formattedRange: "00:00:00 - 00:00:10", hypeScore: 1 } as any;
  await render.renderSelectedClips("abcdefghijk", "Video", [clip], "blur_bg", (e) => messages.push(e.message), {
    ...DEFAULT_CAPTION_STYLE,
  });
  assert.deepStrictEqual(seen, [null, null]);
  assert.ok(messages.some((m) => /Gemini will transcribe each clip/.test(m)));
  assert.ok(messages.some((m) => /could not transcribe this clip/.test(m)));
});

const domainOf = (title: string, categories: string[], tags: string[], transcript: string) =>
  classifyDomain({ title, categories, tags, description: "", chapterTitles: [] }, transcript).domain;
const say = (text: string, times: number) => Array(times).fill(text).join(" ");

test("TC-24: Auto domain follows the category and the main topic, not money words said in passing", () => {
  // Before 2026-11-26 the first and third were "finance" (generic money words, weak category weight).
  assert.strictEqual(
    domainOf("Persija vs Persib 2-1 Highlights Liga 1", ["Sports"], [],
      say("umpan silang dari kiri tendangan keras dan penyelamatan kiper luar biasa", 40) + say(" harga transfer 20 miliar gaji 1 juta", 3)),
    "sports"
  );
  assert.strictEqual(
    domainOf("Elden Ring blind run ep 5", ["Gaming"], [], say("okay so the main thing here is we need to dodge this attack", 40)),
    "games"
  );
  assert.strictEqual(
    domainOf("Ngobrol santai bareng Raditya", ["People & Blogs"], ["podcast"], say("jadi gue tuh dulu kerja gaji 5 juta terus duit habis", 40)),
    "podcast_talk"
  );
  // A real investing talk is still finance, and News & Politics is its own domain.
  assert.strictEqual(
    domainOf("Investasi saham buat pemula | podcast", ["People & Blogs"], [], say("beli saham yang bagi dividen jangan trading harian", 40)),
    "finance"
  );
  assert.strictEqual(domainOf("Revisi UU Polri, kenapa percuma?", ["News & Politics"], [], say("undang undang ini dibahas dpr", 20)), "news");
});

test("TC-25: Gemini moments are validated, de-duplicated and cut to the domain's window", () => {
  const moments = sanitizeAiMoments(
    [
      { time: "00:23:10", label: "Gol Marselino 23'", description: "Header from a corner.", score: 95 },
      { time: "00:23:20", label: "Replay of the goal", description: "Same goal again.", score: 70 }, // same event
      { time: "00:00:05", label: "Kick off\n", description: "", score: 150 },
      { time: "02:00:00", label: "Past the end", description: "", score: 80 },
      { time: "nope", label: "Bad time", description: "", score: 80 },
      { time: "00:10:00", label: "   ", description: "", score: 80 },
    ],
    3000
  );
  assert.deepStrictEqual(moments, [
    { time: 5, label: "Kick off", description: "", score: 100 },
    { time: 1390, label: "Gol Marselino 23'", description: "Header from a corner.", score: 95 },
  ]);
  const clips = buildMomentClips(moments!, 3000, DOMAIN_RUBRICS.sports.moment!);
  assert.deepStrictEqual(clips.map((c) => [c.clipStart, c.clipEnd, c.source, c.chapterTitle, c.clipScore]), [
    [0, 25, "moments", "Kick off", 100],
    [1375, 1410, "moments", "Gol Marselino 23'", 95],
  ]);
  assert.strictEqual(sanitizeAiMoments("x", 3000), null);
});

test("TC-26: sports/games use moments, never Gemini chapters or parts", async () => {
  const url = "https://www.youtube.com/watch?v=abcdefghijk";
  const moments = sanitizeAiMoments(
    [
      { time: "00:02:00", label: "Great save", description: "Keeper tips it over.", score: 80 },
      { time: "00:05:00", label: "Gol 5'", description: "Low finish.", score: 92 },
    ],
    600
  );
  const { service, calls } = fakeAnalysis(null, { domain: "sports", moments: { summary: "A 2-1 win.", moments } });
  const result = await service.analyze({ url, cutDuration: 40, domainOverride: null });
  assert.strictEqual(result.taxonomy?.domain, "sports");
  assert.strictEqual(result.source, "moments");
  assert.strictEqual(result.videoSummary, "A 2-1 win.");
  assert.strictEqual(result.scoredBy, "gemini");
  assert.deepStrictEqual(result.recommendedClips.map((c) => [c.label, c.clipStart, c.clipEnd, c.rank]), [
    ["Great save", 105, 140, 1],
    ["Gol 5'", 285, 320, 2],
  ]);
  assert.deepStrictEqual(calls, ["domain", "moments"], "no chapters, no text refinement");

  // Gemini finds nothing: the heatmap peak (300s) is re-cut to the sports window, still no chapters.
  const fallback = fakeAnalysis(null, { domain: "sports", moments: null });
  const peaks = await fallback.service.analyze({ url, cutDuration: 40, domainOverride: null });
  assert.strictEqual(peaks.source, "heatmap");
  assert.deepStrictEqual(peaks.clips.map((c) => [c.clipStart, c.clipEnd, c.chapterIndex]), [[285, 320, undefined]]);
  assert.ok(!fallback.calls.includes("chapters"));

  // A manual override wins over Gemini's domain and skips the domain call.
  const games = fakeAnalysis(null, { domain: "sports", moments: null });
  const g = await games.service.analyze({ url, cutDuration: 40, domainOverride: "games" });
  assert.strictEqual(g.taxonomy?.domain, "games");
  // Games: ~1 minute (20s before, 40s after without a transcript) and a hook around the peak.
  assert.deepStrictEqual(g.clips.map((c) => [c.clipStart, c.clipEnd, c.hookStart, c.hookEnd]), [[280, 340, 297, 305]]);
  assert.ok(!games.calls.includes("domain"));
});

test("withModelFallback moves to the next model on 503/404/429 and stops on other errors", async () => {
  const { withModelFallback } = await import("../src/modules/analysis/gemini.service.js");
  const fail = (status: number) => Object.assign(new Error(`status ${status}`), { status });
  const tried: string[] = [];
  const answer = await withModelFallback(["a", "b", "c", "d"], async (m) => {
    tried.push(m);
    if (m === "a") throw fail(503);
    if (m === "b") throw fail(404);
    if (m === "c") throw fail(429);
    return `ok:${m}`;
  });
  assert.equal(answer, "ok:d");
  assert.deepEqual(tried, ["a", "b", "c", "d"]);

  tried.length = 0;
  await assert.rejects(withModelFallback(["a", "b"], async (m) => (tried.push(m), Promise.reject(fail(400)))), /status 400/);
  assert.deepEqual(tried, ["a"]);
  await assert.rejects(withModelFallback(["a", "b"], async () => Promise.reject(fail(503))), /status 503/);
});

test("TC-27: game moments run ~1 minute, end when the talk is done, and carry a hook", () => {
  // Event at 100s. Speech: a sentence every 5s; the one ending at 145s is followed by "tapi" (not finished),
  // the one ending at 150s is followed by a 2s pause and "Nah" (a new point): the clip should end there.
  const texts: Record<number, string> = { 140: "Gila banget tadi itu.", 145: "Tapi gue belum selesai ngomong,", 150: "Oke itu dia clutch nya." };
  const cues = Array.from({ length: 30 }, (_, i) => {
    const start = 70 + i * 5;
    const text = texts[start] ?? (start === 145 ? "" : `Kalimat nomor ${i} di sini.`);
    return { start, end: start + (start === 150 ? 3 : 4.5), text };
  }).filter((c) => c.text);
  cues.push({ start: 155, end: 158, text: "Nah sekarang ronde berikutnya." });
  const sentences = buildSentences(cues.sort((a, b) => a.start - b.start));
  const peak = buildMomentClips([{ time: 100, label: "Clutch", description: "", score: 90 }], 600, DOMAIN_RUBRICS.games.moment!)[0];
  assert.deepStrictEqual([peak.clipStart, peak.clipEnd], [80, 140]);

  const fitted = fitMoment(peak, sentences, DOMAIN_RUBRICS.games.moment!, 600);
  assert.ok(fitted.clipEnd >= 130 && fitted.clipEnd <= 160, `ends 30-60s after the event, got ${fitted.clipEnd}`);
  assert.ok(fitted.clipEnd - fitted.clipStart >= 50, "about a minute");
  assert.deepStrictEqual([fitted.hookStart, fitted.hookEnd], [97, 105], "default hook around the peak");

  // Gemini's hook is kept (inside the clip); no transcript keeps the plain window.
  const withHook = sanitizeAiMoments([{ time: "00:01:40", label: "Lucu", description: "", score: 80, hookStart: "00:01:42", hookEnd: "00:01:48" }], 600)!;
  assert.deepStrictEqual([withHook[0].hookStart, withHook[0].hookEnd], [102, 108]);
  const plain = fitMoment(buildMomentClips(withHook, 600, DOMAIN_RUBRICS.games.moment!)[0], [], DOMAIN_RUBRICS.games.moment!, 600);
  assert.deepStrictEqual([plain.clipStart, plain.clipEnd, plain.hookStart, plain.hookEnd], [80, 140, 102, 108]);
  // A 40s "hook" is not a hook.
  assert.strictEqual(sanitizeAiMoments([{ time: "100", label: "x", description: "", score: 1, hookStart: "90", hookEnd: "130" }], 600)![0].hookStart, undefined);
  // Sports has no hook and keeps its fixed window.
  const goal = fitMoment(peak, sentences, DOMAIN_RUBRICS.sports.moment!, 600);
  assert.strictEqual(goal.hookStart, undefined);
});

test("TC-28: the hook is validated at the render boundary and played before the clip", () => {
  assert.deepStrictEqual(validHook({ clipStart: 80, clipEnd: 140, hookStart: 78.4, hookEnd: 84.2 }), { hookStart: 80, hookEnd: 85 });
  assert.strictEqual(validHook({ clipStart: 80, clipEnd: 140, hookStart: "1;rm", hookEnd: 90 }), null);
  assert.strictEqual(validHook({ clipStart: 80, clipEnd: 140, hookStart: 90, hookEnd: 130 }), null);
  const dto = parseRenderDto({
    videoId: "abcdefghijk",
    clips: [
      { rank: 1, clipStart: 80, clipEnd: 140, hookStart: 97, hookEnd: 105 },
      { rank: 2, clipStart: 200, clipEnd: 260, hookStart: "[v]x", hookEnd: 205 },
    ],
  });
  assert.deepStrictEqual([dto.clips[0].hookStart, dto.clips[0].hookEnd], [97, 105]);
  assert.ok(!("hookStart" in dto.clips[1]) && !("hookEnd" in dto.clips[1]));

  const frame = { width: 1281, height: 720 };
  const args = buildVideoFilterArgs("blur_bg", "clip_1.ass", { start: 17, end: 25, input: "raw.mp4", frame });
  // The hook is a second input of the same file (no split: ffmpeg 5.1 queued every frame before the hook).
  assert.deepStrictEqual(args.slice(0, 6), ["-ss", "17", "-t", "8", "-i", "raw.mp4"]);
  const graph = args[7];
  assert.ok(!graph.includes("split"));
  assert.ok(graph.includes("[bg1][fg1]overlay=(W-w)/2:(H-h)/2,setpts=PTS+17/TB,ass=clip_1.ass,setpts=PTS-STARTPTS,setsar=1[hv]"), "captions aligned to the clip");
  assert.ok(graph.includes("[bg][fg]overlay=(W-w)/2:(H-h)/2,ass=clip_1.ass,setpts=PTS-STARTPTS,setsar=1[vm]"));
  // Hook, then 0.5s of color bars with a 1 kHz beep (the TV channel-switch look), then the clip.
  assert.ok(graph.includes("smptehdbars=size=1080x1920:rate=30:duration=0.5"));
  assert.ok(graph.includes("sine=frequency=1000:sample_rate=48000:duration=0.5"));
  assert.ok(graph.endsWith("[hv][ha][bars][beep][vm][am]concat=n=3:v=1:a=1[vo][ao]"));
  assert.deepStrictEqual(args.slice(8), ["-map", "[vo]", "-map", "[ao]"]);
  const original = buildVideoFilterArgs("original", undefined, { start: 1, end: 4, input: "raw.mp4", frame })[7];
  assert.ok(original.startsWith("[1:v]scale=trunc(iw/2)*2") && original.includes("smptehdbars=size=1280x720"));
});

test("TC-29: every clip gets a ready-to-post caption (Gemini's when grounded, else a fallback)", () => {
  // Fallback: clip title, domain hashtag, two topic keywords, #shorts.
  assert.strictEqual(
    buildPostCaption({ label: "Langkah 2: kampanye publik (Part 1/2)", videoTitle: "UU Polri", domain: "news", keywords: ["kampanye", "uu", "pub-lik", "dpr"] }),
    "Langkah 2: kampanye publik (Part 1/2) #news #kampanye #publik #shorts"
  );
  assert.strictEqual(buildPostCaption({ videoTitle: "Valorant funny moments", domain: "games", keywords: [] }), "Valorant funny moments #gaming #shorts");
  assert.strictEqual(cleanPostCaption("Gila!\nclutch 1v4 #shorts"), "Gila! clutch 1v4 #shorts");
  assert.strictEqual(cleanPostCaption(42), undefined);
  assert.strictEqual(cleanPostCaption("   "), undefined);
  assert.strictEqual(cleanPostCaption("x".repeat(500))!.length, 300);

  // Gemini moment captions are cleaned and land on the clip.
  const [moment] = buildMomentClips(
    sanitizeAiMoments([{ time: "00:01:00", label: "Ace", description: "", score: 90, caption: "Satu lawan lima?!\n#valorant #shorts" }], 600)!,
    600,
    DOMAIN_RUBRICS.games.moment!
  );
  assert.strictEqual(moment.postCaption, "Satu lawan lima?! #valorant #shorts");

  // Pass 1 gives every candidate a caption.
  const result = buildPass1Analysis({
    title: "Investing 101",
    duration: 160,
    chapters,
    clips: buildClipsFromChapters(chapters, 160, 40),
    cues,
    topN: 1,
  });
  assert.ok(result.clips.every((c) => c.postCaption?.endsWith("#shorts")));

  // Refinement: a grounded caption replaces Pass 1's; one citing a number not in the source does not.
  const kg = buildKnowledgeGraph({
    title: "Investing 101",
    description: "",
    taxonomy: { domain: "finance", subTopic: "", overridden: false },
    chapters,
    chapterKeywords: [[], []],
    cues,
  });
  const refined = applyRefinement(
    { subTopic: "", videoSummary: "", chapterSummaries: [], clips: result.clips, recommendedClips: [] },
    {
      clips: [
        { id: 0, clipScore: 90, clipStart: 0, clipEnd: 40, reason: "Clear", caption: "Dividen itu apa sih? #saham #shorts" },
        { id: 2, clipScore: 85, clipStart: 80, clipEnd: 120, reason: "Fun", caption: "Untung 9000% dalam sehari #shorts" },
      ],
    },
    kg,
    { topN: 2, videoDuration: 160 }
  );
  const byStart = new Map(refined.recommendedClips.map((c) => [c.clipStart, c.postCaption]));
  assert.strictEqual(byStart.get(0), "Dividen itu apa sih? #saham #shorts");
  assert.strictEqual(byStart.get(80), result.clips[2].postCaption);
  // Part 2 of chapter 1 (not returned by Gemini) keeps its title but borrows the chapter's Gemini hashtags.
  const part2 = refined.recommendedClips.find((c) => c.chapterIndex === 1 && c.partNumber === 2);
  assert.strictEqual(part2?.postCaption, `${part2?.label} #saham #shorts`);
  assert.ok(refined.rejected.includes("9000"));

  // Render boundary: cleaned, non-strings dropped.
  const dto = parseRenderDto({
    videoId: "abcdefghijk",
    clips: [
      { rank: 1, clipStart: 0, clipEnd: 40, postCaption: "Line one\nline two #shorts" },
      { rank: 2, clipStart: 40, clipEnd: 80, postCaption: { evil: true } },
    ],
  });
  assert.strictEqual(dto.clips[0].postCaption, "Line one line two #shorts");
  assert.ok(!("postCaption" in dto.clips[1]));
});

test("TC-31: talk/entertainment parts run 1-2 minutes and open with their strongest seconds (dip to black)", async () => {
  // No cutDurationSeconds in the request -> the domain's default part length.
  assert.strictEqual(parseAnalyzeDto({ url: "x" }).cutDuration, undefined);

  // Hook: whole sentences, 6-13s, not the clip's first 5s; a question with topic words beats filler.
  const talkCues = [
    { start: 100, end: 104, text: "Halo semua, selamat datang." }, // inside the first 5s: never the hook
    { start: 106, end: 110, text: "Jadi kemarin gue ke pasar." },
    { start: 110, end: 114, text: "Terus ya biasa aja sih." },
    { start: 120, end: 124, text: "Gaji 15 juta tapi makan pakai paylater?" },
    { start: 124, end: 128, text: "Ternyata ini alasannya, cicilan paylater numpuk!" },
    { start: 130, end: 134, text: "Oke lanjut." },
  ];
  const clip = { ...buildClipsFromChapters([{ start_time: 100, end_time: 190, title: "Paylater" }], 190, 90)[0] };
  const hook = pickTalkHook(clip, buildSentences(talkCues), ["paylater", "gaji", "cicilan"], []);
  assert.deepStrictEqual(hook, { hookStart: 120, hookEnd: 129 });
  // No transcript: the hottest Most Replayed point inside the clip, +-5s.
  assert.deepStrictEqual(
    pickTalkHook(clip, [], [], [{ start_time: 150, end_time: 156, value: 0.9 }, { start_time: 100, end_time: 104, value: 1 }]),
    { hookStart: 148, hookEnd: 158 }
  );
  assert.strictEqual(pickTalkHook(clip, [], [], []), null);

  // Pass 1 in a hook domain marks every part with a hook and the blackout transition.
  const pass1 = buildPass1Analysis({
    title: "Ngobrol paylater",
    duration: 190,
    chapters: [{ start_time: 100, end_time: 190, title: "Paylater" }],
    clips: [clip],
    cues: talkCues,
    taxonomy: { domain: "podcast_talk", subTopic: "", overridden: false },
    cutDuration: 80,
    topN: 1,
  });
  assert.ok(pass1.clips.every((c) => c.hookTransition === "blackout" && c.hookStart !== undefined));
  // Finance, podcast/talk and entertainment get these; news, education, tech keep 40s parts without hooks.
  assert.deepStrictEqual(
    Object.entries(DOMAIN_RUBRICS).filter(([, r]) => r.hook === "blackout").map(([d, r]) => [d, r.partSeconds]),
    [["finance", 80], ["podcast_talk", 80], ["entertainment", 80]]
  );

  // Service: a podcast heatmap peak (300s) becomes an 80s window (30s before, 50s after), not 40s.
  const { service } = fakeAnalysis(null, { domain: "podcast_talk" });
  const result = await service.analyze({ url: "https://www.youtube.com/watch?v=abcdefghijk", domainOverride: null });
  assert.strictEqual(result.taxonomy?.domain, "podcast_talk");
  assert.deepStrictEqual(result.clips.map((c) => [c.clipStart, c.clipEnd]), [[270, 350]]);

  // Render: blackout = the hook fades to black, 0.2s of black and silence, the clip fades in.
  const args = buildVideoFilterArgs("blur_bg", undefined, { start: 20, end: 29, input: "raw.mp4", frame: { width: 1920, height: 1080 }, transition: "blackout" });
  const graph = args[7];
  assert.ok(graph.includes(",setsar=1,fade=t=out:st=8.75:d=0.25[hv]"));
  assert.ok(graph.includes("color=c=black:s=1080x1920:r=30:d=0.2,setsar=1[blk]"));
  assert.ok(graph.includes(",setsar=1,fade=t=in:st=0:d=0.3[vm]"));
  assert.ok(graph.includes("aevalsrc=exprs='0.8*(2*random(0)-1)*(exp(-t*350)+0.6*exp(-(t-0.06)*450)*gte(t\\,0.06))':s=48000:d=0.2,highpass=f=1500"), "shutter click in the black");
  assert.ok(graph.endsWith("[hv][ha][blk][sil][vm][am]concat=n=3:v=1:a=1[vo][ao]") && !graph.includes("smptehdbars"));
  // The transition is allowlisted at the render boundary (it picks a filter-graph branch).
  const dto = parseRenderDto({
    videoId: "abcdefghijk",
    clips: [
      { rank: 1, clipStart: 100, clipEnd: 190, hookStart: 120, hookEnd: 129, hookTransition: "blackout" },
      { rank: 2, clipStart: 100, clipEnd: 190, hookStart: 120, hookEnd: 129, hookTransition: "x;rm" },
      { rank: 3, clipStart: 100, clipEnd: 190, hookTransition: "blackout" },
    ],
  });
  assert.deepStrictEqual(dto.clips.map((c) => c.hookTransition), ["blackout", undefined, undefined]);
});

test("TC-32: every recommended clip gets Gemini's caption and hook, checked like other Gemini text", async () => {
  // Refinement failed: one follow-up request captions the recommended clips.
  const { service, calls } = fakeAnalysis(null, {
    domain: "podcast_talk",
    captions: [{ id: 0, caption: "Gaji gede tapi tabungan nol? #keuangan #shorts" }, { id: 7, caption: "unknown id" }],
  });
  const result = await service.analyze({ url: "https://www.youtube.com/watch?v=abcdefghijk", domainOverride: null });
  assert.ok(calls.includes("refine") && calls.includes("captions"));
  assert.strictEqual(result.recommendedClips[0].postCaption, "Gaji gede tapi tabungan nol? #keuangan #shorts");

  // The answers are untrusted: ungrounded numbers drop the caption; hooks only inside the clip, only with a transition.
  const kg = buildKnowledgeGraph({
    title: "Ngobrol gaji",
    description: "",
    taxonomy: { domain: "podcast_talk", subTopic: "", overridden: false },
    chapters: [],
    chapterKeywords: [],
    cues: [{ start: 0, end: 1, text: "gaji 15 juta" }],
  });
  const base = { ...buildClipsFromChapters([{ start_time: 100, end_time: 190, title: "Gaji" }], 190, 90)[0], postCaption: "fallback #shorts" };
  const clips = [
    { ...base, hookTransition: "blackout" as const, hookStart: 110, hookEnd: 118 },
    { ...base, hookTransition: "blackout" as const },
    { ...base },
  ];
  const applied = applyClipCaptions(
    clips,
    [
      { id: 0, caption: "Gaji 15 juta habis ke mana?\n#shorts", hookStart: 150, hookEnd: 161.5 },
      { id: 1, caption: "Untung 9000% #shorts", hookStart: 20, hookEnd: 30 },
      { id: 2, caption: "Gaji 15 juta #shorts", hookStart: 150, hookEnd: 160 },
    ],
    kg
  );
  assert.deepStrictEqual(applied.clips.map((c) => [c.postCaption, c.hookStart, c.hookEnd]), [
    ["Gaji 15 juta habis ke mana? #shorts", 150, 162],
    ["fallback #shorts", undefined, undefined],
    ["Gaji 15 juta #shorts", undefined, undefined],
  ]);
  assert.ok(applied.rejected.includes("9000"));
});

test("TC-33: hook headline = post caption without hashtags, over a dark gradient, burned into the hook only", () => {
  const text = hookTitleText("Gaji 15 juta tapi makan harus pakai paylater!! Ternyata ini alasannya.. #paylater #shorts 🔥");
  // Letters and numbers only, like the burned-in captions; part markers from chapter-title captions dropped.
  assert.strictEqual(text, "GAJI 15 JUTA TAPI MAKAN HARUS PAKAI PAYLATER TERNYATA INI ALASANNYA");
  assert.strictEqual(hookTitleText("AI: Bubble atau Peluang? (Part 1/3) #finance"), "AI BUBBLE ATAU PELUANG");
  assert.strictEqual(hookTitleText("Rp 15.000/hari, anak-anak suka (part 2 of 4)"), "RP 15.000 HARI ANAK-ANAK SUKA");
  assert.deepStrictEqual(wrapWords("AB CD EF", 5), ["AB CD", "EF"]);
  const ass = buildHookTitleAss(text, 11);
  const dialogue = ass.split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.strictEqual(dialogue.length, 4, "gradient over the video's bottom edge, dark text area, gold glow, headline");
  assert.ok(dialogue.every((l) => l.includes(",0:00:00.00,0:00:11.00,")), "shown from the first frame to the end of the hook");
  assert.ok(!ass.includes("\\fad"), "no fade-in: frame 1 (the cover) shows the headline");
  assert.ok(dialogue[2].includes("\\c&H003A4D&"), "warm gold glow at the bottom");
  // Above the bottom 19% (y 1555) like the user's reference: the platforms' caption and buttons sit there
  // (was 40px off the bottom, centered at 1728). This 4-line headline reaches over the video, ending at 1555.
  assert.ok(dialogue[3].includes("{\\an5\\pos(540,1371)}"));
  // The solid dark area starts at the headline's top; the soft gradient 10% of the height above that.
  assert.ok(dialogue[0].includes("\\pos(-300,1085)"));
  assert.ok(ass.includes("Style: Hook,Arial Narrow,80,"), "condensed bold like the reference");
  // A tall headline (5 lines + the channel pill) reaches over the video: the solid dark area moves up with it.
  const tall = buildHookTitleAss(hookTitleText("AI bisa bobol Bitcoin di masa depan? Simak bahaya keamanan siber yang mengintai aset digital kita."), 11, undefined, "@nizarmonza")
    .split("\n").filter((l) => l.startsWith("Dialogue:"));
  const tallY = (l: string) => Number(/\\pos\(-?\d+,(\d+)\)/.exec(l)![1]);
  assert.strictEqual(tallY(tall[1]), 1055, "solid dark area starts at the headline's top");
  assert.ok(tallY(tall[5]) + 37 <= 1555, "the channel pill stays above the bottom 19%");
  const lines = dialogue[3].split(",,").pop()!.replace(/^\{[^}]*\}/, "").split("\\N");
  assert.ok(lines.length >= 3 && lines.length <= 5);
  // The second-to-last line is yellow, like the reference ("HARUS PAKE PAYLATER!!" above "TERNYATA INI ALASANNYA..").
  assert.ok(lines[lines.length - 2].startsWith("{\\c&H00D4FF&}") && !lines[lines.length - 1].includes("D4FF"));

  // Only the hook chain gets the headline; the clip chain keeps just the captions.
  const graph = buildVideoFilterArgs("blur_bg", "c.ass", { start: 20, end: 31, input: "raw.mp4", frame: { width: 1920, height: 1080 }, transition: "blackout", titleAss: "c_hook.ass" })[7];
  // The hook video keeps the top 80% (1536px, cut from y=96) and the rest is black for the headline.
  assert.ok(graph.includes(",setpts=PTS+20/TB,crop=1080:1536:0:96,pad=1080:1920:0:0:black,ass=c.ass,setpts=PTS-STARTPTS,setsar=1,ass=c_hook.ass,fade=t=out"));
  assert.strictEqual(graph.split("c_hook.ass").length - 1, 1);
  // The hook's own captions file is top-aligned (alignment 8, MarginV from the top), away from the headline below.
  const top = buildClipAssFile([{ start: 0, end: 1, text: "hi" }], { ...DEFAULT_CAPTION_STYLE, marginBottom: 170 }, undefined, 8);
  assert.ok(/^Style: Default,.*,2,8,80,80,170,1$/m.test(top));
  // With its own captions file, the hook uses it and the clip keeps c.ass.
  const raised = buildVideoFilterArgs("center", "c.ass", { start: 20, end: 31, input: "raw.mp4", frame: { width: 1920, height: 1080 }, titleAss: "c_hook.ass", captionsAss: "c_hookcap.ass" })[7];
  assert.ok(raised.startsWith("[1:v]") && raised.includes(",ass=c_hookcap.ass,setpts=PTS-STARTPTS,setsar=1,ass=c_hook.ass[hv]"));
  assert.ok(raised.includes(",ass=c.ass,setpts=PTS-STARTPTS,setsar=1[vm]"));
});

test("TC-35: the source channel is credited: a yellow pill under the hook headline, else at the top of the clip", () => {
  assert.strictEqual(channelTagText("@Suliselalu", "Suli Selalu"), "@Suliselalu");
  // No handle: the channel's own name, never a made-up handle; junk -> "".
  assert.strictEqual(channelTagText("UCabc123", "Suli {Selalu}"), "Suli {Selalu}");
  assert.strictEqual(channelTagText(undefined, undefined), "");
  const text = "GAJI 15 JUTA TAPI MAU MAKAN HARUS PAKE PAYLATER!! TERNYATA INI ALASANNYA..";
  const plain = buildHookTitleAss(text, 11).split("\n").filter((l) => l.startsWith("Dialogue:"));
  const tagged = buildHookTitleAss(text, 11, undefined, "Suli {Selalu}").split("\n").filter((l) => l.startsWith("Dialogue:"));
  assert.strictEqual(tagged.length, plain.length + 2, "pill + its text");
  const [pill, label] = tagged.slice(-2);
  assert.ok(pill.includes("\\p1") && pill.includes("\\c&H00D4FF&") && / b /.test(pill), "yellow rounded pill");
  assert.ok(label.endsWith("\\c&H000000&}Suli \\{Selalu\\}"), "black text, YouTube text escaped");
  // Headline moves up to make room; the pill sits below it, inside the frame.
  const y = (l: string) => Number(/\\pos\(540,(\d+)\)/.exec(l)![1]);
  assert.ok(y(tagged[3]) < y(plain[3]) && y(pill) > y(tagged[3]) && y(pill) + 37 <= 1555);
  assert.strictEqual(y(pill), y(label));

  // Clips without a headline: a smaller pill at the top of the captions file, for the whole clip, above the captions.
  const cues = [{ start: 0, end: 1, text: "hi" }];
  assert.ok(!buildClipAssFile(cues, DEFAULT_CAPTION_STYLE).includes("\\p1"), "no credit unless asked");
  const credited = buildClipAssFile(cues, DEFAULT_CAPTION_STYLE, undefined, 2, { tag: "@Suliselalu", duration: 72 }).split("\n");
  const [cPill, cLabel] = credited.filter((l) => l.includes("\\an5"));
  assert.ok(cPill.startsWith("Dialogue: 5,0:00:00.00,0:01:12.00,") && cPill.includes("\\c&H00D4FF&"));
  assert.ok(cLabel.startsWith("Dialogue: 6,") && cLabel.endsWith("}@Suliselalu"));
  assert.ok(y(cPill) > 170 && y(cPill) < 260, "just below the platform's top bar");
  // No captions at all: the file holds only the credit.
  assert.strictEqual(buildClipAssFile([], DEFAULT_CAPTION_STYLE, undefined, 2, { tag: "@x", duration: 5 }).split("\n").filter((l) => l.startsWith("Dialogue:")).length, 2);
});

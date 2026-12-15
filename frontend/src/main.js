// Application State
let selectedCropMode = "smart";
let selectedDomainOverride = null; // null = auto-detected domain
let currentInspectionData = null; // AnalyzeResult from /api/v1/videos/analyze
let debounceTimer = null;
let activeAbortController = null;
let currentEventSource = null;
let savedVideosList = [];
const captionStyle = {
  enabled: true,
  language: "en",
  fontFamily: "Neue Montreal",
  fontSize: 80,
  primaryColorHex: "#FFFFFF",
  outlineColorHex: "#000000",
  outlineWidth: 5,
  marginBottom: 700,
};

// DOM Elements
const clipForm = document.getElementById("clip-form");
const urlInput = document.getElementById("url-input");
const clearInputBtn = document.getElementById("clear-input-btn");
const inputSpinner = document.getElementById("input-inspect-spinner");

const cropChips = document.querySelectorAll(".crop-chip");

const previewSection = document.getElementById("preview-section");
const previewVideoTitle = document.getElementById("preview-video-title");
const previewSourceBadge = document.getElementById("preview-source-badge");
const previewDurationBadge = document.getElementById("preview-duration-badge");
const renderBtn = document.getElementById("render-btn");
const selectedClipsCount = document.getElementById("selected-clips-count");
const totalSegmentsCount = document.getElementById("total-segments-count");
const masterSelectAll = document.getElementById("master-select-all");
const recommendedSelectAll = document.getElementById("recommended-select-all");
const checklistItems = document.getElementById("checklist-items");
const previewEmptyState = document.getElementById("preview-empty-state");
const analysisBody = document.getElementById("analysis-body");
const domainSelect = document.getElementById("domain-select");
const scoredByBadge = document.getElementById("scored-by-badge");
const savedBadge = document.getElementById("saved-badge");
const reanalyzeBtn = document.getElementById("reanalyze-btn");
const videoSummaryEl = document.getElementById("video-summary");
const chapterSummariesDetails = document.getElementById("chapter-summaries-details");
const chapterSummariesCount = document.getElementById("chapter-summaries-count");
const chapterSummariesList = document.getElementById("chapter-summaries");
const recommendedItems = document.getElementById("recommended-items");
const allPartsTitle = document.getElementById("all-parts-title");

const captionEnabledInput = document.getElementById("caption-enabled");
const captionNote = document.getElementById("caption-note");
const captionLanguageSelect = document.getElementById("caption-language");
const captionFontSelect = document.getElementById("caption-font");
const sizeChips = document.querySelectorAll(".size-chip");
const colorSwatches = document.querySelectorAll(".swatch");
const customColorInput = document.getElementById("caption-custom-color");
const captionPreviewText = document.getElementById("caption-preview-text");

const progressSection = document.getElementById("progress-section");
const progressStageTitle = document.getElementById("progress-stage-title");
const progressDetailMessage = document.getElementById("progress-detail-message");
const progressPercentage = document.getElementById("progress-percentage");
const progressBarFill = document.getElementById("progress-bar-fill");
const logConsole = document.getElementById("log-console");
const retryRow = document.getElementById("retry-row");
const retryBtn = document.getElementById("retry-btn");
let lastRenderClips = []; // clips sent in the latest render, for Retry
let lastRenderMeta = null; // { videoId, title, cropMode }

const resultsSection = document.getElementById("results-section");
const resultVideoTitle = document.getElementById("result-video-title");
const resultSourceBadge = document.getElementById("result-source-badge");
const resultClipsCountBadge = document.getElementById("result-clips-count-badge");
const resultYtLink = document.getElementById("result-yt-link");
const clipsGrid = document.getElementById("clips-grid");

const historySection = document.getElementById("history-section");
const historyGrid = document.getElementById("history-grid");
const historyEmpty = document.getElementById("history-empty");
const savedCount = document.getElementById("saved-count");
const clearLibraryBtn = document.getElementById("clear-library-btn");
const deleteGroupBtn = document.getElementById("delete-group-btn");
let shownVideo = null; // the video whose clips the results section shows
const viewHistoryBtn = document.getElementById("view-history-btn");

// Format seconds to HH:MM:SS
function formatSeconds(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, "0")).join(":");
}

// navigator.clipboard only exists on https/localhost; plain http (another machine on the LAN) needs execCommand.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

// Hook: a few seconds of the clip replayed at its start as a preview (games).
function hookPill(clip) {
  if (typeof clip.hookStart !== "number" || typeof clip.hookEnd !== "number") return "";
  return `<span class="calculated-cut-pill" title="Played first as a preview, then the full clip">Hook: ${formatSeconds(clip.hookStart)} (${clip.hookEnd - clip.hookStart}s)</span>`;
}

// Checklist rows: the hook pill doubles as a switch, so each clip renders with or without its hook. Keyed by
// moment, so the same clip in Recommended and in All parts shares one switch.
const hooklessMoments = new Set();

function hookToggle(clip) {
  if (typeof clip.hookStart !== "number" || typeof clip.hookEnd !== "number") return "";
  const on = !hooklessMoments.has(momentKey(clip));
  return `<button type="button" class="calculated-cut-pill hook-toggle" data-moment="${escapeHtml(momentKey(clip))}" aria-pressed="${on}"
    data-on="Hook: ${formatSeconds(clip.hookStart)} (${clip.hookEnd - clip.hookStart}s)"
    title="Hook: these seconds play first as a preview, then the full clip. Click to turn it on or off for this clip.">${on ? `Hook: ${formatSeconds(clip.hookStart)} (${clip.hookEnd - clip.hookStart}s)` : "Hook off"}</button>`;
}

function setHook(moment, on) {
  if (on) hooklessMoments.delete(moment);
  else hooklessMoments.add(moment);
  for (const btn of document.querySelectorAll(".hook-toggle")) {
    if (btn.dataset.moment !== moment) continue;
    btn.setAttribute("aria-pressed", String(on));
    btn.textContent = on ? btn.dataset.on : "Hook off";
  }
}

// Chapter titles and video titles come from YouTube: escape before putting them in innerHTML.
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

// Crop Mode selector
cropChips.forEach((chip) => {
  chip.addEventListener("click", () => {
    cropChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    selectedCropMode = chip.getAttribute("data-crop");
    splitIntroGroup.hidden = selectedCropMode !== "smart";
  });
});

// Smart 9:16 opening split screen: the server clamps the seconds to 0..60 (0 = off).
const splitIntroGroup = document.getElementById("split-intro-group");
const splitIntroEnabled = document.getElementById("split-intro-enabled");
const splitIntroSeconds = document.getElementById("split-intro-seconds");
splitIntroEnabled.addEventListener("change", () => {
  splitIntroSeconds.disabled = !splitIntroEnabled.checked;
});
// Not for gameplay/music videos (the server enforces the same list: NO_SPLIT_INTRO_DOMAINS).
const NO_SPLIT_INTRO_DOMAINS = ["games", "music"];
function updateSplitIntroForDomain(domain) {
  const off = NO_SPLIT_INTRO_DOMAINS.includes(domain);
  splitIntroEnabled.disabled = off;
  splitIntroSeconds.disabled = off || !splitIntroEnabled.checked;
  splitIntroGroup.title = off ? `Not used for ${DOMAIN_LABELS[domain]} videos` : "";
}
function selectedSplitIntroSeconds() {
  if (selectedCropMode !== "smart" || !splitIntroEnabled.checked || splitIntroEnabled.disabled) return 0;
  return Math.min(60, Math.max(1, Math.round(Number(splitIntroSeconds.value)) || 10));
}

// Domain override: re-scores with that domain's rubric (cached server-side per domain)
const DOMAIN_LABELS = {
  sports: "Sports",
  games: "Games",
  music: "Music",
  finance: "Finance",
  tech: "Tech",
  news: "News / Politics",
  podcast_talk: "Podcast / Talk",
  education: "Education",
  entertainment: "Entertainment",
};
domainSelect.addEventListener("change", () => {
  selectedDomainOverride = domainSelect.value || null;
  if (urlInput.value.trim()) inspectUrl(urlInput.value.trim());
});

// Caption Customization Panel
const CAPTION_FONT_STACKS = {
  "Neue Montreal": "'Neue Montreal', 'PP Neue Montreal', 'Helvetica Neue', Arial, sans-serif",
  "Liberation Sans": "'Liberation Sans', Arial, Helvetica, sans-serif",
  "DejaVu Sans": "'DejaVu Sans', Verdana, sans-serif",
  Montserrat: "Montserrat, Poppins, sans-serif",
  "DejaVu Serif": "'DejaVu Serif', Georgia, serif",
  "DejaVu Sans Mono": "'DejaVu Sans Mono', Menlo, Consolas, monospace",
};

function updateCaptionPreview() {
  const style = captionPreviewText.style;
  style.fontFamily = CAPTION_FONT_STACKS[captionStyle.fontFamily];
  style.setProperty("--cap-size", captionStyle.fontSize);
  style.setProperty("--cap-margin", captionStyle.marginBottom);
  style.setProperty("--cap-outline", captionStyle.outlineWidth);
  style.color = captionStyle.primaryColorHex;
  captionPreviewText.hidden = !captionStyle.enabled;
  for (const el of [captionLanguageSelect, captionFontSelect, customColorInput, ...sizeChips, ...colorSwatches]) {
    el.disabled = !captionStyle.enabled;
  }
}

function selectColor(hex) {
  captionStyle.primaryColorHex = hex.toUpperCase();
  colorSwatches.forEach((sw) => {
    const on = sw.dataset.color === captionStyle.primaryColorHex;
    sw.classList.toggle("active", on);
    sw.setAttribute("aria-pressed", String(on));
  });
  updateCaptionPreview();
}

captionEnabledInput.addEventListener("change", () => {
  captionStyle.enabled = captionEnabledInput.checked;
  updateCaptionPreview();
});
captionLanguageSelect.addEventListener("change", () => {
  captionStyle.language = captionLanguageSelect.value;
});
captionFontSelect.addEventListener("change", () => {
  captionStyle.fontFamily = captionFontSelect.value;
  updateCaptionPreview();
});
sizeChips.forEach((chip) => {
  chip.addEventListener("click", () => {
    sizeChips.forEach((c) => {
      c.classList.toggle("active", c === chip);
      c.setAttribute("aria-pressed", String(c === chip));
    });
    captionStyle.fontSize = Number(chip.dataset.size);
    updateCaptionPreview();
  });
});
colorSwatches.forEach((sw) => sw.addEventListener("click", () => selectColor(sw.dataset.color)));
customColorInput.addEventListener("input", () => selectColor(customColorInput.value));
updateCaptionPreview();

// Languages come from the analyzed video, best first (creator subtitles, then the original auto track).
// No track: the Whisper transcript (whisperCaptions), else Gemini transcribes each clip when the server
// has a key (aiCaptions), else no captions.
function populateCaptionLanguages(languages, aiCaptions, whisperCaptions) {
  captionLanguageSelect.innerHTML = "";
  for (const lang of languages) {
    const opt = document.createElement("option");
    opt.value = lang;
    opt.textContent = lang;
    captionLanguageSelect.appendChild(opt);
  }
  if (languages.length > 0) {
    captionStyle.language = languages.includes(captionStyle.language) ? captionStyle.language : languages[0];
    captionLanguageSelect.value = captionStyle.language;
    captionNote.hidden = true;
  } else {
    captionNote.textContent = whisperCaptions
      ? "This video has no subtitles yet. Captions come from the Whisper transcript of its audio."
      : aiCaptions
      ? "This video has no subtitles yet. Gemini will transcribe each clip for its captions."
      : "This video has no subtitles yet. Clips will render without captions.";
    captionNote.hidden = false;
  }
}

// View library scroll
viewHistoryBtn.addEventListener("click", () => {
  historySection.scrollIntoView({ behavior: "smooth" });
});

// Input clear button
clearInputBtn.addEventListener("click", () => {
  urlInput.value = "";
  selectedDomainOverride = null;
  clearInputBtn.hidden = true;
  previewSection.hidden = true;
  currentInspectionData = null;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (activeAbortController) activeAbortController.abort();
  inputSpinner.hidden = true;
});

// FR-1: 300ms Debounced Link Paste & Auto-Preview
urlInput.addEventListener("input", handleUrlInput);
urlInput.addEventListener("paste", () => {
  setTimeout(handleUrlInput, 10);
});

function handleUrlInput() {
  const val = urlInput.value.trim();
  clearInputBtn.hidden = !val;

  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  selectedDomainOverride = null; // a different video gets its own detected domain
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }

  if (!val) {
    previewSection.hidden = true;
    inputSpinner.hidden = true;
    currentInspectionData = null;
    return;
  }

  // Basic validation check
  const looksLikeYouTube =
    val.includes("youtube.com") ||
    val.includes("youtu.be") ||
    /^[a-zA-Z0-9_-]{11}$/.test(val) ||
    val.startsWith("@");

  if (!looksLikeYouTube) {
    return;
  }

  inputSpinner.hidden = false;
  debounceTimer = setTimeout(() => {
    inspectUrl(val);
  }, 300);
}

reanalyzeBtn.addEventListener("click", () => {
  if (urlInput.value.trim()) inspectUrl(urlInput.value.trim(), { refresh: true });
});

// Fetch metadata inspection. The server answers from its saved analysis when this link was analyzed before.
async function inspectUrl(url, { refresh = false } = {}) {
  inputSpinner.hidden = false;
  if (activeAbortController) activeAbortController.abort(); // a newer request wins
  activeAbortController = new AbortController();

  try {
    const res = await fetch("/api/v1/videos/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url,
        domainOverride: selectedDomainOverride,
        refresh,
      }),
      signal: activeAbortController.signal,
    });

    if (!res.ok) {
      throw new Error(`Analyze failed (${res.status})`);
    }

    const data = await res.json();
    currentInspectionData = data;
    hooklessMoments.clear();
    renderPreview(data);
  } catch (err) {
    if (err.name === "AbortError") return;
    console.error("Inspection error:", err);
  } finally {
    inputSpinner.hidden = true;
  }
}

// Render Preview Card (FR-1, FR-2, FR-4)
function renderPreview(data) {
  previewSection.hidden = false;
  previewVideoTitle.textContent = data.title || "YouTube Video";
  previewDurationBadge.textContent = data.duration ? formatSeconds(data.duration) : "Unknown length";

  // Tier 1: Chapters, Tier 2: Heatmap, Tier 3: Live Chat, Tier 4: Empty
  let badgeText = "No Metadata";
  let badgeClass = "badge secondary";

  if (data.source === "chapters") {
    badgeText = data.chaptersBy === "gemini" ? "AI Chapters (Gemini)" : "Video Chapters";
    badgeClass = "badge";
  } else if (data.source === "heatmap") {
    badgeText = "Most Replayed Heatmap";
    badgeClass = "badge";
  } else if (data.source === "live_chat") {
    badgeText = "Live Chat Velocity";
    badgeClass = "badge";
  } else if (data.source === "moments") {
    badgeText = "AI Moments (Gemini)";
    badgeClass = "badge";
  }

  previewSourceBadge.textContent = badgeText;
  previewSourceBadge.className = badgeClass;
  savedBadge.hidden = !data.savedAt;
  if (data.savedAt) savedBadge.textContent = `Saved ${new Date(data.savedAt).toLocaleString()}`;
  reanalyzeBtn.hidden = !data.videoId;

  // Empty State Check
  if (data.source === "none" || !data.clips || data.clips.length === 0) {
    previewEmptyState.querySelector(".empty-title").textContent =
      data.message || "The videos doesnt have metadata yet";
    previewEmptyState.hidden = false;
    analysisBody.hidden = true;
    domainSelect.hidden = true;
    scoredByBadge.hidden = true;
    renderBtn.disabled = true;
    selectedClipsCount.textContent = "0";
    return;
  }

  // Valid Metadata Exists
  previewEmptyState.hidden = true;
  analysisBody.hidden = false;

  // Domain badge + manual override
  const detected = data.taxonomy?.domain;
  domainSelect.hidden = !detected;
  domainSelect.options[0].textContent = detected && !data.taxonomy.overridden ? `Auto · ${DOMAIN_LABELS[detected]}` : "Auto";
  domainSelect.value = selectedDomainOverride ?? "";
  domainSelect.title = data.taxonomy?.subTopic ? `Sub-topic: ${data.taxonomy.subTopic}` : "";
  updateSplitIntroForDomain(detected);
  scoredByBadge.hidden = false;
  scoredByBadge.textContent = data.scoredBy === "gemini" ? "Scored by Gemini" : "Scored on transcript";

  // Section 1: summaries
  videoSummaryEl.textContent = data.videoSummary || "";
  const chapterSummaries = data.chapterSummaries || [];
  chapterSummariesDetails.hidden = chapterSummaries.length === 0;
  chapterSummariesCount.textContent = chapterSummaries.length;
  chapterSummariesList.innerHTML = "";
  for (const ch of chapterSummaries) {
    const li = document.createElement("li");
    li.innerHTML = `
      <div class="chapter-summary-head">
        <strong>${escapeHtml(ch.title)}</strong>
        <span class="calculated-cut-pill">${escapeHtml(ch.formattedRange)}</span>
      </div>
      <p>${escapeHtml(ch.summary)}</p>
    `;
    chapterSummariesList.appendChild(li);
  }

  populateCaptionLanguages(data.availableCaptionLanguages || [], data.aiCaptions, data.whisperCaptions);
  allPartsTitle.textContent = data.source === "chapters" ? "All chapter parts" : "All candidates";
  totalSegmentsCount.textContent = data.clips.length;
  applyCurrentDurationToPreview();
}

// One checklist row. `key` is "rec:<i>" (recommendedClips[i]) or "part:<i>" (clips[i]).
function buildSegmentItem(candidate, key, checked) {
  const item = document.createElement("label");
  item.className = "segment-item";

  const displayTitle = candidate.label || `Highlight #${candidate.rank}`;
  const scoreBadge =
    typeof candidate.clipScore === "number" ? `<span class="clip-score">${candidate.clipScore}/100</span>` : "";
  const rawRangeText =
    candidate.source === "chapters"
      ? `Chapter: ${formatSeconds(candidate.rawStart)} - ${formatSeconds(candidate.rawEnd)}`
      : `Peak: ${formatSeconds(candidate.peakTimestamp)}`;

  item.innerHTML = `
    <input type="checkbox" class="segment-checkbox" data-key="${key}" ${checked ? "checked" : ""}>
    <div class="segment-info">
      <div class="segment-title-row">
        <span class="segment-rank">#${candidate.rank}</span>
        <span class="segment-label">${escapeHtml(displayTitle)}</span>
        ${scoreBadge}
      </div>
      <div class="segment-timing-row">
        <span>${rawRangeText}</span>
        <span>•</span>
        <span class="calculated-cut-pill">Cut: ${escapeHtml(candidate.formattedRange)} (${candidate.duration}s)</span>
        ${hookToggle(candidate)}
      </div>
      ${candidate.reason ? `<div class="segment-reason">${escapeHtml(candidate.reason)}</div>` : ""}
    </div>
  `;
  item.querySelector(".segment-checkbox").addEventListener("change", updateSelectedClipsCount);
  item.querySelector(".hook-toggle")?.addEventListener("click", (e) => {
    e.preventDefault(); // inside the row's <label>: never tick the row's checkbox
    setHook(e.currentTarget.dataset.moment, e.currentTarget.getAttribute("aria-pressed") !== "true");
  });
  return item;
}

// Sections 2 & 3: recommended clips (pre-selected) and every candidate (opt-in), all from the server.
function applyCurrentDurationToPreview() {
  if (!currentInspectionData || !currentInspectionData.clips) return;

  totalSegmentsCount.textContent = currentInspectionData.clips.length;
  recommendedItems.innerHTML = "";
  (currentInspectionData.recommendedClips || []).forEach((clip, i) => {
    recommendedItems.appendChild(buildSegmentItem(clip, `rec:${i}`, true));
  });
  checklistItems.innerHTML = "";
  currentInspectionData.clips.forEach((clip, i) => {
    checklistItems.appendChild(buildSegmentItem(clip, `part:${i}`, false));
  });

  updateSelectedClipsCount();
}

// Each list has its own Select all; it follows the boxes below it (checked / indeterminate / empty).
for (const [master, list] of [[masterSelectAll, checklistItems], [recommendedSelectAll, recommendedItems]]) {
  master.addEventListener("change", () => {
    list.querySelectorAll(".segment-checkbox").forEach((cb) => {
      cb.checked = master.checked;
    });
    updateSelectedClipsCount();
  });
}

function syncSelectAll(master, list) {
  const boxes = [...list.querySelectorAll(".segment-checkbox")];
  const checked = boxes.filter((cb) => cb.checked).length;
  master.checked = boxes.length > 0 && checked === boxes.length;
  master.indeterminate = checked > 0 && checked < boxes.length;
  master.disabled = boxes.length === 0;
}

// Recommended clip i and part j are the same moment when chapter + peak match (snapping only nudges edges).
const momentKey = (c) => `${c.chapterIndex ?? ""}:${c.peakTimestamp}`;

function getSelectedClips() {
  if (!currentInspectionData) return [];
  const selected = [];
  for (const cb of document.querySelectorAll(".segment-checkbox:checked")) {
    const [kind, idx] = cb.dataset.key.split(":");
    const list = kind === "rec" ? currentInspectionData.recommendedClips : currentInspectionData.clips;
    if (list?.[Number(idx)]) selected.push(list[Number(idx)]);
  }
  const seen = new Set();
  return selected
    .filter((c) => {
      const key = momentKey(c);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    // Hook switched off: render the clip without one.
    .map((c) => {
      if (!hooklessMoments.has(momentKey(c))) return c;
      const { hookStart, hookEnd, hookTransition, ...rest } = c;
      return rest;
    });
}

function updateSelectedClipsCount() {
  syncSelectAll(masterSelectAll, checklistItems);
  syncSelectAll(recommendedSelectAll, recommendedItems);
  const count = getSelectedClips().length;
  selectedClipsCount.textContent = count;
  renderBtn.disabled = count === 0;
}

// Form submit or Render button click triggers rendering
clipForm.addEventListener("submit", (e) => {
  e.preventDefault();
  triggerRender();
});

renderBtn.addEventListener("click", () => {
  triggerRender();
});

async function triggerRender() {
  if (!currentInspectionData || !currentInspectionData.clips) return;

  const selectedClips = getSelectedClips();
  if (selectedClips.length === 0) return;

  lastRenderMeta = {
    videoId: currentInspectionData.videoId,
    title: currentInspectionData.title,
    cropMode: selectedCropMode,
    captionStyle: { ...captionStyle },
    splitIntroSeconds: selectedSplitIntroSeconds(),
    domain: currentInspectionData.taxonomy?.domain,
  };
  startRender(selectedClips);
}

// Retry re-renders the clips that are missing from the last result (all of them if the job failed).
retryBtn.addEventListener("click", () => {
  if (lastRenderMeta && lastRenderClips.length > 0) startRender(lastRenderClips);
});

async function startRender(selectedClips) {
  lastRenderClips = selectedClips;
  retryRow.hidden = true;
  renderBtn.disabled = true;
  progressSection.hidden = false;
  resultsSection.hidden = true;
  resetProgress();
  progressSection.scrollIntoView({ behavior: "smooth" });

  try {
    const res = await fetch("/api/v1/clips/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...lastRenderMeta, clips: selectedClips }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Server error (${res.status})`);
    }

    const { jobId } = await res.json();
    connectJobStream(jobId);
  } catch (err) {
    showRenderFailure(err.message);
  }
}

function showRenderFailure(message) {
  appendLog(`[Error] ${message}`, "error");
  progressStageTitle.textContent = "Render failed";
  progressDetailMessage.textContent = message;
  retryBtn.textContent = "Retry";
  retryRow.hidden = false;
  renderBtn.disabled = false;
}

function resetProgress() {
  progressPercentage.textContent = "0%";
  progressBarFill.style.width = "0%";
  progressStageTitle.textContent = "Rendering vertical clips...";
  progressDetailMessage.textContent = "Preparing video slices...";
  logConsole.innerHTML = "";
}

function appendLog(message, type = "info") {
  const line = document.createElement("div");
  line.className = `log-line ${type}`;
  line.textContent = message;
  logConsole.appendChild(line);
  logConsole.scrollTop = logConsole.scrollHeight;
}

function connectJobStream(jobId) {
  if (currentEventSource) {
    currentEventSource.close();
  }

  const es = new EventSource(`/api/jobs/${jobId}/stream`);
  currentEventSource = es;

  // Sent on every (re)connect with the full job log, so a reconnect replaces the log instead of repeating it.
  es.addEventListener("initial", (e) => {
    const state = JSON.parse(e.data);
    updateProgressUI(state.progressPercent, state.currentMessage);
    logConsole.innerHTML = "";
    if (state.logs) {
      state.logs.forEach((l) => appendLog(l));
    }
  });

  es.addEventListener("progress", (e) => {
    const data = JSON.parse(e.data);
    updateProgressUI(data.progressPercent, data.message);
    appendLog(`[${new Date().toLocaleTimeString()}] ${data.message}`);
  });

  es.addEventListener("completed", (e) => {
    const data = JSON.parse(e.data);
    updateProgressUI(100, "Rendering complete!");
    appendLog(`[${new Date().toLocaleTimeString()}] Video successfully rendered.`);
    renderBtn.disabled = false;
    currentEventSource.close();
    currentEventSource = null;

    if (data.results && data.results.length > 0) {
      const result = data.results[0];
      renderResults(result);
      loadSavedVideos();

      // Partial success: offer to retry only the clips that did not render.
      // rank alone can repeat (recommended #1 vs part #1), so match on rank + start too.
      const done = new Set(result.clips.map((c) => `${c.rank}:${c.clipStart}`));
      const missing = lastRenderClips.filter((c) => !done.has(`${c.rank}:${c.clipStart}`));
      if (missing.length > 0) {
        lastRenderClips = missing;
        progressStageTitle.textContent = `Finished with ${missing.length} failed clip(s)`;
        retryBtn.textContent = `Retry ${missing.length} failed clip(s)`;
        retryRow.hidden = false;
      }
    }
  });

  // `error` is either the job's own failure (server event with data) or a dropped connection (no data).
  es.addEventListener("error", async (e) => {
    if (es !== currentEventSource) return; // a newer render replaced this stream
    if (e.data) {
      showRenderFailure(JSON.parse(e.data).error || "Rendering failed");
      es.close();
      currentEventSource = null;
      return;
    }
    // Dropped connection: the browser reconnects by itself and the server replays the job. The render keeps going.
    if (es.readyState === EventSource.CONNECTING) {
      progressDetailMessage.textContent = "Connection lost, reconnecting... (the render keeps going on the server)";
      return;
    }
    // The server refused the reconnect: usually the job is gone because the server restarted.
    es.close();
    currentEventSource = null;
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`).catch(() => null);
    if (res?.status === 404) {
      loadSavedVideos();
      showRenderFailure("The server restarted and this render stopped. Clips finished before that are in the Saved Library.");
    } else if (res?.ok) {
      // The job is still there: listen again (paused, so a failing stream cannot loop; skipped if a newer render started).
      setTimeout(() => currentEventSource || connectJobStream(jobId), 3000);
    } else {
      showRenderFailure("Lost connection to the server. The render may still finish; check the Saved Library.");
    }
  });
}

function updateProgressUI(percent, message) {
  const bounded = Math.min(100, Math.max(0, percent || 0));
  progressPercentage.textContent = `${bounded}%`;
  progressBarFill.style.width = `${bounded}%`;
  progressDetailMessage.textContent = message || "Processing...";

  if (bounded < 100) {
    progressStageTitle.textContent = "Rendering 9:16 Vertical Video";
  } else {
    progressStageTitle.textContent = "Finished!";
  }
}

function renderResults(videoResult) {
  shownVideo = videoResult;
  resultsSection.hidden = false;
  resultsSection.scrollIntoView({ behavior: "smooth" });

  resultVideoTitle.textContent = videoResult.title;
  resultYtLink.href = videoResult.videoUrl;

  const sourceLabels = {
    chapters: "Video Chapters",
    heatmap: "Most Replayed Heatmap",
    live_chat: "Live Chat Replay Velocity",
    moments: "AI Moments (Gemini)",
  };

  resultSourceBadge.textContent = sourceLabels[videoResult.source] || videoResult.source;
  resultClipsCountBadge.textContent = `${videoResult.clips.length} Clip${videoResult.clips.length === 1 ? "" : "s"
    }`;

  clipsGrid.innerHTML = "";

  videoResult.clips.forEach((clip) => {
    const card = document.createElement("div");
    card.className = "clip-card";

    const displayTitle = clip.label || `Highlight #${clip.rank}`;
    const scoreBadge =
      clip.source === "chapters"
        ? ""
        : `<span class="clip-score">${Math.round(clip.intensity * 100)}% Score</span>`;

    card.innerHTML = `
      <div class="video-wrapper">
        <video controls playsinline preload="metadata" poster="${escapeHtml(videoResult.thumbnailUrl)}">
          <source src="${escapeHtml(clip.url)}" type="video/mp4">
          Your browser does not support HTML5 video.
        </video>
      </div>
      <div class="clip-card-body">
        <div class="clip-meta-row">
          <span class="clip-rank">#${clip.rank}</span>
          <span class="clip-score">${escapeHtml(displayTitle)}</span>
          ${scoreBadge}
        </div>
        <div class="clip-timing">
          <span>${clip.formattedRange}</span> • <span>${clip.duration}s</span>
          ${hookPill(clip)}
        </div>
        ${clip.postCaption ? `
        <div class="clip-caption">
          <p class="clip-caption-text">${escapeHtml(clip.postCaption)}</p>
          <button type="button" class="clip-copy-btn">Copy caption</button>
        </div>` : ""}
        <a href="${escapeHtml(clip.url)}" download="${escapeHtml(clip.fileName)}" class="clip-download-btn">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/>
          </svg>
          Download MP4
        </a>
        <button type="button" class="clip-delete-btn">Delete clip</button>
      </div>
    `;

    card.querySelector(".clip-delete-btn").addEventListener("click", async () => {
      const ok = await deleteFromLibrary(
        `/api/clips/${encodeURIComponent(videoResult.videoId)}/${encodeURIComponent(clip.fileName)}`,
        `Delete "${displayTitle}"? The MP4 file is removed and cannot be recovered.`
      );
      if (!ok) return;
      videoResult.clips = videoResult.clips.filter((c) => c.fileName !== clip.fileName);
      card.remove();
      const left = clipsGrid.querySelectorAll(".clip-card").length;
      resultClipsCountBadge.textContent = `${left} Clip${left === 1 ? "" : "s"}`;
      if (left === 0) hideResults();
    });

    card.querySelector(".clip-copy-btn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.textContent = (await copyText(clip.postCaption)) ? "Copied" : "Copy failed";
      setTimeout(() => (btn.textContent = "Copy caption"), 1500);
    });
    clipsGrid.appendChild(card);
  });
}

// Load and render history of previously clipped videos
function deleteVideoQuestion(video) {
  const n = video.clips.length;
  const what = n === 1 ? "the only clip" : `all ${n} clips`;
  return `Delete ${what} of "${video.title}"? The MP4 file${n === 1 ? " is" : "s are"} removed and cannot be recovered.`;
}

function hideResults() {
  shownVideo = null;
  resultsSection.hidden = true;
  clipsGrid.innerHTML = "";
}

// Deletes are permanent (the MP4s are removed from disk): always confirm, then refresh the library.
async function deleteFromLibrary(path, question) {
  if (!window.confirm(question)) return false;
  try {
    const res = await fetch(path, { method: "DELETE" });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    return true;
  } catch (err) {
    window.alert(`Delete failed: ${err.message}`);
    return false;
  } finally {
    loadSavedVideos();
  }
}

deleteGroupBtn.addEventListener("click", async () => {
  if (!shownVideo) return;
  const n = shownVideo.clips.length;
  const ok = await deleteFromLibrary(
    `/api/clips/${encodeURIComponent(shownVideo.videoId)}`,
    deleteVideoQuestion(shownVideo)
  );
  if (ok) hideResults();
});

clearLibraryBtn.addEventListener("click", async () => {
  const n = savedVideosList.length;
  const clips = savedVideosList.reduce((sum, v) => sum + v.clips.length, 0);
  const ok = await deleteFromLibrary(
    "/api/clips",
    `Delete the whole saved library: ${n} video${n === 1 ? "" : "s"}, ${clips} clip${clips === 1 ? "" : "s"}? The MP4 files are removed and cannot be recovered.`
  );
  if (ok) hideResults();
});

async function loadSavedVideos() {
  try {
    const res = await fetch("/api/clips");
    if (!res.ok) return;
    const data = await res.json();
    savedVideosList = data.videos || [];
    savedCount.textContent = savedVideosList.length;
    clearLibraryBtn.hidden = savedVideosList.length === 0;

    if (savedVideosList.length === 0) {
      historyEmpty.hidden = false;
      historyGrid.innerHTML = "";
      return;
    }

    historyEmpty.hidden = true;
    historyGrid.innerHTML = "";

    savedVideosList.forEach((vid) => {
      const card = document.createElement("div");
      card.className = "history-card";
      card.innerHTML = `
        <button type="button" class="history-delete-btn" aria-label="Delete all clips of this video" title="Delete all clips of this video">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>
          </svg>
        </button>
        <img class="history-thumbnail" src="${escapeHtml(vid.thumbnailUrl)}" alt="${escapeHtml(vid.title)}" loading="lazy"/>
        <div class="history-body">
          <h4 class="history-title" title="${escapeHtml(vid.title)}">${escapeHtml(vid.title)}</h4>
          <div class="history-meta">
            <span>${vid.clips.length} clip(s)</span>
            <span>${new Date(vid.processedAt).toLocaleDateString()}</span>
          </div>
        </div>
      `;

      card.addEventListener("click", () => {
        renderResults(vid);
        // Also reopen its analysis (served from the saved copy) so more clips can be rendered.
        urlInput.value = vid.videoUrl;
        clearInputBtn.hidden = false;
        selectedDomainOverride = null;
        if (debounceTimer) clearTimeout(debounceTimer);
        inspectUrl(vid.videoUrl);
      });
      card.querySelector(".history-delete-btn").addEventListener("click", async (e) => {
        e.stopPropagation(); // not "open this video"
        const n = vid.clips.length;
        const ok = await deleteFromLibrary(
          `/api/clips/${encodeURIComponent(vid.videoId)}`,
          deleteVideoQuestion(vid)
        );
        if (ok && shownVideo?.videoId === vid.videoId) hideResults();
      });

      historyGrid.appendChild(card);
    });
  } catch (err) {
    console.warn("Failed to load saved clips history:", err);
  }
}

// Initialize on page load
loadSavedVideos();

// Application State
let selectedCropMode = "blur_bg";
let selectedCutDuration = 40; // 10, 20, 30, 40, 60, or "full"
let currentInspectionData = null; // DetectionResult from /api/inspect
let debounceTimer = null;
let activeAbortController = null;
let currentEventSource = null;
let savedVideosList = [];

// DOM Elements
const clipForm = document.getElementById("clip-form");
const urlInput = document.getElementById("url-input");
const clearInputBtn = document.getElementById("clear-input-btn");
const inputSpinner = document.getElementById("input-inspect-spinner");

const fullChapterChip = document.getElementById("full-chapter-chip");
const durationChips = document.querySelectorAll(".duration-chip");
const cropChips = document.querySelectorAll(".crop-chip");

const previewSection = document.getElementById("preview-section");
const previewVideoTitle = document.getElementById("preview-video-title");
const previewSourceBadge = document.getElementById("preview-source-badge");
const previewDurationBadge = document.getElementById("preview-duration-badge");
const renderBtn = document.getElementById("render-btn");
const selectedClipsCount = document.getElementById("selected-clips-count");
const totalSegmentsCount = document.getElementById("total-segments-count");
const activeCutLabel = document.getElementById("active-cut-label");
const masterSelectAll = document.getElementById("master-select-all");
const checklistContainer = document.getElementById("preview-checklist-container");
const checklistItems = document.getElementById("checklist-items");
const previewEmptyState = document.getElementById("preview-empty-state");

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
const viewHistoryBtn = document.getElementById("view-history-btn");

// Format seconds to HH:MM:SS
function formatSeconds(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, "0")).join(":");
}

// Format duration label (e.g. 213s -> 3m 33s)
function formatDurationSummary(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// Chapter titles and video titles come from YouTube: escape before putting them in innerHTML.
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

// Update Cut Time selector
durationChips.forEach((chip) => {
  chip.addEventListener("click", () => {
    durationChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    const rawVal = chip.getAttribute("data-duration");
    selectedCutDuration = rawVal === "full" ? "full" : Number(rawVal);
    activeCutLabel.textContent = rawVal === "full" ? "Full Chapter" : `${rawVal}s`;

    // Re-inspect: the server caches metadata for 15 minutes, so this does not re-run yt-dlp.
    if (currentInspectionData && urlInput.value.trim()) {
      inspectUrl(urlInput.value.trim());
    }
  });
});

// Crop Mode selector
cropChips.forEach((chip) => {
  chip.addEventListener("click", () => {
    cropChips.forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    selectedCropMode = chip.getAttribute("data-crop");
  });
});

// View library scroll
viewHistoryBtn.addEventListener("click", () => {
  historySection.scrollIntoView({ behavior: "smooth" });
});

// Input clear button
clearInputBtn.addEventListener("click", () => {
  urlInput.value = "";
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

// Fetch metadata inspection
async function inspectUrl(url) {
  inputSpinner.hidden = false;
  activeAbortController = new AbortController();

  try {
    const res = await fetch("/api/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, duration: selectedCutDuration }),
      signal: activeAbortController.signal,
    });

    if (!res.ok) {
      throw new Error(`Inspect failed (${res.status})`);
    }

    const data = await res.json();
    currentInspectionData = data;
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
  previewDurationBadge.textContent = data.duration ? formatDurationSummary(data.duration) : "Unknown length";

  // Tier 1: Chapters, Tier 2: Heatmap, Tier 3: Live Chat, Tier 4: Empty
  let badgeText = "No Metadata";
  let badgeClass = "badge secondary";

  if (data.source === "chapters") {
    badgeText = "Video Chapters";
    badgeClass = "badge";
    fullChapterChip.disabled = false;
  } else if (data.source === "heatmap") {
    badgeText = "Most Replayed Heatmap";
    badgeClass = "badge";
    fullChapterChip.disabled = true;
    if (selectedCutDuration === "full") {
      switchDurationToDefault();
    }
  } else if (data.source === "live_chat") {
    badgeText = "Live Chat Velocity";
    badgeClass = "badge";
    fullChapterChip.disabled = true;
    if (selectedCutDuration === "full") {
      switchDurationToDefault();
    }
  } else {
    fullChapterChip.disabled = true;
  }

  previewSourceBadge.textContent = badgeText;
  previewSourceBadge.className = badgeClass;

  // FR-4: Empty State Check
  if (data.source === "none" || !data.clips || data.clips.length === 0) {
    previewEmptyState.querySelector(".empty-title").textContent =
      data.message || "The videos doesnt have metadata yet";
    previewEmptyState.hidden = false;
    checklistContainer.hidden = true;
    renderBtn.disabled = true;
    selectedClipsCount.textContent = "0";
    return;
  }

  // Valid Metadata Exists
  previewEmptyState.hidden = true;
  checklistContainer.hidden = false;
  renderBtn.disabled = false;

  totalSegmentsCount.textContent = data.clips.length;
  applyCurrentDurationToPreview();
}

function switchDurationToDefault() {
  selectedCutDuration = 40;
  durationChips.forEach((c) => {
    c.classList.toggle("active", c.getAttribute("data-duration") === "40");
  });
  activeCutLabel.textContent = "40s";
}

// FR-2 & FR-3: Build checklist items from the server's candidates
function applyCurrentDurationToPreview() {
  if (!currentInspectionData || !currentInspectionData.clips) return;

  totalSegmentsCount.textContent = currentInspectionData.clips.length;
  checklistItems.innerHTML = "";

  currentInspectionData.clips.forEach((candidate) => {

    const item = document.createElement("label");
    item.className = "segment-item";

    const displayTitle = candidate.label || `Highlight #${candidate.rank}`;
    const scoreBadge =
      candidate.source === "chapters"
        ? ""
        : `<span class="clip-score">${Math.round(candidate.hypeScore * 100)}% Hype</span>`;

    const rawRangeText =
      candidate.source === "chapters"
        ? `Chapter: ${formatSeconds(candidate.rawStart)} - ${formatSeconds(candidate.rawEnd)}`
        : `Peak: ${formatSeconds(candidate.peakTimestamp)}`;

    item.innerHTML = `
      <input type="checkbox" class="segment-checkbox" data-rank="${candidate.rank}" checked>
      <div class="segment-info">
        <div class="segment-title-row">
          <span class="segment-rank">#${candidate.rank}</span>
          <span class="segment-label">${escapeHtml(displayTitle)}</span>
          ${scoreBadge}
        </div>
        <div class="segment-timing-row">
          <span>${rawRangeText}</span>
          <span>•</span>
          <span class="calculated-cut-pill">Cut: ${candidate.formattedRange} (${candidate.duration}s)</span>
        </div>
      </div>
    `;

    const cb = item.querySelector(".segment-checkbox");
    cb.addEventListener("change", updateSelectedClipsCount);

    checklistItems.appendChild(item);
  });

  masterSelectAll.checked = true;
  updateSelectedClipsCount();
}

// Master select all toggle
masterSelectAll.addEventListener("change", () => {
  const checkboxes = document.querySelectorAll(".segment-checkbox");
  checkboxes.forEach((cb) => {
    cb.checked = masterSelectAll.checked;
  });
  updateSelectedClipsCount();
});

function updateSelectedClipsCount() {
  const checkboxes = document.querySelectorAll(".segment-checkbox:checked");
  const count = checkboxes.length;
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

  const checkedRanks = Array.from(document.querySelectorAll(".segment-checkbox:checked")).map(
    (cb) => Number(cb.getAttribute("data-rank"))
  );

  if (checkedRanks.length === 0) return;

  const selectedClips = currentInspectionData.clips.filter((c) =>
    checkedRanks.includes(c.rank)
  );

  lastRenderMeta = {
    videoId: currentInspectionData.videoId,
    title: currentInspectionData.title,
    cropMode: selectedCropMode,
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
    const res = await fetch("/api/render", {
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

  currentEventSource = new EventSource(`/api/jobs/${jobId}/stream`);

  currentEventSource.addEventListener("initial", (e) => {
    const state = JSON.parse(e.data);
    updateProgressUI(state.progressPercent, state.currentMessage);
    if (state.logs) {
      state.logs.forEach((l) => appendLog(l));
    }
  });

  currentEventSource.addEventListener("progress", (e) => {
    const data = JSON.parse(e.data);
    updateProgressUI(data.progressPercent, data.message);
    appendLog(`[${new Date().toLocaleTimeString()}] ${data.message}`);
  });

  currentEventSource.addEventListener("completed", (e) => {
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
      const doneRanks = new Set(result.clips.map((c) => c.rank));
      const missing = lastRenderClips.filter((c) => !doneRanks.has(c.rank));
      if (missing.length > 0) {
        lastRenderClips = missing;
        progressStageTitle.textContent = `Finished with ${missing.length} failed clip(s)`;
        retryBtn.textContent = `Retry ${missing.length} failed clip(s)`;
        retryRow.hidden = false;
      }
    }
  });

  currentEventSource.addEventListener("error", (e) => {
    let message = "Lost connection to the server. The render may still finish; check the library.";
    try {
      message = JSON.parse(e.data).error || message;
    } catch {
      // Native EventSource connection error (no data)
    }
    showRenderFailure(message);
    currentEventSource?.close();
    currentEventSource = null;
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
  resultsSection.hidden = false;
  resultsSection.scrollIntoView({ behavior: "smooth" });

  resultVideoTitle.textContent = videoResult.title;
  resultYtLink.href = videoResult.videoUrl;

  const sourceLabels = {
    chapters: "Video Chapters",
    heatmap: "Most Replayed Heatmap",
    live_chat: "Live Chat Replay Velocity",
  };

  resultSourceBadge.textContent = sourceLabels[videoResult.source] || videoResult.source;
  resultClipsCountBadge.textContent = `${videoResult.clips.length} Clip${
    videoResult.clips.length === 1 ? "" : "s"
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
        </div>
        <a href="${escapeHtml(clip.url)}" download="${escapeHtml(clip.fileName)}" class="clip-download-btn">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3"/>
          </svg>
          Download MP4
        </a>
      </div>
    `;

    clipsGrid.appendChild(card);
  });
}

// Load and render history of previously clipped videos
async function loadSavedVideos() {
  try {
    const res = await fetch("/api/clips");
    if (!res.ok) return;
    const data = await res.json();
    savedVideosList = data.videos || [];
    savedCount.textContent = savedVideosList.length;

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
      });

      historyGrid.appendChild(card);
    });
  } catch (err) {
    console.warn("Failed to load saved clips history:", err);
  }
}

// Initialize on page load
loadSavedVideos();

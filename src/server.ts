import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import express, { Request, Response } from "express";
import { config, CropMode } from "./config.js";
import {
  fetchChannelLatestVideoIds,
  getAllProcessedVideos,
  inspectVideo,
  isValidVideoId,
  PipelineProgressEvent,
  ProcessedVideoResult,
  processSingleVideo,
  renderSelectedClips,
  resolveInput,
} from "./pipeline.js";
import { ClipCandidate, CutDurationSetting } from "./peakDetector.js";

interface JobState {
  id: string;
  input: string;
  status: "queued" | "running" | "completed" | "error";
  progressPercent: number;
  currentMessage: string;
  logs: string[];
  results: ProcessedVideoResult[];
  error?: string;
  createdAt: string;
  subscribers: Response[];
}

const app = express();
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

app.use(express.json());

// Serve rendered clips with Range request support for smooth video streaming
const clipsDirectory = resolve(config.outputDir);
app.use("/clips", express.static(clipsDirectory, { maxAge: "1d", acceptRanges: true }));

// Serve frontend web UI
const publicDirectory = resolve("public");
app.use(express.static(publicDirectory));

const jobs = new Map<string, JobState>();

function broadcastJobUpdate(job: JobState, eventType: string, payload: any) {
  const data = JSON.stringify(payload);
  for (const res of job.subscribers) {
    res.write(`event: ${eventType}\ndata: ${data}\n\n`);
  }
}

/**
 * FR-1: Inspect video metadata, chapters, heatmap, or chat replay.
 * Called automatically after 300ms debounce.
 */
app.post("/api/inspect", async (req: Request, res: Response) => {
  const input = req.body?.url || req.body?.input;
  const cutDuration: CutDurationSetting = req.body?.duration ?? 40;

  if (!input || typeof input !== "string" || !input.trim()) {
    return res.status(400).json({ error: "Missing required 'url' or 'input' parameter" });
  }

  try {
    const result = await inspectVideo(input.trim(), { cutDuration });
    res.json(result);
  } catch (err) {
    const errorMsg = (err as Error).message || "Failed to inspect video";
    res.status(200).json({
      videoId: "",
      title: "",
      duration: 0,
      source: "none",
      message: errorMsg,
      clips: [],
    });
  }
});

// Also support GET /api/inspect?url=...&duration=...
app.get("/api/inspect", async (req: Request, res: Response) => {
  const input = (req.query.url || req.query.input) as string;
  const rawDur = req.query.duration as string;
  const cutDuration: CutDurationSetting =
    rawDur === "full" ? "full" : rawDur ? Number(rawDur) : 40;

  if (!input || !input.trim()) {
    return res.status(400).json({ error: "Missing required 'url' query parameter" });
  }

  try {
    const result = await inspectVideo(input.trim(), { cutDuration });
    res.json(result);
  } catch (err) {
    const errorMsg = (err as Error).message || "Failed to inspect video";
    res.status(200).json({
      videoId: "",
      title: "",
      duration: 0,
      source: "none",
      message: errorMsg,
      clips: [],
    });
  }
});

/**
 * POST /api/render
 * Renders user-selected clips sequentially.
 */
app.post("/api/render", async (req: Request, res: Response) => {
  const { videoId, title, clips, cropMode } = req.body ?? {};

  if (!isValidVideoId(videoId) || !Array.isArray(clips) || clips.length === 0) {
    return res.status(400).json({ error: "Invalid videoId or empty clips array" });
  }

  // Clip bounds come from the browser: coerce to numbers before they reach yt-dlp/ffmpeg args.
  const safeClips: ClipCandidate[] = clips.map((c: any) => {
    const clipStart = Math.max(0, Math.floor(Number(c?.clipStart)));
    const clipEnd = Math.ceil(Number(c?.clipEnd));
    return { ...c, rank: Math.max(1, Math.floor(Number(c?.rank)) || 1), clipStart, clipEnd, duration: clipEnd - clipStart };
  });
  if (safeClips.some((c) => !Number.isFinite(c.clipStart) || !Number.isFinite(c.clipEnd) || c.clipEnd <= c.clipStart)) {
    return res.status(400).json({ error: "Invalid clip time range" });
  }

  const jobId = randomUUID();
  const job: JobState = {
    id: jobId,
    input: videoId,
    status: "queued",
    progressPercent: 5,
    currentMessage: "Initializing rendering job...",
    logs: [
      `[${new Date().toLocaleTimeString()}] Render job queued for ${clips.length} clip(s) of video ${videoId}`,
    ],
    results: [],
    createdAt: new Date().toISOString(),
    subscribers: [],
  };

  jobs.set(jobId, job);

  // Run render pipeline asynchronously
  (async () => {
    job.status = "running";
    try {
      const onProgress = (event: PipelineProgressEvent) => {
        job.currentMessage = event.message;
        job.progressPercent = event.progressPercent;
        job.logs.push(`[${new Date().toLocaleTimeString()}] ${event.message}`);
        broadcastJobUpdate(job, "progress", event);
      };

      const validCropModes: CropMode[] = ["blur_bg", "pad_black", "original", "center"];
      const resolvedCropMode: CropMode = validCropModes.includes(cropMode)
        ? cropMode
        : "blur_bg";

      const result = await renderSelectedClips(
        videoId,
        title || videoId,
        safeClips,
        resolvedCropMode,
        onProgress
      );

      job.results.push(result);
      job.status = "completed";
      job.progressPercent = 100;
      job.currentMessage = "Clipping pipeline completed successfully!";
      job.logs.push(`[${new Date().toLocaleTimeString()}] All done!`);

      broadcastJobUpdate(job, "completed", {
        results: job.results,
        message: job.currentMessage,
      });
    } catch (err) {
      job.status = "error";
      job.error = (err as Error).message || "Rendering failed";
      job.logs.push(`[${new Date().toLocaleTimeString()}] Error: ${job.error}`);
      broadcastJobUpdate(job, "error", { error: job.error });
    }
  })();

  res.json({ jobId });
});

/**
 * Backward-compatible full process pipeline endpoint.
 */
app.post("/api/process", async (req: Request, res: Response) => {
  const { input, cropMode, topNClips, minIntensity } = req.body ?? {};

  if (!input || typeof input !== "string" || !input.trim()) {
    return res.status(400).json({ error: "Missing required 'input' field" });
  }

  const jobId = randomUUID();
  const job: JobState = {
    id: jobId,
    input: input.trim(),
    status: "queued",
    progressPercent: 5,
    currentMessage: "Initializing job...",
    logs: [`[${new Date().toLocaleTimeString()}] Job queued for input: "${input.trim()}"`],
    results: [],
    createdAt: new Date().toISOString(),
    subscribers: [],
  };

  jobs.set(jobId, job);

  (async () => {
    job.status = "running";
    try {
      job.logs.push(`[${new Date().toLocaleTimeString()}] Resolving target...`);
      job.currentMessage = "Resolving YouTube target...";
      job.progressPercent = 10;
      broadcastJobUpdate(job, "progress", {
        stage: "resolving",
        message: job.currentMessage,
        progressPercent: job.progressPercent,
      });

      const resolution = await resolveInput(job.input);
      const targetVideoIds: { videoId: string; title?: string }[] = [];

      if (resolution.type === "channel") {
        job.logs.push(
          `[${new Date().toLocaleTimeString()}] Detected channel. Fetching latest video...`
        );
        job.currentMessage = "Finding recent videos from channel...";
        job.progressPercent = 15;
        broadcastJobUpdate(job, "progress", {
          stage: "resolving",
          message: job.currentMessage,
          progressPercent: job.progressPercent,
        });

        const channelVideos = await fetchChannelLatestVideoIds(resolution.resolvedUrl, 1);
        if (channelVideos.length === 0) {
          throw new Error("No accessible videos found for this channel.");
        }
        targetVideoIds.push(...channelVideos);
      } else {
        const vId = resolution.videoId ?? job.input;
        targetVideoIds.push({ videoId: vId });
      }

      for (const target of targetVideoIds) {
        job.logs.push(
          `[${new Date().toLocaleTimeString()}] Starting extraction for video: ${target.videoId}`
        );

        const onProgress = (event: PipelineProgressEvent) => {
          job.currentMessage = event.message;
          job.progressPercent = event.progressPercent;
          job.logs.push(`[${new Date().toLocaleTimeString()}] ${event.message}`);
          broadcastJobUpdate(job, "progress", event);
        };

        const validCropModes: CropMode[] = ["blur_bg", "pad_black", "original", "center"];
        const resolvedCropMode: CropMode = validCropModes.includes(cropMode)
          ? cropMode
          : "blur_bg";

        const result = await processSingleVideo(
          target.videoId,
          {
            cropMode: resolvedCropMode,
            topNClips: topNClips ? Number(topNClips) : undefined,
            minIntensity: minIntensity ? Number(minIntensity) : undefined,
          },
          onProgress
        );

        job.results.push(result);
      }

      job.status = "completed";
      job.progressPercent = 100;
      job.currentMessage = "Clipping pipeline completed successfully!";
      job.logs.push(`[${new Date().toLocaleTimeString()}] All done!`);

      broadcastJobUpdate(job, "completed", {
        results: job.results,
        message: job.currentMessage,
      });
    } catch (err) {
      job.status = "error";
      job.error = (err as Error).message || "Unknown error occurred";
      job.logs.push(`[${new Date().toLocaleTimeString()}] Error: ${job.error}`);
      broadcastJobUpdate(job, "error", { error: job.error });
    }
  })();

  res.json({ jobId });
});

/**
 * Server-Sent Events endpoint for real-time progress stream.
 */
app.get("/api/jobs/:jobId/stream", (req: Request, res: Response) => {
  const jobId = req.params.jobId as string;
  const job = jobs.get(jobId);

  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  res.write(
    `event: initial\ndata: ${JSON.stringify({
      id: job.id,
      status: job.status,
      progressPercent: job.progressPercent,
      currentMessage: job.currentMessage,
      logs: job.logs,
      results: job.results,
      error: job.error,
    })}\n\n`
  );

  job.subscribers.push(res);

  req.on("close", () => {
    job.subscribers = job.subscribers.filter((s) => s !== res);
  });
});

/**
 * Pollable job status endpoint.
 */
app.get("/api/jobs/:jobId", (req: Request, res: Response) => {
  const jobId = req.params.jobId as string;
  const job = jobs.get(jobId);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }
  res.json({
    id: job.id,
    input: job.input,
    status: job.status,
    progressPercent: job.progressPercent,
    currentMessage: job.currentMessage,
    logs: job.logs,
    results: job.results,
    error: job.error,
    createdAt: job.createdAt,
  });
});

/**
 * Returns all previously processed videos saved on disk.
 */
app.get("/api/clips", async (_req: Request, res: Response) => {
  try {
    const list = await getAllProcessedVideos();
    res.json({ videos: list });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

/**
 * Deletes a processed video folder from disk.
 */
app.delete("/api/clips/:videoId", async (req: Request, res: Response) => {
  const videoId = req.params.videoId as string;
  if (!isValidVideoId(videoId)) {
    return res.status(400).json({ error: "Invalid videoId" });
  }
  const targetDir = resolve(config.outputDir, videoId);
  if (!existsSync(targetDir)) {
    return res.status(404).json({ error: "Video clips directory not found" });
  }

  try {
    await rm(targetDir, { recursive: true, force: true });
    res.json({ success: true, videoId });
  } catch (err) {
    res.status(500).json({ error: (err as Error).message });
  }
});

// Fallback to index.html for SPA navigation
app.use((_req: Request, res: Response) => {
  res.sendFile(resolve(publicDirectory, "index.html"));
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 YouTube Hype Clipper Web UI running at http://localhost:${PORT}`);
});

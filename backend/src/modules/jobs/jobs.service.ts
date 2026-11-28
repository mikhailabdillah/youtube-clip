import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { ProcessedVideoResult } from "../library/library.types.js";
import type { JobState, PipelineProgressEvent, ProgressCallback } from "./jobs.types.js";

const stamp = () => `[${new Date().toLocaleTimeString()}]`;
/** A render step can run for minutes without an event; an SSE comment this often keeps proxies from dropping the idle stream. */
export const SSE_KEEPALIVE_MS = 15_000;

/** In-memory background jobs with SSE fan-out. Jobs live until the process restarts. */
export class JobsService {
  private readonly jobs = new Map<string, JobState>();

  get(jobId: string): JobState | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * Creates a job and runs `work` in the background. `work` reports progress through the callback
   * and returns the rendered results; thrown errors become the job's (short) error message.
   */
  start(input: string, firstLog: string, work: (onProgress: ProgressCallback) => Promise<ProcessedVideoResult[]>): JobState {
    const job: JobState = {
      id: randomUUID(),
      input,
      status: "queued",
      progressPercent: 5,
      currentMessage: "Initializing job...",
      logs: [`${stamp()} ${firstLog}`],
      results: [],
      createdAt: new Date().toISOString(),
      subscribers: [],
    };
    this.jobs.set(job.id, job);

    const onProgress: ProgressCallback = (event) => {
      job.currentMessage = event.message;
      job.progressPercent = event.progressPercent;
      job.logs.push(`${stamp()} ${event.message}`);
      this.broadcast(job, "progress", event);
    };

    job.status = "running";
    work(onProgress)
      .then((results) => {
        job.results.push(...results);
        job.status = "completed";
        job.progressPercent = 100;
        job.currentMessage = "Clipping pipeline completed successfully!";
        job.logs.push(`${stamp()} All done!`);
        this.broadcast(job, "completed", { results: job.results, message: job.currentMessage });
      })
      .catch((err) => {
        job.status = "error";
        job.error = (err as Error).message || "Rendering failed";
        job.logs.push(`${stamp()} Error: ${job.error}`);
        this.broadcast(job, "error", { error: job.error });
      });

    return job;
  }

  /** Public job view (no subscriber sockets). */
  snapshot(job: JobState) {
    const { subscribers: _subscribers, ...rest } = job;
    return rest;
  }

  /** Attaches an SSE client: sends the current state, then live events until the client disconnects. */
  subscribe(job: JobState, req: Request, res: Response): void {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    this.write(res, "initial", this.snapshot(job));
    // A job can finish before the browser connects; replay the terminal event so the UI never hangs.
    if (job.status === "completed") this.write(res, "completed", { results: job.results, message: job.currentMessage });
    if (job.status === "error") this.write(res, "error", { error: job.error });

    job.subscribers.push(res);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), SSE_KEEPALIVE_MS);
    req.on("close", () => {
      clearInterval(keepAlive);
      job.subscribers = job.subscribers.filter((s) => s !== res);
    });
  }

  private broadcast(job: JobState, eventType: string, payload: PipelineProgressEvent | object): void {
    for (const res of job.subscribers) this.write(res, eventType, payload);
  }

  private write(res: Response, eventType: string, payload: unknown): void {
    res.write(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
  }
}

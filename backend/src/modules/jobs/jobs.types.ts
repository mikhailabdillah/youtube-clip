import type { Response } from "express";
import type { ProcessedVideoResult } from "../library/library.types.js";

export interface PipelineProgressEvent {
  stage: "resolving" | "detecting" | "rendering" | "completed" | "error";
  message: string;
  progressPercent: number;
  details?: any;
}

export type ProgressCallback = (event: PipelineProgressEvent) => void;

export interface JobState {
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

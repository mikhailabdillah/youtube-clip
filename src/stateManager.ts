import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { config } from "./config.js";

export interface PendingStreamJob {
  channelId: string;
  title: string;
  attempts: number;
  nextCheckAt: number;
}

export interface PollerState {
  processedVideoIds: string[];
  pendingStreams: Record<string, PendingStreamJob>;
}

export async function loadState(): Promise<PollerState> {
  if (!existsSync(config.stateFile)) {
    return { processedVideoIds: [], pendingStreams: {} };
  }
  const raw = await readFile(config.stateFile, "utf-8");
  return JSON.parse(raw) as PollerState;
}

export async function saveState(state: PollerState): Promise<void> {
  await mkdir(dirname(config.stateFile), { recursive: true });
  // Cap history to 500 IDs to keep the JSON file lightweight
  state.processedVideoIds = state.processedVideoIds.slice(-500);
  await writeFile(config.stateFile, JSON.stringify(state, null, 2), "utf-8");
}
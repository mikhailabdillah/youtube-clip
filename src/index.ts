import { config } from "./config.js";
import { detectHypeClips } from "./peakDetector.js";
import { renderSelectedClips } from "./pipeline.js";
import { loadState, saveState } from "./stateManager.js";
import { checkVideosStatus, fetchRecentVideoIds } from "./youtubeApi.js";

async function processVideoPipeline(videoId: string, title: string): Promise<boolean> {
  const videoUrl = `https://www.youtube.com/watch?v=${videoId}`;
  console.log(`[Pipeline] Analyzing "${title}" (${videoId})...`);

  const { clips } = await detectHypeClips(videoUrl);
  if (clips.length === 0) {
    return false;
  }

  const selected = clips.slice(0, config.topNClips);
  console.log(`[Pipeline] Found ${clips.length} candidates via ${clips[0].source}. Rendering top ${selected.length}...`);
  console.table(selected);

  // Shared render path: bounded concurrency + meta.json, so poller clips show up in the Web UI library.
  const result = await renderSelectedClips(videoId, title, selected);
  for (const clip of result.clips) console.log(`[Pipeline] Saved: ${clip.url}`);

  return true;
}

async function runPollCycle(): Promise<void> {
  const state = await loadState();
  const isFirstRun =
    state.processedVideoIds.length === 0 && Object.keys(state.pendingStreams).length === 0;

  // 1. Discover newly ended live streams across configured channels
  for (const channelId of config.targetChannelIds) {
    try {
      const recentIds = await fetchRecentVideoIds(channelId, 10);
      const unseenIds = recentIds.filter(
        (id) => !state.processedVideoIds.includes(id) && !state.pendingStreams[id]
      );

      if (isFirstRun) {
        state.processedVideoIds.push(...unseenIds);
        console.log(`[Seed] Initialized ${unseenIds.length} existing videos as seen for ${channelId}`);
        continue;
      }

      if (unseenIds.length === 0) continue;

      const statuses = await checkVideosStatus(unseenIds);
      for (const video of statuses) {
        if (video.isEndedLiveStream) {
          console.log(`[Discovered] Ended live stream: "${video.title}" (${video.id})`);
          state.pendingStreams[video.id] = {
            channelId,
            title: video.title,
            attempts: 0,
            nextCheckAt: Date.now(),
          };
        } else if (video.isNewUpload) {
          state.processedVideoIds.push(video.id);
        }
      }
    } catch (err) {
      console.error(`[Error] Polling channel ${channelId}:`, err);
    }
  }

  await saveState(state);

  // 2. Process pending ended streams ready for retry/extraction
  const now = Date.now();
  for (const [videoId, job] of Object.entries(state.pendingStreams)) {
    if (now < job.nextCheckAt) continue;

    try {
      const completed = await processVideoPipeline(videoId, job.title);
      if (completed) {
        delete state.pendingStreams[videoId];
        state.processedVideoIds.push(videoId);
      } else {
        job.attempts += 1;
        if (job.attempts >= 6) {
          console.warn(`[GiveUp] No heatmap/chat ready after 6 retries for ${videoId}. Skipping.`);
          delete state.pendingStreams[videoId];
          state.processedVideoIds.push(videoId);
        } else {
          job.nextCheckAt = Date.now() + 10 * 60 * 1000;
          console.log(`[Retry] ${videoId} still processing chat/heatmap. Retry #${job.attempts} in 10m.`);
        }
      }
    } catch (err) {
      console.error(`[Error] Pipeline failed for ${videoId}:`, err);
      job.attempts += 1;
      job.nextCheckAt = Date.now() + 10 * 60 * 1000;
    }

    await saveState(state);
  }
}

async function main() {
  if (!config.youtubeApiKey) {
    throw new Error("Missing YOUTUBE_API_KEY in .env");
  }
  if (config.targetChannelIds.length === 0) {
    throw new Error("Add at least one UC... channel ID to TARGET_CHANNEL_IDS in .env");
  }

  console.log(`Starting YouTube Hype Clipper (monitoring ${config.targetChannelIds.length} channels)...`);
  await runPollCycle();
  setInterval(runPollCycle, config.pollIntervalMs);
}

main().catch(console.error);
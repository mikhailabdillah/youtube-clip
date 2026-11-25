import { config } from "./config.js";

export interface VideoStatusInfo {
  id: string;
  title: string;
  isEndedLiveStream: boolean;
  isNewUpload: boolean;
  actualEndTime?: string;
}

function getUploadsPlaylistId(channelId: string): string {
  if (!channelId.startsWith("UC")) {
    throw new Error(`Invalid channel ID format (must start with UC): ${channelId}`);
  }
  return `UU${channelId.slice(2)}`;
}

/**
 * Fetches the latest video IDs from a channel's uploads playlist (Costs 1 quota unit).
 */
export async function fetchRecentVideoIds(channelId: string, maxResults = 10): Promise<string[]> {
  const uploadsPlaylistId = getUploadsPlaylistId(channelId);
  const url = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
  url.searchParams.set("part", "contentDetails");
  url.searchParams.set("playlistId", uploadsPlaylistId);
  url.searchParams.set("maxResults", String(maxResults));
  url.searchParams.set("key", config.youtubeApiKey);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`playlistItems.list failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as {
    items?: Array<{ contentDetails?: { videoId?: string } }>;
  };

  return (data.items ?? [])
    .map((item) => item.contentDetails?.videoId)
    .filter((id): id is string => Boolean(id));
}

/**
 * Batch-checks up to 50 video IDs to identify ended live streams (Costs 1 quota unit).
 */
export async function checkVideosStatus(videoIds: string[]): Promise<VideoStatusInfo[]> {
  if (videoIds.length === 0) return [];

  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.searchParams.set("part", "snippet,liveStreamingDetails");
  url.searchParams.set("id", videoIds.join(","));
  url.searchParams.set("key", config.youtubeApiKey);

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`videos.list failed (${res.status}): ${await res.text()}`);
  }

  const data = (await res.json()) as {
    items?: Array<{
      id: string;
      snippet: { title: string; liveBroadcastContent: "none" | "live" | "upcoming" };
      liveStreamingDetails?: { actualStartTime?: string; actualEndTime?: string };
    }>;
  };

  return (data.items ?? []).map((item) => {
    const liveDetails = item.liveStreamingDetails;
    const isEndedLiveStream = Boolean(
      liveDetails?.actualEndTime && item.snippet.liveBroadcastContent === "none"
    );
    const isNewUpload = !liveDetails && item.snippet.liveBroadcastContent === "none";

    return {
      id: item.id,
      title: item.snippet.title,
      isEndedLiveStream,
      isNewUpload,
      actualEndTime: liveDetails?.actualEndTime,
    };
  });
}
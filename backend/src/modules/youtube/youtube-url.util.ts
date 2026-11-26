const VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

export function isValidVideoId(id: unknown): id is string {
  return typeof id === "string" && VIDEO_ID_RE.test(id);
}

function videoResult(videoId: string | null | undefined) {
  if (!isValidVideoId(videoId)) throw new Error("Invalid YouTube URL or video ID");
  return {
    type: "video" as const,
    videoId,
    resolvedUrl: `https://www.youtube.com/watch?v=${videoId}`,
  };
}

/**
 * Parses user input into a video or channel. Anything that is not a recognizable YouTube
 * URL / ID / handle is rejected here, before yt-dlp is ever spawned (AC-1.2).
 */
export async function resolveInput(input: string): Promise<{
  type: "video" | "channel";
  videoId?: string;
  channelId?: string;
  resolvedUrl: string;
}> {
  const trimmed = input.trim();

  if (VIDEO_ID_RE.test(trimmed)) return videoResult(trimmed);

  if (/^UC[a-zA-Z0-9_-]{22}$/.test(trimmed)) {
    return { type: "channel", channelId: trimmed, resolvedUrl: `https://www.youtube.com/channel/${trimmed}` };
  }

  if (/^@[\w.-]{3,30}$/.test(trimmed)) {
    return { type: "channel", resolvedUrl: `https://www.youtube.com/${trimmed}` };
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid YouTube URL or video ID");
  }

  const host = url.hostname.toLowerCase();
  const isYouTube = host === "youtube.com" || host.endsWith(".youtube.com");
  if (!["http:", "https:"].includes(url.protocol) || (!isYouTube && host !== "youtu.be")) {
    throw new Error("Only YouTube links are supported");
  }

  if (host === "youtu.be") return videoResult(url.pathname.split("/")[1]);

  const vParam = url.searchParams.get("v");
  if (vParam) return videoResult(vParam);

  const [, first, second] = url.pathname.split("/");
  if (first === "live" || first === "shorts") return videoResult(second);

  if (first?.startsWith("@") || first === "channel") {
    return { type: "channel", resolvedUrl: `https://www.youtube.com${url.pathname}` };
  }

  throw new Error("Invalid YouTube URL or video ID");
}

import type { DetectionService } from "../detection/detection.service.js";
import type { DetectionResult } from "../detection/detection.types.js";
import type { YoutubeDlService } from "../youtube/youtube-dl.service.js";
import { resolveInput } from "../youtube/youtube-url.util.js";
import type { InspectDto } from "./dto/inspect.dto.js";

/** FR-1 preview: validate the input, resolve channels to their latest video, then detect candidates. */
export class InspectService {
  constructor(
    private readonly detection: DetectionService,
    private readonly youtubeDl: YoutubeDlService
  ) {}

  async inspect({ input, cutDuration }: InspectDto): Promise<DetectionResult> {
    const resolution = await resolveInput(input);
    let targetUrl = resolution.resolvedUrl;

    if (resolution.type === "channel") {
      const channelVideos = await this.youtubeDl.fetchChannelLatestVideoIds(resolution.resolvedUrl, 1);
      if (channelVideos.length === 0) throw new Error("No accessible videos found for this channel.");
      targetUrl = `https://www.youtube.com/watch?v=${channelVideos[0].videoId}`;
    }

    return this.detection.detectHypeClips(targetUrl, { cutDuration });
  }
}

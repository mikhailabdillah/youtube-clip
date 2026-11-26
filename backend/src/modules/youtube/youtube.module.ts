import { YoutubeDataApiService } from "./youtube-data-api.service.js";
import { YoutubeDlService } from "./youtube-dl.service.js";

export class YoutubeModule {
  readonly youtubeDlService = new YoutubeDlService();
  readonly youtubeDataApiService = new YoutubeDataApiService();
}

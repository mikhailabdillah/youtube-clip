import type { DetectionModule } from "../detection/detection.module.js";
import type { RenderModule } from "../render/render.module.js";
import type { YoutubeModule } from "../youtube/youtube.module.js";
import { PollerStateRepository } from "./poller-state.repository.js";
import { PollerService } from "./poller.service.js";

export class PollerModule {
  readonly pollerService: PollerService;

  constructor(youtube: YoutubeModule, detection: DetectionModule, render: RenderModule) {
    this.pollerService = new PollerService(
      new PollerStateRepository(),
      youtube.youtubeDataApiService,
      detection.detectionService,
      render.renderService
    );
  }
}

import type { DetectionModule } from "../detection/detection.module.js";
import type { YoutubeModule } from "../youtube/youtube.module.js";
import { InspectController } from "./inspect.controller.js";
import { InspectService } from "./inspect.service.js";

export class InspectModule {
  readonly inspectService: InspectService;
  readonly controller: InspectController;

  constructor(detection: DetectionModule, youtube: YoutubeModule) {
    this.inspectService = new InspectService(detection.detectionService, youtube.youtubeDlService);
    this.controller = new InspectController(this.inspectService);
  }
}

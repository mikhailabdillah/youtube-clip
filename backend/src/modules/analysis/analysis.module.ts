import type { CaptionsModule } from "../captions/captions.module.js";
import type { DetectionModule } from "../detection/detection.module.js";
import type { YoutubeModule } from "../youtube/youtube.module.js";
import { AnalysisController } from "./analysis.controller.js";
import { AnalysisService } from "./analysis.service.js";
import { GeminiService } from "./gemini.service.js";

export class AnalysisModule {
  readonly geminiService = new GeminiService();
  readonly analysisService: AnalysisService;
  readonly controller: AnalysisController;

  constructor(detection: DetectionModule, youtube: YoutubeModule, captions: CaptionsModule) {
    this.analysisService = new AnalysisService(
      detection.detectionService,
      youtube.youtubeDlService,
      captions.captionsService,
      this.geminiService
    );
    this.controller = new AnalysisController(this.analysisService);
  }
}

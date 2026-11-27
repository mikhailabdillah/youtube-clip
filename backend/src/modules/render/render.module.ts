import type { AnalysisModule } from "../analysis/analysis.module.js";
import type { CaptionsModule } from "../captions/captions.module.js";
import type { DetectionModule } from "../detection/detection.module.js";
import type { JobsModule } from "../jobs/jobs.module.js";
import type { LibraryModule } from "../library/library.module.js";
import type { YoutubeModule } from "../youtube/youtube.module.js";
import { RenderController } from "./render.controller.js";
import { RenderService } from "./render.service.js";
import { FaceDetectorService } from "./face-detector.service.js";
import { VideoProcessorService } from "./video-processor.service.js";

export class RenderModule {
  readonly videoProcessorService = new VideoProcessorService(new FaceDetectorService());
  readonly renderService: RenderService;
  readonly controller: RenderController;

  constructor(
    library: LibraryModule,
    detection: DetectionModule,
    youtube: YoutubeModule,
    jobs: JobsModule,
    captions: CaptionsModule,
    analysis: AnalysisModule
  ) {
    this.renderService = new RenderService(
      this.videoProcessorService,
      library.libraryService,
      detection.detectionService,
      youtube.youtubeDlService,
      captions.captionsService,
      analysis.geminiService
    );
    this.controller = new RenderController(this.renderService, jobs.jobsService);
  }
}

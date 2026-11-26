import { DetectionService } from "./detection.service.js";

export class DetectionModule {
  readonly detectionService = new DetectionService();
}

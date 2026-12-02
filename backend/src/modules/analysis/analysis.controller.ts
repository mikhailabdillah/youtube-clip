import { Router, type Response } from "express";
import type { AnalysisService } from "./analysis.service.js";
import type { AnalyzeResult } from "./analysis.types.js";
import { parseAnalyzeDto } from "./dto/analyze.dto.js";

/** POST /api/v1/videos/analyze */
export class AnalysisController {
  readonly router = Router();

  constructor(private readonly analysisService: AnalysisService) {
    this.router.post("/v1/videos/analyze", (req, res) => this.analyze(req.body, res));
  }

  private async analyze(body: unknown, res: Response) {
    const dto = parseAnalyzeDto(body); // missing url -> 400 via the exception filter
    try {
      res.json(await this.analysisService.analyze(dto));
    } catch (err) {
      // Contract: analysis failures (bad URL, yt-dlp error) are 200 + message; the UI shows `message`.
      const failed: AnalyzeResult = {
        videoId: "",
        title: "",
        duration: 0,
        source: "none",
        message: (err as Error).message || "Failed to analyze video",
        clips: [],
        taxonomy: null,
        hasCaptions: false,
        availableCaptionLanguages: [],
        videoSummary: "",
        chapterSummaries: [],
        recommendedClips: [],
        scoredBy: "manual",
        chaptersBy: null,
        aiCaptions: false,
        whisperCaptions: false,
      };
      res.json(failed);
    }
  }
}

import { Router, type Request, type Response } from "express";
import type { JobsService } from "../jobs/jobs.service.js";
import { parseProcessDto, parseRenderDto } from "./dto/render.dto.js";
import type { RenderService } from "./render.service.js";

/** POST /api/v1/clips/render (selected clips), POST /api/process (legacy detect + render). Both return { jobId }. */
export class RenderController {
  readonly router = Router();

  constructor(
    private readonly renderService: RenderService,
    private readonly jobsService: JobsService
  ) {
    this.router.post("/v1/clips/render", (req, res) => this.render(req, res));
    this.router.post("/process", (req, res) => this.process(req, res));
  }

  private render(req: Request, res: Response) {
    const dto = parseRenderDto(req.body);
    const job = this.jobsService.start(
      dto.videoId,
      `Render job queued for ${dto.clips.length} clip(s) of video ${dto.videoId}`,
      async (onProgress) => [
        await this.renderService.renderSelectedClips(
          dto.videoId,
          dto.title,
          dto.clips,
          dto.cropMode,
          onProgress,
          dto.captionStyle,
          dto.splitIntroSeconds
        ),
      ]
    );
    res.json({ jobId: job.id });
  }

  private process(req: Request, res: Response) {
    const dto = parseProcessDto(req.body);
    const job = this.jobsService.start(dto.input, `Job queued for input: "${dto.input}"`, (onProgress) =>
      this.renderService.processInput(dto, onProgress)
    );
    res.json({ jobId: job.id });
  }
}

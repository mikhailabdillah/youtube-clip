import { Router, type Response } from "express";
import { parseInspectDto } from "./dto/inspect.dto.js";
import type { InspectService } from "./inspect.service.js";

/** POST /api/inspect, GET /api/inspect */
export class InspectController {
  readonly router = Router();

  constructor(private readonly inspectService: InspectService) {
    this.router.post("/inspect", (req, res) => this.inspect(req.body, res));
    this.router.get("/inspect", (req, res) => this.inspect(req.query, res));
  }

  private async inspect(source: unknown, res: Response) {
    const dto = parseInspectDto(source); // missing input -> 400 via the exception filter
    try {
      res.json(await this.inspectService.inspect(dto));
    } catch (err) {
      // Contract: inspection failures (bad URL, yt-dlp error) are 200 + message; the UI shows `message`.
      res.json({
        videoId: "",
        title: "",
        duration: 0,
        source: "none",
        message: (err as Error).message || "Failed to inspect video",
        clips: [],
      });
    }
  }
}

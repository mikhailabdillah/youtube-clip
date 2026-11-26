import { Router, type Request, type Response } from "express";
import { BadRequestException, NotFoundException } from "../../common/exceptions/http.exception.js";
import { isValidVideoId } from "../youtube/youtube-url.util.js";
import type { LibraryService } from "./library.service.js";

/** GET /api/clips, DELETE /api/clips/:videoId */
export class LibraryController {
  readonly router = Router();

  constructor(private readonly libraryService: LibraryService) {
    this.router.get("/clips", (req, res) => this.findAll(req, res));
    this.router.delete("/clips/:videoId", (req, res) => this.remove(req, res));
  }

  private async findAll(_req: Request, res: Response) {
    res.json({ videos: await this.libraryService.findAll() });
  }

  private async remove(req: Request, res: Response) {
    const videoId = req.params.videoId as string;
    // Blocks path traversal such as DELETE /api/clips/.. (would resolve to the project root).
    if (!isValidVideoId(videoId)) throw new BadRequestException("Invalid videoId");
    if (!(await this.libraryService.remove(videoId))) {
      throw new NotFoundException("Video clips directory not found");
    }
    res.json({ success: true, videoId });
  }
}

import { Router, type Request, type Response } from "express";
import { BadRequestException, NotFoundException } from "../../common/exceptions/http.exception.js";
import { isValidVideoId } from "../youtube/youtube-url.util.js";
import type { LibraryService } from "./library.service.js";

/** GET /api/clips, DELETE /api/clips (everything), /api/clips/:videoId (one video), /api/clips/:videoId/:fileName (one clip) */
export class LibraryController {
  readonly router = Router();

  constructor(private readonly libraryService: LibraryService) {
    this.router.get("/clips", (req, res) => this.findAll(req, res));
    this.router.delete("/clips", (req, res) => this.removeAll(req, res));
    this.router.delete("/clips/:videoId", (req, res) => this.remove(req, res));
    this.router.delete("/clips/:videoId/:fileName", (req, res) => this.removeClip(req, res));
  }

  private async findAll(_req: Request, res: Response) {
    res.json({ videos: await this.libraryService.findAll() });
  }

  private async removeAll(_req: Request, res: Response) {
    res.json({ success: true, removed: await this.libraryService.removeAll() });
  }

  private async removeClip(req: Request, res: Response) {
    const videoId = req.params.videoId as string;
    const fileName = req.params.fileName as string;
    // A bare .mp4 name (no slashes or "..") that must also be listed in meta.json (checked in the service).
    if (!isValidVideoId(videoId) || !/^[\w.-]+\.mp4$/.test(fileName) || fileName.includes("..")) {
      throw new BadRequestException("Invalid videoId or clip file name");
    }
    if (!(await this.libraryService.removeClip(videoId, fileName))) {
      throw new NotFoundException("Clip not found in the library");
    }
    res.json({ success: true, videoId, fileName });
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

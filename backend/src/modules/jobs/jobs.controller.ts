import { Router, type Request, type Response } from "express";
import { NotFoundException } from "../../common/exceptions/http.exception.js";
import type { JobsService } from "./jobs.service.js";

/** GET /api/jobs/:jobId, GET /api/jobs/:jobId/stream (SSE) */
export class JobsController {
  readonly router = Router();

  constructor(private readonly jobsService: JobsService) {
    this.router.get("/jobs/:jobId/stream", (req, res) => this.stream(req, res));
    this.router.get("/jobs/:jobId", (req, res) => this.findOne(req, res));
  }

  private findJob(req: Request) {
    const job = this.jobsService.get(req.params.jobId as string);
    if (!job) throw new NotFoundException("Job not found");
    return job;
  }

  private findOne(req: Request, res: Response) {
    res.json(this.jobsService.snapshot(this.findJob(req)));
  }

  private stream(req: Request, res: Response) {
    this.jobsService.subscribe(this.findJob(req), req, res);
  }
}

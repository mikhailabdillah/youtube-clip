import { existsSync } from "node:fs";
import { join } from "node:path";
import express, { Router, type Express } from "express";
import { config } from "./common/config/config.js";
import { NotFoundException } from "./common/exceptions/http.exception.js";
import { httpExceptionFilter } from "./common/filters/http-exception.filter.js";
import { DetectionModule } from "./modules/detection/detection.module.js";
import { InspectModule } from "./modules/inspect/inspect.module.js";
import { JobsModule } from "./modules/jobs/jobs.module.js";
import { LibraryModule } from "./modules/library/library.module.js";
import { RenderModule } from "./modules/render/render.module.js";
import { YoutubeModule } from "./modules/youtube/youtube.module.js";

/**
 * Root module: the composition root (Nest's AppModule + DI container, wired by hand).
 * Each module creates its own services and receives the modules it depends on.
 */
export class AppModule {
  readonly youtube = new YoutubeModule();
  readonly detection = new DetectionModule();
  readonly library = new LibraryModule();
  readonly jobs = new JobsModule();
  readonly render = new RenderModule(this.library, this.detection, this.youtube, this.jobs);
  readonly inspect = new InspectModule(this.detection, this.youtube);

  createHttpApp(): Express {
    const app = express();
    app.use(express.json());

    // Rendered clips, with Range support for <video> seeking
    app.use("/clips", express.static(config.outputDir, { maxAge: "1d", acceptRanges: true }));

    const api = Router();
    for (const module of [this.inspect, this.render, this.jobs, this.library]) {
      api.use(module.controller.router);
    }
    api.use(() => {
      throw new NotFoundException("Route not found");
    });
    app.use("/api", api);

    // Production: serve the built Vite app (in dev, Vite serves it and proxies /api + /clips here)
    if (existsSync(config.frontendDistDir)) {
      app.use(express.static(config.frontendDistDir));
      app.use((_req, res) => res.sendFile(join(config.frontendDistDir, "index.html")));
    } else {
      app.use(() => {
        throw new NotFoundException("Frontend not built. Run `pnpm dev` and open http://localhost:5173, or `pnpm build`.");
      });
    }

    app.use(httpExceptionFilter);
    return app;
  }
}

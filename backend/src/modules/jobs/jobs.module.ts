import { JobsController } from "./jobs.controller.js";
import { JobsService } from "./jobs.service.js";

export class JobsModule {
  readonly jobsService = new JobsService();
  readonly controller = new JobsController(this.jobsService);
}

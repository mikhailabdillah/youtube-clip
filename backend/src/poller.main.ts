import { AppModule } from "./app.module.js";
import { PollerModule } from "./modules/poller/poller.module.js";

// Background channel poller (Mode B). Reuses the same services as the web app, without HTTP.
const app = new AppModule();
const poller = new PollerModule(app.youtube, app.detection, app.render);

poller.pollerService.start().catch((err) => {
  console.error(err);
  process.exit(1);
});

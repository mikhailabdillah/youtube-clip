import { AppModule } from "./app.module.js";
import { config } from "./common/config/config.js";

const app = new AppModule().createHttpApp();

app.listen(config.port, "0.0.0.0", () => {
  console.log(`🚀 YouTube Hype Clipper API running at http://localhost:${config.port}`);
});

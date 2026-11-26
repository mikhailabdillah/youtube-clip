import { AppModule } from "./app.module.js";
import { config } from "./common/config/config.js";
import { abortChildProcesses } from "./common/utils/exec.util.js";

const app = new AppModule().createHttpApp();

// Express 5 passes listen errors (e.g. EADDRINUSE) to this callback instead of throwing.
const server = app.listen(config.port, "0.0.0.0", (err?: Error) => {
  if (err) {
    const inUse = (err as NodeJS.ErrnoException).code === "EADDRINUSE";
    console.error(
      inUse
        ? `❌ Port ${config.port} is already in use (often the Docker container, which maps 3000).\n` +
            "   Stop it with `docker compose down`, or use another port: PORT=3001 BACKEND_URL=http://localhost:3001 pnpm dev"
        : `❌ Server failed to start: ${err.message}`
    );
    process.exit(1);
  }
  console.log(`🚀 YouTube Hype Clipper API running at http://localhost:${config.port}`);
});

// Graceful shutdown (Ctrl+C, `docker stop`, tsx watch restarts): stop accepting connections, kill
// yt-dlp/ffmpeg children, let in-flight requests finish, then cut long-lived SSE streams.
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals) {
  if (shuttingDown) {
    console.log("Forced exit.");
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`\n${signal} received, shutting down (press Ctrl+C again to force)...`);
  abortChildProcesses();
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  // SSE job streams never end on their own; give normal requests 5s first.
  setTimeout(() => server.closeAllConnections(), 5_000).unref();
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

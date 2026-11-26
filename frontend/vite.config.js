import { defineConfig } from "vite";

// Dev: Vite serves the UI on :5173 and proxies API calls, SSE streams and clip files to the backend.
// Prod: `vite build` -> frontend/dist, which the backend serves itself.
const backend = process.env.BACKEND_URL ?? "http://localhost:3000";

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/api": backend,
      "/clips": backend,
    },
  },
});

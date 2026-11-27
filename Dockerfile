FROM node:22-bookworm-slim

# Install system dependencies: ffmpeg (Debian's build includes libass for burned-in captions),
# caption fonts for libass (Montserrat is not packaged in bookworm: fontconfig falls back unless you add the TTF), python3, curl, ca-certificates
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    fonts-liberation \
    fonts-dejavu-core \
    fonts-crosextra-carlito \
    python3 \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install latest yt-dlp binary directly
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp

# JS runtime for yt-dlp's YouTube n/sig challenge solver. Without it formats go missing and
# downloads can come back audio-only.
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# Enable pnpm
RUN corepack enable && corepack prepare pnpm@12.23.0 --activate

WORKDIR /app

# Workspace manifests first so the dependency layer is cached across source changes
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY backend/package.json ./backend/
COPY frontend/package.json ./frontend/
RUN pnpm install --frozen-lockfile

# Sources
COPY backend/tsconfig.json ./backend/
COPY backend/src ./backend/src
COPY backend/models ./backend/models
COPY frontend/index.html frontend/vite.config.js ./frontend/
COPY frontend/src ./frontend/src

# backend/dist (tsc) + frontend/dist (vite); the backend serves frontend/dist in production
RUN pnpm run build

# Mount points for clips and data
RUN mkdir -p /app/clips /app/data

EXPOSE 3000

ENV NODE_ENV=production \
    PORT=3000 \
    OUTPUT_DIR=/app/clips \
    STATE_FILE=/app/data/poller-state.json

CMD ["node", "backend/dist/main.js"]

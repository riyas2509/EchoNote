# ==============================================================================
# EchoNote Production Cloud Run Multi-Stage Dockerfile
# ==============================================================================
# Target: Google Cloud Run (Container runtime, Linux x86_64, non-root user)
# Base: Node.js 22 LTS Bookworm (Debian slim)
# ==============================================================================

# ------------------------------------------------------------------------------
# Stage 1: Build Application Bundles (Vite frontend + esbuild server bundle)
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install build dependencies
COPY package.json package-lock.json ./
RUN npm ci

# Target build environment: production (default) or staging
ARG TARGET_ENV=production

# Copy full application source for compilation
COPY . .

# Environment-specific Firebase client config validation & selection (container layer only)
RUN if [ "$TARGET_ENV" = "staging" ]; then \
      node --input-type=module -e ' \
        import fs from "node:fs"; \
        const stagingPath = "firebase-applet-config.staging.json"; \
        if (!fs.existsSync(stagingPath)) { \
          console.error("Missing staging Firebase config:", stagingPath); \
          process.exit(1); \
        } \
        let cfg; \
        try { \
          cfg = JSON.parse(fs.readFileSync(stagingPath, "utf8")); \
        } catch (e) { \
          console.error("Invalid JSON in staging Firebase config:", e.message); \
          process.exit(1); \
        } \
        if (cfg.projectId !== "echonote-staging") { \
          console.error("Invalid staging projectId:", cfg.projectId); \
          process.exit(1); \
        } \
        if (cfg.appId !== "1:113524085497:web:20f341904fbb72c131c828") { \
          console.error("Invalid staging appId:", cfg.appId); \
          process.exit(1); \
        } \
        if (cfg.authDomain !== "echonote-staging.firebaseapp.com") { \
          console.error("Invalid staging authDomain:", cfg.authDomain); \
          process.exit(1); \
        } \
        if (cfg.storageBucket !== "echonote-staging.firebasestorage.app") { \
          console.error("Invalid staging storageBucket:", cfg.storageBucket); \
          process.exit(1); \
        } \
        if (String(cfg.messagingSenderId) !== "113524085497") { \
          console.error("Invalid staging messagingSenderId:", cfg.messagingSenderId); \
          process.exit(1); \
        } \
        if (!cfg.apiKey || typeof cfg.apiKey !== "string" || cfg.apiKey.length < 20) { \
          console.error("Missing or invalid staging apiKey"); \
          process.exit(1); \
        } \
        const forbiddenKeys = ["private_key", "private_key_id", "client_secret", "secretKey", "serviceAccount", "credentials"]; \
        for (const k of forbiddenKeys) { \
          if (k in cfg) { \
            console.error("Prohibited server credential field found in client staging config:", k); \
            process.exit(1); \
          } \
        } \
        fs.copyFileSync(stagingPath, "firebase-applet-config.json"); \
        console.log("Selected and verified staging Firebase configuration in container layer."); \
      '; \
    elif [ "$TARGET_ENV" = "production" ]; then \
      node --input-type=module -e ' \
        import fs from "node:fs"; \
        const prodPath = "firebase-applet-config.json"; \
        if (!fs.existsSync(prodPath)) { \
          console.error("Missing production Firebase config:", prodPath); \
          process.exit(1); \
        } \
        let cfg; \
        try { \
          cfg = JSON.parse(fs.readFileSync(prodPath, "utf8")); \
        } catch (e) { \
          console.error("Invalid JSON in production Firebase config:", e.message); \
          process.exit(1); \
        } \
        if (cfg.projectId !== "echonote-2509") { \
          console.error("Invalid production projectId:", cfg.projectId); \
          process.exit(1); \
        } \
        console.log("Verified production Firebase configuration in container layer."); \
      '; \
    else \
      echo "ERROR: Invalid TARGET_ENV: '$TARGET_ENV'. Must be 'staging' or 'production'." >&2; \
      exit 1; \
    fi

# Build Vite client SPA (into dist/) and bundle server (into dist/server.cjs)
RUN npm run build

# ------------------------------------------------------------------------------
# Stage 2: Production Runtime Image
# ------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runner

WORKDIR /app

# Ensure curl is available for local container healthchecks (Cloud Run uses native HTTP probes),
# install system ffmpeg/ffprobe for deterministic media processing,
# and install Chromium + Noto fonts for multilingual server-side PDF rendering
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ca-certificates \
    ffmpeg \
    chromium \
    fontconfig \
    fonts-noto-core \
    fonts-noto-cjk \
    fonts-noto-ui-core \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV PORT=3000
ENV FFMPEG_PATH=/usr/bin/ffmpeg
ENV FFPROBE_PATH=/usr/bin/ffprobe
ENV FFMPEG_BIN=/usr/bin/ffmpeg
ENV CHROMIUM_PATH=/usr/bin/chromium
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true

# Install production dependencies only (ffmpeg-static skips GitHub download via FFMPEG_BIN)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy compiled bundles and static distribution from builder stage
COPY --from=builder /app/dist ./dist

# Copy required runtime config and public assets
COPY public ./public
COPY --from=builder /app/firebase-applet-config.json ./

# Ensure ffmpeg-static binary has execute permissions
RUN if [ -d "node_modules/ffmpeg-static" ]; then chmod +x node_modules/ffmpeg-static/ffmpeg* 2>/dev/null || true; fi

# Run as non-root user node (UID 1000) for hardened container security
USER node

# Expose container port (Cloud Run sets PORT=8080 or PORT=3000)
EXPOSE 3000

# Healthcheck for container runtimes that inspect Docker HEALTHCHECK
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:${PORT:-3000}/api/health || exit 1

# Start authoritative Express backend
CMD ["node", "dist/server.cjs"]

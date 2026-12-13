# syntax=docker/dockerfile:1
#
# Tributary — single-image bundle.
#
# Contains: the API + WS server, the built web app (served from the same
# port), ffmpeg for post-production, and the local AI workers
# (faster-whisper for transcription/live captions, Piper TTS for the voice
# agent) with their models pre-downloaded so the container works offline.
#
#   docker compose up --build -d      ->  http://localhost:4100
#
# Data (sqlite db, media, uploads) lives in the /data volume.
# To skip the AI workers and shrink the image, delete the python/pip layer
# and the model pre-download RUN below — captions/TTS/transcription then
# stay off unless you mount your own python.

# ---------- build stage ----------
FROM node:22-bookworm-slim AS builder
WORKDIR /app

# Toolchain for native deps (better-sqlite3 usually installs prebuilds;
# this is the fallback so the build never depends on prebuild availability).
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@12.15.0 --activate

# Install deps first (layer cache): workspace manifests + lockfile only.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY cli/package.json cli/
RUN pnpm install --frozen-lockfile

# Then the source, and build server + web.
COPY . .
RUN pnpm --filter @tributary/server build && pnpm --filter @tributary/web build

# ---------- runtime stage ----------
FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    TRIBUTARY_DATA_DIR=/data \
    PORT=4100

# ffmpeg = post-production toolchain; python = caption/TTS worker host;
# python-is-python3 = the workers spawn `python` by default.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip python-is-python3 \
 && rm -rf /var/lib/apt/lists/* \
 && pip install --no-cache-dir --break-system-packages \
      faster-whisper piper-tts

WORKDIR /app

# Server + built web app. pnpm's node_modules uses relative symlinks into
# the root virtual store, so both levels are copied together.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/server/node_modules ./server/node_modules
COPY --from=builder /app/server/package.json ./server/
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

# Worker scripts (spawned as subprocesses of the server).
COPY tools ./tools

# Pre-download the models so first caption/speech/summary needs no network:
#   - Piper voice -> tools/voices/en_US-ryan-high.onnx
#   - faster-whisper "base" -> HuggingFace cache (used by both the caption
#     worker and the transcript job)
RUN python -m piper.download_voices en_US-ryan-high --download-dir tools/voices \
 && python -c "from faster_whisper import WhisperModel; WhisperModel('base', device='cpu', compute_type='int8')"

VOLUME /data
EXPOSE 4100

CMD ["node", "server/dist/index.js"]

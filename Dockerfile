FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=96 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CHROMIUM_PATH=/usr/bin/chromium \
    CHROMIUM_NO_SANDBOX=1 \
    PORT=10000

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ffmpeg fonts-dejavu-core fonts-noto-color-emoji ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --chown=node:node server.mjs renderer.mjs coordinator.mjs ./
COPY --chown=node:node fast/ ./fast/
COPY --chown=node:node public/ ./public/
USER node
EXPOSE 10000
CMD ["node", "server.mjs"]

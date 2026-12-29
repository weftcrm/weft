# SPDX-License-Identifier: AGPL-3.0-only
#
# The Weft app for the test server (S13): the web app, built, and the core's
# commands (provision, migrate, load-fixture, install-code, work), which run
# TypeScript directly with Node.js 24. Built from the root of the repository
# by install.sh; nothing secret goes into the image: every setting comes from
# the environment when a container starts.
#
# The base image is pinned by version and digest, like the images of
# compose.yaml; README.md says how to move a pin.
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# Keep Debian copyright notices for the standalone PDF reader and resource limiter.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils util-linux \
    && test -s /usr/share/doc/poppler-utils/copyright && test -x /usr/bin/prlimit \
    && rm -rf /var/lib/apt/lists/*

ENV CI=true \
    NEXT_TELEMETRY_DISABLED=1

RUN npm install --global --no-fund --no-audit pnpm@12.31.0 \
    && npm cache clean --force

WORKDIR /srv/weft
COPY . .

# The store lives only for this layer: node_modules keeps its own copy.
RUN pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store \
    && pnpm --filter @weft/web build \
    && rm -rf /tmp/pnpm-store /root/.cache \
    && mkdir -p /var/lib/weft/files/tmp \
    && chown -R node:node /srv/weft/apps/web/.next /var/lib/weft/files/tmp

LABEL org.weft.file-handoff="1"
ARG WEFT_VERSION
ENV WEFT_VERSION=${WEFT_VERSION} \
    NODE_ENV=production WEFT_LISTEN_HOST=0.0.0.0
USER node
WORKDIR /srv/weft/apps/web
EXPOSE 3000

# Answered by the app itself: without the edge's secret every request gets
# 403, so 403 here means the app is up and refuses a direct request.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=12 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/stato').then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))"]

CMD ["node", "server.ts"]

# SPDX-License-Identifier: AGPL-3.0-only
#
# The Weft app for the test server (S13): the web app, built, and the core's
# commands (provision, migrate, load-fixture, install-code, work), which run
# TypeScript directly with Node.js 24. Built from the root of the repository
# by install.sh; nothing secret goes into the image: every setting comes from
# the environment when a container starts.
FROM node:24-bookworm-slim

ENV CI=true \
    NEXT_TELEMETRY_DISABLED=1

RUN npm install --global --no-fund --no-audit pnpm@12.26.0 \
    && npm cache clean --force

WORKDIR /srv/weft
COPY . .

# The store lives only for this layer: node_modules keeps its own copy.
RUN pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store \
    && pnpm --filter @weft/web build \
    && rm -rf /tmp/pnpm-store /root/.cache \
    && mkdir -p /var/lib/weft/files \
    && chown -R node:node /srv/weft/apps/web/.next /var/lib/weft/files

ENV NODE_ENV=production
USER node
WORKDIR /srv/weft/apps/web
EXPOSE 3000

# Answered by the app itself: without the edge's secret every request gets
# 403, so 403 here means the app is up and refuses a direct request.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=12 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/stato').then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))"]

CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", "3000"]

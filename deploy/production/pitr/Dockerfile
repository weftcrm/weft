# SPDX-License-Identifier: AGPL-3.0-only
ARG POSTGRES_IMAGE
FROM ${POSTGRES_IMAGE}
# The dedicated server uses the official Bookworm images with the PGDG repository.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 pgbackrest=2.60.2-1.pgdg12+1 && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 archive.py /usr/local/bin/weft-pgbackrest

# SPDX-License-Identifier: AGPL-3.0-only
ARG POSTGRES_IMAGE
FROM ${POSTGRES_IMAGE}
# Check the direct packages against the reviewed Bookworm and PGDG indexes.
COPY packages.sha256 /tmp/packages.sha256
RUN set -eu; cd /tmp; arch=$(dpkg --print-architecture); \
    apt-get update; apt-get download python3=3.11.2-1+b1 pgbackrest=2.60.2-1.pgdg12+1; \
    for package in python3 pgbackrest; do \
        grep "  ${package}_.*_${arch}.deb$" packages.sha256 | sha256sum --strict -c -; \
    done; \
    apt-get install -y --no-install-recommends ./python3_*.deb ./pgbackrest_*.deb; \
    rm -rf /var/lib/apt/lists/* ./*.deb packages.sha256
COPY --chmod=755 archive.py /usr/local/bin/weft-pgbackrest

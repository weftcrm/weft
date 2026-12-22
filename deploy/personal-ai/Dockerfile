# SPDX-License-Identifier: AGPL-3.0-only
FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS registry
COPY packages/core/src/ai/programs.ts /programs.ts
RUN node --input-type=module -e 'import {personalPrograms} from "/programs.ts";console.log(JSON.stringify(personalPrograms))' > /registry.json

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3-aiohttp python3-cryptography ca-certificates libstdc++6 libatomic1 libseccomp2 \
    && rm -rf /var/lib/apt/lists/* && mkdir /bus /profiles && chmod 700 /bus /profiles
WORKDIR /service
COPY --from=registry /registry.json .
COPY deploy/personal-ai/*.py ./
ENTRYPOINT ["python3", "-B", "-u"]
CMD ["gateway.py"]

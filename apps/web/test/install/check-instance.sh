#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run from the revision under test. Each instance has its own local CA.
set -euo pipefail
root="$PWD"
if [[ "$1" == head ]]; then
  expected=$(sed -n 's/^export const MAIL_BYTES = \([0-9]*\);$/\1/p' packages/core/src/connectors/inbound.ts)
  test "$(docker exec weft-edge-1 printenv WEFT_MAIL_BYTES)" = "$expected"
  bash apps/web/test/install/mail-edge.sh
fi
ca="$RUNNER_TEMP/$1-root.crt"
report="$RUNNER_TEMP/$1.json"
cd apps/web
for attempt in $(seq 1 30); do
  if sudo docker cp weft-edge-1:/data/caddy/pki/authorities/local/root.crt "$ca" 2>/dev/null; then
    break
  fi
  sleep 2
done
test -s "$ca"
if [[ "$LOAD" == sales ]]; then
  # Only the disposable web and MCP containers and checker use this
  # test release. Leave the image and the checkout untouched.
  web="$(node --input-type=module -e '
    import { releaseRoot } from "./test/browser/release-root.ts";
    console.log((await releaseRoot("../..")).web);
  ')"
  barrier() {
    for service in app mcp; do
      for name in target-key.json target.json; do
        docker cp "$1/packages/core/barrier/$name" "weft-$service-1:/srv/weft/packages/core/barrier/$name"
      done
    done
  }
  trap 'barrier "$root"' EXIT
  barrier "$web/../.."
  cd "$web"
fi
sudo WEFT_HOME="$WEFT_HOME" NODE_EXTRA_CA_CERTS="$ca" \
  WEFT_MCP_LATENCY_REPORT="$report" \
  WEFT_MCP_LOAD="$LOAD" WEFT_OFFICIAL_PLUGIN_ROOT="$root/plugins" \
  "$(command -v node)" "$root/apps/web/test/install/check-installed.ts"

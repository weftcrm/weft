#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Probe the shipped edge with an upstream that always consumes the body.
# A real app may reject a missing signature before Caddy has read any bytes.
set -euo pipefail
edge="mail-edge-$$"
sink="mail-sink-$$"
trap 'docker rm -fv "$edge" "$sink" >/dev/null 2>&1 || true' EXIT
image=$(awk '/image: caddy:/{print $2}' deploy/test-server/compose.yaml)
limit=$(sed -n 's/^export const MAIL_BYTES = \([0-9]*\);$/\1/p' packages/core/src/connectors/inbound.ts)
docker run -d --name "$sink" --add-host app:127.0.0.1 -p 127.0.0.1::443 --entrypoint node "${1:-weft-app:local}" -e '
  require("node:http").createServer((req,res)=>{
    if(req.headers["x-weft-mail-overflow"]==="1" && req.method==="GET"){
      res.writeHead(413);res.end("counted");return;
    }
    let bytes=0;
    req.on("data",chunk=>bytes+=chunk.length);
    req.on("end",()=>res.end(String(bytes)));
  }).listen(3000,"127.0.0.1")
' >/dev/null
docker run -d --name "$edge" --network "container:$sink" \
  -e WEFT_SITE_ADDRESS=localhost -e WEFT_EDGE_TLS=internal -e WEFT_EDGE_SECRET=fixture \
  -e WEFT_MAIL_BYTES="$limit" -v "$PWD/deploy/test-server/Caddyfile:/etc/caddy/Caddyfile:ro" \
  "$image" >/dev/null
port=$(docker port "$sink" 443/tcp | cut -d: -f2)
url="https://localhost:$port/api/connectors"
for attempt in {1..15}; do if curl -4ksf "$url" >/dev/null; then break; fi; sleep 1; done
probe(){
  head -c "$1" /dev/zero | curl -4ksS --http1.1 -w ':%{http_code}' --data-binary @- "$url$2"
}
test "$(probe 2097152 /mail)" = '2097152:200'
test "$(probe "$limit" /mail)" = "$limit:200"
test "$(probe 1048577 '')" = ':413'
test "$(probe "$((limit+1))" /mail)" = 'counted:413'
test "$(probe 4194304 /whatsapp)" = '4194304:200'
test "$(probe 4194305 /whatsapp)" = ':413'

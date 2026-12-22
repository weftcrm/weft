#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Disposable GitHub-hosted install runners only. The installer uses a fixed
# Compose project, builder and ports. Never run two instances concurrently.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]]
[[ "$WEFT_HOME" == /weft-ci/weft && "$LATENCY_BASE" =~ ^[0-9a-f]{40}$ ]]
[[ "$1" == first || "$1" == last ]]
harness="$PWD/apps/web/test/install"

retire_instance() {
  sudo systemctl stop weft-disk.timer weft-disk.service
  sudo docker compose --project-name weft --env-file "$WEFT_HOME/weft.env" \
    -f "$WEFT_HOME/compose.yaml" -f "$WEFT_HOME/compose.override.yaml" down --volumes
  sudo BUILDX_CONFIG="$WEFT_HOME/buildx" docker buildx rm weft-test-server
  docker image rm weft-app:local
  test -z "$(docker volume ls -q --filter label=com.docker.compose.project=weft)"
}

if [[ "$1" == last ]]; then retire_instance; fi
# Keep this revision's CI overlay. The base worktree still publishes 80 and 443
# on every address.
compose_extra="$PWD/deploy/test-server/compose.ci.yaml"
echo "TCP listeners on ports 80 and 443, before the base install"
sudo ss -ltnp
sudo ss -H -ltnp '( sport = :80 or sport = :443 )' | while read -r line; do
  echo "$line"
  pid="$(printf '%s\n' "$line" | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | head -n 1)"
  if [ -n "$pid" ]; then
    sudo tr '\0' ' ' < "/proc/$pid/cmdline" || true
    echo
    sudo ps -o pid,user,comm,args -p "$pid" || true
  fi
done
export WEFT_HOME=/weft-ci/base
git worktree add --detach "$RUNNER_TEMP/weft-base" "$LATENCY_BASE"
cd "$RUNNER_TEMP/weft-base"
pnpm install --frozen-lockfile
sudo WEFT_HOME="$WEFT_HOME" WEFT_SITE_ADDRESS="$WEFT_SITE_ADDRESS" WEFT_EDGE_TLS="$WEFT_EDGE_TLS" \
  WEFT_COMPOSE_EXTRA="$compose_extra" deploy/test-server/install.sh
test "$(docker run --rm --network none --entrypoint printenv weft-app:local WEFT_VERSION)" = "$LATENCY_BASE"
sudo sed -nE 's/^[A-Z_]+_(PASSWORD|SECRET)=(.+)$/\2/p' "$WEFT_HOME/weft.env" |
  while IFS= read -r value; do echo "::add-mask::$value"; done

# Build the unmodified base. Only the external probe needs the candidate's
# sampling code and report format, including on the first run of this change.
cp "$harness"/mcp-{load,latency,pages,pressure}.ts apps/web/test/install/
LOAD=sales bash "$harness/check-instance.sh" base
if [[ "$1" == first ]]; then retire_instance; fi

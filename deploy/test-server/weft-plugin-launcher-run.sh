#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Invoked by systemd under the same launcher lock as the barrier suite.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin
unset NODE_OPTIONS NODE_PATH DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG DOCKER_CERT_PATH BUILDX_CONFIG BASH_ENV ENV
node_bin=$1
release=$2
uid=$3
core_gid=$((uid + 4))
broker_gid=$((uid + 5))
base=/var/lib/weft-plugin-launcher
slice=weftplugins.slice
channel=$base/channel/launcher.sock

# Fail before creating the slice if the staged release no longer has evidence.
profile=$(
  "$node_bin" --input-type=module -e '
    const root = process.argv[1];
    const { requireTargetBarrier } = await import(`${root}/packages/core/src/plugin-runner/gate.ts`);
    const report = await requireTargetBarrier(root);
    if (report.brokerUid !== Number(process.argv[2])) process.exit(1);
    const { totalMemoryMiB, totalTasks, totalCpuPercent } = report.limits;
    console.log(totalMemoryMiB, totalTasks, totalCpuPercent);
  ' "$release" "$uid"
)
read -r memory tasks cpu <<<"$profile"
for dir in "$base/channel" "$base/artefacts"; do
  [ ! -L "$dir" ] && [ -d "$dir" ]
done
[ "$(stat -c '%u:%g:%a' "$base/channel")" = "0:$core_gid:750" ]
[ "$(stat -c '%u:%g:%a' "$base/artefacts")" = "0:$core_gid:770" ]
[ ! -e "/run/systemd/system/$slice" ] && ! systemctl is-active --quiet "$slice"
busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \
  StartTransientUnit 'ssa(sv)a(sa(sv))' "$slice" fail 6 \
  Description s 'Weft target plugin launcher' CPUQuotaPerSecUSec t "$((cpu * 10000))" \
  MemoryMax t "$((memory * 1048576))" MemorySwapMax t 0 TasksMax t "$tasks" \
  CollectMode s inactive-or-failed 0 >/dev/null
child=
cleanup() {
  if [[ -S "$channel" ]]; then rm -f -- "$channel"; fi
  timeout 8s systemctl stop "$slice"
}
stop() {
  if [ -n "$child" ]; then
    kill "$child" 2>/dev/null || true
    wait "$child" || true
  fi
  exit 0
}
trap cleanup EXIT
trap stop TERM INT
"$node_bin" "$release/packages/core/src/plugin-runner/launcher.ts" target "$base/artefacts" \
  "$release" "$core_gid" "$uid" "$broker_gid" persistent &
child=$!
wait "$child"

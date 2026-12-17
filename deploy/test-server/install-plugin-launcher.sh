#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# Explicit host setup from an operator-reviewed release containing signed evidence.
set -euo pipefail
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
unset NODE_OPTIONS NODE_PATH DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG DOCKER_CERT_PATH BUILDX_CONFIG BASH_ENV ENV
fail() { printf 'weft launcher: %s\n' "$1" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail root_required
[ "$#" = 2 ] || fail 'usage: install-plugin-launcher.sh REVIEWED_RELEASE_COMMIT BROKER_UID'
commit=$1
uid=$2
[[ "$commit" =~ ^[0-9a-f]{40}$ && "$uid" =~ ^[1-9][0-9]{3,4}$ && "$uid" -le 65528 ]] || fail invalid_release_or_broker_uid
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
git=(git --no-optional-locks -c "safe.directory=$repo" -C "$repo")
[ "$("${git[@]}" rev-parse HEAD)" = "$commit" ] &&
  [ -z "$("${git[@]}" status --porcelain --untracked-files=no)" ] || fail reviewed_clean_checkout_required
node_bin=$(readlink -f "$(command -v node)")
[[ "$node_bin" =~ ^/[a-zA-Z0-9/._-]+$ && -f "$node_bin" && -x "$node_bin" ]] || fail untrusted_host_node
for ((depth=0; ; depth++)); do
  if [ "$depth" = 0 ]; then node_entry=$node_bin; else node_entry=$(dirname "$node_entry"); fi
  [ "$(stat -c %u "$node_entry")" = 0 ] && [ $((0$(stat -c %a "$node_entry") & 022)) = 0 ] || fail untrusted_host_node
  [ "$node_entry" != / ] || break
done
"$node_bin" -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || fail node_24_required
exec 8>/run/weft-plugin-launcher-install.lock
flock --exclusive --nonblock 8 || fail launcher_install_busy
base=/var/lib/weft-plugin-launcher
for dir in /var/lib "$base" "$base/releases" "$base/channel" "$base/artefacts"; do
  [ ! -L "$dir" ] || fail unsafe_launcher_directory
  if [ -e "$dir" ]; then
    [ -d "$dir" ] && [ "$(stat -c %u "$dir")" = 0 ] || fail unsafe_launcher_directory
    if [ "$dir" != "$base/artefacts" ]; then
      [ $((0$(stat -c %a "$dir") & 022)) = 0 ] || fail unsafe_launcher_directory
    fi
  fi
done
core_gid=$((uid + 4))
for id in $(seq "$uid" "$((uid + 5))"); do
  if getent passwd "$id" >/dev/null || getent group "$id" >/dev/null; then fail broker_id_in_use; fi
done
if [ -d "$base/artefacts" ]; then
  [ "$(stat -c '%u:%g:%a' "$base/artefacts")" = "0:$core_gid:770" ] || fail existing_store_identity_mismatch
fi
install -d -m 755 "$base" "$base/releases"
release=$(mktemp -d "$base/releases/$commit.XXXXXX")
trap 'rm -rf -- "$release"' EXIT
"${git[@]}" archive "$commit" | tar -x --no-same-owner -C "$release"
# The privileged launcher resolves only reviewed workspace source.
install -d -m 755 "$release/node_modules/@weft"
for package in plugin-sdk plugin-manifest plugin-ui; do
  ln -s "../../packages/$package" "$release/node_modules/@weft/$package"
done
"$node_bin" --input-type=module -e '
  const root = process.argv[1];
  const { requireTargetBarrier } = await import(`${root}/packages/core/src/plugin-runner/gate.ts`);
  const report = await requireTargetBarrier(root);
  if (report.brokerUid !== Number(process.argv[2])) process.exit(1);
' "$release" "$uid" || fail approved_target_report_required
chmod 755 "$release"
install -d -o 0 -g "$core_gid" -m 750 "$base/channel"
install -d -o 0 -g "$core_gid" -m 770 "$base/artefacts"
sed -e "s|@RELEASE@|$release|g" -e "s|@NODE@|$node_bin|g" -e "s|@BROKER_UID@|$uid|g" \
  "$release/deploy/test-server/weft-plugin-launcher.service" >"$release/weft-plugin-launcher.service"
install -m 644 "$release/weft-plugin-launcher.service" /etc/systemd/system/weft-plugin-launcher.service
trap - EXIT
systemctl daemon-reload
systemctl enable weft-plugin-launcher.service
systemctl restart weft-plugin-launcher.service
for ((attempt=0; attempt<60; attempt++)); do
  if [ -S "$base/channel/launcher.sock" ] &&
    [ "$(stat -c '%u:%g:%a' "$base/channel/launcher.sock")" = "0:$core_gid:660" ] &&
    systemctl is-active --quiet weft-plugin-launcher.service &&
    "$node_bin" --input-type=module -e '
      const root = process.argv[1];
      const { targetLauncherReady } = await import(`${root}/packages/core/src/plugin-runner/supervisor.ts`);
      if (!(await targetLauncherReady(root, process.argv[2], process.argv[3], AbortSignal.timeout(2500)))) process.exit(1);
    ' "$release" "$base/artefacts" "$base/channel/launcher.sock"; then
    printf 'weft launcher: ready\n'
    exit 0
  fi
  sleep 0.25
done
fail launcher_unavailable

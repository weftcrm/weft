#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run from the reviewed checkout. Only the transient Weft service runs the suite.
set -euo pipefail
umask 022
export PATH=/usr/local/bin:/usr/bin:/bin
unset NODE_OPTIONS NODE_PATH DOCKER_CONTEXT DOCKER_HOST DOCKER_CONFIG DOCKER_CERT_PATH BUILDX_CONFIG BASH_ENV ENV

stage=/run/weft-plugin-barrier
unit=weft-plugin-barrier.service
slice=weftplugins.slice
slice_file=/run/systemd/system/$slice
launcher_lock=/run/weft-plugin-launcher.lock
label=org.weftcrm.weft.barrier=native
network=weft-plugin-barrier-net
candidate=weft-plugin-barrier-runtime:candidate
runtime=weft-plugin-barrier-runtime:measured
compiler=gcc:14-bookworm@sha256:5e927c284bf55a7dc796262e311a0703344f62f41f5621eb56843111b1d37e15
postgres=postgres:19.0-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241

fail() { printf 'weft barrier: %s\n' "$1" >&2; exit 1; }
d() { timeout --kill-after=2s 120s /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
short_d() { timeout --kill-after=2s 5s /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
node_exec() { "$(cat "$stage/node-path")" "$@"; }
run_node() { node_exec packages/core/test/barrier/native.ts "$@"; }
stage_status() { printf '%s\n' "$1" >"$stage/check"; printf 'weft barrier: %s\n' "$1"; }

# Scope the cleanup to exact runner names and this run's labelled helpers.
# User workloads cannot exist under these names while the launcher lock is held.
clean_docker() {
  local names name network_id failed=0
  names=$(short_d ps -a --format '{{.Names}}' --filter name=weft-plugin-) || return 1
  while IFS= read -r name; do
    if [[ "$name" =~ ^weft-plugin-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]; then
      short_d rm -fv "$name" >/dev/null || failed=1
    fi
  done <<<"$names"
  names=$(short_d ps -aq --filter "label=$label") || return 1
  if [ -n "$names" ]; then
    mapfile -t ids <<<"$names"
    short_d rm -fv "${ids[@]}" >/dev/null || failed=1
  fi
  network_id=$(short_d network ls -q --filter "name=^$network$" --filter "label=$label") || return 1
  if [ -n "$network_id" ]; then
    short_d network rm "$network" >/dev/null || failed=1
  fi
  return "$failed"
}

cleanup() {
  cd "$stage/source"
  local status=failed check=launcher_lock scope result=0
  if [ -f "$stage/owns-run" ]; then
    exec 9>"$launcher_lock"
    flock --exclusive --timeout 5 9 || fail cleanup_lock_unavailable
    check=$(cat "$stage/check")
    if [ "${SERVICE_RESULT:-failed}" = success ] && [ "$check" = passed ]; then status=success; fi
    for scope in /sys/fs/cgroup/system.slice/weft-plugin-*-broker.scope; do
      [ -d "$scope" ] || continue
      if [[ "$scope" =~ /weft-plugin-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}-broker\.scope$ ]]; then
        { printf '1\n' >"$scope/cgroup.kill"; } 2>/dev/null || [ ! -d "$scope" ] || result=1
      fi
    done
    if [ -f "$stage/owns-slice" ] && [ -f "/sys/fs/cgroup/$slice/cgroup.kill" ]; then
      { printf '1\n' >"/sys/fs/cgroup/$slice/cgroup.kill"; } 2>/dev/null || result=1
    fi
    clean_docker || result=1
    if [ -f "$stage/owns-slice" ]; then
      timeout 5s systemctl stop "$slice" || result=1
      rm -f -- "$slice_file"
      timeout 5s systemctl daemon-reload || result=1
    fi
    rm -f -- /run/weft-plugin-launcher.sock
    for scope in /run/weft-plugin-??????; do
      [ -d "$scope" ] && [ ! -L "$scope" ] &&
        [[ "$scope" =~ ^/run/weft-plugin-[a-zA-Z0-9]{6}$ ]] &&
        [ "$(stat -c '%u %a' "$scope")" = '0 700' ] || continue
      rm -rf -- "$scope" || result=1
    done
    if [ "$result" -ne 0 ]; then status=failed; check=cleanup_failed; fi
    if [ "$status" = success ] && [ -f "$stage/target-run" ]; then
      if [ "$(short_d image ls -q "$runtime")" ] &&
        [ "$(short_d image inspect --format '{{index .Config.Labels "org.weftcrm.weft.barrier"}}' "$runtime")" != native ]; then
        status=failed; check=runtime_tag_in_use
      else
        local old_image=""
        old_image=$(short_d image inspect --format '{{.Id}}' "$runtime" 2>/dev/null || true)
        short_d image tag "$candidate" "$runtime" || { status=failed; check=runtime_tag; }
        if [ "$status" = success ] && [[ "$old_image" =~ ^sha256:[a-f0-9]{64}$ ]] &&
          [ "$old_image" != "$(cat "$stage/image")" ]; then
          short_d image rm --no-prune "$old_image" >/dev/null 2>&1 || true
        fi
      fi
    fi
    if [ "$(short_d image ls -q --filter "label=$label" "$candidate")" ]; then
      short_d image rm --no-prune "$candidate" >/dev/null || { status=failed; check=cleanup_failed; }
    fi
  fi
  run_node report "$status" "$check"
}

suite() {
  cd "$stage/source"
  exec 9>"$launcher_lock"
  flock --exclusive --nonblock 9 || fail launcher_busy
  touch "$stage/owns-run"
  stage_status cleanup_previous_run
  clean_docker
  local image_base memory tasks cpu cpu_soft cpu_hard tmp total_memory total_tasks total_cpu
  read -r image_base memory tasks cpu cpu_soft cpu_hard tmp total_memory total_tasks total_cpu < <(run_node profile)
  local broker_uid core_uid broker_gid image attempt
  broker_uid=$(cat "$stage/uid")
  core_uid=$((broker_uid + 4))
  broker_gid=$((broker_uid + 5))
  stage_status compile_canary
  d pull "$compiler" >/dev/null 2>&1
  d run --rm --name weft-plugin-barrier-compile --label "$label" --network none --log-driver none \
    --mount "type=bind,src=$stage/source/packages/core/test/barrier,dst=/source,readonly" \
    --mount "type=bind,src=$stage/image-context,dst=/output" \
    "$compiler" gcc -Wall -Wextra -Werror -static /source/kernel-canary.c -o /output/kernel-canary
  stage_status install_test_dependencies
  d pull "$image_base" >/dev/null 2>&1
  d run --rm --name weft-plugin-barrier-deps --label "$label" --log-driver none \
    --mount "type=bind,src=$stage/source,dst=/source" --workdir /source "$image_base" \
    sh -ec 'npm exec --yes --package pnpm@12.29.0 -- pnpm install --frozen-lockfile --ignore-scripts --filter "@weft/core..."' \
    >/dev/null 2>&1
  stage_status prepare_test_runtime
  printf 'FROM %s\nLABEL %s\nCOPY kernel-canary /usr/local/bin/kernel-canary\n' "$image_base" "$label" >"$stage/image-context/Dockerfile"
  TZ=UTC touch -t 200001010000 "$stage/image-context/kernel-canary"
  if [ "$(short_d image ls -q "$candidate")" ] && [ "$(short_d image ls -q --filter "label=$label" "$candidate")" = "" ]; then
    fail candidate_tag_in_use
  fi
  d build --network none --provenance=false --build-arg SOURCE_DATE_EPOCH=946684800 \
    --tag "$candidate" "$stage/image-context" >/dev/null 2>&1
  image=$(short_d image inspect --format '{{.Id}}' "$candidate")
  [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || fail runtime_digest
  printf '%s\n' "$image" >"$stage/image"

  stage_status configure_slice
  [ ! -e "$slice_file" ] && [ ! -L "$slice_file" ] &&
    ! systemctl is-active --quiet "$slice" || fail slice_in_use
  touch "$stage/owns-slice"
  printf '[Slice]\nCPUQuota=%s%%\nMemoryMax=%sM\nMemorySwapMax=0\nTasksMax=%s\n' \
    "$total_cpu" "$total_memory" "$total_tasks" >"$slice_file"
  systemctl daemon-reload
  systemctl start "$slice"
  stage_status verify_container_settings
  node_exec packages/core/test/barrier/launcher-checks.ts "$image" "$(cat "$stage/node-path")" "$stage/settings.json" \
    >"$stage/settings.log" 2>&1

  stage_status postgres_start
  d pull "$postgres" >/dev/null 2>&1
  d run -d --name weft-plugin-barrier-db --label "$label" --network none --log-driver none \
    --tmpfs /var/lib/postgresql:rw \
    --mount "type=bind,src=$stage/db/socket,dst=/var/run/postgresql" \
    --env POSTGRES_HOST_AUTH_METHOD=trust "$postgres" \
    -c listen_addresses=127.0.0.1 >/dev/null
  for attempt in $(seq 1 50); do
    if short_d exec weft-plugin-barrier-db pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
    sleep 0.2
  done
  [ "$attempt" -lt 50 ] || fail postgres_timeout
  d network create --driver bridge --internal --label "$label" "$network" >/dev/null

  stage_status launcher_setup
  local orphan=weft-plugin-00000000-0000-4000-8000-000000000001
  mkdir "/sys/fs/cgroup/$slice/docker-$(printf '%064d' 0).scope"
  short_d create --name "$orphan" "$image" >/dev/null
  node_exec packages/core/src/plugin-runner/launcher.ts ci "$stage/store" "$image" \
    "$core_uid" "$broker_uid" "$broker_gid" >"$stage/launcher.log" 2>&1 &
  local launcher=$!
  for attempt in $(seq 1 50); do
    if [ -S /run/weft-plugin-launcher.sock ] && [ "$(stat -c %g /run/weft-plugin-launcher.sock)" = "$core_uid" ]; then break; fi
    kill -0 "$launcher" || fail launcher_exited
    sleep 0.1
  done
  [ "$attempt" -lt 50 ] || fail launcher_timeout

  if [ ! -f "$stage/target-run" ]; then
    stage_status invalid_runtime_control
    if run_node run "sha256:$(printf '%064d' 0)" "$broker_uid"; then fail wrong_runtime_passed; fi
    mv "$stage/test/outcomes.json" "$stage/invalid-runtime.json"
    node_exec -e 'const r = require(process.argv[1]); if (r.status !== "failed" || !r.failed_check) process.exit(1)' "$stage/invalid-runtime.json"
  fi
  stage_status run_probes
  run_node run "$image" "$broker_uid"
  stage_status passed
}

if [ "$(id -u)" != 0 ]; then fail root_required; fi
case "${1:-}" in
  --suite) suite; exit ;;
  --cleanup) cleanup; exit ;;
esac

broker_uid=61000
dry=no
environment=target
while [ "$#" -gt 0 ]; do
  case "$1" in
    --broker-uid) [ "$#" -ge 2 ] || fail invalid_broker_uid_range; broker_uid=$2; shift ;;
    --dry-run) dry=yes ;;
    --ci) environment=ci ;;
    *) fail 'usage: plugin-barrier.sh [--dry-run] [--broker-uid FIRST]' ;;
  esac
  shift
done
[[ "$broker_uid" =~ ^[1-9][0-9]{3,4}$ ]] && [ "$((broker_uid + 5))" -lt 65534 ] || fail invalid_broker_uid_range
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
git=(git -c "safe.directory=$repo" -C "$repo")
commit=$("${git[@]}" rev-parse HEAD)
[ -z "$("${git[@]}" status --porcelain --untracked-files=no)" ] || fail dirty_checkout
for tool in systemd-run systemctl git tar timeout flock setpriv unshare getent; do
  command -v "$tool" >/dev/null || fail "missing $tool"
done
if [ "$environment" = ci ] && [ -x /usr/local/bin/weft-barrier-ci-node ]; then
  node_bin=/usr/local/bin/weft-barrier-ci-node
else
  node_bin=$(readlink -f "$(command -v node)")
fi
[ "$(stat -c %u "$node_bin")" = 0 ] && [ "$((0$(stat -c %a "$node_bin") & 022))" = 0 ] || fail untrusted_host_node
"$node_bin" -e 'if (+process.versions.node.split(".")[0] < 24) process.exit(1)' || fail node_24_required
[ "$(stat -f -c %T /sys/fs/cgroup)" = cgroup2fs ] || fail cgroup_v2_required
for controller in cpu memory pids; do
  grep -qw "$controller" /sys/fs/cgroup/cgroup.controllers || fail cgroup_controller_missing
done
[ "$(short_d info --format '{{.CgroupVersion}} {{.CgroupDriver}}')" = '2 systemd' ] || fail docker_systemd_cgroup_required
short_d info --format '{{range .SecurityOptions}}{{println .}}{{end}}' | grep -Fxq 'name=seccomp,profile=builtin' || fail docker_builtin_seccomp_required
short_d compose version >/dev/null || fail docker_compose_required
short_d buildx version >/dev/null || fail docker_buildx_required
unshare --net /bin/true || fail broker_network_namespace_unavailable
for uid in $(seq "$broker_uid" "$((broker_uid + 5))"); do
  if getent passwd "$uid" >/dev/null || getent group "$uid" >/dev/null ||
    ps -eo uid=,gid= | awk -v id="$uid" '$1 == id || $2 == id { found = 1 } END { exit !found }'; then
    fail broker_id_in_use
  fi
done
if systemctl is-active --quiet "$unit" || systemctl is-active --quiet weft-plugin-launcher.service; then fail launcher_busy; fi
if [ "$dry" = yes ]; then
  printf '%s\n' 'weft barrier: prerequisites passed' \
    'Would run the isolated P1 probes and private loopback PostgreSQL, record target.json and target.md, and remove disposable Weft resources.' \
    'Runtime limit 540 seconds plus up to 45 seconds for systemd cleanup.'
  exit
fi

exec 8>/run/weft-plugin-barrier.lock
flock -n 8 || fail native_run_busy
[ ! -L "$stage" ] || fail unsafe_stage
if [ -d "$stage" ]; then
  [ "$(stat -c %u "$stage")" = 0 ] || fail unsafe_stage
  # A previous invocation may have been interrupted before copying its report.
  [ ! -e "$slice_file" ] || fail previous_cleanup_incomplete
  rm -rf -- "$stage"
fi
install -d -m 755 "$stage/source" "$stage/image-context" "$stage/store"
install -d -m 700 -o "$((broker_uid + 4))" -g "$((broker_uid + 4))" "$stage/test"
install -d -m 750 -g "$((broker_uid + 4))" "$stage/db"
install -d -m 755 "$stage/db/socket"
chown "$((broker_uid + 4)):$((broker_uid + 4))" "$stage/store"
printf '%s\n' "$node_bin" >"$stage/node-path"
"${git[@]}" archive "$commit" | tar -x --no-same-owner -C "$stage/source"
node_exec "$stage/source/packages/core/test/barrier/native.ts" facts >"$stage/facts.json"
printf '{"commit":"%s","environment":"%s","brokerUid":%s}\n' "$commit" "$environment" "$broker_uid" >"$stage/config.json"
printf '%s\n' "$broker_uid" >"$stage/uid"
if [ "$environment" = target ]; then touch "$stage/target-run"; fi

native_script=$stage/source/deploy/test-server/plugin-barrier.sh
status=0
systemd-run --quiet --wait --pipe --collect --unit="$unit" \
  --property=Type=exec --property=RuntimeMaxSec=540s --property=TimeoutStopSec=45s \
  --property="ExecStopPost=/bin/bash $native_script --cleanup" \
  /bin/bash "$native_script" --suite || status=$?
output="$repo/packages/core/barrier"
if [ "$environment" = ci ]; then
  output="$repo/packages/core/.test-results/native-barrier"
  install -d -m 755 -o "$(stat -c %u "$repo")" -g "$(stat -c %g "$repo")" "$output"
fi
if [ -f "$stage/target.json" ] && [ -f "$stage/target.md" ]; then
  install -m 644 -o "$(stat -c %u "$repo")" -g "$(stat -c %g "$repo")" "$stage/target.json" "$output/target.json"
  install -m 644 -o "$(stat -c %u "$repo")" -g "$(stat -c %g "$repo")" "$stage/target.md" "$output/target.md"
else
  status=1
fi
rm -rf -- "$stage"
[ "$status" = 0 ] || fail native_barrier_failed
printf '%s\n' 'weft barrier: evidence written'

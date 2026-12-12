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
slice_description="Weft native plugin barrier"
slice_file=/run/systemd/system/$slice
native_lock=/run/weft-plugin-barrier.lock
launcher_lock=/run/weft-plugin-launcher.lock
label=org.weftcrm.weft.barrier=native
network=weft-plugin-barrier-net
candidate=weft-plugin-barrier-runtime:candidate
runtime=weft-plugin-barrier-runtime:measured
compiler=gcc:14-bookworm@sha256:5e927c284bf55a7dc796262e311a0703344f62f41f5621eb56843111b1d37e15
postgres=postgres:19.0-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241

valid_broker_uid() {
  [[ "$1" =~ ^[1-9][0-9]{3,4}$ ]] && [ "$1" -le 65528 ]
}

fail() { printf 'weft barrier: %s\n' "$1" >&2; exit 1; }
d() { timeout --kill-after=2s 120s /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
short_d() { timeout --kill-after=2s 5s /usr/bin/docker --host unix:///var/run/docker.sock "$@"; }
node_exec() { "$(cat "$stage/node-path")" "$@"; }
run_node() { node_exec packages/core/test/barrier/native.ts "$@"; }
stage_status() { printf '%s\n' "$1" >"$stage/check"; printf 'weft barrier: %s\n' "$1"; }

# Scope the cleanup to exact runner names and this run's labelled helpers.
# User workloads cannot exist under these names while the launcher lock is held.
clean_docker() {
  local names name networks failed=0
  local -a owned=()
  names=$(short_d ps -a --format '{{.Names}}' --filter name=weft-plugin-) || return 1
  while IFS= read -r name; do
    if [[ "$name" =~ ^weft-plugin-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]; then owned+=("$name"); fi
  done <<<"$names"
  names=$(short_d ps -aq --filter "label=$label") || return 1
  while IFS= read -r name; do if [ -n "$name" ]; then owned+=("$name"); fi; done <<<"$names"
  if [ "${#owned[@]}" -gt 0 ]; then short_d rm -fv "${owned[@]}" >/dev/null || failed=1; fi
  networks=$(short_d network ls --format '{{.Name}}' --filter "label=$label") || return 1
  owned=()
  while IFS= read -r name; do
    case "$name" in "$network"|weft-plugin-barrier-deps) owned+=("$name") ;; esac
  done <<<"$networks"
  if [ "${#owned[@]}" -gt 0 ]; then short_d network rm "${owned[@]}" >/dev/null || failed=1; fi
  return "$failed"
}

pull_owned() {
  local answer image acquired rc=0
  answer=$(short_d image inspect --format '{{.Id}}' "$1" 2>&1) || rc=$?
  if [ "$rc" = 0 ]; then return; fi
  [ "$rc" = 1 ] && [[ "$answer" == *'No such image'* ]] || fail image_inspect_failed
  answer=$(d pull "$1" 2>&1) || fail image_pull_failed
  # Another pull can beat us between inspect and pull. Only a download that
  # Docker reports as new here can claim an image for cleanup.
  [[ "$answer" == *'Status: Downloaded newer image for '* ]] || return 0
  answer=$(short_d image inspect --format '{{.Id}}|{{json .Metadata.LastTagTime}}' "$1") || fail image_inspect_failed
  IFS='|' read -r image acquired <<<"$answer"
  [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] && [ -n "$acquired" ] || fail image_inspect_failed
  printf '%s|%s|%s\n' "$image" "$acquired" "$1" >>"$stage/pulls"
}

# Preserve images with replacement identities, added references or users.
# Removing by ID without force also lets Docker refuse a new reference.
clean_images() {
  local reference image acquired in_use rc answer expected current updated tags digests
  if [ "$(short_d image ls -q --filter "label=$label" "$candidate")" ]; then
    short_d image rm --no-prune "$candidate" >/dev/null || return 1
  fi
  [ -f "$stage/pulls" ] || return 0
  while IFS='|' read -r image acquired reference; do
    [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || continue
    [[ "$reference" =~ ^(node|gcc|postgres):[a-zA-Z0-9._-]+@sha256:[a-f0-9]{64}$ ]] || return 1
    rc=0
    answer=$(short_d image inspect --format '{{.Id}}|{{json .Metadata.LastTagTime}}|{{range .RepoTags}}{{.}},{{end}}|{{range .RepoDigests}}{{.}},{{end}}' "$reference" 2>&1) || rc=$?
    if [ "$rc" = 1 ] && [[ "$answer" == *'No such image'* ]]; then continue; fi
    [ "$rc" = 0 ] || return 1
    IFS='|' read -r current updated tags digests <<<"$answer"
    [ "$current" = "$image" ] && [ "$updated" = "$acquired" ] || continue
    expected="${reference%%:*}@${reference##*@},"
    if [ "$digests" != "$expected" ] && [ "$digests" != "docker.io/library/$expected" ]; then continue; fi
    # Containerd also lists the digest ref in RepoTags. Neither store may
    # have a separate tag, a second digest, or another repository here.
    if [ -n "$tags" ] && [ "$tags" != "$digests" ]; then continue; fi
    in_use=$(short_d ps -aq --filter "ancestor=$image") || return 1
    if [ -z "$in_use" ]; then short_d image rm --no-prune "$image" >/dev/null || return 1; fi
  done <"$stage/pulls"
}

reap() {
  local scope result=0 owns_slice=no
  if [ -f "$stage/owns-slice" ] &&
    [ "$(systemctl show --property Description --value "$slice")" = "$slice_description" ] &&
    [ "$(systemctl show --property Transient --value "$slice")" = yes ]; then owns_slice=yes; fi
  for scope in /sys/fs/cgroup/system.slice/weft-plugin-*-broker.scope; do
    [ -d "$scope" ] || continue
    if [[ "$scope" =~ /weft-plugin-[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}-broker\.scope$ ]]; then
      { printf '1\n' >"$scope/cgroup.kill"; } 2>/dev/null || [ ! -d "$scope" ] || result=1
    fi
  done
  if [ "$owns_slice" = yes ] && [ -f "/sys/fs/cgroup/$slice/cgroup.kill" ]; then
    { printf '1\n' >"/sys/fs/cgroup/$slice/cgroup.kill"; } 2>/dev/null || result=1
  fi
  clean_docker || result=1
  if [ "$owns_slice" = yes ]; then
    timeout 4s systemctl stop "$slice" || result=1
  fi
  rm -f -- /run/weft-plugin-launcher.sock
  for scope in /run/weft-plugin-??????; do
    [ -d "$scope" ] && [ ! -L "$scope" ] &&
      [[ "$scope" =~ ^/run/weft-plugin-[a-zA-Z0-9]{6}$ ]] &&
      [ "$(stat -c '%u %a' "$scope")" = '0 700' ] || continue
    rm -rf -- "$scope" || result=1
  done
  if [ "$result" = 0 ] && [ "${1:-failed}" = success ]; then
    local old_image=""
    if [ ! -f "$stage/target-run" ]; then runtime=weft-plugin-barrier-runtime:ci-measured; fi
    if [ "$(short_d image ls -q "$runtime")" ]; then
      [ "$(short_d image inspect --format '{{index .Config.Labels "org.weftcrm.weft.barrier"}}' "$runtime")" = native ] || return 1
      old_image=$(short_d image inspect --format '{{.Id}}' "$runtime") || return 1
    fi
    short_d image tag "$candidate" "$runtime" || return 1
    if [[ "$old_image" =~ ^sha256:[a-f0-9]{64}$ ]] && [ "$old_image" != "$(cat "$stage/image")" ]; then
      short_d image rm --no-prune "$old_image" >/dev/null 2>&1 || true
    fi
  fi
  clean_images || result=1
  return "$result"
}

cleanup() {
  cd "$stage/source"
  local check status=failed
  check=$(cat "$stage/check" 2>/dev/null) || check=launcher_lock
  # Leave signed failure evidence before any fallible cleanup operation.
  timeout 3s "$(cat "$stage/node-path")" packages/core/test/barrier/native.ts report failed cleanup_incomplete || true
  if [ -f "$stage/owns-run" ]; then
    exec 9>"$launcher_lock"
    flock --exclusive --timeout 4 9 || fail cleanup_lock_unavailable
    if [ "${SERVICE_RESULT:-failed}" = success ] && [ "$check" = passed ]; then status=success; fi
    if ! timeout --kill-after=1s 28s /bin/bash "$stage/source/deploy/test-server/plugin-barrier.sh" --reap "$status"; then
      fail cleanup_incomplete
    fi
  fi
  touch "$stage/cleanup-complete"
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
  local broker_uid core_uid broker_gid image launcher
  broker_uid=$(cat "$stage/uid")
  core_uid=$((broker_uid + 4))
  broker_gid=$((broker_uid + 5))
  stage_status compile_canary
  pull_owned "$compiler"
  d run --rm --name weft-plugin-barrier-compile --label "$label" --network none --log-driver none \
    --mount "type=bind,src=$stage/source/packages/core/test/barrier,dst=/source,readonly" \
    --mount "type=bind,src=$stage/image-context,dst=/output" \
    "$compiler" gcc -Wall -Wextra -Werror -static /source/kernel-canary.c -o /output/kernel-canary
  stage_status install_test_dependencies
  pull_owned "$image_base"
  d network create --driver bridge --label "$label" weft-plugin-barrier-deps >/dev/null
  d run --rm --name weft-plugin-barrier-deps --label "$label" --log-driver none --network weft-plugin-barrier-deps \
    --mount "type=bind,src=$stage/source,dst=/source,readonly" \
    --mount "type=bind,src=$stage/dependencies,dst=/work" --workdir /work "$image_base" \
    sh -ec 'cp -a /source/. .; npm exec --yes --package pnpm@12.29.0 -- pnpm install --frozen-lockfile --ignore-scripts --filter "@weft/core..."' \
    >/dev/null 2>&1
  short_d network rm weft-plugin-barrier-deps >/dev/null
  diff -qr --no-dereference --exclude=node_modules "$stage/source" "$stage/dependencies" >/dev/null || fail dependency_source_changed
  # Only the unprivileged test core uses npm output. The root launcher
  # resolves its three workspace packages directly from the reviewed snapshot.
  install -d -m 755 "$stage/source/node_modules/@weft"
  local package
  for package in plugin-sdk plugin-manifest plugin-ui; do
    ln -s "../../packages/$package" "$stage/source/node_modules/@weft/$package"
  done
  stage_status prepare_test_runtime
  if [ "$(short_d image ls -q "$candidate")" ]; then
    [ "$(short_d image ls -q --filter "label=$label" "$candidate")" ] || fail candidate_tag_in_use
    short_d image rm --no-prune "$candidate" >/dev/null
  fi
  d create --name weft-plugin-barrier-image --label "$label" --network none "$image_base" >/dev/null
  short_d cp "$stage/image-context/kernel-canary" weft-plugin-barrier-image:/usr/local/bin/kernel-canary
  d commit weft-plugin-barrier-image "$candidate" >/dev/null
  short_d rm -v weft-plugin-barrier-image >/dev/null
  image=$(short_d image inspect --format '{{.Id}}' "$candidate")
  [[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || fail runtime_digest
  printf '%s\n' "$image" >"$stage/image"

  stage_status configure_slice
  [ ! -e "$slice_file" ] && [ ! -L "$slice_file" ] &&
    ! systemctl is-active --quiet "$slice" || fail slice_in_use
  touch "$stage/owns-slice"
  busctl call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \
    StartTransientUnit 'ssa(sv)a(sa(sv))' "$slice" fail 6 \
    Description s "$slice_description" CPUQuotaPerSecUSec t "$((total_cpu * 10000))" MemoryMax t "$((total_memory * 1048576))" \
    MemorySwapMax t 0 TasksMax t "$total_tasks" CollectMode s inactive-or-failed 0 >/dev/null
  ready 50 0.1 systemctl is-active --quiet "$slice" || fail slice_timeout
  stage_status verify_container_settings
  node_exec packages/core/test/barrier/launcher-checks.ts "$image" "$(cat "$stage/node-path")" "$stage/settings.json" \
    >"$stage/settings.log" 2>&1

  stage_status postgres_start
  pull_owned "$postgres"
  d run -d --name weft-plugin-barrier-db --label "$label" --network none --log-driver none \
    --tmpfs /var/lib/postgresql:rw \
    --mount "type=bind,src=$stage/db/socket,dst=/var/run/postgresql" \
    --env POSTGRES_HOST_AUTH_METHOD=trust "$postgres" \
    -c listen_addresses=127.0.0.1 >/dev/null
  ready 50 0.2 postgres_ready || fail postgres_timeout
  d network create --driver bridge --internal --label "$label" "$network" >/dev/null

  stage_status launcher_setup
  local orphan=weft-plugin-00000000-0000-4000-8000-000000000001
  mkdir "/sys/fs/cgroup/$slice/docker-$(printf '%064d' 0).scope"
  short_d create --name "$orphan" "$image" >/dev/null
  start_launcher ci "$image" "$core_uid" "$broker_uid" "$broker_gid"

  if [ ! -f "$stage/target-run" ]; then
    stage_status invalid_runtime_control
    if run_node run "sha256:$(printf '%064d' 0)" "$broker_uid"; then fail wrong_runtime_passed; fi
    mv "$stage/test/outcomes.json" "$stage/invalid-runtime.json"
    node_exec -e 'const r = require(process.argv[1]); if (r.status !== "failed" || !r.failed_check) process.exit(1)' "$stage/invalid-runtime.json"
  fi
  stage_status run_probes
  run_node run "$image" "$broker_uid"
  stage_status target_launcher
  kill "$launcher"
  wait "$launcher"
  rm -f /run/weft-plugin-launcher.sock
  run_node target-canary
  [ ! -e "$stage/source/packages/core/barrier/target.json" ] || fail canary_report_on_disk
  stage_status passed
}

# Success at the last attempt is success. Only exhaustion fails.
ready() {
  local attempts=$1 delay=$2 attempt
  shift 2
  for ((attempt=1; attempt<=attempts; attempt++)); do
    if "$@"; then return 0; fi
    if [ "$attempt" -lt "$attempts" ]; then sleep "$delay"; fi
  done
  return 1
}
postgres_ready() {
  short_d exec weft-plugin-barrier-db pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1
}
launcher_ready() {
  kill -0 "$launcher" 2>/dev/null || fail launcher_exited
  [ -S /run/weft-plugin-launcher.sock ] && [ "$(stat -c %g /run/weft-plugin-launcher.sock)" = "$1" ]
}
start_launcher() {
  "$(cat "$stage/node-path")" packages/core/src/plugin-runner/launcher.ts "$1" "$stage/store" "$2" \
    "$3" "$4" "$5" >"$stage/launcher.log" 2>&1 &
  launcher=$!
  ready 50 0.1 launcher_ready "$3" || fail launcher_timeout
}

if [ "$(id -u)" != 0 ]; then fail root_required; fi
case "${1:-}" in
  --suite) suite; exit ;;
  --cleanup) cleanup; exit ;;
  --reap) reap "$2"; exit ;;
  --recover)
    [ -d "$stage" ] && [ ! -L "$stage" ] && [ "$(stat -c %u "$stage")" = 0 ] || fail unsafe_stage
    if systemctl is-active --quiet "$unit"; then fail launcher_busy; fi
    exec 8>"$native_lock"
    flock -n 8 || fail native_run_busy
    exec 9>"$launcher_lock"
    flock -n 9 || fail launcher_busy
    if [ -f "$stage/owns-run" ]; then
      timeout --kill-after=1s 28s /bin/bash "${BASH_SOURCE[0]}" --reap failed || fail cleanup_incomplete
    fi
    rm -rf -- "$stage"
    exit ;;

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
valid_broker_uid "$broker_uid" || fail invalid_broker_uid_range
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
git=(git --no-optional-locks -c "safe.directory=$repo" -C "$repo")
commit=$("${git[@]}" rev-parse HEAD)
[ -z "$("${git[@]}" status --porcelain --untracked-files=no)" ] || fail dirty_checkout
for tool in systemd-run systemctl busctl git tar timeout flock setpriv unshare getent; do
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
unshare --net /bin/true || fail broker_network_namespace_unavailable
for uid in $(seq "$broker_uid" "$((broker_uid + 5))"); do
  if getent passwd "$uid" >/dev/null || getent group "$uid" >/dev/null ||
    ps -eo uid=,gid= | awk -v id="$uid" '$1 == id || $2 == id { found = 1 } END { exit !found }'; then
    fail broker_id_in_use
  fi
done
if systemctl is-active --quiet "$unit" || systemctl is-active --quiet weft-plugin-launcher.service; then fail launcher_busy; fi
if [ "$dry" = yes ]; then
  [ ! -e "$stage" ] && [ ! -L "$stage" ] || fail previous_cleanup_incomplete
  [ ! -e "$slice_file" ] && ! systemctl is-active --quiet "$slice" || fail slice_in_use
  for lock in "$native_lock" "$launcher_lock"; do
    if [ -e "$lock" ]; then ( exec 7<"$lock"; flock --shared --nonblock 7 ) || fail launcher_busy; fi
  done
  "$node_bin" "$repo/packages/core/test/barrier/native.ts" key-init "$environment"
  printf '%s\n' 'weft barrier: prerequisites passed; only the root signing key may have been created' \
    'Would run the isolated P1 probes and private loopback PostgreSQL, write signed evidence and remove disposable Weft resources.' \
    'Runtime limit 540 seconds plus up to 45 seconds for systemd cleanup.' >&2
  exit
fi

exec 8>"$native_lock"
flock -n 8 || fail native_run_busy
[ ! -L "$stage" ] || fail unsafe_stage
[ ! -e "$stage" ] || fail previous_cleanup_incomplete
[ ! -e "$slice_file" ] && ! systemctl is-active --quiet "$slice" || fail slice_in_use
if [ "$environment" = target ]; then
  "${git[@]}" show "$commit:packages/core/barrier/target-key.json" 2>/dev/null |
    "$node_bin" "$repo/packages/core/test/barrier/native.ts" key-check || fail target_public_key_mismatch
fi
install -d -m 755 "$stage/source" "$stage/image-context" "$stage/dependencies" "$stage/store"
install -d -m 700 -o "$((broker_uid + 4))" -g "$((broker_uid + 4))" "$stage/test"
install -d -m 750 -g "$((broker_uid + 4))" "$stage/db"
install -d -m 755 "$stage/db/socket"
chown "$((broker_uid + 4)):$((broker_uid + 4))" "$stage/store"
printf '%s\n' "$node_bin" >"$stage/node-path"
"${git[@]}" archive "$commit" | tar -x --no-same-owner \
  --exclude=packages/core/barrier/target.json --exclude=packages/core/barrier/target.md -C "$stage/source"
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
  if [ "$environment" = ci ]; then install -m 644 "$stage/target-key.json" "$output/target-key.json"; fi
else
  status=1
fi
if [ -f "$stage/cleanup-complete" ]; then rm -rf -- "$stage"; fi
[ "$status" = 0 ] || fail native_barrier_failed
printf '%s\n' 'weft barrier: evidence written'

#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Measures what Weft uses on the disk of the test server and records it in the
# database (S13), where the disk cap is enforced. Run as root, by the systemd
# timer weft-disk.timer every 5 minutes and by install.sh once:
#
#   weft-disk.sh measure
#   weft-disk.sh measure --wait   (the installer's required measurements)
#
# The cap counts database and files. Three other sizes are diagnostic:
#   images       the project's images and the containers' own layers (Docker);
#   build cache  the state volume of Weft's dedicated Buildx builder;
#   database     the volume of PostgreSQL;
#   files        the published file objects volume;
#   logs         the log files of the instance's containers, rotated ones too.
# With them goes the space the disk has free, and the alert threshold, the
# setting WEFT_DISK_ALERT_BYTES of weft.env (4000000000 when unset).
#
# Recording a measurement never changes the cap: only the owner raises it, in
# Settings. Exit status: 0 ok or not yet measured, 10 past the alert, 11 the
# cap reached, 12 beyond the cap and its reserved margin; 1 when the
# measurement failed. Nothing secret is printed.
set -euo pipefail

WEFT_HOME="${WEFT_HOME:-/opt/weft}"
ENV_FILE="$WEFT_HOME/weft.env"

fail() {
  echo "weft-disk: $*" >&2
  exit 1
}

# The value of one setting of weft.env, without loading the file into the shell.
setting() {
  local line
  line="$(grep -E "^$1=" "$ENV_FILE" | tail -n 1 || true)"
  printf '%s' "${line#*=}"
}

compose() {
  local files=(-f "$WEFT_HOME/compose.yaml")
  if [ -f "$WEFT_HOME/compose.override.yaml" ]; then
    files+=(-f "$WEFT_HOME/compose.override.yaml")
  fi
  docker compose --project-name weft --env-file "$ENV_FILE" "${files[@]}" "$@"
}

whole() {
  [[ "$2" =~ ^[0-9]+$ ]] || fail "the measurement of $1 is not a whole number of bytes"
}

measure() {
  [ "$(id -u)" = 0 ] || fail "run as root: the logs and the Docker socket are root's"
  [ -f "$ENV_FILE" ] || fail "$ENV_FILE does not exist: run install.sh first"

  # Image publication and pruning must look atomic to the measurement.
  local lock_status=0
  exec 9<"$WEFT_HOME"
  case "${1:-}" in
    --wait) flock --exclusive --timeout 105 9 || fail "timed out waiting for the disk lock" ;;
    "")
      flock --exclusive --nonblock --conflict-exit-code 75 9 || lock_status=$?
      case "$lock_status" in
        0) ;;
        75) echo "weft-disk: skipped while the build or another measurement holds the disk lock"; return 0 ;;
        *) fail "could not lock the settings directory" ;;
      esac
      ;;
    *) fail "usage: weft-disk.sh measure [--wait]" ;;
  esac

  # A long build leaves the running installation measurable. Carry forward
  # the previous cache size while the builder prepares the image outside
  # Docker's image store. The lock disappears if the installer dies.
  local cache_baseline="" builder_lock_status=0
  if [ -d "$WEFT_HOME/buildx" ]; then
    exec 8<"$WEFT_HOME/buildx"
    flock --shared --nonblock --conflict-exit-code 75 8 || builder_lock_status=$?
    exec 8<&-
    if [ "$builder_lock_status" = 75 ]; then
      cache_baseline="$(compose exec -T db psql -U postgres -d weft -v ON_ERROR_STOP=1 -Atq -c \
        'select coalesce(build_cache_bytes, 0) from weft_meta.disk_budget')" ||
        fail "could not read the previous build cache size"
      whole build_cache "$cache_baseline"
    elif [ "$builder_lock_status" != 0 ]; then
      fail "could not check the builder lock"
    fi
  fi

  # Include the configured images even when an upgrade still runs the old
  # containers. Resolve references to IDs so tags and replicas count once.
  local refs configured_images parts
  refs="$(compose --profile '*' config --images)" || fail "could not list the Compose images"
  configured_images="$(xargs --no-run-if-empty docker image inspect --format '{{.Id}}' <<<"$refs")" ||
    fail "could not inspect the Compose images"

  # Request the per-object sizes, using the API version with the fields below.
  # Host free space is measured separately and still reflects shared cache.
  parts="$(curl --silent --show-error --fail --unix-socket /var/run/docker.sock \
    'http://localhost/v1.44/system/df?type=image&type=container&type=volume' | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
project = "com.docker.compose.project"
builder = "buildx_buildkit_weft-test-server0"
containers = [c for c in d["Containers"] or []
              if (c.get("Labels") or {}).get(project) == "weft"
              or "/" + builder in (c.get("Names") or [])]
image_ids = set(sys.argv[1].split())
image_ids.update(c["ImageID"] for c in containers)
docker_images = d["Images"] or []
image_ids.update(i["Id"] for i in docker_images
                 if (i.get("Labels") or {}).get("org.weftcrm.weft.installer") == "app")
sizes = {i["Id"]: max(i["Size"], 0) for i in docker_images}
images = sum(sizes[image_id] for image_id in image_ids)
images += sum(max(c.get("SizeRw") or 0, 0) for c in containers)
cache = 0
data = {}
volume_label = "com.docker.compose.volume"
for v in d["Volumes"] or []:
    usage = (v.get("UsageData") or {}).get("Size")
    if v["Name"] == builder + "_state":
        if usage is None or usage < 0:
            sys.exit("Docker did not report the Weft builder volume size")
        cache = usage
        continue
    labels = v.get("Labels") or {}
    if labels.get(project) != "weft":
        continue
    name = labels.get(volume_label)
    if name not in ("db", "file_objects"):
        continue
    if name in data or usage is None or usage < 0:
        sys.exit("Docker did not report a unique size for " + name)
    data[name] = usage
if len(data) != 2:
    sys.exit("Docker did not report both Weft data volumes")
database, files = data["db"], data["file_objects"]
print(images, cache, database, files, *(c["Id"] for c in containers))
' "$configured_images")" || fail "Docker did not answer its disk usage"
  local images build_cache database files container_ids
  read -r images build_cache database files container_ids <<<"$parts"
  build_cache="${cache_baseline:-$build_cache}"

  # The logs of the instance's containers, with their rotated files.
  local logs=0 path size log_paths
  log_paths="$(xargs --no-run-if-empty docker container inspect --format '{{.LogPath}}' <<<"$container_ids")" ||
    fail "could not list the instance's container logs"
  while read -r path; do
    [ -n "$path" ] || continue
    size="$(du -cb -- "$path"* 2>/dev/null | tail -n 1 | cut -f 1)"
    logs=$((logs + ${size:-0}))
  done <<<"$log_paths"

  local root free alert
  root="$(docker info --format '{{.DockerRootDir}}')"
  free="$(df -B1 --output=avail "$root" | tail -n 1 | tr -d ' ')"
  alert="$(setting WEFT_DISK_ALERT_BYTES)"
  alert="${alert:-4000000000}"

  for part in images build_cache database files logs free alert; do
    whole "$part" "${!part}"
  done

  # Install steps 7 and 8 measure before the final migrations. Older
  # databases sum all five inputs, so omit diagnostics until 0051 lands.
  local status
  status="$(compose exec -T db psql -U postgres -d weft -v ON_ERROR_STOP=1 -Atq -c \
    "select weft.record_disk_measurement(
       case when diagnostics then $images else 0 end,
       case when diagnostics then $build_cache else 0 end,
       $database, $files, case when diagnostics then $logs else 0 end, $free, $alert)
     from (select exists (select from weft_meta.schema_migrations where version = 51) as diagnostics) s")" ||
    fail "the database refused the measurement"

  local used=$((database + files))
  echo "weft-disk: $status, Weft uses $used bytes (images $images, build cache $build_cache, database $database, files $files, logs $logs); $free bytes free; alert at $alert"
  case "$status" in
    ok | unmeasured) return 0 ;;
    alert)
      logger --priority user.warning --tag weft-disk "Weft is past its disk alert: $used bytes used" || true
      exit 10
      ;;
    full)
      logger --priority user.err --tag weft-disk "Weft has reached its disk cap: $used bytes used" || true
      exit 11
      ;;
    beyond_reserve)
      logger --priority user.crit --tag weft-disk "Weft is beyond its disk cap and reserved margin: $used bytes used" || true
      exit 12
      ;;
    *) fail "unknown status: $status" ;;
  esac
}

case "${1:-}" in
  measure) shift; measure "$@" ;;
  *) fail "usage: weft-disk.sh measure [--wait]" ;;
esac

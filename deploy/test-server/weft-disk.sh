#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Measures what Weft uses on the disk of the test server and records it in the
# database (S13), where the disk cap is enforced. Run as root, by the systemd
# timer weft-disk.timer every 5 minutes and by install.sh once:
#
#   weft-disk.sh measure
#
# The use counts five parts, in bytes:
#   images       the project's images and the containers' own layers (Docker);
#   build cache  the state volume of Weft's dedicated Buildx builder;
#   database     the volume of PostgreSQL;
#   files        every other volume of the instance (the files, the edge's
#                certificates);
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
containers = [c for c in d["Containers"] or [] if (c.get("Labels") or {}).get(project) == "weft"]
image_ids = set(sys.argv[1].split())
image_ids.update(c["ImageID"] for c in containers)
docker_images = d["Images"] or []
image_ids.update(i["Id"] for i in docker_images
                 if (i.get("Labels") or {}).get("org.weftcrm.weft.installer") == "app")
sizes = {i["Id"]: max(i["Size"], 0) for i in docker_images}
images = sum(sizes[image_id] for image_id in image_ids)
images += sum(max(c.get("SizeRw") or 0, 0) for c in containers)
cache = database = files = 0
for v in d["Volumes"] or []:
    usage = (v.get("UsageData") or {}).get("Size")
    if v["Name"] == "buildx_buildkit_weft-test-server0_state":
        if usage is None or usage < 0:
            sys.exit("Docker did not report the Weft builder volume size")
        cache = usage
        continue
    labels = v.get("Labels") or {}
    if labels.get(project) != "weft":
        continue
    size = max(usage or 0, 0)
    if labels.get("com.docker.compose.volume") == "db":
        database += size
    else:
        files += size
print(images, cache, database, files)
' "$configured_images")" || fail "Docker did not answer its disk usage"
  local images build_cache database files
  read -r images build_cache database files <<<"$parts"

  # The logs of the instance's containers, with their rotated files.
  local logs=0 path size
  while read -r path; do
    [ -n "$path" ] || continue
    size="$(du -cb -- "$path"* 2>/dev/null | tail -n 1 | cut -f 1)"
    logs=$((logs + ${size:-0}))
  done < <(docker ps --all --quiet --filter label=com.docker.compose.project=weft |
    xargs --no-run-if-empty docker inspect --format '{{.LogPath}}')

  local root free alert
  root="$(docker info --format '{{.DockerRootDir}}')"
  free="$(df -B1 --output=avail "$root" | tail -n 1 | tr -d ' ')"
  alert="$(setting WEFT_DISK_ALERT_BYTES)"
  alert="${alert:-4000000000}"

  for part in images build_cache database files logs free alert; do
    whole "$part" "${!part}"
  done

  local status
  status="$(compose exec -T db psql -U postgres -d weft -v ON_ERROR_STOP=1 -Atq -c \
    "select weft.record_disk_measurement($images, $build_cache, $database, $files, $logs, $free, $alert)")" ||
    fail "the database refused the measurement"

  local used=$((images + build_cache + database + files + logs))
  echo "weft-disk: $status, Weft uses $used bytes (images $images, build cache $build_cache, database $database, files $files, logs $logs); $free bytes free; alert at $alert"
  case "$status" in
    ok | unmeasured) return 0 ;;
    alert)
      logger --priority user.warning --tag weft-disk "Weft is past its disk alert: $used bytes used" || true
      exit 10
      ;;
    full)
      logger --priority user.err --tag weft-disk "Weft is held at its disk cap until the owner authorises a larger one: $used bytes used" || true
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
  measure) measure ;;
  *) fail "usage: weft-disk.sh measure" ;;
esac

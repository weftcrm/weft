#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
#
# Installs Weft on a test server with Docker Compose (S13): PostgreSQL 19, the
# app, its edge proxy (Caddy), the retain command (file bytes, no mail) and
# the work command (push and optional mail); then the disk measurement
# every 5 minutes. Run as root from a
# checkout of the repository, with the host name and the email address for
# certificates in two shell variables:
#
#   sudo WEFT_SITE_ADDRESS="$site" WEFT_EDGE_TLS="$email" deploy/test-server/install.sh
#
# Settings it reads from the environment:
#   WEFT_SITE_ADDRESS   the host name people use (required on the first run)
#   WEFT_EDGE_TLS       an email address for Let's Encrypt, or "internal" for
#                       Caddy's local authority (CI only; required on the
#                       first run)
#   WEFT_VERSION        full source commit for an archive without Git metadata
#   WEFT_HOME           where the settings and the compose files live
#                       (/opt/weft by default): an absolute path of plain
#                       characters, owned by root along its whole length, with
#                       no symbolic link
#   WEFT_COMPOSE_EXTRA  CI only: one more compose file to use
# Once read, every WEFT_* and POSTGRES_* variable of the environment is
# dropped: Docker Compose takes the settings from weft.env alone, the same
# values the script provisions with.
#
# It checks every input, and weft.env when it exists, before it writes
# anything. Before it starts anything, it refuses to go on when the disk that holds
# Docker's data has less free space than the disk cap: 5 GB on a new install,
# the cap in force (a larger one the owner authorised) on a re-run.
#
# Secrets: on the first run it writes WEFT_HOME/weft.env (root only, mode 600)
# with new random values for the database passwords, WEFT_AUTH_SECRET and
# WEFT_EDGE_SECRET, and a new WEFT_COMPANY_ID. A later run keeps every value
# already there and adds only what is missing. It never prints a value.
#
# It can run again safely: on an upgrade it rebuilds the app, provisions the
# roles, applies the new migrations and loads the fixture, which keeps the
# company and its installation when they exist.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
IMAGE="weft-app:local"
IMAGE_LABEL="org.weftcrm.weft.installer=app"
BUILDER="weft-test-server"
BUILDKIT_IMAGE="moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c"
BUILDER_CONTAINER="buildx_buildkit_${BUILDER}0"

# The settings this run takes from the environment, read once.
WEFT_HOME_DIR="${WEFT_HOME:-/opt/weft}"
SITE_INPUT="${WEFT_SITE_ADDRESS:-}"
TLS_INPUT="${WEFT_EDGE_TLS:-}"
COMPOSE_EXTRA="${WEFT_COMPOSE_EXTRA:-}"
SOURCE_VERSION="${WEFT_VERSION:-}"
# Then none of them, nor any other WEFT_* or POSTGRES_* variable, stays in the
# environment: Compose would let it override weft.env.
while IFS= read -r name; do
  unset "$name"
done < <(compgen -e | grep -E '^(WEFT_|POSTGRES_)' || true)
WEFT_HOME="$WEFT_HOME_DIR"
ENV_FILE="$WEFT_HOME/weft.env"
BUILDX_DIR="$WEFT_HOME/buildx"
BUILDKIT_OWNED="$WEFT_HOME/buildkit-owned"
LEGACY_IMAGE_FILE="$WEFT_HOME/legacy-app-image"
plugin_core_gid=""
plugin_overlay_ready=no

# The disk cap a new instance starts with: the default of migration 0014.
readonly DISK_CAP_BYTES=5000000000

say() { echo "install: $*"; }
fail() {
  echo "install: $*" >&2
  exit 1
}

gigabytes() { awk -v b="$1" 'BEGIN { printf "%.2f", b / 1000000000 }'; }

setting() {
  local line
  line="$(grep -E "^$1=" "$ENV_FILE" | tail -n 1 || true)"
  printf '%s' "${line#*=}"
}

# True when a value fits weft.env's format (below): no space, quote, #, $,
# backslash, backquote or square bracket.
plain_value() {
  case "$1" in
    *[[:space:]]* | *[\"\'\#\$\\\`\[\]]*) return 1 ;;
  esac
  return 0
}

# Adds `key=value` to weft.env unless the key is there already. A value that
# does not fit the format is refused by its key's name, never printed.
ensure() {
  [[ "$1" =~ ^[A-Z][A-Z0-9_]*$ ]] && plain_value "$2" ||
    fail "refused: the value for $1 does not fit the format of weft.env; nothing of it was written"
  if ! grep -qE "^$1=" "$ENV_FILE"; then
    printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}

compose() {
  local files=(-f "$WEFT_HOME/compose.yaml")
  if [ -f "$WEFT_HOME/compose.override.yaml" ]; then
    files+=(-f "$WEFT_HOME/compose.override.yaml")
  fi
  if [ "$plugin_overlay_ready" = yes ] && [ -n "$plugin_core_gid" ]; then
    files+=(-f "$WEFT_HOME/compose.plugins.yaml")
  fi
  WEFT_PLUGIN_CORE_GID="$plugin_core_gid" docker compose --project-name weft --env-file "$ENV_FILE" "${files[@]}" "$@"
}

buildx() {
  BUILDX_CONFIG="$BUILDX_DIR" docker buildx "$@"
}

# Clean dangling app images Docker can remove without force or parent pruning.
# The legacy ID was recorded while a Weft container still used it.
clean_app_images() {
  local images image in_use dangling
  images="$(docker image ls --quiet --no-trunc --filter dangling=true --filter "label=$IMAGE_LABEL")" || return 1
  if [ -n "$legacy_image" ]; then
    dangling="$(docker image ls --quiet --no-trunc --filter dangling=true)" || return 1
    if grep -Fxq "$legacy_image" <<<"$dangling"; then
      images+=$'\n'"$legacy_image"
    fi
  fi
  [ -n "$images" ] || return 0
  in_use="$(docker ps --all --quiet | xargs --no-run-if-empty docker container inspect --format '{{.Image}}')" || return 1
  for image in $images; do
    grep -Fxq "$image" <<<"$in_use" && continue
    docker image rm --no-prune "$image" >/dev/null ||
      say "warning: could not remove old app image $image"
  done
}

# Only pins that this installer acquired can be retired. Keep their records
# when the former builder is gone or another container still uses the image.
clean_buildkit_images() {
  local record ref id current used rc
  current="$(docker image inspect --format '{{.Id}}' "$BUILDKIT_IMAGE")" || return 1
  for record in "$BUILDKIT_OWNED"/*; do
    [ -e "$record" ] || continue
    [ -f "$record" ] && [ ! -L "$record" ] && [[ "${record##*/}" =~ ^[a-f0-9]{64}$ ]] || return 1
    ref="$(cat "$record")"
    [[ "$ref" =~ ^(moby/buildkit:v[0-9.]+@)?sha256:[a-f0-9]{64}$ ]] || return 1
    [ "$ref" != "$BUILDKIT_IMAGE" ] || continue
    rc=0
    id="$(docker image inspect --format '{{.Id}}' "$ref" 2>&1)" || rc=$?
    if [ "$rc" = 1 ] && [[ "$id" == *'No such image'* ]]; then rm -- "$record"; continue; fi
    [ "$rc" = 0 ] && [[ "$id" =~ ^sha256:[a-f0-9]{64}$ ]] || return 1
    [ "$id" != "$current" ] || continue
    used="$(docker ps --all --quiet --filter "ancestor=$id")" || return 1
    if [ -z "$used" ] && docker image rm --no-prune "$ref" >/dev/null 2>&1; then rm -- "$record"; fi
  done
}

# Runs a command of @weft/core in a one-off container of the app's image.
core() {
  compose run --rm --no-deps -T --workdir /srv/weft/packages/core "$@"
}

# 1. What the server needs.
[ "$(id -u)" = 0 ] || fail "run as root (sudo): it writes $WEFT_HOME and the systemd units"
for tool in docker curl python3 openssl awk df flock systemctl sha256sum; do
  command -v "$tool" >/dev/null || fail "$tool is missing; install it first"
done
docker info >/dev/null 2>&1 || fail "the Docker daemon does not answer"
docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is missing"
docker buildx version >/dev/null 2>&1 || fail "the Docker Buildx plugin is missing"

# Rebuilding the same checkout must keep its Sales approval. A source
# archive can pass its commit explicitly, without copying .git into the image.
if [ -e "$repo/.git" ]; then
  SOURCE_VERSION="$(git -c safe.directory="$repo" -C "$repo" rev-parse --verify HEAD)" ||
    fail "could not read the source commit"
fi
[[ -z "$SOURCE_VERSION" || "$SOURCE_VERSION" =~ ^[0-9a-f]{40}$ ]] ||
  fail "WEFT_VERSION must be a full Git commit SHA"

# WEFT_HOME holds root's secrets and the command systemd runs as root: a plain
# absolute path, and every part of it that exists a real directory (no
# symbolic link) owned by root that nobody else may write.
[[ "$WEFT_HOME" =~ ^/[A-Za-z0-9._/-]+$ && ! "$WEFT_HOME" =~ (^|/)\.\.?(/|$) ]] ||
  fail "WEFT_HOME must be an absolute path of letters, digits, '.', '_', '-' and '/'"
part=""
IFS=/ read -r -a parts <<<"${WEFT_HOME#/}"
for name in "" "${parts[@]}"; do
  [ -n "$name" ] && part="$part/$name"
  path="${part:-/}"
  [ -e "$path" ] || [ -L "$path" ] || break
  [ ! -L "$path" ] || fail "refused: $path is a symbolic link"
  [ -d "$path" ] || fail "refused: $path is not a directory"
  [ "$(stat -c %u "$path")" = 0 ] || fail "refused: $path is not owned by root"
  [ $((0$(stat -c %a "$path") & 022)) = 0 ] || fail "refused: others than root may write $path"
done
for directory in "$BUILDX_DIR" "$BUILDKIT_OWNED"; do
  if [ -e "$directory" ] || [ -L "$directory" ]; then
    [ ! -L "$directory" ] && [ -d "$directory" ] && [ "$(stat -c %u "$directory")" = 0 ] &&
      [ $((0$(stat -c %a "$directory") & 022)) = 0 ] ||
      fail "refused: $directory must be a plain directory that only root may write"
  fi
done

# Accept a legacy unlabelled app only when a Weft container already uses it.
# On a shared host this avoids overwriting another project's image tag.
current_image="$(docker image ls --quiet --no-trunc "$IMAGE")"
accepted_legacy_image=""
if [ -n "$current_image" ] &&
  [ "$(docker image inspect --format '{{index .Config.Labels "org.weftcrm.weft.installer"}}' "$IMAGE")" != app ]; then
  weft_images="$(docker ps --all --quiet --filter label=com.docker.compose.project=weft |
    xargs --no-run-if-empty docker container inspect --format '{{.Image}}')"
  grep -Fxq "$current_image" <<<"$weft_images" ||
    fail "refused: $IMAGE already belongs to another installation"
  accepted_legacy_image="$current_image"
fi
if [ ! -d "$BUILDX_DIR" ] || ! buildx inspect "$BUILDER" >/dev/null 2>&1; then
  builder_container="$(docker ps --all --quiet --filter "name=^/$BUILDER_CONTAINER$")"
  builder_volume="$(docker volume ls --quiet --filter "name=^${BUILDER_CONTAINER}_state$")"
  [ -z "$builder_container$builder_volume" ] ||
    fail "refused: the name reserved for the Weft builder is already in use"
fi
# Every file of WEFT_HOME that root reads or runs: a plain file owned by root
# that nobody else may write.
for file in "$ENV_FILE" "$WEFT_HOME/compose.yaml" "$WEFT_HOME/compose.override.yaml" \
  "$WEFT_HOME/compose.plugins.yaml" "$WEFT_HOME/Caddyfile" "$WEFT_HOME/weft-disk.sh" "$LEGACY_IMAGE_FILE"; do
  if [ -e "$file" ] || [ -L "$file" ]; then
    [ ! -L "$file" ] && [ -f "$file" ] && [ "$(stat -c %u "$file")" = 0 ] &&
      [ $((0$(stat -c %a "$file") & 022)) = 0 ] ||
      fail "refused: $file must be a plain file owned by root that nobody else may write"
  fi
done
legacy_image="$accepted_legacy_image"
if [ -f "$LEGACY_IMAGE_FILE" ]; then
  legacy_image="$(cat "$LEGACY_IMAGE_FILE")"
  [[ "$legacy_image" =~ ^sha256:[0-9a-f]{64}$ ]] ||
    fail "refused: $LEGACY_IMAGE_FILE does not contain a Docker image ID"
fi
# weft.env has one format, which this script, weft-disk.sh and Docker Compose
# all read the same way: lines KEY=value, comments starting with #, and empty
# lines. A value has no space, quote, #, $, backslash, backquote or square
# bracket, which Compose would read differently. The check names lines, never
# their content, and a file it cannot read is refused like a wrong one.
check_env_file() {
  local found code=0
  found="$(grep -nvE '^(#.*|[A-Z][A-Z0-9_]*=[^][:space:]"'"'"'#$\\`[]*)?$' "$ENV_FILE")" || code=$?
  case "$code" in
    1) ;;
    0)
      found="$(cut -d: -f1 <<<"$found" | head -n 3 | tr '\n' ' ')"
      fail "refused: $ENV_FILE has lines that are not KEY=value with a plain value (line ${found% }). Fix them and run the install again."
      ;;
    *) fail "refused: $ENV_FILE cannot be read (grep status $code)" ;;
  esac
}
# The database passwords: lowercase hex of at least 32 characters, when set.
check_passwords() {
  local key value
  for key in POSTGRES_PASSWORD WEFT_MIGRATOR_PASSWORD WEFT_RUNTIME_PASSWORD \
    WEFT_BUSINESS_PASSWORD WEFT_ASSISTANT_PASSWORD WEFT_JOBS_PASSWORD WEFT_INDEXER_PASSWORD; do
    value="$(setting "$key")"
    [ -z "$value" ] && [ "$1" = some ] && continue
    [[ "$value" =~ ^[0-9a-f]{32,}$ ]] ||
      fail "$key in $ENV_FILE must be at least 32 lowercase hex characters"
  done
}
if [ -f "$ENV_FILE" ]; then
  check_env_file
  check_passwords some
  SITE_SET="$(setting WEFT_SITE_ADDRESS)"
  TLS_SET="$(setting WEFT_EDGE_TLS)"
  broker_uid="$(setting WEFT_PLUGIN_BROKER_UID)"
  if [ -n "$broker_uid" ]; then
    [[ "$broker_uid" =~ ^[1-9][0-9]{3,4}$ && "$broker_uid" -le 65528 ]] ||
      fail "WEFT_PLUGIN_BROKER_UID must be the first measured broker UID"
    core_gid=$((broker_uid + 4))
    plugin_base=/var/lib/weft-plugin-launcher
    if [ ! -L "$plugin_base" ] && [ "$(stat -c '%u:%a' "$plugin_base" 2>/dev/null)" = '0:755' ] &&
      [ ! -L "$plugin_base/channel" ] && [ -d "$plugin_base/channel" ] &&
      [ "$(stat -c '%u:%g:%a' "$plugin_base/channel")" = "0:$core_gid:750" ] &&
      [ ! -L "$plugin_base/artefacts" ] && [ -d "$plugin_base/artefacts" ] &&
      [ "$(stat -c '%u:%g:%a' "$plugin_base/artefacts")" = "0:$core_gid:770" ] &&
      [ ! -L "$plugin_base/trust" ] &&
      { [ ! -e "$plugin_base/trust" ] || [ "$(stat -c '%u:%a:%F' "$plugin_base/trust")" = '0:755:directory' ]; }; then
      plugin_core_gid=$core_gid
    else
      say "plugin launcher directories are unavailable; leaving code plugins disabled in the web app and MCP"
    fi
  fi
else
  SITE_SET=""
  TLS_SET=""
fi
# Every input of this run, checked before anything is written: a value that
# goes into weft.env must fit its format, and the error names the setting,
# never the value.
if [ -z "$SITE_SET" ]; then
  [ -n "$SITE_INPUT" ] || fail "set WEFT_SITE_ADDRESS to the host name people use"
  [[ "$SITE_INPUT" =~ ^[A-Za-z0-9.-]+$ ]] || fail "WEFT_SITE_ADDRESS must be a bare host name"
elif [ -n "$SITE_INPUT" ] && [ "$SITE_INPUT" != "$SITE_SET" ]; then
  fail "WEFT_SITE_ADDRESS differs from the one in $ENV_FILE: change it there, not in the environment"
fi
if [ -z "$TLS_SET" ]; then
  [ -n "$TLS_INPUT" ] || fail "set WEFT_EDGE_TLS to an email address for Let's Encrypt"
  [[ "$TLS_INPUT" =~ ^(internal|[^[:space:]@]+@[^[:space:]@]+)$ ]] && plain_value "$TLS_INPUT" ||
    fail "WEFT_EDGE_TLS must be an email address with no space, quote, #, \$, backslash, backquote or square bracket, or internal"
elif [ -n "$TLS_INPUT" ] && [ "$TLS_INPUT" != "$TLS_SET" ]; then
  fail "WEFT_EDGE_TLS differs from the one in $ENV_FILE: change it there, not in the environment"
fi
if [ -n "$COMPOSE_EXTRA" ]; then
  [ -f "$COMPOSE_EXTRA" ] && [ ! -L "$COMPOSE_EXTRA" ] ||
    fail "WEFT_COMPOSE_EXTRA must name a plain file"
fi

# 2. The disk, before anything starts: free space at least the disk cap in
# force. Without a database volume there is no database, and the cap is the
# one of a new instance, even when an earlier run stopped after writing
# weft.env. With a volume, the database says its cap, which the owner may
# have raised: when it cannot, the install refuses rather than assume 5 GB.
# The only other answers it takes are those of a database an earlier run left
# before migration 0014: not provisioned yet, or without the disk budget.
cap="$DISK_CAP_BYTES"
volumes="$(docker volume ls --quiet --filter name='^weft_db$')" ||
  fail "could not list Docker's volumes"
if [ -n "$volumes" ]; then
  unreadable="refused: this server has a Weft database, and the disk cap in force cannot be read from it. Start the database (docker compose --project-name weft --env-file $ENV_FILE -f $WEFT_HOME/compose.yaml up --detach --wait db) and run the install again. Nothing was started or changed."
  [ -f "$ENV_FILE" ] && [ -f "$WEFT_HOME/compose.yaml" ] ||
    fail "refused: this server has a Weft database volume (weft_db), but $WEFT_HOME has no weft.env or compose.yaml to reach it with. Restore them, or remove the volume if its data is not needed, and run the install again. Nothing was started or changed."
  [ -n "$(compose ps --status running --quiet db 2>/dev/null)" ] || fail "$unreadable"
  ask() { compose exec -T db psql -U postgres -d "$1" -v ON_ERROR_STOP=1 -Atqc "$2" 2>/dev/null; }
  # Each question in its own query: PostgreSQL resolves every table a query
  # names before it runs, so the budget is named only once it is known to exist.
  databases="$(ask postgres "select count(*) from pg_catalog.pg_database where datname = 'weft'")" ||
    fail "$unreadable"
  if [ "$databases" = 0 ]; then
    say "the database was started but not provisioned by an earlier run: the cap is $(gigabytes "$cap") GB"
  elif [ "$databases" = 1 ]; then
    budget="$(ask weft "select to_regclass('weft_meta.disk_budget') is not null")" || fail "$unreadable"
    if [ "$budget" = f ]; then
      say "the database has no disk budget yet (before migration 0014): the cap is $(gigabytes "$cap") GB"
    elif [ "$budget" = t ]; then
      current="$(ask weft "select cap_bytes from weft_meta.disk_budget")" || fail "$unreadable"
      [[ "$current" =~ ^[0-9]+$ ]] || fail "$unreadable"
      [ "$current" -le "$cap" ] || cap="$current"
    else
      fail "$unreadable"
    fi
  else
    fail "$unreadable"
  fi
fi
docker_root="$(docker info --format '{{.DockerRootDir}}')"
free="$(df -B1 --output=avail "$docker_root" | tail -n 1 | tr -d ' ')"
[[ "$free" =~ ^[0-9]+$ ]] || fail "could not read the free space of $docker_root"
if [ "$free" -lt "$cap" ]; then
  fail "refused: the disk that holds $docker_root has $(gigabytes "$free") GB free, less than the disk cap of $(gigabytes "$cap") GB. Free some space and run the install again. Nothing was started or changed."
fi
say "the disk has $(gigabytes "$free") GB free, at least the disk cap of $(gigabytes "$cap") GB"

# 3. The settings, generated once and kept.
mkdir -p "$WEFT_HOME"
chmod 700 "$WEFT_HOME"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
check_env_file
for key in POSTGRES_PASSWORD WEFT_MIGRATOR_PASSWORD WEFT_RUNTIME_PASSWORD \
  WEFT_BUSINESS_PASSWORD WEFT_ASSISTANT_PASSWORD WEFT_JOBS_PASSWORD WEFT_INDEXER_PASSWORD WEFT_AUTH_SECRET WEFT_VAULT_KEY WEFT_EDGE_SECRET; do
  ensure "$key" "$(openssl rand -hex 32)"
done
ensure WEFT_COMPANY_ID "$(cat /proc/sys/kernel/random/uuid)"
# The host name and the TLS address were checked in step 1.
[ -n "$SITE_SET" ] || ensure WEFT_SITE_ADDRESS "$SITE_INPUT"
[ -n "$TLS_SET" ] || ensure WEFT_EDGE_TLS "$TLS_INPUT"
# The alert comes before the cap: a named setting, 4 GB unless changed here.
ensure WEFT_DISK_ALERT_BYTES 4000000000
check_env_file
check_passwords all
say "settings in $ENV_FILE (root only)"

# 4. The compose files and the measurement, next to the settings.
install -m 600 "$here/compose.yaml" "$WEFT_HOME/compose.yaml"
install -m 600 "$here/compose.plugins.yaml" "$WEFT_HOME/compose.plugins.yaml"
# The operator puts the public trust file here. Only root can change it.
[ -z "$plugin_core_gid" ] || install -d -o 0 -g 0 -m 755 /var/lib/weft-plugin-launcher/trust
# The disk preflight can run against a release that has no MCP service yet.
plugin_overlay_ready=yes
install -m 644 "$here/Caddyfile" "$WEFT_HOME/Caddyfile"
# Compose tracks the bind mount path, not its contents. Include the digest in
# the service configuration so step 8 replaces Caddy when its rules change.
caddy_hash="$(sha256sum < "$WEFT_HOME/Caddyfile" | awk '{print $1}')"
# The installer can provision a pre-connector checkout during an upgrade.
# Without an inbound module there is no mail route to enlarge.
inbound="$here/../../packages/core/src/connectors/inbound.ts"
if [[ -f "$inbound" ]] && grep -q '^export const MAIL_BYTES ' "$inbound"; then
  mail_bytes="$(sed -n 's/^export const MAIL_BYTES = \([0-9]*\);$/\1/p' "$inbound")"
  [[ "$mail_bytes" =~ ^[1-9][0-9]*$ ]] || fail "missing mail body limit"
else
  mail_bytes=1048576
fi
sed -i "s/@MAIL_BYTES@/$mail_bytes/g;s/@CADDYFILE_SHA256@/$caddy_hash/" "$WEFT_HOME/compose.yaml"
install -m 700 "$here/weft-disk.sh" "$WEFT_HOME/weft-disk.sh"
if [ -n "$COMPOSE_EXTRA" ]; then
  install -m 600 "$COMPOSE_EXTRA" "$WEFT_HOME/compose.override.yaml"
else
  rm -f "$WEFT_HOME/compose.override.yaml"
fi

# 5. The builder lock lets measurements continue during a long build. The
# disk lock covers only builder setup, publishing the final image and pruning.
install -d -m 700 "$BUILDX_DIR" "$BUILDKIT_OWNED"
(
  flock --exclusive --timeout 105 8 || fail "could not lock the Weft builder"
  archive="$WEFT_HOME/.weft-app-upgrade.tar"
  rm -f -- "$archive"
  trap 'rm -f -- "$archive"' EXIT
  (
    flock --exclusive --timeout 105 9 || fail "could not lock the disk budget"
    if [ -n "$legacy_image" ] && [ ! -f "$LEGACY_IMAGE_FILE" ]; then
      printf '%s\n' "$legacy_image" >"$LEGACY_IMAGE_FILE"
    fi
    if buildx inspect "$BUILDER" >/dev/null 2>&1; then
      current_builder_image="$(docker container inspect --format '{{.Config.Image}}' "$BUILDER_CONTAINER" 2>/dev/null || true)"
      if [ "$current_builder_image" != "$BUILDKIT_IMAGE" ]; then
        buildx rm --keep-state "$BUILDER" >/dev/null
      fi
    fi
    if ! buildx inspect "$BUILDER" >/dev/null 2>&1; then
      buildx create --name "$BUILDER" --driver docker-container --driver-opt "image=$BUILDKIT_IMAGE" \
        unix:///var/run/docker.sock >/dev/null
    fi
  ) 9<"$WEFT_HOME"
  # Record a missing pin before Buildx pulls it, so a crash cannot lose ownership.
  pin_status=0
  pin_result="$(docker image inspect --format '{{.Id}}' "$BUILDKIT_IMAGE" 2>&1)" || pin_status=$?
  if [ "$pin_status" != 0 ]; then
    [ "$pin_status" = 1 ] && [[ "$pin_result" == *'No such image'* ]] || fail "could not inspect the BuildKit pin"
    printf '%s\n' "$BUILDKIT_IMAGE" >"$BUILDKIT_OWNED/${BUILDKIT_IMAGE##*@sha256:}"
  fi
  say "building $IMAGE"
  buildx build --builder "$BUILDER" --output "type=docker,dest=$archive" --file "$here/Dockerfile" \
    --build-arg "WEFT_VERSION=$SOURCE_VERSION" --label "$IMAGE_LABEL" --tag "$IMAGE" "$repo"
  (
    flock --exclusive --timeout 105 9 || fail "could not lock the disk budget"
    timeout --kill-after=5s 120s docker load --input "$archive" >/dev/null
    BUILDX_CONFIG="$BUILDX_DIR" timeout --kill-after=5s 120s docker buildx prune \
      --builder "$BUILDER" --all --force >/dev/null
    clean_app_images
    clean_buildkit_images
  ) 9<"$WEFT_HOME"
) 8<"$BUILDX_DIR"

# Use built-in crypto so the installer works with older app images too.
# Neither key appears in Docker logs or command arguments. Keep the pair
# across upgrades. The uncompressed public point starts with byte 0x04.
if ! grep -qE '^WEFT_VAPID_(PUBLIC|PRIVATE)_KEY=' "$ENV_FILE"; then
  pair="$(docker run --rm --network none --log-driver none --workdir /srv/weft/packages/core \
    --entrypoint node "$IMAGE" --input-type=module -e '
      import {generateKeyPairSync} from "node:crypto";
      const {privateKey} = generateKeyPairSync("ec", {namedCurve: "prime256v1"});
      const {x, y, d} = privateKey.export({format: "jwk"});
      const point = Buffer.concat([Buffer.of(4), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]);
      console.log("WEFT_VAPID_PUBLIC_KEY=" + point.toString("base64url"));
      console.log("WEFT_VAPID_PRIVATE_KEY=" + d);
    ')"
  printf '%s\n' "$pair" >>"$ENV_FILE"
  unset pair
fi
[[ "$(setting WEFT_VAPID_PUBLIC_KEY)" =~ ^B[A-Za-z0-9_-]{86}$ &&
   "$(setting WEFT_VAPID_PRIVATE_KEY)" =~ ^[A-Za-z0-9_-]{43}$ ]] ||
  fail "check WEFT_VAPID_PUBLIC_KEY and WEFT_VAPID_PRIVATE_KEY in weft.env"

# 6. The database, its roles and their passwords, the migrations, the fixture.
compose up --detach --wait db
# Prepare the company subdirectory before mounting it into the web process.
# Lock down an existing objects volume's parent before resolving the company.
company_id="$(setting WEFT_COMPANY_ID)"
[[ "$company_id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] ||
  fail "WEFT_COMPANY_ID must be a lowercase UUID"
compose run --rm --no-deps -T --user 0 --entrypoint sh retain -eu -c '
  cd /var/lib/weft/files
  chown root:root .
  chmod 0755 .
  test ! -L "$1"
  if [ ! -d "$1" ]; then mkdir -- "$1"; fi
  chown --no-dereference node:node -- "$1"
  chmod 0700 -- "$1"
  chown node:node tmp
  chmod 0700 tmp
' sh "$company_id"
admin_url="postgres://postgres:$(setting POSTGRES_PASSWORD)@db:5432/postgres"
WEFT_ADMIN_DATABASE_URL="$admin_url" WEFT_DATABASE_NAME=weft \
  core -e WEFT_ADMIN_DATABASE_URL -e WEFT_DATABASE_NAME app node src/cli.ts provision
{
  for role in migrator runtime business jobs; do
    key="WEFT_$(echo "$role" | tr '[:lower:]' '[:upper:]')_PASSWORD"
    printf "alter role weft_%s password '%s';\n" "$role" "$(setting "$key")"
  done
  # The same installer can bootstrap an earlier checkout whose provision
  # command predates the indexer. S22 provisioning creates it on upgrade.
  printf "select pg_catalog.format('alter role %%I password %%L', rolname, '%s') from pg_catalog.pg_roles where rolname = 'weft_indexer' %s\n" \
    "$(setting WEFT_INDEXER_PASSWORD)" '\gexec'
  # Older provisioning commands also predate the assistant login.
  printf "select pg_catalog.format('alter role %%I password %%L', rolname, '%s') from pg_catalog.pg_roles where rolname = 'weft_assistant' %s\n" \
    "$(setting WEFT_ASSISTANT_PASSWORD)" '\gexec'
} | compose exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 -q
WEFT_MIGRATOR_DATABASE_URL="postgres://weft_migrator:$(setting WEFT_MIGRATOR_PASSWORD)@db:5432/weft" \
  core -e WEFT_MIGRATOR_DATABASE_URL app node src/cli.ts migrate --through=24
core app node src/cli.ts load-fixture

# 7. The disk budget is managed from now on: without a recent measurement,
# nothing grows. The images and the volumes of every service exist before the
# first measurement, so it counts them; nothing new starts until it succeeds,
# and a failed one stops the install. On an upgrade, the containers that run
# keep running until step 8.
compose exec -T db psql -U postgres -d weft -v ON_ERROR_STOP=1 -q -c 'select weft.manage_disk_budget()' >/dev/null
services=(app edge retain work mcp)
# The app and the work command use the image built in step 5; the edge's comes
# from its registry.
compose pull --quiet edge
compose up --no-start --no-recreate "${services[@]}"
sed "s|@WEFT_HOME@|$WEFT_HOME|g" "$here/weft-disk.service" >/etc/systemd/system/weft-disk.service
install -m 644 "$here/weft-disk.timer" /etc/systemd/system/weft-disk.timer
systemctl daemon-reload
systemctl enable --now weft-disk.timer >/dev/null
# Measures now. A failure stops the install with one line that names the step
# and what was not started; past the alert or the cap only warns, since the
# database itself refuses the growth then.
measure_disk() {
  local status=0
  # The script reads WEFT_HOME as the unit gives it; this run removed it from
  # the environment above, so it is passed again here.
  WEFT_HOME="$WEFT_HOME" "$WEFT_HOME/weft-disk.sh" measure --wait || status=$?
  case "$status" in
    0) ;;
    10) say "warning: Weft is past its disk alert already" ;;
    11 | 12) say "warning: Weft is at its disk cap already: only the owner can authorise a larger one" ;;
    *) fail "$1 failed: the disk measurement ($WEFT_HOME/weft-disk.sh measure) ended with status $status, so $2; its reason is on the line before this one" ;;
  esac
}
measure_disk "step 7" "nothing new was started"

# 8. Stop every old app, MCP and jobs process before applying the remaining
# migrations: old processes refuse new role grants on their next connection.
# Apply the migrations while PostgreSQL stays up, then start the new app,
# measure again once it is ready, and start the rest of the services.
stopped_for_migrate=()
for service in app mcp work retain; do
  if [ -n "$(compose ps --quiet "$service")" ]; then
    compose stop "$service"
    stopped_for_migrate+=("$service")
    if [ "$service" = work ] || [ "$service" = retain ]; then
      say "stopped $service, which connects as weft_jobs, before the migrations"
    else
      say "stopped $service before the migrations"
    fi
  fi
done
fail_stopped() {
  local list="app, mcp, work and retain"
  if [ "${#stopped_for_migrate[@]}" -gt 0 ]; then
    list="${stopped_for_migrate[*]}"
  fi
  fail "$1 failed; stopped services remain stopped ($list) while PostgreSQL and your data are kept. Fix the cause and run the install again."
}
WEFT_MIGRATOR_DATABASE_URL="postgres://weft_migrator:$(setting WEFT_MIGRATOR_PASSWORD)@db:5432/weft" \
  core -e WEFT_MIGRATOR_DATABASE_URL app node src/cli.ts migrate ||
  fail_stopped "step 8 migration"
compose up --detach --wait app ||
  fail_stopped "step 8 app start"
measure_disk "step 8" "the edge was not started or restarted"
compose up --detach --wait --remove-orphans "${services[@]}"
if [ -z "$(setting WEFT_SMTP_PASSWORD)" ]; then
  say "work runs without email because weft.env has no WEFT_SMTP_PASSWORD"
fi

# 9. The app refuses a request that bypasses the edge (S12).
direct="$(compose exec -T edge wget -S -q -O /dev/null http://app:3000/stato 2>&1 || true)"
grep -q " 403 " <<<"$direct" || fail "the app answered a request that bypassed the edge without 403"
say "the app refuses a request that bypasses the edge (403)"

# The replaced app may only become removable after its containers are gone.
clean_app_images
if [ -n "$legacy_image" ] && ! docker image inspect "$legacy_image" >/dev/null 2>&1; then
  unlink "$LEGACY_IMAGE_FILE"
fi

say "Weft runs at https://$(setting WEFT_SITE_ADDRESS)"
say "next: create the first owner with an install code (see deploy/test-server/README.md)"

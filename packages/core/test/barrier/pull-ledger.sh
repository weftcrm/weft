#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

# Drive the production shell functions with a deterministic Docker double so
# we can place a competing pull exactly between the first inspect and pull.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
sed -n '/^pull_owned() {/,/^}/p; /^clean_images() {/,/^}/p' deploy/test-server/plugin-barrier.sh >"$stage/functions"
source "$stage/functions"
label=fixture
candidate=fixture:candidate
owned_id="sha256:$(printf '%064d' 1)"
replacement="sha256:$(printf '%064d' 2)"
pinned_ref="node:fixture@sha256:$(printf '%064d' 3)"
canonical="node@${pinned_ref##*@},"
acquired_at='"2000-01-01T00:00:00Z"'
repulled_at='"2000-01-01T00:00:01Z"'
fail() { printf '%s\n' "$1" >&2; exit 1; }

d() {
  test "$*" = "pull $pinned_ref"
  touch "$stage/available"
  if [ -e "$stage/competing-pull" ]; then
    printf 'Status: Image is up to date for %s\n' "$pinned_ref"
  else
    printf 'Status: Downloaded newer image for %s\n' "$pinned_ref"
  fi
}

short_d() {
  case "$1 $2" in
    'image inspect')
      test "$5" = "$pinned_ref"
      if [ ! -e "$stage/available" ]; then echo 'No such image'; return 1; fi
      case "$4" in
        '{{.Id}}') echo "$owned_id" ;;
        '{{.Id}}|{{json .Metadata.LastTagTime}}') echo "$owned_id|$acquired_at" ;;
        *) cat "$stage/metadata" ;;
      esac
      ;;
    'image ls') ;;
    'ps -aq')
      test "$3 $4" = "--filter ancestor=$owned_id"
      if [ -e "$stage/container" ]; then echo fixture; fi
      ;;
    'image rm') printf '%s\n' "$*" >>"$stage/removals" ;;
    *) fail unexpected_docker_request ;;
  esac
}

# A competing pull creates the ref first and our pull is only a cache hit.
touch "$stage/competing-pull"
printf '%s|%s||%s\n' "$owned_id" "$acquired_at" "$canonical" >"$stage/metadata"
pull_owned "$pinned_ref"
clean_images
test ! -e "$stage/pulls"
test ! -e "$stage/removals"

rm "$stage/competing-pull" "$stage/available"
pull_owned "$pinned_ref"
grep -Fxq "$owned_id|$acquired_at|$pinned_ref" "$stage/pulls"
for metadata in \
  "$replacement|$acquired_at||$canonical" \
  "$owned_id|$repulled_at||$canonical" \
  "$owned_id|$acquired_at|node:fixture,|$canonical" \
  "$owned_id|$acquired_at|$canonical|$canonical$canonical"; do
  printf '%s\n' "$metadata" >"$stage/metadata"
  clean_images
  test ! -e "$stage/removals"
done
printf '%s|%s||%s\n' "$owned_id" "$acquired_at" "$canonical" >"$stage/metadata"
touch "$stage/container"
clean_images
test ! -e "$stage/removals"
rm "$stage/container"
clean_images
grep -Fxq "image rm --no-prune $owned_id" "$stage/removals"
rm "$stage/removals"
printf '%s|%s|%s|%s\n' "$owned_id" "$acquired_at" "$canonical" "$canonical" >"$stage/metadata"
clean_images
grep -Fxq "image rm --no-prune $owned_id" "$stage/removals"

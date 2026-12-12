#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
sed -n '/^ensure_input_image() {/,/^}/p; /^clean_images() {/,/^}/p' deploy/test-server/plugin-barrier.sh >"$stage/functions"
source "$stage/functions"
label=fixture
candidate=fixture:candidate
image_id="sha256:$(printf '%064d' 1)"
pinned_ref="node:fixture@sha256:$(printf '%064d' 2)"
canonical="node@${pinned_ref##*@},"
fail() { printf '%s\n' "$1" >&2; exit 1; }

d() {
  [ "$*" = "pull $pinned_ref" ] || fail unexpected_pull
  if [ -e "$stage/metadata" ]; then
    printf 'Status: Image is up to date for %s\n' "$pinned_ref"
  else
    printf '%s\n' "$input_metadata" >"$stage/metadata"
    printf 'Status: Downloaded newer image for %s\n' "$pinned_ref"
  fi
}

short_d() {
  case "$1 $2" in
    'image inspect')
      [ "$5" = "$pinned_ref" ] || fail unexpected_inspect
      if [ ! -e "$stage/metadata" ]; then echo 'No such image'; return 1; fi
      cut -d '|' -f 1 "$stage/metadata"
      ;;
    'image ls')
      [ "$*" = "image ls -q --filter label=$label $candidate" ] || fail unexpected_list
      if [ -e "$stage/candidate" ]; then echo fixture; fi
      ;;
    'image rm') printf '%s\n' "$*" >>"$stage/removals" ;;
    *) fail unexpected_docker_request ;;
  esac
}

for input_metadata in \
  "$image_id|\"0001-01-01T00:00:00Z\"||$canonical" \
  "$image_id|\"2000-01-01T00:00:00Z\"|$canonical|$canonical"; do
  ensure_input_image "$pinned_ref"
  # On classic the other project's later pull leaves all metadata unchanged.
  # On containerd both pulls can complete before the first post-pull inspect.
  d pull "$pinned_ref" | grep -Fxq "Status: Image is up to date for $pinned_ref"
  grep -Fxq "$input_metadata" "$stage/metadata"
  touch "$stage/candidate"
  clean_images
  [ "$(cat "$stage/removals")" = "image rm --no-prune $candidate" ]
  rm "$stage/candidate" "$stage/metadata" "$stage/removals"
done

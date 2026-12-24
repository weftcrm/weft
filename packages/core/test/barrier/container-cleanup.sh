#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# With no argument, a false Docker command gives the answers. With the image of
# a native run, real containers are removed twice at the same time. That removes
# every plugin container of this Docker, so use it only on a disposable host.
set -euo pipefail

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
for name in owned_containers remove_containers clean_docker; do
  sed -n "/^$name() {/,/^}/p" deploy/test-server/plugin-barrier.sh
done >"$stage/functions"
source "$stage/functions"
label=org.weftcrm.weft.barrier=native
network=weft-plugin-barrier-net
name=weft-plugin-00000000-0000-4000-8000-000000000002
fail() { printf '%s\n' "$1" >&2; exit 1; }

if [ "$#" -gt 0 ]; then
  docker image inspect "$1" >/dev/null
  short_d() {
    if [ "$1" != rm ]; then docker "$@"; return; fi
    local other rc=0
    docker "$@" >/dev/null 2>&1 &
    other=$!
    docker "$@" 2>"$stage/answer" || rc=$?
    cat "$stage/answer" >&2
    if grep -q 'is already in progress' "$stage/answer"; then echo x >>"$stage/collisions"; fi
    wait "$other" || true
    return "$rc"
  }
  touch "$stage/collisions"
  for attempt in $(seq 1 30); do
    # The label comes from the image, as for the containers of the launcher.
    docker run -d --name "$name" --network none --entrypoint sleep "$1" 600 >/dev/null
    [ -n "$(docker ps -q --filter "label=$label" --filter "name=$name")" ] || fail label_not_inherited
    clean_docker || fail "cleanup_failed_at_$attempt"
    [ -z "$(docker ps -aq --filter "name=$name")" ] || fail "container_left_at_$attempt"
  done
  printf 'container cleanup: 30 repetitions, %s answered "already in progress"\n' \
    "$(wc -l <"$stage/collisions" | tr -d ' ')"
  exit
fi

fake_id=$(printf '%064d' 3)
database=$(printf '%064d' 4)
other=$(printf '%064d' 5)
# The names differ from the locals of the functions under test, which bash
# would otherwise show to this false command.
fake_name=$name
sleep() { :; }
# "left" holds how many more listings show the plugin container.
short_d() {
  case "$1" in
    ps)
      local left
      left=$(cat "$stage/left")
      [ "$list_fails" = no ] || return 1
      if [ -e "$stage/removals" ]; then
        echo x >>"$stage/listings"
        [ "$(wc -l <"$stage/listings")" -ne "$fail_at" ] || return 1
      fi
      case "$*" in
        *name=weft-plugin-*)
          if [ "$left" -gt 0 ]; then echo "$fake_id $fake_name"; fi
          echo "$other weft-plugin-of-somebody-else"
          ;;
        *"label=$label"*)
          if [ "$left" -gt 0 ]; then echo "$fake_id"; fi
          if [ ! -e "$stage/removals" ]; then echo "$database"; fi
          if [ -e "$stage/removals" ] && [ "$left" -gt 0 ]; then echo "$((left - 1))" >"$stage/left"; fi
          ;;
        *) fail unexpected_list ;;
      esac
      ;;
    rm)
      printf '%s\n' "$*" >>"$stage/removals"
      echo "$fake_after" >"$stage/left"
      if [ -n "$fake_answer" ]; then printf '%s\n' "$fake_answer" >&2; return "$fake_status"; fi
      ;;
    network) ;;
    *) fail unexpected_docker_request ;;
  esac
}
# expect RESULT AFTER ANSWER [STATUS] [FAIL_AT]: "after" counts the checks that
# still show the container once its removal was asked. Only the docker ps number
# FAIL_AT after the removal fails: each check makes two, by name and by label.
# RESULT is "passed" or the error that the cleanup reports.
expect() {
  local result=passed
  fake_after=$2
  fake_answer=$3
  fake_status=${4:-1}
  fail_at=${5:-0}
  rm -f "$stage/removals" "$stage/listings"
  echo 1 >"$stage/left"
  clean_docker 2>"$stage/stderr" || result=$(sed -n 's/^weft barrier: \([a-z_]*\).*/\1/p' "$stage/stderr")
  [ "$result" = "$1" ] || fail "expected $1, not $result, with $2 checks after, status $fake_status, failing list $fail_at: $3"
  [ "$list_fails" = yes ] || [ "$(cat "$stage/removals")" = "rm -fv $fake_id $database" ] || fail container_not_listed_once
}
busy="Error response from daemon: removal of container $fake_id is already in progress"
list_fails=no
expect passed 0 ''
for after_listings in $(seq 0 15); do
  expect passed "$after_listings" "$busy"
  expect passed "$after_listings" "$busy"$'\n'"${busy/$fake_id/$database}"
done
# A container that stays, whatever Docker answered.
expect container_left 1000 "$busy"
expect container_left 1000 ''
# Any other refusal is a failure, also beside the tolerated one.
expect container_removal_failed 0 'Error response from daemon: cannot remove container: device or resource busy'
expect container_removal_failed 0 "$busy"$'\nError response from daemon: driver failed to remove root filesystem'
expect container_removal_failed 0 "$busy: driver failed"
# The tolerated answer counts only with the status of a refused docker rm, not
# when the client ran out of time (124), was killed (137) or ended otherwise.
for status in 2 124 125 126 127 137 143; do
  expect container_removal_failed 0 "$busy" "$status"
done
# One listing that fails during the wait is an error, although the next one
# would show that nothing is left.
for listing in 1 2 3 4; do
  expect container_list_failed 1 "$busy" 1 "$listing"
  expect container_list_failed 1 '' 1 "$listing"
done
list_fails=yes
expect container_list_failed 0 ''
echo 'container cleanup: all answers checked'

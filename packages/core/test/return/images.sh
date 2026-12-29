#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the two programs of the return rehearsal, each from the files of its own commit and with
# its own Dockerfile, at the same time.
#
#   images.sh PREVIOUS CANDIDATE [CACHE.tar.zst]
#
# With a cache file the previous image comes from it. When the file is not there, it is written.
set -euo pipefail

previous=$(git rev-parse --verify "$1^{commit}")
candidate=$(git rev-parse --verify "$2^{commit}")
cache=${3:-}
cd "$(git rev-parse --show-toplevel)"

build() {
  local start=$SECONDS
  git archive "$1" | docker build --quiet --file deploy/test-server/Dockerfile \
    --build-arg "WEFT_VERSION=$1" --tag "weft-return:$1" - >/dev/null
  echo "Built $1 in $((SECONDS - start)) s"
}

if [[ -n $cache && -f $cache ]]; then
  start=$SECONDS
  zstd --decompress --stdout "$cache" | docker load --quiet >/dev/null
  # The tag names the commit, so a file with another image stops here.
  docker image inspect "weft-return:$previous" >/dev/null
  echo "Loaded $previous in $((SECONDS - start)) s"
  build "$candidate"
  exit
fi

build "$previous" &
first=$!
build "$candidate"
wait "$first"
if [[ -n $cache ]]; then
  start=$SECONDS
  mkdir -p "$(dirname "$cache")"
  docker save "weft-return:$previous" | zstd --threads=0 -3 --quiet -o "$cache.part"
  mv "$cache.part" "$cache"
  echo "Kept $previous in $((SECONDS - start)) s, $(du -h "$cache" | cut -f1)"
fi

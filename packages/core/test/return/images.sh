#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Builds the two programs of the return rehearsal, each from the files of its own commit and with
# its own Dockerfile, at the same time. rehearse.ts checks what is inside before it uses them.
#
#   images.sh PREVIOUS CANDIDATE
set -euo pipefail

previous=$(git rev-parse --verify "$1^{commit}")
candidate=$(git rev-parse --verify "$2^{commit}")
cd "$(git rev-parse --show-toplevel)"

build() {
  local start=$SECONDS
  git archive "$1" | docker build --quiet --file deploy/test-server/Dockerfile \
    --build-arg "WEFT_VERSION=$1" --tag "weft-return:$1" - >/dev/null
  echo "Built $1 in $((SECONDS - start)) s"
}

build "$previous" &
first=$!
build "$candidate"
wait "$first"

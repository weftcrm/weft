#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
sums=$(realpath "$(dirname "$0")/restic.sha256")
case "$(uname -m)" in
  x86_64) arch=amd64 ;;
  aarch64) arch=arm64 ;;
  *) echo "Unsupported restic architecture" >&2; exit 1 ;;
esac
file=restic_0.20.0_linux_$arch
tmp=$(mktemp -d)
trap 'rm -r -- "$tmp"' EXIT
cd "$tmp"
curl -fsSL "https://github.com/restic/restic/releases/download/v0.20.0/$file.bz2" -o "$file.bz2"
grep -F "  $file.bz2" "$sums" | sha256sum --strict -c -
bzip2 -dc "$file.bz2" > "$file"
grep "  $file$" "$sums" | sha256sum --strict -c -
install -m 755 "$file" "${1:-/usr/local/bin}/restic"

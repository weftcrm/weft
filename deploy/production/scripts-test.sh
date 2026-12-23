#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# prepare-disk.sh and isolate.sh on an empty, disposable CI runner. The disk is a
# file, and the other machine is a network namespace. IMAGE needs node.
set -euo pipefail
trap 'echo "failed on line $LINENO" >&2' ERR
test "${GITHUB_ACTIONS:-}" = true
image=$1 here=$(dirname "$0")
work=$(mktemp -d /root/scripts.XXXXXX)
by=/dev/disk/by-id
cleanup() {
  "$here/isolate.sh" off || true
  docker rm -f weft-scripts >/dev/null 2>&1 || true
  docker network rm weft-scripts >/dev/null 2>&1 || true
  ip netns del weft-outside 2>/dev/null || true
  umount /mnt/weft-backups "$work/mount" 2>/dev/null || true
  cryptsetup close weft-backups 2>/dev/null || true
  rm -f "$by/weft-test" "$by/weft-system"
  if test -n "${loop:-}"; then losetup -d "$loop"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
refused() {
  local why=$1 out
  shift
  if out=$("$@" 2>&1); then echo "not refused: $*" >&2; exit 1; fi
  if [[ $out != *"$why"* ]]; then echo "refused for another reason: $out" >&2; exit 1; fi
}

# The disk.
truncate -s 96M "$work/disk"
loop=$(losetup --find --show "$work/disk")
mkdir -p "$by" "$work/mount"
ln -s "$loop" "$by/weft-test"
# The system is on a partition, or on the whole disk.
system=$(readlink -f "/dev/block/$(mountpoint -d /)") why="is mounted"
parent=$(lsblk -nrpo PKNAME "$system" | head -1)
if test -n "$parent"; then system=$parent why="has partitions"; fi
ln -s "$system" "$by/weft-system"
disk() { "$here/prepare-disk.sh" "$@"; }
refused "name one disk as" disk "$loop"
refused "name one disk as" disk
refused "is not a disk" disk "$by/weft-missing"
refused "$why" disk "$by/weft-system" <<<"$by/weft-system"
mkfs.ext4 -q "$loop"
refused "holds data: ext4" disk "$by/weft-test" <<<"$by/weft-test"
mount "$loop" "$work/mount"
refused "is mounted" disk "$by/weft-test" <<<"$by/weft-test"
umount "$work/mount"
wipefs -aq "$loop"
before=$(sha256sum "$work/disk" /etc/fstab)
refused "another name" disk "$by/weft-test" <<<yes
test "$before" = "$(sha256sum "$work/disk" /etc/fstab)"
printf '%s\n' "$by/weft-test" "a sample sentence" | disk "$by/weft-test"
mountpoint -q /mnt/weft-backups
echo kept >/mnt/weft-backups/sample
refused "has partitions or volumes" disk "$by/weft-test" <<<"$by/weft-test"
# As after a restart, then as on another machine.
umount /mnt/weft-backups
cryptsetup close weft-backups
systemctl start "systemd-cryptsetup@$(systemd-escape weft-backups).service"
mount /mnt/weft-backups
test "$(cat /mnt/weft-backups/sample)" = kept
printf 'a sample sentence' | cryptsetup open --test-passphrase --key-file - "$loop"

# The isolation: both directions, both families, before, during and after.
ip netns add weft-outside
ip link add weft-here type veth peer name weft-there netns weft-outside
ip addr add 198.51.100.1/24 dev weft-here
ip -6 addr add 2001:db8:1::1/64 dev weft-here nodad
ip link set weft-here up
outside() { ip netns exec weft-outside "$@"; }
outside ip addr add 198.51.100.2/24 dev weft-there
outside ip -6 addr add 2001:db8:1::2/64 dev weft-there nodad
outside ip link set lo up
outside ip link set weft-there up
ip -6 route add 2001:db8::1/128 via 2001:db8:1::2
serve='require("http").createServer((q, r) => r.end("sample")).listen(8000, "::")'
docker network create --ipv6 weft-scripts >/dev/null
docker run -d --name weft-scripts --network weft-scripts -p 18000:8000 --entrypoint node "$image" -e "$serve" >/dev/null
outside python3 -m http.server 8000 --bind :: --directory "$work/mount" >/dev/null 2>&1 &
sleep 3
sends() {
  docker exec weft-scripts node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(4000) }).then(() => process.exit(0), () => process.exit(1))' "$1"
}
receives() { outside curl -gsf --max-time 4 -o /dev/null "$1"; }
all() {
  local want=$1 got
  for path in "sends http://198.51.100.2:8000" "sends http://[2001:db8:1::2]:8000" \
    "receives http://198.51.100.1:18000" "receives http://[2001:db8:1::1]:18000"; do
    if $path; then got=open; else got=closed; fi
    if test "$got" != "$want"; then echo "$path is $got, not $want" >&2; exit 1; fi
  done
}
all open
refused "no such image" "$here/isolate.sh" on weft-app:none
"$here/isolate.sh" on "$image" | tee "$work/out"
if grep -q "no IPv6 route" "$work/out"; then exit 1; fi
all closed
"$here/isolate.sh" off
all open
echo "Scripts passed"

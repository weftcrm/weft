#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# prepare-disk.sh and isolate.sh on an empty, disposable CI runner. The disk is a
# simulated SCSI disk in memory, and the other machine is a network namespace.
# IMAGE needs node.
set -euo pipefail
trap 'echo "failed on line $LINENO" >&2' ERR
test "${GITHUB_ACTIONS:-}" = true
image=$1 here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d /root/scripts.XXXXXX)
by=/dev/disk/by-id place=/mnt/weft-backups key=/etc/weft-backups.key
forget() {
  umount "$place" 2>/dev/null || true
  cryptsetup close weft-backups 2>/dev/null || true
  rm -f "$key"
  sed -i '/weft-backups/d' /etc/crypttab /etc/fstab
}
cleanup() {
  "$here/isolate.sh" off || true
  docker rm -f weft-scripts other-scripts >/dev/null 2>&1 || true
  docker network rm weft-scripts other-scripts >/dev/null 2>&1 || true
  ip netns del weft-outside 2>/dev/null || true
  forget
  umount "$work/mount" 2>/dev/null || true
  rm -f "$by/weft-loop" "$by/weft-system" "$by/weft-part"
  if test -n "${loop:-}"; then losetup -d "$loop"; fi
  modprobe -r scsi_debug || true
  rm -rf -- "$work"
}
trap cleanup EXIT
refused() {
  local why=$1 out
  shift
  if out=$("$@" 2>&1); then echo "not refused: $*" >&2; exit 1; fi
  if [[ $out != *"$why"* ]]; then echo "refused for another reason: $out" >&2; exit 1; fi
}

# The disk: 768 MB, so that the samples and not a full read decide.
touch /etc/crypttab
modprobe scsi_debug dev_size_mb=768
udevadm settle
real=$(lsblk -dnpo NAME,MODEL | awk '/scsi_debug/ { print $1 }')
test -b "$real"
name=$(find "$by" -lname "*/$(basename "$real")" | sort | head -1)
test -n "$name"
mkdir -p "$work/mount"
disk() { "$here/prepare-disk.sh" "$@"; }
sum() { sha256sum "$real" /etc/fstab /etc/crypttab; }
refused "name one disk as" disk "$real"
refused "name one disk as" disk
refused "is not a disk" disk "$by/weft-missing"
# A file that looks like a disk, the disk of the system and its partition.
truncate -s 96M "$work/file"
loop=$(losetup --find --show "$work/file")
ln -s "$loop" "$by/weft-loop"
refused "or not a disk. Name a whole one" disk "$by/weft-loop"
lsblk
system=$(readlink -f "/dev/block/$(mountpoint -d /)")
ln -s "$system" "$by/weft-part"
refused "Name a whole one" disk "$by/weft-part" <<<"$by/weft-part"
# Every whole disk that carries something mounted, however this runner is built.
used=0
for each in $(lsblk -dnrpo NAME,TYPE | awk '$2 == "disk" { print $1 }'); do
  if test -z "$(lsblk -nrpo MOUNTPOINTS "$each" | tr -d '[:space:]')"; then continue; fi
  ln -sfn "$each" "$by/weft-system"
  refused "is mounted" disk "$by/weft-system" <<<"$by/weft-system"
  used=$((used + 1))
done
test "$used" -gt 0
# Data without any signature: at the start, at the end, and only under a sample.
# On this disk the samples start every 1.25 MiB from 64 MiB. A few bytes at 400
# MiB sit between two of them: that is the limit the script and the guide state.
for at in 0 767 401; do
  printf 'a sample archive' | dd of="$real" bs=1M seek="$at" conv=notrunc,fsync status=none
  before=$(sum)
  refused "is not blank" disk "$name" <<<"$name"
  test "$before" = "$(sum)"
  blkdiscard --zeroout "$real"
done
mkfs.ext4 -q "$real"
refused "is not blank" disk "$name" <<<"$name"
mount "$real" "$work/mount"
refused "is mounted" disk "$name" <<<"$name"
umount "$work/mount"
blkdiscard --zeroout "$real"
echo 'start=2048' | sfdisk -q "$real"
udevadm settle
refused "has partitions or volumes" disk "$name" <<<"$name"
refused "Name a whole one" disk "$(find "$by" -lname "*/$(basename "$real")1" | sort | head -1)"
sfdisk -q --delete "$real"
blkdiscard --zeroout "$real"
udevadm settle
mkdir -p "$place"
mount -t tmpfs tmpfs "$place"
refused "something else is mounted" disk "$name" <<<"$name"
umount "$place"
before=$(sum)
refused "another name" disk "$name" <<<yes
test "$before" = "$(sum)"
# Somebody writes on it while the person types its name.
mkfifo "$work/in"
disk "$name" <"$work/in" >"$work/out" 2>&1 &
writer=$!
exec 9>"$work/in"
for _ in {1..60}; do
  if grep -q "Type its name again" "$work/out"; then break; fi
  sleep 1
done
grep -q "Type its name again" "$work/out"
echo late | dd of="$real" conv=notrunc,fsync status=none
echo "$name" >&9
exec 9>&-
if wait "$writer"; then exit 1; fi
grep -q "is not blank" "$work/out"
blkdiscard --zeroout "$real"
test ! -e "$key"

# A stop at each step, then the same command. Nothing is formatted twice.
stops() {
  mkdir "$work/fake"
  printf '#!/bin/sh\nexit 9\n' >"$work/fake/$1"
  chmod +x "$work/fake/$1"
  if PATH=$work/fake:$PATH disk "$name"; then exit 1; fi
  rm -r "$work/fake"
}
stops mv <<<"$name"
test ! -e "$key"
refused "no passphrase was set. Run this again" disk "$name" <<<"$name"
uuid=$(cryptsetup luksUUID "$real")
stops mkfs.ext4 <<<"a sample sentence"
stops systemctl </dev/null
stops mount </dev/null
disk "$name" </dev/null
echo kept >"$place/sample"
disk "$name" </dev/null | tee "$work/out"
grep -q "already encrypted" "$work/out"
test "$(cat "$place/sample")" = kept
test "$(cryptsetup luksUUID "$real")" = "$uuid"
test "$(grep -c weft-backups /etc/crypttab /etc/fstab | xargs)" = '/etc/crypttab:1 /etc/fstab:1'
# As after a restart, then as on another machine.
umount "$place"
cryptsetup close weft-backups
systemctl start "systemd-cryptsetup@$(systemd-escape weft-backups).service"
mount "$place"
test "$(cat "$place/sample")" = kept
printf 'a sample sentence' | cryptsetup open --test-passphrase --key-file - "$real"
# Without the key of this machine it is a disk with data.
umount "$place"
systemctl stop "systemd-cryptsetup@$(systemd-escape weft-backups).service"
mv "$key" "$work/key"
refused "is not blank" disk "$name" <<<"$name"
forget

# The isolation: both directions, both families, before, during and after, for
# the containers of Weft. Another container keeps its network all the time.
ip netns add weft-outside
ip link add outer-here type veth peer name outer-there netns weft-outside
ip addr add 198.51.100.1/24 dev outer-here
ip -6 addr add 2001:db8:1::1/64 dev outer-here nodad
ip link set outer-here up
outside() { ip netns exec weft-outside "$@"; }
outside ip addr add 198.51.100.2/24 dev outer-there
outside ip -6 addr add 2001:db8:1::2/64 dev outer-there nodad
outside ip link set lo up
outside ip link set outer-there up
ip -6 route add 2001:db8::1/128 via 2001:db8:1::2
serve='require("http").createServer((q, r) => r.end("sample")).listen(8000, "::")'
docker network create --ipv6 -o com.docker.network.bridge.name=weft-scripts weft-scripts >/dev/null
docker network create --ipv6 other-scripts >/dev/null
docker run -d --name weft-scripts --network weft-scripts -p 18000:8000 --entrypoint node "$image" -e "$serve" >/dev/null
docker run -d --name other-scripts --network other-scripts -p 18001:8000 --entrypoint node "$image" -e "$serve" >/dev/null
outside python3 -m http.server 8000 --bind :: --directory "$work/mount" >/dev/null 2>&1 &
python3 -m http.server 8002 --bind :: --directory "$work/mount" >/dev/null 2>&1 &
sleep 3
sends() {
  docker exec "$1-scripts" node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(3000) }).then(() => process.exit(0), () => process.exit(1))' "$2"
}
receives() { outside curl -gsf --max-time 3 -o /dev/null "$1"; }
self() { curl -gsf --max-time 3 -o /dev/null "$1"; }
paths() {
  local who=$1 port=$2 want=$3 got path
  # To and from another machine, and to and from this machine itself.
  for path in "sends $who http://198.51.100.2:8000" "sends $who http://[2001:db8:1::2]:8000" \
    "receives http://198.51.100.1:$port" "receives http://[2001:db8:1::1]:$port" \
    "sends $who http://198.51.100.1:8002" "sends $who http://[2001:db8:1::1]:8002" \
    "self http://127.0.0.1:$port"; do
    if $path; then got=open; else got=closed; fi
    if test "$got" != "$want"; then echo "$path is $got, not $want" >&2; exit 1; fi
  done
}
state() { test "$("$here/isolate.sh" check)" = "$1"; }
paths weft 18000 open
paths other 18001 open
state off
refused "no such image" "$here/isolate.sh" on weft-app:none
state off
"$here/isolate.sh" on "$image" | tee "$work/out"
if grep -q "no IPv6 route" "$work/out"; then exit 1; fi
state on
paths weft 18000 closed
paths other 18001 open
# Again, with a proof that fails and somebody who tries to get out all the time.
docker exec -d weft-scripts node -e 'setInterval(() => fetch("http://198.51.100.2:8000/leak").catch(() => {}), 20)'
outside tcpdump -lni outer-there 'src not 198.51.100.2 and tcp port 8000' >"$work/leaks" 2>/dev/null &
sleep 1
docker network create weft-probe >/dev/null
refused "The rules stay in place, but they are not proved" "$here/isolate.sh" on "$image"
state off
paths weft 18000 closed
"$here/isolate.sh" on "$image"
state on
sleep 1
test ! -s "$work/leaks"
"$here/isolate.sh" off
state off
paths weft 18000 open
sleep 2
test -s "$work/leaks"
echo "Scripts passed"

#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Encrypts one whole, blank disk for the archives and mounts it now and at every
# start. It never erases data: it refuses a disk that is not blank and says how
# to wipe it on purpose.
#
#   prepare-disk.sh /dev/disk/by-id/NAME
#
# Blank means that the first and the last 64 MiB, and 512 samples of 1 MiB
# between them, hold only zeros. Data that sits only between the samples is not
# seen, so name a disk you know.
#
# The machine opens the disk with a key on its own encrypted system disk. The
# passphrase opens it on another machine, when this one is lost. When the script
# stopped halfway, run the same command: it goes on, or says what to do first. It
# never formats a disk that was mounted.
set -euo pipefail
PATH=$PATH:/usr/sbin:/sbin
name=weft-backups place=/mnt/weft-backups keyfile=/etc/weft-backups.key
mapper=/dev/mapper/$name
# What is being written, from just before it starts until it is complete.
step=/etc/weft-backups.step
starts() { echo "$1" > "$step"; sync "$step"; }
ends() { rm "$step"; sync /etc; }
stopped() { [ "$(cat "$step" 2>/dev/null)" = "$1" ]; }
fail() { echo "prepare-disk: $*. The disk was not changed." >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run as root"
disk=${1:-}
[[ $# = 1 && $disk =~ ^/dev/disk/by-id/[A-Za-z0-9._:+@-]+$ ]] ||
  fail "name one disk as /dev/disk/by-id/NAME, see: ls -l /dev/disk/by-id"
[ -b "$disk" ] || fail "$disk is not a disk"
for tool in cryptsetup lsblk blockdev cmp wipefs mkfs.ext4 findmnt; do
  command -v "$tool" >/dev/null || fail "install $tool"
done

real=$(readlink -f "$disk")
identity() { readlink -f "$disk"; lsblk -dnbo MAJ:MIN,TYPE,SIZE,MODEL,SERIAL,WWN "$real"; }
zeros() { cmp -s -n "$2" -i "$1:0" "$real" /dev/zero; }
blank() {
  local size part=$((64 << 20)) one=$((1 << 20)) i
  size=$(blockdev --getsize64 "$real")
  if ((size <= 2 * part + 512 * one)); then zeros 0 "$size"; return; fi
  zeros 0 $part && zeros $((size - part)) $part || return 1
  for ((i = 0; i < 512; i++)); do
    zeros $((part + (size - 2 * part - one) / 511 / 4096 * 4096 * i)) $one || return 1
  done
}
# Everything that must be true of a disk before its first byte is written.
untouched() {
  [ "$(lsblk -dnro TYPE "$real")" = disk ] || fail "$disk is a part of a disk, or not a disk. Name a whole one"
  [ -z "$(lsblk -nrpo MOUNTPOINTS "$real" | tr -d '[:space:]')" ] || fail "$disk is mounted"
  # Partitions, encrypted layers and volumes are lines after the first.
  [ "$(lsblk -nrpo NAME "$real")" = "$real" ] || fail "$disk has partitions or volumes"
  if grep -q "^$real " /proc/swaps; then fail "$disk is swap space"; fi
  if blank; then return; fi
  if stopped "encrypting $disk"; then
    fail "an earlier run on this machine stopped while it encrypted $disk. Nothing was ever stored on it. Clear what it left with
  dd if=/dev/zero of=$disk bs=1M count=64 conv=fsync
Then run this again"
  fi
  fail "$disk is not blank. A backup disk of another machine opens with its passphrase, see the guide.
If nobody needs what is on it, wipe it on purpose with
  blkdiscard --zeroout $disk
or, on a disk without that function, with
  dd if=/dev/zero of=$disk bs=4M status=progress
which takes hours and ends with \"No space left on device\". Then run this again"
}
ours() { [ -s "$keyfile" ] && cryptsetup open --test-passphrase --key-file "$keyfile" "$real" 2>/dev/null; }

crypt="$name UUID=%s $keyfile luks,nofail"
mounted="$mapper $place ext4 nosuid,nodev,noexec,nofail 0 2"
if mountpoint -q "$place" && [ "$(findmnt -nro SOURCE --mountpoint "$place")" != "$mapper" ]; then
  fail "something else is mounted on $place"
fi
if ours; then
  echo "This script has already encrypted this disk. It adds only what is missing."
else
  untouched
  [ ! -e "$mapper" ] || fail "$name is another open disk"
  if grep -qE "^$name[[:space:]]" /etc/crypttab 2>/dev/null; then fail "$name is in /etc/crypttab for another disk"; fi
  if findmnt --fstab "$place" >/dev/null; then fail "$place is in /etc/fstab"; fi
  before=$(identity)
  echo "This disk will be encrypted. EVERYTHING ON IT WILL BE LOST:"
  echo "  path    $disk"
  for field in SIZE MODEL SERIAL; do
    # read also drops the spaces that align a column.
    read -r value < <(lsblk -dno "$field" "$real") || value=
    printf '  %-7s %s\n' "${field,,}" "${value:-not reported}"
  done
  echo "It looks blank, but the check reads only samples and can miss data. Type its path again to go on:"
  read -r answer
  [ "$answer" = "$disk" ] || fail "another path"
  # A person took time to answer, so nothing seen before counts any more.
  untouched
  umask 077
  if [ ! -s "$keyfile" ]; then
    head -c 64 /dev/urandom > "$keyfile.new"
    sync "$keyfile.new"
    mv "$keyfile.new" "$keyfile"
  fi
  starts "encrypting $disk"
  # The samples took time too: this is the last look before the first write.
  [ "$(identity)" = "$before" ] || { ends; fail "$disk is another disk now"; }
  cryptsetup luksFormat --batch-mode --type luks2 "$real" "$keyfile"
  ends
fi

if [ "$(cryptsetup luksDump "$real" | grep -cE '^ +[0-9]+: luks2$')" -lt 2 ]; then
  echo "Choose the passphrase for another machine. Keep it with weft.env and backup.key:"
  until cryptsetup luksAddKey --key-file "$keyfile" "$real"; do
    [ -t 0 ] || { echo "prepare-disk: no passphrase was set. Run this again" >&2; exit 1; }
  done
fi
[ -e "$mapper" ] || cryptsetup open --key-file "$keyfile" "$real" "$name"
uuid=$(cryptsetup luksUUID "$real")
if stopped "formatting $uuid"; then
  echo "An earlier run stopped while it formatted this disk, before its first use. The formatting starts again."
fi
if stopped "formatting $uuid" || [ -z "$(wipefs --noheadings --output TYPE "$mapper")" ]; then
  starts "formatting $uuid"
  mkfs.ext4 -q -F -L "$name" "$mapper"
  ends
fi
mkdir -p "$place"
# A missing disk must not stop the start of the machine: Weft refuses and warns.
# shellcheck disable=SC2059
crypt=$(printf "$crypt" "$uuid")
grep -qxF "$crypt" /etc/crypttab 2>/dev/null || echo "$crypt" >> /etc/crypttab
grep -qxF "$mounted" /etc/fstab || echo "$mounted" >> /etc/fstab
systemctl daemon-reload
mountpoint -q "$place" || mount "$place"
echo "Ready: $place"

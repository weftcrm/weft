#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Encrypts one empty disk for the archives and mounts it now and at every start.
# It refuses a disk that holds anything: erase an old disk yourself first.
#
#   prepare-disk.sh /dev/disk/by-id/NAME
#
# The machine opens the disk with a key on its own encrypted system disk. The
# passphrase opens it on another machine, when this one is lost.
set -euo pipefail
name=weft-backups place=/mnt/weft-backups keyfile=/etc/weft-backups.key
fail() { echo "prepare-disk: $*. Nothing was changed." >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run as root"
disk=${1:-}
[[ $# = 1 && $disk =~ ^/dev/disk/by-id/[A-Za-z0-9._:+@-]+$ ]] ||
  fail "name one disk as /dev/disk/by-id/NAME, see: ls -l /dev/disk/by-id"
[ -b "$disk" ] || fail "$disk is not a disk"
for tool in cryptsetup lsblk wipefs mkfs.ext4 findmnt; do
  command -v "$tool" >/dev/null || fail "install $tool"
done
real=$(readlink -f "$disk")
# Partitions, encrypted layers and volumes on this disk are lines after the first.
layers=$(lsblk -nrpo NAME "$real")
[ "$layers" = "$real" ] || fail "$disk has partitions or volumes"
[ -z "$(lsblk -nrpo MOUNTPOINTS "$real" | tr -d '[:space:]')" ] || fail "$disk is mounted"
if grep -q "^$real " /proc/swaps; then fail "$disk is swap space"; fi
found=$(wipefs --noheadings --output TYPE "$real")
[ -z "$found" ] || fail "$disk holds data: $(tr '\n' ' ' <<<"$found")"
[ ! -e "/dev/mapper/$name" ] && [ ! -e "$keyfile" ] || fail "$name exists already"
if grep -qE "^$name[[:space:]]" /etc/crypttab 2>/dev/null; then fail "$name is in /etc/crypttab"; fi
if findmnt --fstab "$place" >/dev/null; then fail "$place is in /etc/fstab"; fi
lsblk -do NAME,SIZE,MODEL,SERIAL "$real"
echo "This disk will be erased. Type its name again to go on:"
read -r answer
[ "$answer" = "$disk" ] || fail "another name"

umask 077
head -c 64 /dev/urandom > "$keyfile"
cryptsetup luksFormat --batch-mode --type luks2 "$real" "$keyfile"
echo "Choose the passphrase for another machine. Keep it with weft.env and backup.key:"
until cryptsetup luksAddKey --key-file "$keyfile" "$real"; do
  [ -t 0 ] || { echo "prepare-disk: no passphrase was set" >&2; exit 1; }
done
cryptsetup open --key-file "$keyfile" "$real" "$name"
mkfs.ext4 -q -L "$name" "/dev/mapper/$name"
mkdir -p "$place"
# A missing disk must not stop the start of the machine: Weft refuses and warns.
echo "$name UUID=$(cryptsetup luksUUID "$real") $keyfile luks,nofail" >> /etc/crypttab
echo "/dev/mapper/$name $place ext4 nosuid,nodev,noexec,nofail 0 2" >> /etc/fstab
systemctl daemon-reload
mount "$place"
echo "Ready: $place"

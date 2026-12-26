#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Cuts the containers of Weft on this machine off from every other machine, and
# from the addresses of this machine. Other containers keep their networks.
#
#   isolate.sh on IMAGE     puts the rules in place and proves them, or fails
#   isolate.sh check        prints off without rules, on when they are proved for
#                           every network of Weft, unproved in between
#   isolate.sh off
#
# The rules live in their own nftables table, so they hold with the iptables and
# with the nftables backend of Docker: a packet dropped by one table is gone.
# They end when the machine restarts. They do not cover the Docker daemon, which
# is not a container: it still resolves names and pulls images.
set -Eeuo pipefail
PATH=$PATH:/usr/sbin:/sbin
table="inet weft_isolation"
# server.py shows only the lines that begin like this one, so they name no secret.
fail() { echo "isolate: $*" >&2; exit 1; }
trap 'echo "isolate: the command on line $LINENO failed" >&2' ERR
[ "$(id -u)" = 0 ] || fail "run as root"
# The bridges Docker made for this project, and no other with a similar name.
bridges() {
  local ids
  # Without "return" a failure here would look like a project without networks.
  ids=$(docker network ls -q --filter label=com.docker.compose.project=weft) || return
  # shellcheck disable=SC2086
  [ -z "$ids" ] || docker network inspect -f \
    '{{with index .Options "com.docker.network.bridge.name"}}{{.}}{{else}}br-{{slice .Id 0 12}}{{end}}' $ids
}

case "${1:-}" in
  check)
    if ! nft list table $table >/dev/null 2>&1; then echo off; exit; fi
    names=$(bridges)
    covered=$(nft list set $table bridges)
    state=on
    nft list chain $table proved >/dev/null 2>&1 || state=unproved
    for name in $names; do [[ $covered == *"\"$name\""* ]] || state=unproved; done
    echo $state
    exit ;;
  off)
    if nft list table $table >/dev/null 2>&1; then nft delete table $table; fi
    echo "The containers of Weft may reach other machines again."
    exit ;;
  on) [ -n "${2:-}" ] || fail "name an image of this machine with node" ;;
  *) fail "use on IMAGE, check, or off" ;;
esac
command -v nft >/dev/null || fail "install nftables. Nothing was changed"
docker image inspect "$2" >/dev/null || fail "no such image here: $2"
# The probe has a random name, and only what this call creates goes away again.
probe=weft-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')
names=$(bridges)
members="\"$probe\""
for name in $names; do members+=", \"$name\""; done

# One transaction replaces the whole table: there is no moment without rules.
nft -f - <<END
add table $table
delete table $table
table $table {
  set bridges { type ifname; elements = { $members }; }
  counter out4 {}
  counter out6 {}
  counter host4 {}
  counter host6 {}
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    iifname @bridges oifname @bridges accept
    iifname @bridges meta nfproto ipv4 counter name out4 drop
    iifname @bridges counter name out6 drop
    oifname @bridges drop
  }
  chain input {
    type filter hook input priority filter - 10; policy accept;
    iifname @bridges icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept
    iifname @bridges meta nfproto ipv4 counter name host4 drop
    iifname @bridges counter name host6 drop
  }
  chain output {
    type filter hook output priority filter - 10; policy accept;
    oifname @bridges icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept
    oifname @bridges drop
  }
}
END

network='' container=''
cleanup() {
  if [ -n "$container" ]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  if [ -n "$network" ]; then docker network rm "$network" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
refuse() { fail "$*. The rules stay in place, but they are not proved: do not restore here"; }
network=$(docker network create --ipv6 -o com.docker.network.bridge.name="$probe" "$probe") ||
  refuse "Docker has no IPv6 network"
# Two addresses reserved for examples, then this machine itself. Nobody answers
# there, so only the counters can tell a stopped packet from a lost one.
read -ra gates < <(docker network inspect -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' "$network")
container=$(docker create --network "$network" --entrypoint node "$2" -e '
  for (const host of ["192.0.2.1", "2001:db8::1", ...process.argv.slice(1)]) {
    const socket = require("net").connect({ host: host.split("/")[0], port: 443, timeout: 3000 });
    socket.on("connect", () => process.exit(3));
    socket.on("error", () => {}).on("timeout", () => socket.destroy());
  }' "${gates[@]}") || refuse "Docker made no container for the test"
docker start -a "$container" >/dev/null || refuse "a container reached an address outside"
counted() { nft list counter $table "$1" | grep -qE 'packets [1-9]'; }
counted out4 || refuse "IPv4 packets did not meet the rule"
counted host4 && counted host6 || refuse "packets to this machine did not meet the rule"
if ip -6 route get 2001:db8::1 >/dev/null 2>&1; then
  counted out6 || refuse "IPv6 packets did not meet the rule"
else
  echo "This machine has no IPv6 route: nothing to stop there, and the rule is in place."
fi
nft "delete element $table bridges { \"$probe\" }; add chain $table proved"
echo "Isolated. Run this again after a restart."

#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Cuts the containers of Weft on this machine off from every other machine, and
# from the addresses of this machine. Other containers keep their networks.
#
#   isolate.sh on IMAGE     puts the rules in place and proves them, or fails
#   isolate.sh check        prints on only while proved rules are in place
#   isolate.sh off
#
# The rules live in their own nftables table, so they hold with the iptables and
# with the nftables backend of Docker: a packet dropped by one table is gone.
# They end when the machine restarts. They do not cover the Docker daemon, which
# is not a container: it still resolves names and pulls images.
set -euo pipefail
PATH=$PATH:/usr/sbin:/sbin
table="inet weft_isolation"
fail() { echo "isolate: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run as root"

case "${1:-}" in
  check)
    if nft list chain $table proved >/dev/null 2>&1; then echo on; else echo off; fi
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

# The bridges of Weft and of the probe have fixed names that start with weft-.
# One transaction replaces the whole table: there is no moment without rules.
nft -f - <<END
add table $table
delete table $table
table $table {
  counter out4 {}
  counter out6 {}
  counter host4 {}
  counter host6 {}
  chain forward {
    type filter hook forward priority filter - 10; policy accept;
    iifname "weft-*" oifname "weft-*" accept
    iifname "weft-*" meta nfproto ipv4 counter name out4 drop
    iifname "weft-*" counter name out6 drop
    oifname "weft-*" drop
  }
  chain input {
    type filter hook input priority filter - 10; policy accept;
    iifname "weft-*" icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept
    iifname "weft-*" meta nfproto ipv4 counter name host4 drop
    iifname "weft-*" counter name host6 drop
  }
  chain output {
    type filter hook output priority filter - 10; policy accept;
    oifname "weft-*" icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept
    oifname "weft-*" drop
  }
}
END

probe=weft-probe
cleanup() {
  docker rm -f $probe >/dev/null 2>&1 || true
  docker network rm $probe >/dev/null 2>&1 || true
}
trap cleanup EXIT
refuse() { fail "$*. The rules stay in place, but they are not proved: do not restore here"; }
docker network create --ipv6 -o com.docker.network.bridge.name=$probe $probe >/dev/null ||
  refuse "Docker has no IPv6 network"
# Two addresses reserved for examples, then this machine itself. Nobody answers
# there, so only the counters can tell a stopped packet from a lost one.
read -ra gates < <(docker network inspect -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' $probe)
docker run --rm --name $probe --network $probe --entrypoint node "$2" -e '
  for (const host of ["192.0.2.1", "2001:db8::1", ...process.argv.slice(1)]) {
    const socket = require("net").connect({ host: host.split("/")[0], port: 443, timeout: 3000 });
    socket.on("connect", () => process.exit(3));
    socket.on("error", () => {}).on("timeout", () => socket.destroy());
  }' "${gates[@]}" >/dev/null || refuse "a container reached an address outside"
counted() { nft list counter $table "$1" | grep -qE 'packets [1-9]'; }
counted out4 || refuse "IPv4 packets did not meet the rule"
counted host4 && counted host6 || refuse "packets to this machine did not meet the rule"
if ip -6 route get 2001:db8::1 >/dev/null 2>&1; then
  counted out6 || refuse "IPv6 packets did not meet the rule"
else
  echo "This machine has no IPv6 route: nothing to stop there, and the rule is in place."
fi
nft add chain $table proved
echo "Isolated. Run this again after a restart."

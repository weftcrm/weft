#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Cuts every container of this machine off from every other machine.
#
#   isolate.sh on IMAGE     adds the rules and proves them, or fails
#   isolate.sh off
#
# The rules live in their own nftables table, so they hold with the iptables and
# with the nftables backend of Docker: a packet dropped by one table is gone.
# They end when the machine restarts.
set -euo pipefail
table="inet weft_isolation"
fail() { echo "isolate: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run as root"
command -v nft >/dev/null || fail "install nftables. Nothing was changed"
remove() { if nft list table $table >/dev/null 2>&1; then nft delete table $table; fi; }

case "${1:-}" in
  off) remove; echo "Containers may reach other machines again."; exit ;;
  on) [ -n "${2:-}" ] || fail "name an image of this machine with node" ;;
  *) fail "use on IMAGE, or off" ;;
esac
docker image inspect "$2" >/dev/null || fail "no such image here: $2"

# Between two networks of Compose a packet passes. Anything else that a
# container sends or receives crosses this machine, and stops here.
remove
nft -f - <<END
table $table {
  counter out4 {}
  counter out6 {}
  chain forward {
    type filter hook forward priority filter - 10; policy drop;
    iifname "br-*" oifname "br-*" accept
    ip daddr 192.0.2.1 counter name out4 drop
    ip6 daddr 2001:db8::1 counter name out6 drop
  }
}
END

probe=weft-isolation-probe-$$
cleanup() {
  docker rm -f "$probe" >/dev/null 2>&1 || true
  docker network rm "$probe" >/dev/null 2>&1 || true
}
trap cleanup EXIT
refuse() { remove; fail "$*. The rules were removed: do not restore here"; }
docker network create --ipv6 "$probe" >/dev/null || refuse "Docker has no IPv6 network"
# Two addresses reserved for examples. Nobody answers there, so only the
# counters can tell a stopped packet from a lost one.
docker run --rm --name "$probe" --network "$probe" --entrypoint node "$2" -e '
  for (const host of ["192.0.2.1", "2001:db8::1"]) {
    const socket = require("net").connect({ host, port: 443, timeout: 3000 });
    socket.on("connect", () => process.exit(3));
    socket.on("error", () => {}).on("timeout", () => socket.destroy());
  }' >/dev/null || refuse "a container reached another machine"
counted() { nft list counter $table "$1" | grep -qE 'packets [1-9]'; }
counted out4 || refuse "IPv4 packets did not meet the rule"
if ip -6 route get 2001:db8::1 >/dev/null 2>&1; then
  counted out6 || refuse "IPv6 packets did not meet the rule"
else
  echo "This machine has no IPv6 route: nothing to stop there, and the rule is in place."
fi
echo "Isolated. Run this again after a restart."

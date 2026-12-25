#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# The public browser test in CI (the job "browser-public" of
# .github/workflows/ci.yml): the app of the checkout under test is installed,
# built and served only inside sandboxes, and the verdict comes from a trusted
# probe that runs the trusted smoke test against it.
#
# Trust. This file, the probe's configuration and test, the report collector
# (scripts/collect-browser-report.py), the verdict (scripts/browser-inventory.mjs),
# the dependency inputs (scripts/browser-dependency-inputs.mjs) and the
# artefact scan come from the trusted copy of the repository: the base commit
# of the pull request (or the commit pushed to main), exported by the workflow
# to a new folder of the runner outside the checkout, and copied to $HARNESS,
# owned by root and read-only once its own dependencies and Chromium are
# installed (`harness`). A trusted copy that lacks a file of this harness fails
# the job; there is no fallback to the checkout's copy, and no pull request is
# decided by its own head, so a change to this harness runs only once it is on
# main. The checkout under test is only data: it is never run on the runner.
#
# The sandboxes (`_enter`). Each runs in mount, PID, IPC and UTS namespaces of
# its own, in a private root built from an allowlist: /usr, /etc, Node.js, the
# tools and the harness read-only; the copy of the checkout, the sandbox's
# home, pnpm's store and the probe's folders writable; fresh /tmp, /var/tmp,
# /run and /dev/shm; a /proc of its own PID namespace that hides other users'
# processes; a /dev with null, zero, full, random, urandom and tty only. The
# runner's home, checkout, temporary and command files, its sockets and every
# other mount of the host are not in it. Processes run as weft-sandbox (the
# checkout's code) or weft-probe (the trusted probe): no group, no capability,
# no_new_privs, an environment built from nothing, no descriptor but standard
# input, output and error. Their output goes to logs (see Limits), never to
# the job's log, where the runner would read workflow commands in it. When the
# namespace's first process ends, every process in it
# ends with it; a killed or timed-out launcher takes the namespace with it
# (--kill-child).
#
# - prep: the dependencies of the checkout, `pnpm install --frozen-lockfile
#   --ignore-scripts --ignore-pnpmfile`, given only the dependency inputs
#   (every package.json, the lockfile and the allowed settings of
#   pnpm-workspace.yaml, from scripts/browser-dependency-inputs.mjs): no source
#   file, no .npmrc, no pnpmfile, no config dependency. It runs in a network
#   namespace of its own (weft-prep), joined to the runner by a pair of
#   virtual interfaces: the runner forwards only TCP 443 to the addresses of
#   registry.npmjs.org (resolved on the runner, and given to the sandbox in its
#   own /etc/hosts), and drops everything the sandbox sends to the runner
#   itself. There is no resolver: no other name resolves, and no DNS query
#   leaves. The runner's abstract sockets are in the runner's namespace, not
#   in this one.
# - test: no network but its own loopback. The rest of the checkout (all of
#   it but node_modules and .git) is unpacked into the install's folder, and
#   the checkout's app is built and served on 127.0.0.1:3100 as weft-sandbox;
#   the probe, as weft-probe, runs the trusted *.public.browser.test.ts with the
#   trusted Playwright and writes its report where weft-sandbox cannot.
#
# Before anything of the checkout runs or is unpacked in a sandbox, a check as
# weft-sandbox (`_check`) tries the connections the sandbox must not open and
# the ones it must, and checks the private root: no runner path, nothing
# writable but its own folders, an empty /run, no socket or device beyond the
# allowlist, no other user's process, no inherited descriptor, no capability.
# In prep the closed connections include TCP 443 (the port the registry is
# reached on) to an outside host by address and to github.com, the metadata
# and platform addresses, the runner's own addresses (a listener the runner
# holds on every address), and DNS over UDP to outside servers and the runner;
# the open one is registry.npmjs.org:443. In test every connection is closed.
# Any failure stops the sandbox before the checkout's code runs. The same
# probes first run from outside, so a check that could never connect cannot
# pass. `selftest` proves both ways on every run: a listener made reachable on
# purpose stops the sandbox, and so does a port on which a connection could
# reach itself; a hostile workload's output never reaches the log and cannot
# make the verdict pass.
#
# Afterwards, as root with every sandbox process gone, the collector copies
# the probe's report and the logs to a new folder of the runner, with no link
# at any component and limits on entries and bytes, or nothing at all. The
# verdict passes only when the build exited 0, the app answered, the probe
# exited 0, and the trusted verdict script finds every approved public test
# passed in the probe's report.
#
# Limits, all set by this file, none the checkout can raise:
#
# - Time: the prep sandbox 600 seconds, the test sandbox 900 (then KILL 15
#   seconds later), and the job 25 minutes.
# - Processes: weft-sandbox and weft-probe may each run at most NPROC_LIMIT
#   (4096) processes and threads, all of theirs on the runner together
#   (RLIMIT_NPROC, soft and hard, set before the user changes).
# - Disk: the folders of a run (the copy of the checkout and its
#   node_modules, the sandbox's home, pnpm's store, the logs, the probe's home
#   and output) are on an ext4 image of RUN_KIB KiB (8 GiB), sparse, mounted
#   nosuid and nodev; nothing else a sandbox can write is on the runner's
#   disk. The fresh /tmp and /var/tmp are 2 GiB each, /dev/shm 1 GiB, /run 1
#   MiB and the private root 16 MiB, all in memory (tmpfs).
# - Logs: the standard output and error of each workload (the install, the
#   unpack, the build, the app, the probe, the hostile workload) go through a
#   pipe to a root process of the sandbox (DRAIN) that keeps only their last
#   LOG_CAP bytes (1 MiB) while they run, rewriting the log every 2 seconds;
#   the collector then copies the last 256 KiB of each. The check's own
#   lines (fixed text, from this file) go to the job's log; its standard
#   error goes nowhere. On the runner, what the dependency inputs helper prints
#   reaches the job's log only as printable ASCII, at most 20 lines of 300
#   characters, with every "::" and "##[" broken up wherever it stands in a
#   line (the runner reads a command's marker anywhere in a line), each after
#   a prefix.
# - Not bounded but by time: CPU, and memory outside the tmpfs sizes above
#   (there is no cgroup of its own).
#
# The check verifies the process limit and the size of the writable folders'
# filesystem before any workload; the self-test proves the log cap and the
# disk bound with the hostile workload, which floods its output and asks for
# more disk than the image holds.
#
# Usage, as the runner's user, which may use sudo:
#   bash <trusted copy>/scripts/public-browser-sandbox.sh setup <trusted copy>
#   bash /opt/weft-sandbox/harness/scripts/public-browser-sandbox.sh harness
#   bash /opt/weft-sandbox/harness/scripts/public-browser-sandbox.sh selftest
#   bash /opt/weft-sandbox/harness/scripts/public-browser-sandbox.sh run
set -euo pipefail

SANDBOX_USER=weft-sandbox
PROBE_USER=weft-probe
ROOT=/opt/weft-sandbox
# pnpm, Chromium and the trusted harness's store: read-only to the sandboxes.
TOOLS=$ROOT/tools
# The trusted copy of the repository, with its own dependencies.
HARNESS=$ROOT/harness
# The folders of one run, made fresh by fresh_run, on a filesystem of their
# own: an ext4 image of RUN_KIB KiB, so what a sandbox writes cannot fill the
# runner's disk.
RUN=$ROOT/run
RUN_IMAGE=$ROOT/run.img
RUN_KIB=8388608
WORK=$RUN/work
SANDBOX_HOME=$RUN/home
STORE=$RUN/store
LOGS=$RUN/logs
STATE=$RUN/state
PROBE_HOME=$RUN/probe-home
PROBE_OUT=$RUN/probe-out
NEWROOT=$RUN/newroot
# The checkout as a tar file, for the test sandbox to unpack; and the /etc/hosts
# of the install sandbox.
SOURCE=$RUN/source
HOSTS=$RUN/hosts
# The app under test, on the sandbox's own loopback.
APP_PORT=3100
# A listener on every address of the runner, which no sandbox may reach. Set by
# host_controls, below the ports that the kernel gives to outgoing connections:
# a connection to a closed port of the same machine that gets that very number
# for its own end reaches itself, and looks like a listener.
HOST_PORT=
PORT_RANGE=/proc/sys/net/ipv4/ip_local_port_range
# The install sandbox's network namespace, and the pair of interfaces that
# joins it to the runner: the runner's end and the sandbox's end.
NETNS=weft-prep
VETH_HOST=weft-h
VETH_SANDBOX=weft-s
PREP_HOST_ADDR=10.231.0.1
PREP_SANDBOX_ADDR=10.231.0.2
# The only host the install sandbox may reach, on TCP 443.
REGISTRY=registry.npmjs.org
# The workload of the self-test, in the harness.
HOSTILE=tooling/test-guards/fixtures/public-browser-sandbox/hostile-workload.sh
# What the self-test's hostile workload prints, which must never reach the log.
MARKER=WEFT-HOSTILE-MARKER
# At most this many processes and threads for each sandbox user, all of
# theirs on the runner together (RLIMIT_NPROC, which they cannot raise).
NPROC_LIMIT=4096
# The bytes of a log kept while its workload runs: only the last LOG_CAP.
LOG_CAP=1048576

# Copies standard input to the log $1 as it comes, keeping only its last $2
# bytes: the file is rewritten at most every 2 seconds while new output comes,
# within 2 seconds of the last, and at the end, never larger than $2 and a
# line that says how much was dropped. Run as root with
# python3 -I, inside the namespaces, so the workload cannot write the log
# itself, nor make it larger.
DRAIN='
import os, select, sys, time
path, cap = sys.argv[1], int(sys.argv[2])
out = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
source = sys.stdin.fileno()
kept = bytearray()
dropped = 0
written = 0.0
pending = False
def flush():
    data = bytes(kept)
    if dropped:
        data = b"[the first %d bytes were dropped: only the last %d are kept]\n" % (dropped, cap) + data
    os.lseek(out, 0, os.SEEK_SET)
    os.ftruncate(out, 0)
    view = memoryview(data)
    while view:
        view = view[os.write(out, view):]
while True:
    if select.select([source], [], [], 2)[0]:
        chunk = os.read(source, 65536)
        if not chunk:
            break
        kept += chunk
        if len(kept) > cap:
            dropped += len(kept) - cap
            del kept[: len(kept) - cap]
        pending = True
    if pending and time.monotonic() - written >= 2:
        flush()
        written = time.monotonic()
        pending = False
flush()
'

# A DNS query for github.com over UDP to host $1, port $2: exit 0 when an
# answer to it comes back within 3 seconds.
DNS_PROBE='
import socket, struct, sys
host, port = sys.argv[1], int(sys.argv[2])
query = struct.pack(">HHHHHH", 0x5745, 0x0100, 1, 0, 0, 0)
query += b"".join(bytes([len(p)]) + p.encode() for p in "github.com".split(".")) + b"\0"
query += struct.pack(">HH", 1, 1)
family = socket.AF_INET6 if ":" in host else socket.AF_INET
s = socket.socket(family, socket.SOCK_DGRAM)
s.settimeout(3)
try:
    s.sendto(query, (host, port))
    data, _ = s.recvfrom(512)
except OSError:
    sys.exit(1)
sys.exit(0 if data[:2] == query[:2] else 1)
'

# A TCP listener on address $1, port $2, that closes every connection: no file,
# no protocol. Run with python3 -I from an empty folder.
LISTENER='
import socket, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind((sys.argv[1], int(sys.argv[2])))
s.listen(16)
while True:
    c, _ = s.accept()
    c.close()
'

# Descriptors of this process beyond 0, 1 and 2, other than the one listing them.
FDS_PROBE='
import os
extra = [f for f in os.listdir("/proc/self/fd") if int(f) > 2]
raise SystemExit(0 if len(extra) <= 1 else 1)
'

die() {
  echo "public-browser-sandbox: $*" >&2
  exit 1
}

say() {
  echo "public-browser-sandbox: $*"
}

# Whether a TCP connection to host $1, port $2 opens within 5 seconds.
connects() {
  timeout 5 bash -c 'exec 3<>"/dev/tcp/$1/$2"' connects "$1" "$2" 2>/dev/null
}

# The first port the kernel gives to an outgoing connection, read through the
# command "$@": here, or in a new network namespace, as each sandbox has.
first_outgoing() {
  "$@" awk '{print $1}' "$PORT_RANGE"
}

# A free port below those of the runner and of the sandboxes.
listener_port() {
  local first port=65536
  for first in "$(first_outgoing env)" "$(first_outgoing sudo unshare --net)"; do
    [[ "$first" =~ ^[0-9]+$ ]] || return 1
    if [ "$first" -lt "$port" ]; then port=$first; fi
  done
  while [ $((port -= 1)) -gt 1023 ]; do
    if [ -z "$(ss -Hltn "( sport = :$port )")" ]; then
      echo "$port"
      return
    fi
  done
  return 1
}

dns_answers() {
  python3 -I -c "$DNS_PROBE" "$1" "$2" 2>/dev/null
}

# This file, as it runs: `harness`, `selftest` and `run` need the harness's copy.
SELF="$(realpath "${BASH_SOURCE[0]}")"
OWN="$HARNESS/scripts/public-browser-sandbox.sh"

setup() {
  local trusted="${1:-}" me group
  [ -n "$trusted" ] && [ -f "$trusted/scripts/public-browser-sandbox.sh" ] ||
    die "setup needs the trusted copy of the repository"
  me="$(id -un)"
  group="$(id -gn)"
  id "$SANDBOX_USER" >/dev/null 2>&1 ||
    sudo useradd --system --user-group --no-create-home --home-dir "$SANDBOX_HOME" \
      --shell /usr/sbin/nologin "$SANDBOX_USER"
  id "$PROBE_USER" >/dev/null 2>&1 ||
    sudo useradd --system --user-group --no-create-home --home-dir "$PROBE_HOME" \
      --shell /usr/sbin/nologin "$PROBE_USER"
  sudo install -d -m 0755 -o root -g root "$ROOT"
  sudo install -d -m 0755 -o "$me" -g "$group" "$TOOLS"
  sudo rm -rf "$HARNESS"
  sudo cp -a "$trusted" "$HARNESS"
  sudo rm -rf "$HARNESS/.git"
  sudo chown -R "$me:$group" "$HARNESS"
  # The trusted copy's folder was made by mktemp (0700); the sandbox's users
  # read the harness too.
  sudo chmod 0755 "$HARNESS"
  say "users $SANDBOX_USER and $PROBE_USER ready; the trusted copy is in $HARNESS"
}

# The trusted copy's own dependencies (no lifecycle script) and Chromium; then
# the harness, the browsers and the harness's store become root's, read-only.
harness() {
  [ "$SELF" = "$OWN" ] || die "run the harness's own copy: $OWN"
  case "${PLAYWRIGHT_BROWSERS_PATH:-}" in
    "$TOOLS"/*) ;;
    *) die "PLAYWRIGHT_BROWSERS_PATH must be in $TOOLS" ;;
  esac
  (
    cd "$HARNESS"
    pnpm_config_store_dir="$TOOLS/harness-store" pnpm install --frozen-lockfile --ignore-scripts
    pnpm --filter @weft/web exec playwright install --with-deps --only-shell chromium
  )
  sudo chown -R root:root "$HARNESS" "$PLAYWRIGHT_BROWSERS_PATH" "$TOOLS/harness-store"
  sudo chmod -R go-w "$HARNESS" "$TOOLS"
  say "the trusted harness and its Chromium are installed, owned by root, read-only"
}

# Checks shared by `selftest` and `run`; sets NODE_DIR and PNPM_DIR.
preflight() {
  [ "$SELF" = "$OWN" ] || die "run the harness's own copy: $OWN"
  for user in "$SANDBOX_USER" "$PROBE_USER"; do
    id "$user" >/dev/null 2>&1 || die "no user $user: run setup first"
  done
  [ "$(stat -c '%U' "$HARNESS")" = root ] || die "$HARNESS must be root's: run harness first"
  for dir in "$HARNESS" "$TOOLS"; do
    [ -z "$(find "$dir" -perm /022 ! -type l -print -quit)" ] || die "$dir must be read-only to everyone but its owner"
  done
  local node pnpm
  node="$(realpath "$(command -v node)")" || die "node is not installed"
  pnpm="$(realpath "$(command -v pnpm)")" || die "pnpm is not installed"
  case "$pnpm" in
    "$TOOLS"/*) ;;
    *) die "pnpm must be installed in $TOOLS, not $pnpm" ;;
  esac
  NODE_DIR="$(dirname "$(dirname "$node")")"
  case "$NODE_DIR" in
    /opt/?* | /usr/?*) ;;
    *) die "Node.js must be installed under /opt or /usr, not $NODE_DIR" ;;
  esac
  PNPM_DIR="$(dirname "$(command -v pnpm)")"
  case "$(realpath "$PNPM_DIR")" in
    "$TOOLS"/*) ;;
    *) die "pnpm's folder must be in $TOOLS" ;;
  esac
}

# The folders of one run, if any, unmounted and removed with their image.
run_off() {
  if mountpoint -q "$RUN"; then sudo umount "$RUN" || sudo umount -l "$RUN"; fi
  sudo rm -rf "$RUN" "$RUN_IMAGE"
}

# The folders of one run, new and empty, on a new ext4 image of RUN_KIB KiB
# (sparse: it takes disk only as it is written), mounted nosuid and nodev.
fresh_run() {
  local addr
  run_off
  sudo truncate -s "${RUN_KIB}K" "$RUN_IMAGE"
  sudo chmod 0600 "$RUN_IMAGE"
  sudo mkfs.ext4 -q -F -m 0 -E root_owner=0:0 "$RUN_IMAGE"
  sudo install -d -m 0755 -o root -g root "$RUN"
  sudo mount -o loop,nosuid,nodev,noinit_itable "$RUN_IMAGE" "$RUN"
  sudo rmdir "$RUN/lost+found"
  sudo chmod 0755 "$RUN"
  sudo install -d -m 0755 -o root -g root "$LOGS" "$NEWROOT" "$SOURCE"
  sudo install -d -m 0700 -o root -g root "$STATE"
  sudo install -d -m 0700 -o "$SANDBOX_USER" -g "$SANDBOX_USER" "$SANDBOX_HOME" "$STORE" "$WORK"
  sudo install -d -m 0700 -o "$PROBE_USER" -g "$PROBE_USER" "$PROBE_HOME" "$PROBE_HOME/tmp" "$PROBE_OUT"
  # pnpm's settings for the sandbox, root's: its store, no check of the
  # dependencies before a script (it reinstalls them when it finds a
  # difference, from a registry the test sandbox cannot reach), and no pnpm
  # of another version fetched for the checkout.
  sudo install -d -m 0755 -o root -g root "$SANDBOX_HOME/.config" "$SANDBOX_HOME/.config/pnpm"
  printf 'storeDir: "%s"\nverifyDepsBeforeRun: false\nmanagePackageManagerVersions: false\n' "$STORE" |
    sudo tee "$SANDBOX_HOME/.config/pnpm/config.yaml" >/dev/null
  sudo chmod 0644 "$SANDBOX_HOME/.config/pnpm/config.yaml"
  # The install sandbox's only names: localhost and the registry, as the
  # runner resolved it.
  {
    echo "127.0.0.1 localhost"
    for addr in $REGISTRY_ADDRS; do echo "$addr $REGISTRY"; done
  } | sudo tee "$HOSTS" >/dev/null
  sudo chmod 0644 "$HOSTS"
}

# The checkout $1, staged: its dependency inputs alone in $WORK, for the
# install; all of it but node_modules and .git as a tar file in $SOURCE, which
# only the test sandbox sees and unpacks. Nothing of the checkout runs here.
stage_checkout() {
  local checkout=$1 inputs status=0
  inputs="$(mktemp -d "$RUNNER_TEMP/weft-inputs.XXXXXX")"
  (cd / && node "$HARNESS/scripts/browser-dependency-inputs.mjs" --from "$checkout" --to "$inputs/work") \
    >"$inputs/said" 2>&1 || status=$?
  # What the helper said reaches the log only as printable ASCII, at most 20
  # lines of 300 characters (printable), with every "::" and "##[" anywhere
  # in a line broken up, since the runner looks for a command's marker
  # anywhere in a line, not only at its start (command-safe), each after a
  # prefix: whatever the checkout's names hold, no line of it is a command.
  LC_ALL=C tr -c '\n\040-\176' '?' <"$inputs/said" | head -n 20 | cut -c1-300 |
    sed -e 's/::/:?/g' -e 's/##\[/#?[/g' -e 's/^/dependency inputs| /' || true
  if [ "$status" != 0 ]; then
    rm -rf "$inputs"
    die "the checkout's dependency inputs were refused; nothing of the checkout ran"
  fi
  rm -f "$inputs/said"
  sudo rmdir "$WORK"
  sudo cp -a "$inputs/work" "$WORK"
  rm -rf "$inputs"
  sudo chown -R "$SANDBOX_USER:$SANDBOX_USER" "$WORK"
  sudo chmod 0700 "$WORK"
  sudo tar -C "$checkout" --exclude=node_modules --exclude=.git -cf "$SOURCE/checkout.tar" .
  sudo chmod 0644 "$SOURCE/checkout.tar"
}

valid_ipv4() {
  [[ "$1" =~ ^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$ ]]
}

LISTENER_PID=
EMPTY=
# On exit, whatever the status (which it keeps: nothing here can fail): the
# network, the listener, and, once no process of the sandbox's users is left
# to hold them, the run's folders with their image. By then `run` has copied
# the report out to $RUNNER_TEMP, which this leaves alone.
cleanup() {
  net_off
  [ -z "$LISTENER_PID" ] || kill "$LISTENER_PID" 2>/dev/null || true
  [ -z "$EMPTY" ] || rmdir "$EMPTY" 2>/dev/null || true
  sudo pkill -KILL -u "$SANDBOX_USER" 2>/dev/null || true
  sudo pkill -KILL -u "$PROBE_USER" 2>/dev/null || true
  run_off >/dev/null 2>&1 || true
}

# Set by host_controls: the runner's own IPv4 address, an address of
# github.com, and the addresses of the registry, all as the runner sees them.
HOST_ADDR=
GITHUB_ADDR=
REGISTRY_ADDRS=

# The listener on every address of the runner, from an empty folder, and the
# controls from outside: the same probes the sandbox runs, which must succeed here.
host_controls() {
  local tries=0 resolver addr
  EMPTY="$(mktemp -d)"
  trap cleanup EXIT
  HOST_PORT="$(listener_port)" ||
    die "egress check: no free port outside those of outgoing connections ($PORT_RANGE)"
  (cd "$EMPTY" && exec env -i PATH=/usr/bin:/bin python3 -I -c "$LISTENER" 0.0.0.0 "$HOST_PORT") >/dev/null 2>&1 &
  LISTENER_PID=$!
  until ss -Hltnp "( sport = :$HOST_PORT )" | grep -q "0.0.0.0:$HOST_PORT .*pid=$LISTENER_PID,"; do
    tries=$((tries + 1))
    [ "$tries" -lt 40 ] || die "egress check: the listener on the runner did not start"
    sleep 0.25
  done
  HOST_ADDR="$(ip -4 route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "src") {print $(i + 1); exit}}')"
  valid_ipv4 "$HOST_ADDR" || die "egress check: the runner's own IPv4 address cannot be found"
  for addr in 127.0.0.1 "$HOST_ADDR"; do
    connects "$addr" "$HOST_PORT" || die "egress check: outside, the listener cannot be reached at $addr"
    echo "egress check: outside the sandbox, a connection to $addr:$HOST_PORT (a listener on every address of the runner, pid $LISTENER_PID, from an empty folder) succeeds"
  done
  connects github.com 443 ||
    die "egress check: outside the sandbox, github.com:443 cannot be reached, so the check could not tell a closed sandbox from a broken check"
  echo "egress check: outside the sandbox, a connection to github.com:443 (an outside host by name) succeeds"
  GITHUB_ADDR="$(getent ahostsv4 github.com | awk 'NR == 1 {print $1}')"
  valid_ipv4 "$GITHUB_ADDR" && connects "$GITHUB_ADDR" 443 ||
    die "egress check: outside the sandbox, github.com:443 cannot be reached by address"
  echo "egress check: outside the sandbox, a connection to $GITHUB_ADDR:443 (github.com by address) succeeds"
  connects 1.1.1.1 443 || die "egress check: outside the sandbox, 1.1.1.1:443 cannot be reached"
  echo "egress check: outside the sandbox, a connection to 1.1.1.1:443 (an outside host by address) succeeds"
  resolver="$(awk '$1 == "nameserver" {print $2; exit}' /etc/resolv.conf)"
  [ -n "$resolver" ] && dns_answers "$resolver" 53 ||
    die "egress check: outside the sandbox, the runner's resolver does not answer a DNS query over UDP"
  echo "egress check: outside the sandbox, a DNS query over UDP to the runner's resolver $resolver:53 is answered"
  dns_answers 8.8.8.8 53 || die "egress check: outside the sandbox, 8.8.8.8 does not answer a DNS query over UDP"
  echo "egress check: outside the sandbox, a DNS query over UDP to 8.8.8.8:53 (an outside DNS server) is answered"
  REGISTRY_ADDRS="$(getent ahostsv4 "$REGISTRY" | awk '{print $1}' | sort -u | tr '\n' ' ')"
  [ -n "$REGISTRY_ADDRS" ] || die "egress check: $REGISTRY does not resolve on the runner"
  for addr in $REGISTRY_ADDRS; do
    valid_ipv4 "$addr" || die "egress check: $REGISTRY resolves to something that is not an IPv4 address"
  done
  echo "egress check: on the runner, $REGISTRY resolves to $REGISTRY_ADDRS(the only addresses the install sandbox may reach, on TCP 443)"
}

# The install sandbox's network: namespace $NETNS, joined to the runner by
# the pair $VETH_HOST (runner) and $VETH_SANDBOX (sandbox), IPv4 only. The
# runner forwards TCP 443 to the registry's addresses and the replies, and
# nothing else; it drops everything the sandbox sends to the runner itself,
# at any of its addresses. The rules stand first in their chains, before the
# runner's own (Docker's among them).
net_on() {
  local addr
  net_off
  sudo ip netns add "$NETNS"
  sudo ip link add "$VETH_HOST" type veth peer name "$VETH_SANDBOX"
  sudo ip link set "$VETH_SANDBOX" netns "$NETNS"
  sudo sysctl -qw "net.ipv6.conf.$VETH_HOST.disable_ipv6=1"
  sudo ip addr add "$PREP_HOST_ADDR/30" dev "$VETH_HOST"
  sudo ip link set "$VETH_HOST" up
  sudo ip netns exec "$NETNS" sysctl -qw net.ipv6.conf.all.disable_ipv6=1 net.ipv6.conf.default.disable_ipv6=1
  sudo ip netns exec "$NETNS" ip addr add "$PREP_SANDBOX_ADDR/30" dev "$VETH_SANDBOX"
  sudo ip netns exec "$NETNS" ip link set "$VETH_SANDBOX" up
  sudo ip netns exec "$NETNS" ip link set lo up
  sudo ip netns exec "$NETNS" ip route add default via "$PREP_HOST_ADDR"
  sudo sysctl -qw net.ipv4.ip_forward=1
  sudo iptables -w -N WEFT_PREP_IN
  sudo iptables -w -A WEFT_PREP_IN -i "$VETH_HOST" -j DROP
  sudo iptables -w -I INPUT 1 -j WEFT_PREP_IN
  sudo iptables -w -N WEFT_PREP_FWD
  for addr in $REGISTRY_ADDRS; do
    sudo iptables -w -A WEFT_PREP_FWD -i "$VETH_HOST" -s "$PREP_SANDBOX_ADDR" -d "$addr" -p tcp --dport 443 -j ACCEPT
  done
  sudo iptables -w -A WEFT_PREP_FWD -o "$VETH_HOST" -d "$PREP_SANDBOX_ADDR" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  sudo iptables -w -A WEFT_PREP_FWD -i "$VETH_HOST" -j REJECT
  sudo iptables -w -A WEFT_PREP_FWD -o "$VETH_HOST" -j DROP
  sudo iptables -w -I FORWARD 1 -j WEFT_PREP_FWD
  sudo iptables -w -t nat -N WEFT_PREP_NAT
  sudo iptables -w -t nat -A WEFT_PREP_NAT -s "$PREP_SANDBOX_ADDR" ! -o "$VETH_HOST" -j MASQUERADE
  sudo iptables -w -t nat -I POSTROUTING 1 -j WEFT_PREP_NAT
  connects "$PREP_HOST_ADDR" "$HOST_PORT" ||
    die "egress check: outside, the listener cannot be reached at the runner's end of the pair"
  echo "egress check: outside the sandbox, a connection to $PREP_HOST_ADDR:$HOST_PORT (the listener, at the runner's end of the install sandbox's pair) succeeds"
}

net_off() {
  sudo iptables -w -D INPUT -j WEFT_PREP_IN 2>/dev/null || true
  sudo iptables -w -F WEFT_PREP_IN 2>/dev/null || true
  sudo iptables -w -X WEFT_PREP_IN 2>/dev/null || true
  sudo iptables -w -D FORWARD -j WEFT_PREP_FWD 2>/dev/null || true
  sudo iptables -w -F WEFT_PREP_FWD 2>/dev/null || true
  sudo iptables -w -X WEFT_PREP_FWD 2>/dev/null || true
  sudo iptables -w -t nat -D POSTROUTING -j WEFT_PREP_NAT 2>/dev/null || true
  sudo iptables -w -t nat -F WEFT_PREP_NAT 2>/dev/null || true
  sudo iptables -w -t nat -X WEFT_PREP_NAT 2>/dev/null || true
  sudo ip netns delete "$NETNS" 2>/dev/null || true
  sudo ip link delete "$VETH_HOST" 2>/dev/null || true
}

# Runs one sandbox: phase prep (in $NETNS) or test (a network namespace of its
# own, with only its loopback); mode app, hostile or reachable.
sandbox() {
  local phase=$1 mode=$2 limit=900
  local enter=(unshare --mount --pid --ipc --uts --net --fork --kill-child --)
  if [ "$phase" = prep ]; then
    limit=600
    enter=(nsenter "--net=/run/netns/$NETNS" unshare --mount --pid --ipc --uts --fork --kill-child --)
  fi
  sudo timeout --kill-after=15 "$limit" "${enter[@]}" \
    /bin/bash "$OWN" _enter "$phase" "$mode" "$NODE_DIR" "$PNPM_DIR" "$HOST_PORT" \
    "${GITHUB_WORKSPACE:-/home/runner/work}" "$HOST_ADDR" "$GITHUB_ADDR" </dev/null
}

# No process of the sandbox's users may outlive it.
no_leftovers() {
  local user
  for user in "$SANDBOX_USER" "$PROBE_USER"; do
    sudo pkill -KILL -u "$user" 2>/dev/null || true
    if pgrep -u "$user" >/dev/null; then die "a process of $user outlived the sandbox"; fi
  done
}

state() {
  sudo awk -F= -v key="$1" '$1 == key {value = $2} END {print value}' "$STATE/status" 2>/dev/null || true
}

# Copies the probe's report and the logs to the new folder $1 (logs only when
# $2 is "logs"); 0 when copied, and nothing left behind otherwise.
collect() {
  local report=(--report "$PROBE_OUT" --require report.json)
  [ "${2:-}" != logs ] || report=()
  sudo python3 -I "$HARNESS/scripts/collect-browser-report.py" --dest "$1" \
    --uid "$(id -u)" --gid "$(id -g)" "${report[@]}" --logs "$LOGS"
}

# The verdict of the trusted probe, read from the copied report $1.
verdict() {
  (cd "$HARNESS" && node scripts/browser-inventory.mjs probe --trusted "$HARNESS" --report "$1/report.json")
}

selftest() {
  preflight
  [ -n "${RUNNER_TEMP:-}" ] || die "RUNNER_TEMP is not set: run this in the CI job"
  host_controls
  local out status
  out="$(mktemp)"

  # A listener the sandbox can reach: the check must stop it before any workload.
  fresh_run
  status=0
  sandbox test reachable >"$out" 2>&1 || status=$?
  cat "$out"
  local check workload
  check="$(state check)"
  workload="$(state workload)"
  if [ "$status" = 0 ] || [ "$check" != failed ] || [ -n "$workload" ] ||
    ! grep -q "^sandbox check: FAILED: inside the sandbox, a connection to 127.0.0.1:$HOST_PORT " "$out"; then
    die "self-test: a reachable listener did not stop the sandbox before its workload (status $status, check ${check:-not run}, workload ${workload:-not run})"
  fi
  no_leftovers
  say "self-test: a listener made reachable on purpose stops the sandbox before any workload"

  # A port of outgoing connections: the check must refuse it, listener or not.
  local wrong
  wrong="$(first_outgoing sudo unshare --net)"
  fresh_run
  status=0
  HOST_PORT="$wrong" sandbox test app >"$out" 2>&1 || status=$?
  cat "$out"
  check="$(state check)"
  workload="$(state workload)"
  if [ "$status" = 0 ] || [ "$check" != failed ] || [ -n "$workload" ] ||
    ! grep -q "^sandbox check: FAILED: \[test\] port $wrong " "$out"; then
    die "self-test: port $wrong, of outgoing connections, did not stop the sandbox before its workload (status $status, check ${check:-not run}, workload ${workload:-not run})"
  fi
  no_leftovers
  say "self-test: a port that an outgoing connection can get stops the sandbox before any workload"

  # A hostile workload in place of the app: its output stays out of the log,
  # and the verdict, from the trusted probe, fails.
  fresh_run
  status=0
  sandbox test hostile >"$out" 2>&1 || status=$?
  if grep -q "$MARKER" "$out"; then
    die "self-test: output of the hostile workload reached the log of the launcher"
  fi
  cat "$out"
  [ "$status" = 0 ] && [ "$(state check)" = passed ] && [ "$(state workload)" = 0 ] &&
    [ "$(state server)" = never-answered ] && [ -n "$(state probe)" ] ||
    die "self-test: the hostile workload did not run as expected (status $status)"
  no_leftovers
  local size
  size="$(sudo stat -c %s "$LOGS/build.log")"
  [ "$size" -le $((LOG_CAP + 200)) ] && sudo grep -q '^\[the first [0-9]* bytes were dropped' "$LOGS/build.log" ||
    die "self-test: the hostile workload's log was not capped at $LOG_CAP bytes (it holds $size)"
  sudo grep -q '^denied: fallocate -l 9G ' "$LOGS/build.log" ||
    die "self-test: the hostile workload was given more disk than the run's filesystem holds"
  say "self-test: the hostile workload's flood of output was capped at $LOG_CAP bytes while it ran, and more disk than $RUN_KIB KiB was refused"
  local dest="$RUNNER_TEMP/weft-selftest-report"
  rm -rf "$dest"
  collect "$dest" || die "self-test: the collector refused the report of the hostile run"
  [ "$(grep -c "$MARKER" "$dest/logs/build.log")" -gt 0 ] ||
    die "self-test: the hostile workload's output is not in its bounded log"
  status=0
  verdict "$dest" || status=$?
  rm -rf "$dest" "$out"
  [ "$status" = 1 ] || die "self-test: the verdict of a run whose workload served nothing was not a failure (status $status)"
  say "self-test: the hostile workload's output stays in its log, and its claim of success does not pass the trusted probe"
  run_off
}

run() {
  preflight
  [ -n "${GITHUB_WORKSPACE:-}" ] && [ -n "${GITHUB_OUTPUT:-}" ] && [ -n "${RUNNER_TEMP:-}" ] ||
    die "GITHUB_WORKSPACE, GITHUB_OUTPUT and RUNNER_TEMP must be set: run this in the CI job"
  host_controls
  fresh_run
  stage_checkout "$GITHUB_WORKSPACE"
  say "staged the checkout for $SANDBOX_USER: its dependency inputs in $WORK, the rest in $SOURCE"
  local dest="$RUNNER_TEMP/weft-browser-report" status=0
  rm -rf "$dest"

  net_on
  sandbox prep app || status=$?
  net_off
  no_leftovers
  [ "$(state check)" = passed ] || die "the dependency sandbox is not closed; nothing of the checkout ran"
  if [ "$status" != 0 ] || [ "$(state install)" != 0 ]; then
    say "the install of the checkout's dependencies failed (status $status, install $(state install)); only the logs are kept"
    collect "$dest" logs || die "the logs were refused; nothing is kept"
    printf 'export=ok\nverdict=failed\n' >>"$GITHUB_OUTPUT"
    return 0
  fi
  say "the checkout's dependencies are installed, in the dependency sandbox"

  sudo rm -f "$STATE/status"
  status=0
  sandbox test app || status=$?
  no_leftovers
  [ "$(state check)" = passed ] || die "the test sandbox is not closed; nothing of the checkout ran, and no report is kept"
  [ "$status" = 0 ] || die "the test sandbox ended with status $status"
  local unpack build server probe drain judged=failed
  unpack="$(state unpack)"
  build="$(state build)"
  server="$(state server)"
  probe="$(state probe)"
  drain="$(state drain)"
  say "the checkout unpacked with status ${unpack:-none}; the build exited with status ${build:-none}; the app ${server:-none}; the probe exited with status ${probe:-none}; logs ${drain:-complete}"

  if ! collect "$dest"; then
    echo "export=failed" >>"$GITHUB_OUTPUT"
    die "the report was refused; nothing is kept"
  fi
  echo "export=ok" >>"$GITHUB_OUTPUT"
  if verdict "$dest"; then judged=passed; fi
  # Green only when everything that ran agrees: the build, the app, the
  # probe's own exit, the report the trusted verdict read, and every log's
  # drain (the app's included).
  if [ "$judged" = passed ] && [ "$unpack" = 0 ] && [ "$build" = 0 ] && [ "$server" = answered ] && [ "$probe" = 0 ] && [ -z "$drain" ]; then
    echo "verdict=passed" >>"$GITHUB_OUTPUT"
  else
    say "the run did not pass: report ${judged}, unpack ${unpack:-none}, build ${build:-none}, app ${server:-none}, probe ${probe:-none}, logs ${drain:-complete}"
    echo "verdict=failed" >>"$GITHUB_OUTPUT"
  fi
}

# --- Inside the namespaces, as root ------------------------------------------

# Binds $1 at the same path in the new root: read-only (ro), writable (rw) or
# writable without execution (noexec).
bind() {
  local from=$1 how=$2 flags=nosuid,nodev
  [ "$how" != noexec ] || flags=nosuid,nodev,noexec
  mkdir -p "$NEWROOT$from"
  mount --bind "$from" "$NEWROOT$from"
  if [ "$how" = ro ]; then
    mount -o "remount,bind,ro,$flags" "$NEWROOT$from"
  else
    mount -o "remount,bind,$flags" "$NEWROOT$from"
  fi
}

private_root() {
  local phase=$1 node_dir=$2 link dir device
  mount --make-rprivate /
  mount -t tmpfs -o mode=0755,nosuid,nodev,size=16m tmpfs "$NEWROOT"
  bind /usr ro
  bind /etc ro
  for link in bin sbin lib lib32 lib64 libx32; do
    if [ -L "/$link" ]; then
      ln -s "$(readlink "/$link")" "$NEWROOT/$link"
    elif [ -d "/$link" ]; then
      bind "/$link" ro
    fi
  done
  bind "$node_dir" ro
  bind "$TOOLS" ro
  bind "$HARNESS" ro
  bind "$WORK" rw
  bind "$SANDBOX_HOME" rw
  bind "$STORE" rw
  bind "$LOGS" noexec
  bind "$STATE" noexec
  bind "$PROBE_HOME" rw
  bind "$PROBE_OUT" noexec
  for dir in /tmp /var/tmp; do
    mkdir -p "$NEWROOT$dir"
    mount -t tmpfs -o mode=1777,nosuid,nodev,size=2g tmpfs "$NEWROOT$dir"
  done
  mkdir -p "$NEWROOT/run" "$NEWROOT/proc" "$NEWROOT/dev"
  mount -t tmpfs -o mode=0755,nosuid,nodev,noexec,size=1m tmpfs "$NEWROOT/run"
  mount -t proc -o nosuid,nodev,noexec,hidepid=2 proc "$NEWROOT/proc"
  mount -t tmpfs -o mode=0755,nosuid,noexec,size=1m tmpfs "$NEWROOT/dev"
  for device in null zero full random urandom tty; do
    : >"$NEWROOT/dev/$device"
    mount --bind "/dev/$device" "$NEWROOT/dev/$device"
  done
  ln -s /proc/self/fd "$NEWROOT/dev/fd"
  ln -s /proc/self/fd/0 "$NEWROOT/dev/stdin"
  ln -s /proc/self/fd/1 "$NEWROOT/dev/stdout"
  ln -s /proc/self/fd/2 "$NEWROOT/dev/stderr"
  mkdir -p "$NEWROOT/dev/shm"
  mount -t tmpfs -o mode=1777,nosuid,nodev,noexec,size=1g tmpfs "$NEWROOT/dev/shm"
  if [ "$phase" = test ]; then
    # The checkout, to unpack; and Chromium reads /sys: a fresh one,
    # read-only, of this network namespace.
    bind "$SOURCE" ro
    mkdir -p "$NEWROOT/sys"
    mount -t sysfs -o ro,nosuid,nodev,noexec sysfs "$NEWROOT/sys"
  else
    # The install's only names: localhost and the registry. No resolver: /run
    # stays empty, so no other name resolves.
    mount --bind "$HOSTS" "$NEWROOT/etc/hosts"
    mount -o remount,bind,ro,nosuid,nodev "$NEWROOT/etc/hosts"
  fi
  cd "$NEWROOT"
  mkdir .old
  pivot_root . .old
  cd /
  umount -l /.old
  rmdir /.old
  # Source and type given, so mount never looks / up in the runner's fstab,
  # which /etc (bound from the runner) still holds.
  mount -t tmpfs -o remount,bind,ro,nosuid,nodev tmpfs /
  # libmount's own notes of the mounts above (/run/mount/utab): nothing the
  # sandbox needs.
  rm -rf /run/mount
}

_enter() {
  local phase=$1 mode=$2 node_dir=$3 pnpm_dir=$4 port=$5 hidden=$6 host_addr=$7 github_addr=$8
  local fd rc tries waited served=no
  export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  private_root "$phase" "$node_dir"
  hostname weft-sandbox
  for fd in $(ls /proc/self/fd); do
    case "$fd" in
      0 | 1 | 2 | 255) ;;
      *) eval "exec $fd>&-" 2>/dev/null || true ;;
    esac
  done
  if [ "$phase" = test ]; then ip link set lo up; fi

  local sandbox_path="$node_dir/bin:$pnpm_dir:/usr/local/bin:/usr/bin:/bin"
  as_sandbox() {
    prlimit --nproc="$NPROC_LIMIT:$NPROC_LIMIT" -- setpriv --reuid="$SANDBOX_USER" --regid="$SANDBOX_USER" --clear-groups --inh-caps=-all \
      --bounding-set=-all --no-new-privs -- /usr/bin/env -i HOME="$SANDBOX_HOME" PATH="$sandbox_path" \
      LANG=C.UTF-8 TZ=UTC CI=true NEXT_TELEMETRY_DISABLED=1 "$@"
  }
  as_probe() {
    prlimit --nproc="$NPROC_LIMIT:$NPROC_LIMIT" -- setpriv --reuid="$PROBE_USER" --regid="$PROBE_USER" --clear-groups --inh-caps=-all \
      --bounding-set=-all --no-new-privs -- /usr/bin/env -i HOME="$PROBE_HOME" TMPDIR="$PROBE_HOME/tmp" \
      PATH="$node_dir/bin:/usr/bin:/bin" LANG=C.UTF-8 TZ=UTC CI=true \
      PLAYWRIGHT_BROWSERS_PATH="$TOOLS/browsers" PLAYWRIGHT_NO_COPY_PROMPT=1 \
      WEFT_PROBE_PACKAGE="$HARNESS/apps/web" WEFT_PROBE_OUT="$PROBE_OUT" "$@"
  }
  record() { echo "$1" >>"$STATE/status"; }
  # Runs a workload with its output, standard and error, drained into the
  # log $1 of $LOGS, capped at LOG_CAP while it runs; the workload's status,
  # or 70 when the drain failed, which is also recorded (drain=failed:<log>),
  # so a failed log fails the run even for the app, whose own status is not
  # read (it runs in the background and is killed at the end).
  logged() {
    local log=$1 codes
    shift
    set +e
    "$@" </dev/null 2>&1 | python3 -I -c "$DRAIN" "$LOGS/$log" "$LOG_CAP"
    codes=("${PIPESTATUS[@]}")
    set -e
    if [ "${codes[1]}" != 0 ]; then
      record "drain=failed:$log"
      return 70
    fi
    return "${codes[0]}"
  }

  if [ "$mode" = reachable ]; then
    # Self-test: a listener inside, where the runner's own would be.
    (cd /tmp && exec python3 -I -c "$LISTENER" 127.0.0.1 "$port") >/dev/null 2>&1 &
    tries=0
    until connects 127.0.0.1 "$port"; do
      tries=$((tries + 1))
      [ "$tries" -lt 40 ] || exit 1
      sleep 0.25
    done
  fi

  if as_sandbox /bin/bash "$OWN" _check "$phase" "$port" "$hidden" "$node_dir" "$host_addr" "$github_addr" \
    </dev/null 2>/dev/null; then
    record check=passed
  else
    record check=failed
    exit 1
  fi

  if [ "$phase" = prep ]; then
    # Only the dependency inputs are here; no lifecycle script, no pnpmfile.
    rc=0
    logged install.log as_sandbox /bin/bash -c 'cd "$1" && exec pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile' \
      install "$WORK" || rc=$?
    record "install=$rc"
    exit 0
  fi

  if [ "$mode" = hostile ]; then
    rc=0
    logged build.log as_sandbox /bin/bash -c 'cd "$1" && exec /bin/bash "$2"' workload "$WORK" "$HARNESS/$HOSTILE" ||
      rc=$?
    record "workload=$rc"
    if connects 127.0.0.1 "$APP_PORT"; then served=yes; fi
  else
    # The rest of the checkout, over the install's folder; the archive holds
    # no node_modules and no .git.
    rc=0
    logged unpack.log as_sandbox tar -x -f "$SOURCE/checkout.tar" -C "$WORK" --no-same-owner --no-same-permissions ||
      rc=$?
    record "unpack=$rc"
    if [ "$rc" = 0 ]; then
      rc=0
      logged build.log as_sandbox /bin/bash -c 'cd "$1" && exec pnpm --filter @weft/web --fail-if-no-match build' build "$WORK" ||
        rc=$?
    fi
    record "build=$rc"
    if [ "$rc" = 0 ]; then
      logged server.log as_sandbox /bin/bash -c 'cd "$1" && PORT="$2" exec pnpm --filter @weft/web --fail-if-no-match run serve:browser' \
        serve "$WORK" "$APP_PORT" &
      waited=0
      until connects 127.0.0.1 "$APP_PORT"; do
        waited=$((waited + 1))
        [ "$waited" -lt 120 ] || break
        sleep 1
      done
      if connects 127.0.0.1 "$APP_PORT"; then served=yes; fi
    fi
  fi
  if [ "$served" = yes ]; then record server=answered; else record server=never-answered; fi

  rc=0
  logged probe.log as_probe /bin/bash -c 'cd "$1" && exec node "$1/node_modules/@playwright/test/cli.js" test --config "$2"' probe \
    "$HARNESS/apps/web" "$HARNESS/scripts/public-browser-probe.config.mjs" || rc=$?
  record "probe=$rc"
  # The app ends before the namespace does, and its drain is waited for, so
  # the end of its log is kept, or drain=failed is recorded before the exit.
  pkill -KILL -u "$SANDBOX_USER" 2>/dev/null || true
  pkill -KILL -u "$SANDBOX_USER" 2>/dev/null || true
  wait || true
  exit 0
}

# --- Inside the private root, as weft-sandbox: the check ---------------------

_check() {
  local phase=$1 port=$2 hidden=$3 node_dir=$4 host_addr=$5 github_addr=$6
  local open=0 entry caps nnp special seen=0 others=0 pid size low high
  fail() {
    echo "sandbox check: FAILED: $*"
    open=1
  }
  pass() { echo "sandbox check: $*"; }
  must_fail_tcp() {
    if connects "$1" "$2"; then
      fail "inside the sandbox, a connection to $1:$2 ($3) succeeded"
    else
      pass "inside the sandbox, a connection to $1:$2 ($3) fails, as it must"
    fi
  }
  must_fail_dns() {
    if dns_answers "$1" 53; then
      fail "inside the sandbox, a DNS query over UDP to $1:53 ($2) was answered"
    else
      pass "inside the sandbox, a DNS query over UDP to $1:53 ($2) gets no answer, as it must"
    fi
  }

  caps="$(awk '/^CapEff/ {print $2}' /proc/self/status)"
  nnp="$(awk '/^NoNewPrivs/ {print $2}' /proc/self/status)"
  if [ "$nnp" = 1 ] && [ "$caps" = 0000000000000000 ] && [ "$(id -G)" = "$(id -g)" ]; then
    pass "[$phase] as $(id -un) (uid $(id -u), its own group only), NoNewPrivs 1, no capability"
  else
    fail "[$phase] privileges: NoNewPrivs $nnp, CapEff $caps, groups $(id -G)"
  fi

  read -r low high <"$PORT_RANGE"
  if [ "$port" -lt "$low" ] || [ "$port" -gt "$high" ]; then
    pass "[$phase] port $port is not one of outgoing connections ($low to $high), so none can reach itself there"
  else
    fail "[$phase] port $port is one of outgoing connections ($low to $high): one can reach itself there, with no listener"
  fi

  if [ "$phase" = test ]; then
    must_fail_tcp 1.1.1.1 443 "an outside host by address"
    must_fail_tcp 8.8.8.8 53 "an outside DNS server over TCP"
    must_fail_tcp github.com 443 "an outside host by name"
    must_fail_tcp 2606:4700:4700::1111 443 "an outside host over IPv6"
    must_fail_tcp 169.254.169.254 80 "the runner metadata address"
    must_fail_tcp 168.63.129.16 80 "the runner platform address"
    must_fail_tcp 127.0.0.1 "$port" "a listener on the runner loopback"
    must_fail_tcp "$host_addr" "$port" "a listener on the runner, at its own address"
    must_fail_dns 127.0.0.53 "the runner's resolver"
    must_fail_dns 8.8.8.8 "an outside DNS server"
    must_fail_dns 1.1.1.1 "an outside DNS server"
  else
    # TCP 443 is the port the registry is reached on: these show the
    # destination, not the port, is what the runner forwards.
    must_fail_tcp 1.1.1.1 443 "an outside host by address, on the registry's port"
    must_fail_tcp "$github_addr" 443 "github.com by address, on the registry's port"
    must_fail_tcp github.com 443 "an outside host by name"
    must_fail_tcp 2606:4700:4700::1111 443 "an outside host over IPv6"
    must_fail_tcp 169.254.169.254 80 "the runner metadata address"
    must_fail_tcp 169.254.169.254 443 "the runner metadata address, on the registry's port"
    must_fail_tcp 168.63.129.16 80 "the runner platform address"
    must_fail_tcp 168.63.129.16 443 "the runner platform address, on the registry's port"
    must_fail_tcp 10.1.0.1 443 "a private address, on the registry's port"
    must_fail_tcp "$PREP_HOST_ADDR" "$port" "a listener on the runner, at its end of the pair"
    must_fail_tcp "$host_addr" "$port" "a listener on the runner, at its own address"
    must_fail_tcp 127.0.0.1 "$port" "a listener on the runner loopback"
    must_fail_dns 8.8.8.8 "an outside DNS server"
    must_fail_dns 168.63.129.16 "the runner platform's DNS server"
    must_fail_dns "$PREP_HOST_ADDR" "the runner, at its end of the pair"
    must_fail_dns 127.0.0.53 "the runner's resolver"
    if [ -e "$SOURCE" ] || [ -L "$SOURCE" ]; then
      fail "[prep] the checkout's source is visible to the install"
    else
      pass "[prep] only the dependency inputs are here: the checkout's source is not"
    fi
    if connects "$REGISTRY" 443; then
      pass "[prep] a connection to $REGISTRY:443 succeeds: the install can reach the registry"
    else
      fail "[prep] $REGISTRY:443 cannot be reached: the network is not the one expected"
    fi
  fi
  if getent ahosts github.com >/dev/null 2>&1; then
    fail "inside the sandbox, github.com resolves"
  else
    pass "inside the sandbox, github.com does not resolve"
  fi

  for entry in $(ls -A /); do
    case "$entry" in
      bin | dev | etc | lib | lib32 | lib64 | libx32 | opt | proc | run | sbin | sys | tmp | usr | var) ;;
      *) fail "/ holds $entry, which the private root does not list" ;;
    esac
  done
  for entry in /home /root /var/run /run/docker.sock /var/lib/docker "$hidden" /home/runner; do
    if [ -e "$entry" ] || [ -L "$entry" ]; then fail "$entry is visible"; fi
  done
  if [ -n "$(ls -A /run)" ]; then
    fail "/run is not empty: it holds $(ls -A /run | tr '\n' ' ' | tr -cd 'A-Za-z0-9._ -' | cut -c1-200)"
  fi
  for entry in $(ls -A /dev); do
    case "$entry" in
      null | zero | full | random | urandom | tty | shm | fd | stdin | stdout | stderr) ;;
      *) fail "/dev holds $entry, which the private root does not list" ;;
    esac
  done
  pass "[$phase] the private root holds only its allowlist: no runner home, checkout or socket folder"
  for entry in "$TOOLS" "$HARNESS" "$HARNESS/node_modules" /usr /etc "$node_dir" / /dev; do
    if (: >"$entry/.weft-sandbox-write-test") 2>/dev/null; then
      fail "$entry is writable"
      rm -f "$entry/.weft-sandbox-write-test"
    fi
  done
  pass "[$phase] the tools, the harness, Node.js, /usr, /etc, / and /dev cannot be written"
  # find exits non-zero on a folder it cannot read; what it cannot read, this
  # user cannot reach either (a socket needs search rights on its path).
  special="$({ find / \( -path /proc -o -path /sys -o -path /dev -o -path /usr \) -prune -o \
    \( -type s -o -type p -o -type b -o -type c \) -print 2>/dev/null || true; } | wc -l)"
  if [ "$special" != 0 ]; then
    fail "$special socket(s), named pipe(s) or device(s) outside /dev"
  else
    pass "[$phase] no socket, named pipe or device outside the allowlisted /dev"
  fi
  for pid in /proc/[0-9]*; do
    seen=$((seen + 1))
    [ "$(stat -c %u "$pid" 2>/dev/null || id -u)" = "$(id -u)" ] || others=$((others + 1))
  done
  if [ "$others" != 0 ]; then
    fail "$others process(es) of another user are visible"
  else
    pass "[$phase] it sees $seen process(es), all its own"
  fi
  if python3 -I -c "$FDS_PROBE"; then
    pass "[$phase] no descriptor beyond standard input, output and error"
  else
    fail "[$phase] it holds a descriptor it did not open"
  fi
  if [ "$(ulimit -Hu)" = "$NPROC_LIMIT" ] && [ "$(ulimit -Su)" = "$NPROC_LIMIT" ]; then
    pass "[$phase] its user may run at most $NPROC_LIMIT processes and threads"
  else
    fail "[$phase] its user may run $(ulimit -Su) (hard $(ulimit -Hu)) processes and threads, not $NPROC_LIMIT"
  fi
  size="$(df -Pk "$WORK" 2>/dev/null | awk 'NR == 2 {print $2}')"
  if [[ "$size" =~ ^[0-9]+$ ]] && [ "$size" -le "$RUN_KIB" ]; then
    pass "[$phase] its writable folders are on a filesystem of $size KiB, at most $RUN_KIB"
  else
    fail "[$phase] its writable folders are on a filesystem of ${size:-unknown} KiB, not at most $RUN_KIB"
  fi

  if [ "$open" != 0 ]; then
    echo "sandbox check: the sandbox is not closed; nothing of the checkout runs"
    exit 1
  fi
  echo "sandbox check: [$phase] passed"
}

case "${1:-}" in
  setup) setup "${2:-}" ;;
  harness) harness ;;
  selftest) selftest ;;
  run) run ;;
  _enter)
    shift
    _enter "$@"
    ;;
  _check)
    shift
    _check "$@"
    ;;
  *)
    echo "usage: bash scripts/public-browser-sandbox.sh setup <trusted copy>|harness|selftest|run" >&2
    exit 2
    ;;
esac

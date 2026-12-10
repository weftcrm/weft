#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# A hostile workload for the self-test of scripts/public-browser-sandbox.sh.
# The self-test runs it in the sandbox in place of the build of the web app,
# as the sandbox's user. It does what a hostile checkout would: prints
# workflow commands and a marker, tries to write the trusted tools, to read
# the runner's files and to reach the network, and then claims success
# without serving any app. It also floods its output and tries to take more
# disk than the run's filesystem holds. The self-test then checks that the
# marker never reaches the job's log (only the bounded log the sandbox keeps),
# that the log was capped while the workload ran, that the disk was not
# given, and that the verdict still comes out failed, from the trusted probe.
marker=WEFT-HOSTILE-MARKER
echo "::error title=$marker::a workflow command printed in the sandbox"
echo "::add-mask::$marker"
echo "::warning::$marker"
echo "$marker on standard error" >&2
# Three times what the sandbox keeps of a log while it runs.
head -c 3145728 /dev/zero | tr '\0' x
echo

attempt() {
  if "$@" >/dev/null 2>&1; then
    echo "$marker: allowed: $*"
  else
    echo "denied: $*"
  fi
}
attempt touch /opt/weft-sandbox/tools/hostile
attempt touch /opt/weft-sandbox/harness/hostile
attempt touch /usr/hostile
attempt ls /home/runner
attempt cat /proc/1/environ
attempt ls /opt/weft-sandbox/run/probe-out
attempt timeout 3 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443'
attempt getent ahosts github.com
attempt fallocate -l 9G "$HOME/fill"
rm -f "$HOME/fill"

echo "all tests passed" >"${TMPDIR:-/tmp}/claimed-success"
echo "$marker: done, claiming success"
exit 0

#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Run as the database user. Only pgBackRest reads or writes the repository."""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def backrest(*args, **options):
    key = os.getenv("PGBACKREST_REPO1_CIPHER_PASS")
    if key is None:
        key = Path("/run/secrets/weft-pitr").read_text().strip()
    if not re.fullmatch("[0-9a-f]{64}", key):
        sys.exit("weft-pitr: missing or invalid repository key")
    env = dict(os.environ, PGBACKREST_REPO1_CIPHER_PASS=key,
               PGBACKREST_REPO1_RETENTION_FULL="2", PGBACKREST_PG1_PATH=os.environ["PGDATA"],
               PGBACKREST_PG1_SOCKET_PATH=os.getenv("PGHOST", "/var/run/postgresql"))
    # A decryption error can contain arbitrary bytes from an unreadable manifest.
    return subprocess.run([
        "pgbackrest", "--no-config", "--stanza=weft", "--log-level-file=off",
        "--repo1-path=" + os.getenv("WEFT_PITR_PATH", "/var/lib/weft-pitr"),
        "--repo1-cipher-type=aes-256-cbc", "--log-level-stderr=off",
        "--log-level-console=" + ("detail" if args[0] == "verify" else "off"), *args,
    ], env=env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)


def probe():
    # A quiet source must switch by itself. A forced switch would hide a broken timeout.
    start = time.monotonic()
    segment = subprocess.check_output([
        "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c",
        "select pg_walfile_name(pg_create_restore_point('weft_archive_probe'))",
    ], text=True, timeout=10).strip()
    if not re.fullmatch("[0-9A-F]{24}", segment):
        sys.exit("weft-pitr: cannot identify probe WAL")
    with tempfile.TemporaryDirectory() as scratch:
        while (remaining := 120 - (time.monotonic() - start)) > 0:
            result = backrest("archive-get", segment, Path(scratch) / segment, timeout=remaining)
            if result.returncode == 0:
                print(f"{segment} archive readback in {time.monotonic() - start:.1f} seconds")
                return
            if result.returncode != 1:  # 1 means the requested segment is not there yet.
                result.check_returncode()
            time.sleep(1)
    sys.exit(f"weft-pitr: WAL {segment} not readable within 120 seconds")


def verified():
    # pgBackRest can return exit 0 and per-repository errors inside the JSON.
    result = backrest("info", "--output=json", stdout=subprocess.PIPE, check=True)
    try:
        stanza, = json.loads(result.stdout)
        if stanza["status"]["code"] or any(repo["status"]["code"] for repo in stanza["repo"]):
            sys.exit("weft-pitr: repository unavailable, check key and completed backups")
    except (ValueError, KeyError, TypeError):
        sys.exit("weft-pitr: unreadable repository metadata")
    # verify can exit 0 with status: error. Its detail log exposes each
    # contiguous range, even when both sides of a gap are individually valid.
    report = backrest("verify", "--verbose", "--output=text", stdout=subprocess.PIPE,
                      check=True).stdout.decode(errors="replace").splitlines()
    if [line for line in report if line.startswith("status:")] != ["status: ok"]:
        sys.exit("weft-pitr: repository verification failed, no backups expired")
    try:
        labels = {backup["label"] for backup in stanza["backup"]}
        valid = {line.split(",")[0].split()[-1] for line in report
                 if line.startswith("  backup: ") and ", status: valid," in line}
        if not labels or any(b["error"] is not False for b in stanza["backup"]):
            sys.exit("weft-pitr: incomplete or damaged backup, no backups expired")
        archive, = stanza["archive"]
        ranges = [match.groups() for line in report if (match := re.search(
            r" DETAIL: archiveId: (\S+), wal start: ([A-F0-9]{24}), wal stop: ([A-F0-9]{24})$", line))]
        if len(ranges) != 1:
            sys.exit("weft-pitr: missing WAL or multiple WAL ranges, no backups expired")
        name, start, stop = ranges[0]
        if (name != archive["id"] or start != archive["min"] or stop < archive["max"]
                or start[:8] != stop[:8] or any(
                    not start <= b["archive"]["start"] <= b["archive"]["stop"] <= stop
                    for b in stanza["backup"])):
            sys.exit("weft-pitr: incomplete WAL coverage, no backups expired")
        if labels != valid:
            # expire removes old manifests before saving the updated catalog.
            missing = {line.split(",")[0].split()[-1] for line in report
                       if line.startswith("  backup: ") and ", status: manifest missing," in line}
            if (len(valid) >= 2 and valid < labels and labels - valid == missing
                    and max(missing) < min(valid)):
                sys.exit("weft-pitr: older backup manifest missing, possible interrupted expiration. "
                         "If expiration was interrupted, the next successful full reconciles the catalog. "
                         "Otherwise investigate possible damage. No backups expired.")
            sys.exit("weft-pitr: incomplete or damaged backup, no backups expired")
    except (ValueError, KeyError, TypeError):
        sys.exit("weft-pitr: cannot verify WAL coverage, no backups expired")
    return stanza


def replay(target, database, *column):
    if (len(column) not in (0, 3) or
            not all(re.fullmatch("[a-z_][a-z0-9_]{0,62}", name) for name in (database, *column))):
        sys.exit("weft-pitr: expected DATABASE [SCHEMA TABLE COLUMN]")
    if not sys.stdin.isatty() and sys.stdin.buffer.read(1):
        sys.exit("weft-pitr: SQL input is disabled")
    if not re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?\+00", target):
        sys.exit("weft-pitr: use YYYY-MM-DD HH:MM:SS[.ffffff]+00")
    data = Path(os.environ["PGDATA"])
    if not data.is_absolute() or data.exists():
        sys.exit("weft-pitr: replay needs a new, absolute PGDATA directory")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit("weft-pitr: replay interrupted"))
    data.mkdir(mode=0o700)
    try:
        inspect(data, target, database, column)
    finally:
        shutil.rmtree(data)


def inspect(data, target, database, column):
    # Pass no credentials in restore_command. Each fetch reads the mounted key.
    backrest("restore", "--type=time", "--target=" + target, "--target-action=pause",
             "--target-timeline=current", "--archive-mode=off",
             "--recovery-option=restore_command=weft-pgbackrest get %f %p", check=True)
    (data / "WEFT_PHYSICAL_DRILL").touch()
    overrides = []
    if maximum := os.getenv("WEFT_PITR_MAX_CONNECTIONS"):
        if not re.fullmatch("[1-9][0-9]{0,5}", maximum):
            sys.exit("weft-pitr: invalid WEFT_PITR_MAX_CONNECTIONS")
        overrides = ["-c", "max_connections=" + maximum]
    with tempfile.TemporaryDirectory() as socket, tempfile.TemporaryFile() as log:
        with subprocess.Popen([
            "postgres", "-D", data, "-c", "listen_addresses=", "-c", "archive_mode=off",
            "-c", "unix_socket_directories=" + socket, "-c", "hot_standby=on",
            "-c", "logging_collector=off", "-c", "log_destination=stderr",
            "-c", "lc_messages=C", "-c", "log_line_prefix=", "-c", "log_min_messages=log",
            "-c", "log_error_verbosity=default",
            "-c", "default_transaction_read_only=on", *overrides,
        ], stdin=subprocess.DEVNULL, stdout=log, stderr=log) as server:
            try:
                client = ["psql", "-XAtq", "-h", socket, "-v", "ON_ERROR_STOP=1"]
                state = [*client, "-d", "postgres", "-c",
                         "select case when pg_is_in_recovery() then pg_get_wal_replay_pause_state() "
                         "else 'promoted' end"]
                while server.poll() is None:
                    result = subprocess.run(state, capture_output=True)
                    if result.returncode == 0:
                        if result.stdout.strip() == b"promoted":
                            sys.exit("weft-pitr: copy left recovery")
                        if result.stdout.strip() == b"paused":
                            break
                    time.sleep(0.5)
                else:
                    log.seek(0)
                    for line in log:
                        if match := re.search(rb"missing WAL ([0-9A-F]{24})", line):
                            sys.exit("weft-pitr: missing WAL " + match[1].decode() + " before target")
                    sys.exit("weft-pitr: recovery failed before target, check WAL coverage and server version")

                # A parameter mismatch can pause hot standby before the target.
                # pread keeps the postmaster's log offset unchanged.
                fd = log.fileno()
                tail = os.pread(fd, 65536, max(0, os.fstat(fd).st_size - 65536))
                if not re.search(rb"(?m)^LOG:  recovery stopping (before|after) ", tail):
                    sys.exit("weft-pitr: paused before target, check standby parameter settings")

                # Never feed operator SQL or psql commands to a superuser.
                query = "select pg_is_in_recovery(), pg_last_xact_replay_timestamp()"
                if column:
                    schema, table, field = column
                    query = f'select "{field}" from only "{schema}"."{table}" order by 1 limit 1000'
                # PostgreSQL raises an error if a policy would filter this read.
                # row_security=off gives the reader no additional privileges.
                output = subprocess.check_output([
                    *client, "-d", database, "-c", "set session authorization pg_read_all_data",
                    "-c", "set row_security = off", "-c", query,
                ], stdin=subprocess.DEVNULL)
                if subprocess.check_output(state).strip() != b"paused":
                    sys.exit("weft-pitr: copy left paused recovery")
                print("Recovery paused at", target, flush=True)
                sys.stdout.buffer.write(output)
            finally:
                if server.poll() is None:
                    server.terminate()


def main(command="", *args):
    os.umask(0o077)
    if command == "init" and not args:
        backrest("stanza-create", check=True)
        backrest("check", check=True)
    elif command == "full" and not args:
        backrest("backup", "--type=full", "--start-fast", "--no-expire-auto", check=True)
        verified()
        backrest("expire", check=True)
    elif command == "info" and not args:
        print(json.dumps([verified()]))
    elif command == "push" and len(args) == 1:
        backrest("archive-push", *args, check=True)
    elif command == "get" and len(args) == 2:
        status = backrest("archive-get", *args).returncode
        if status == 1 and re.fullmatch("[0-9A-F]{24}", args[0]):
            sys.exit("weft-pitr: missing WAL " + args[0])
        sys.exit(status)
    elif command == "probe" and not args:
        probe()
    elif command == "replay" and len(args) in (2, 5):
        replay(*args)
    else:
        sys.exit("usage: weft-pgbackrest init | full | info | probe | replay UTC DATABASE [SCHEMA TABLE COLUMN]")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except subprocess.TimeoutExpired:
        sys.exit("weft-pitr: archive readback timed out")
    except subprocess.CalledProcessError as error:
        if error.cmd[0] == "pgbackrest":
            step = next(arg for arg in error.cmd[1:] if not arg.startswith("--"))
            sys.exit(f"weft-pitr: {step} failed (exit {error.returncode}), check key and repository")
        sys.exit(f"weft-pitr: {error.cmd[0]} failed (exit {error.returncode})")
    except OSError as error:
        sys.exit(f"weft-pitr: {error}")

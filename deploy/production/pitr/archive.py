#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Run as the database user. Only pgBackRest reads or writes the repository."""
import json
import os
import re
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
        "--repo1-cipher-type=aes-256-cbc", "--log-level-console=off", "--log-level-stderr=off", *args,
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


def info():
    # pgBackRest can return exit 0 and per-repository errors inside the JSON.
    result = backrest("info", "--output=json", stdout=subprocess.PIPE, check=True)
    try:
        stanza, = json.loads(result.stdout)
        if stanza["status"]["code"] or any(repo["status"]["code"] for repo in stanza["repo"]):
            sys.exit("weft-pitr: repository unavailable, check key and completed backups")
    except (ValueError, KeyError, TypeError):
        sys.exit("weft-pitr: unreadable repository metadata")
    print(json.dumps([stanza]))


def replay(target, database):
    if not re.fullmatch("[a-z_][a-z0-9_]*", database):
        sys.exit("weft-pitr: expected a local database name")
    if not re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d{1,6})?\+00", target):
        sys.exit("weft-pitr: use YYYY-MM-DD HH:MM:SS[.ffffff]+00")
    data = Path(os.environ["PGDATA"])
    if not data.is_absolute() or data.exists():
        sys.exit("weft-pitr: replay needs a new, absolute PGDATA directory")
    data.mkdir(mode=0o700)
    # Pass no credentials in restore_command. Each fetch reads the mounted key.
    backrest("restore", "--type=time", "--target=" + target, "--target-action=pause",
             "--target-timeline=current", "--archive-mode=off",
             "--recovery-option=restore_command=weft-pgbackrest get %f %p", check=True)
    with tempfile.TemporaryDirectory() as socket, tempfile.TemporaryFile() as log:
        with subprocess.Popen([
            "postgres", "-D", data, "-c", "listen_addresses=", "-c", "archive_mode=off",
            "-c", "unix_socket_directories=" + socket, "-c", "hot_standby=on",
            "-c", "logging_collector=off", "-c", "log_destination=stderr",
        ], stdin=subprocess.DEVNULL, stdout=log, stderr=log) as server:
            try:
                # A hot standby can answer queries *before* reaching the target.
                client = ["psql", "-XAtq", "-h", socket, "-v", "ON_ERROR_STOP=1"]
                while server.poll() is None:
                    state = subprocess.run([
                        *client, "-d", "postgres", "-c",
                        "select pg_is_in_recovery() and pg_get_wal_replay_pause_state() = 'paused'",
                    ], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                    if state.returncode == 0 and state.stdout.strip() == b"t":
                        print("Recovery paused at", target, flush=True)
                        subprocess.run([*client, "-d", database], check=True)
                        return
                    time.sleep(0.5)
                log.seek(0)
                for line in log:
                    if match := re.search(rb"missing WAL ([0-9A-F]{24})", line):
                        sys.exit("weft-pitr: missing WAL " + match[1].decode() + " before target")
                sys.exit("weft-pitr: recovery failed before target, check WAL coverage and server version")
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
        backrest("verify", check=True)
        backrest("expire", check=True)
    elif command == "info" and not args:
        info()
    elif command == "push" and len(args) == 1:
        backrest("archive-push", *args, check=True)
    elif command == "get" and len(args) == 2:
        status = backrest("archive-get", *args).returncode
        if status == 1 and re.fullmatch("[0-9A-F]{24}", args[0]):
            sys.exit("weft-pitr: missing WAL " + args[0])
        sys.exit(status)
    elif command == "probe" and not args:
        probe()
    elif command == "replay" and len(args) == 2:
        replay(*args)
    else:
        sys.exit("usage: weft-pgbackrest init | full | info | probe | replay UTC DATABASE")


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

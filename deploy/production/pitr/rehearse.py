# SPDX-License-Identifier: AGPL-3.0-only
"""Destructive test on a new private socket and an invented, temporary repository."""
import json
import os
import secrets
import subprocess
import tempfile
import time
from pathlib import Path


def run(*args, **options):
    return subprocess.check_output(args, text=True, **options).strip()


def sql(command):
    return run("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", command)


def archive(*args, **options):
    return run("weft-pgbackrest", *args, **options)


def exercise(root):
    data = root / "source"
    repo = root / "repository"
    os.environ.update(PGDATA=str(data), PGHOST=str(root), WEFT_PITR_PATH=str(repo),
                      PGBACKREST_REPO1_CIPHER_PASS=secrets.token_hex(32))
    print(run("postgres", "--version"), run("pgbackrest", "version"), flush=True)
    run("initdb", "--auth-local=trust", "--auth-host=reject")
    with (data / "postgresql.conf").open("a") as out:
        out.write(f"""
listen_addresses = ''
unix_socket_directories = '{root}'
archive_mode = on
archive_timeout = 60s
archive_command = 'weft-pgbackrest push %p'
""")
    run("pg_ctl", "-l", root / "source.log", "start")
    try:
        archive("init")
        sql("create table marker (name text)")
        sql("insert into marker values ('base')")
        archive("full")
        first = json.loads(archive("info"))[0]["backup"][0]["label"]
        archive("full")
        measured = archive("probe", timeout=130)
        assert 0 < float(measured.split()[-2]) <= 120
        print(measured, flush=True)

        sql("insert into marker values ('middle')")
        segment = sql("select pg_walfile_name(pg_current_wal_insert_lsn())")
        sql("select pg_switch_wal()")
        sql("insert into marker values ('before')")
        target = sql("select to_char(clock_timestamp() at time zone 'UTC', "
                     "'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
        sql("insert into marker values ('after')")
        time.sleep(1)  # pgBackRest records backup times to the second.
        archive("full")
        info = json.loads(archive("info"))[0]
        labels = [backup["label"] for backup in info["backup"]]
        assert info["cipher"] == "aes-256-cbc" and len(labels) == 2 and first not in labels
        wal, = (repo / "archive").rglob(segment + "-*")
        base = repo / "backup/weft" / labels[0] / "pg_data"
        for file in (wal, next(base.glob("PG_VERSION*"))):
            with file.open("rb") as stream:
                assert stream.read(8) == b"Salted__", "unencrypted archive file"
    finally:
        run("pg_ctl", "-m", "fast", "stop")

    def replay(name, **env):
        return subprocess.run(["weft-pgbackrest", "replay", target, "postgres"],
                              env=dict(os.environ, PGDATA=str(root / name), **env),
                              input="select name from marker order by name;", text=True,
                              capture_output=True, timeout=60)

    invalid = subprocess.run(["weft-pgbackrest", "info"], capture_output=True,
                             env=dict(os.environ, PGBACKREST_REPO1_CIPHER_PASS=secrets.token_hex(32)))
    assert invalid.returncode and not invalid.stdout
    wrong = replay("wrong", PGBACKREST_REPO1_CIPHER_PASS=secrets.token_hex(32))
    assert wrong.returncode and "check key" in wrong.stderr and not wrong.stdout
    restored = replay("restored")
    assert restored.returncode == 0, restored.stderr
    assert restored.stdout.splitlines() == ["Recovery paused at " + target, "base", "before", "middle"]
    print("Expired oldest full, replayed retained chain to", target, flush=True)
    # Make the middle segment disappear only after proving this exact target.
    assert first not in [p.name for p in (repo / "backup/weft").iterdir()]
    wal.unlink()
    gap = replay("gap")
    assert gap.returncode and "missing WAL " + segment in gap.stderr and not gap.stdout, gap.stderr
    print("Rejected wrong key and missing WAL", segment)


with tempfile.TemporaryDirectory() as directory:
    exercise(Path(directory))

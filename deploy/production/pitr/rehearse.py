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
    def replay(name, when, statement="", column=True, table="marker", **env):
        copy = root / name
        fields = ["public", table, "name"] if column else []
        result = subprocess.run(["weft-pgbackrest", "replay", when, "postgres", *fields],
                                env=dict(os.environ, PGDATA=str(copy), **env), input=statement, text=True,
                                capture_output=True, timeout=60)
        assert not copy.exists(), "replay left a reusable copy"
        return result

    def rejected(command, message):
        result = subprocess.run(["weft-pgbackrest", command], capture_output=True, text=True, timeout=90)
        assert result.returncode and message in result.stderr and not result.stdout, result.stderr

    def instant():
        return sql("select to_char(clock_timestamp() at time zone 'UTC', "
                   "'YYYY-MM-DD HH24:MI:SS.US') || '+00'")

    run("pg_ctl", "-l", root / "source.log", "start")
    try:
        archive("init")
        sql("create table marker (name text)")
        sql("insert into marker values ('base')")
        sql("create table restricted_marker as select * from marker")
        sql("alter table restricted_marker enable row level security")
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
        target = instant()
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

        invalid = subprocess.run(["weft-pgbackrest", "info"], capture_output=True,
                                 env=dict(os.environ, PGBACKREST_REPO1_CIPHER_PASS=secrets.token_hex(32)))
        assert invalid.returncode and not invalid.stdout
        wrong = replay("wrong", target, PGBACKREST_REPO1_CIPHER_PASS=secrets.token_hex(32))
        assert wrong.returncode and "check key" in wrong.stderr and not wrong.stdout
        resume = replay("resume", target, "select pg_wal_replay_resume();", column=False)
        assert resume.returncode and "SQL input is disabled" in resume.stderr and not resume.stdout
        assert not (repo / "backup/weft" / first).exists()

        # Restore independently with the original server stopped.
        run("pg_ctl", "-m", "fast", "stop")
        status = replay("status", target, column=False)
        assert not status.returncode and status.stdout.splitlines()[1].startswith("t|"), status.stderr
        restored = replay("restored", target)
        assert restored.returncode == 0, restored.stderr
        assert restored.stdout.splitlines() == ["Recovery paused at " + target, "base", "before", "middle"]
        restricted = replay("restricted", target, table="restricted_marker")
        assert restricted.returncode and "row-level security" in restricted.stderr and not restricted.stdout
        print("Expired oldest full, replayed retained chain to", target, flush=True)
        run("pg_ctl", "-l", root / "source.log", "start")

        saved = wal.read_bytes()
        wal.unlink()
        gap = replay("gap", target)
        assert gap.returncode and "missing WAL " + segment in gap.stderr and not gap.stdout, gap.stderr
        rejected("info", "missing WAL")
        rejected("full", "missing WAL")
        assert base.exists(), "expired the oldest backup despite a WAL gap"
        wal.write_bytes(saved)
        print("Rejected missing WAL in replay, info and full", segment, flush=True)

        # The failed expiration left three full backups. Damage the newer two.
        backups = json.loads(archive("info"))[0]["backup"]
        assert len(backups) == 3
        originals = {}
        for backup in backups[1:]:
            directory = repo / "backup/weft" / backup["label"] / "pg_data"
            file = next(directory.glob("PG_VERSION*"))
            originals[file] = file.read_bytes()
            file.write_bytes(b"damaged")
        rejected("info", "verification failed")
        rejected("full", "verification failed")
        assert base.exists(), "expired the good backup despite verification errors"
        for file, content in originals.items():
            file.write_bytes(content)
        print("Preserved good full with two damaged backups", flush=True)

        # Simulate expire stopping after invalidating the oldest backup, before
        # saving backup.info. The two newest fulls must still verify cleanly.
        for manifest in ("backup.manifest", "backup.manifest.copy"):
            (base.parent / manifest).unlink()
        rejected("info", "next successful full reconciles the catalog")

        sql("alter system set max_connections = 300")
        run("pg_ctl", "-l", root / "source.log", "-m", "fast", "restart")
        sql("insert into marker values ('restarted')")
        later = instant()
        sql("insert into marker values ('too late')")
        time.sleep(1)
        archive("full")
        assert len(json.loads(archive("info"))[0]["backup"]) == 2 and not base.exists()
    finally:
        if (data / "postmaster.pid").exists():
            run("pg_ctl", "-m", "fast", "stop")

    paused = replay("premature", later)
    assert paused.returncode and "paused before target" in paused.stderr and not paused.stdout, paused.stderr
    corrected = replay("corrected", later, WEFT_PITR_MAX_CONNECTIONS="300")
    assert corrected.returncode == 0, corrected.stderr
    assert corrected.stdout.splitlines() == [
        "Recovery paused at " + later, "after", "base", "before", "middle", "restarted"]
    print("Rejected parameter pause and recovered through restart with matching settings")


with tempfile.TemporaryDirectory() as directory:
    exercise(Path(directory))

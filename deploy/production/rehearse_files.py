# SPDX-License-Identifier: AGPL-3.0-only
"""Pair a private PostgreSQL replay with an independent file restore on Linux."""
import os
import secrets
import shutil
import subprocess
import tempfile
from pathlib import Path
from uuid import uuid4

from file_archive import Archive, inventory
from server import OBJECTS
from storage import digest


def run(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def sql(statement):
    return run("psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "postgres", input=statement)


def exercise(root):
    data, source, repo, password, stage = [root / n for n in ("db", "markers", "files", "key", "stage")]
    hold = source / ".archive"
    hold.mkdir(parents=True)
    repo.mkdir()
    password.write_text(secrets.token_hex(32))
    archive = Archive(repo, password)
    operator = root / "weft-pgbackrest"
    shutil.copyfile(Path(__file__).parent / "pitr/archive.py", operator)
    operator.chmod(0o700)
    os.environ.update(PATH=str(root) + ":" + os.environ["PATH"], PGHOST=str(root), PGDATA=str(data),
                      WEFT_PITR_PATH=str(root / "physical"), PGBACKREST_REPO1_CIPHER_PASS=secrets.token_hex(32))
    print(run("postgres", "--version"), run("pgbackrest", "version"), run("restic", "version"), flush=True)
    run("initdb", "--auth-local=trust", "--auth-host=reject")
    with (data / "postgresql.conf").open("a") as out:
        out.write(f"""
listen_addresses = ''
unix_socket_directories = '{root}'
archive_mode = on
archive_command = 'weft-pgbackrest push %p'
""")
    run("pg_ctl", "-l", root / "source.log", "start")
    try:
        run(operator, "init")
        sql("""
create schema weft;
create table weft.companies(id text);
insert into weft.companies values('markers');
create table weft.files(sha256 bytea, byte_size bigint, published_at timestamptz);
create table weft.quote_prints(like weft.files);
create table weft.quotes(signed_sha256 bytea,signed_size bigint);
create table weft.file_uploads(sha256 bytea,byte_size bigint,signed_quote uuid);
create table marker(name text);
""")
        owner = sql("select system_identifier from pg_control_system()")
        run(operator, "full")

        def read():
            return inventory(sql, OBJECTS, source.name)

        archive.advance(stage, source, hold, read, owner, initial=True)
        shutil.rmtree(stage)
        small, large = b"%PDF-1.4 violet marker", secrets.token_bytes(8 * 1024 * 1024)
        for content in (small, large):
            name = digest(content)
            (source / name).write_bytes(content)
            os.link(source / name, hold / (name + "." + str(uuid4())))
            sql(f"""begin;
insert into weft.files values(decode('{name}','hex'),{len(content)},now());
insert into marker values('{name}');
commit;""")
        target = sql("select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
        name = digest(small)
        sql(f"""begin;
delete from weft.files where sha256=decode('{name}','hex');
delete from marker where name='{name}';
commit;""")
        (source / name).unlink()
        archive.advance(stage, source, hold, read, owner)
        shutil.rmtree(stage)
        run(operator, "full")
        archive.expire(stage, owner, run(operator, "info"))
        shutil.rmtree(stage)
    finally:
        run("pg_ctl", "-m", "fast", "stop")
    shutil.rmtree(source)
    restored = run(operator, "replay", target, "postgres", "public", "marker", "name",
                   env=dict(os.environ, PGDATA=str(root / "scratch")))
    assert restored.splitlines()[1:] == sorted([digest(small), digest(large)])
    archive.restore(archive.load(), stage)
    for content in (small, large):
        assert (stage / digest(content)).read_bytes() == content
    print("Both markers recovered after loss of source")


os.umask(0o077)
with tempfile.TemporaryDirectory() as directory:
    exercise(Path(directory))

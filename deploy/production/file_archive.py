# SPDX-License-Identifier: AGPL-3.0-only
"""One verified restic snapshot covers a range on the source's original timeline."""
import hashlib
import io
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from storage import Closed, decrypt, encode, encrypt, publish, require

HASH = r"[0-9a-f]{64}"
LABEL = "weft-file-coverage-v1"


def verified_restic():
    arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(os.uname().machine)
    name = f"restic_0.20.0_linux_{arch}"
    sums = (Path(__file__).parent / "pitr/restic.sha256").read_text().splitlines()
    binary = shutil.which("restic")
    require(binary, "install the pinned restic release")
    with open(binary, "rb") as src:
        sha = hashlib.file_digest(src, "sha256").hexdigest()
    require(f"{sha}  {name}" in sums, "unexpected restic executable, install pinned restic 0.20.0")
    return binary


@contextmanager
def mounted(destination, separate):
    # Pin the checked directory even if the mount is detached during the run.
    fd = os.open(destination, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        device = os.fstat(fd).st_dev
        require(destination.parent.is_mount() and destination.parent.stat().st_dev == device
                and all(p.stat().st_dev != device for p in separate), "missing or local file archive mount")
        yield fd
    finally:
        os.close(fd)


def position(lsn):
    require(re.fullmatch(r"[0-9A-F]{1,8}/[0-9A-F]{1,8}", lsn), "invalid WAL position")
    high, low = lsn.split("/")
    return (int(high, 16) << 32) + int(low, 16)


def oldest(report, owner):
    # Only use the output of weft-pgbackrest info (includes full verification).
    stanza, = json.loads(report)
    db, = stanza["db"]
    require(str(db["system-id"]) == owner and all(
        b["type"] == "full" and b["database"]["id"] == db["id"]
        and b["archive"]["start"].startswith("00000001") for b in stanza["backup"]),
        "foreign or unexpected backup chain")
    return min((b["lsn"]["start"] for b in stanza["backup"]), key=position)


def inventory(sql, objects, company):
    # Drain writers, including commits whose WAL is inserted but whose changes
    # are not yet visible. No disk or repository work under these locks.
    lines = sql(f"""
begin;
set local lock_timeout = '2s';
lock table weft.files, weft.quote_prints, weft.quotes, weft.file_uploads in share mode;
select id from weft.companies;
select pg_create_restore_point('weft_files'),
       to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00';
{objects};
select 'complete';
commit;
""").splitlines()
    require(lines[0] == company and lines.pop() == "complete", "wrong or incomplete file inventory")
    lsn, utc = lines[1].split("|")
    sizes = {}
    for line in lines[2:]:
        name, size, published = line.split("|")
        require(re.fullmatch(HASH, name) and name not in sizes and published in ("t", "f"),
                "inconsistent object records")
        sizes[name] = (int(size), published == "t")
    return lsn, utc, sizes


def checked_copy(path, name, size, target=None):
    with open(path, "rb", opener=lambda p, flags: os.open(p, flags | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
        info = os.fstat(src.fileno())
        require(stat.S_ISREG(info.st_mode) and size in (None, info.st_size)
                and hashlib.file_digest(src, "sha256").hexdigest() == name,
                "file size or SHA-256 mismatch")
        if target:
            src.seek(0)
            with target.open("xb") as out:
                shutil.copyfileobj(src, out)
        return info.st_size


class Archive:
    def __init__(self, path, password, fd=None):
        self.binary = verified_restic()
        self.fds = () if fd is None else (fd,)
        self.path, self.password = path, password
        secret = password.read_bytes()
        require(re.fullmatch(rb"[0-9a-f]{64}\n?", secret), "invalid file archive key")
        self.key = hashlib.sha256(LABEL.encode() + secret.strip()).digest()

    def restic(self, *args, cwd=None):
        result = subprocess.run([self.binary, "--no-cache", "-r", self.path / "restic",
                                 "--password-file", self.password, *args], cwd=cwd,
                                env={"PATH": "/usr/local/bin:/usr/bin:/bin"},
                                stdin=subprocess.DEVNULL, capture_output=True, pass_fds=self.fds)
        require(not result.returncode, "restic " + args[0] + " failed, check storage, lock and key")
        return result.stdout

    def decode(self, src):
        data = io.BytesIO()
        decrypt(self.key, LABEL, src, data)
        return json.loads(data.getvalue())

    def load(self):
        with (self.path / "coverage").open("rb") as src:
            return self.decode(src)

    def commit(self, state):
        with publish(self.path / "coverage") as out:
            encrypt(self.key, LABEL, io.BytesIO(encode(state)), out)
            out.flush()
            os.fsync(out.fileno())
            out.seek(0)
            require(self.decode(out) == state, "file coverage readback failed")

    def restore(self, state, target):
        require(not target.exists(), "file restore requires new scratch")
        self.restic("restore", "--no-lock", state["snapshot"], "--target", target)
        require({p.name for p in target.iterdir()} == set(state["files"]) | {"format"}
                and (target / "format").read_text() == LABEL, "incomplete file snapshot")
        for name, (size, _) in state["files"].items():
            checked_copy(target / name, name, size)

    def backup(self, state, stage):
        summary = json.loads(self.restic("backup", "--json", "--force", "--host", "weft",
                                         ".", cwd=stage).splitlines()[-1])
        require(summary["message_type"] == "summary" and re.fullmatch(HASH, summary["snapshot_id"]),
                "missing restic snapshot")
        state["snapshot"] = summary["snapshot_id"]
        shutil.rmtree(stage)
        self.restore(state, stage)
        return summary["data_blobs"]

    def prepare(self):
        require(not any(self.path.iterdir()), "need an empty file archive")
        self.restic("init")

    def advance(self, stage, source, hold, read, owner, initial=False, validate=None, prepared=False):
        if initial:
            self.prepare()
        # A deferred first pass may have committed just before a crash.
        # In that case continue from the verified snapshot as usual.
        if initial or (prepared and not (self.path / "coverage").exists()):
            stage.mkdir()
            (stage / "format").write_text(LABEL)
            state = dict(system=owner, company=source.name, timeline=1, files={})
        else:
            state = self.load()
            require((state["system"], state["company"]) == (owner, source.name), "foreign file archive")
            self.restore(state, stage)

        # Only acknowledge names present before the fence. A later handoff
        # can belong to a second publication of the very same digest.
        ready = list(hold.iterdir())
        lsn, utc, rows = read()
        require(position(lsn) > position(state.get("through", "0/0")), "file position did not advance")
        files = state["files"]
        before = len(files)

        def include(path, name, size=None):
            if name in files:
                require(size in (None, files[name][0]), "conflicting file sizes")
                return
            size = checked_copy(path, name, size, stage / name)
            files[name] = [size, None]

        missing = {}
        for name, (size, published) in rows.items():
            try:
                if published and name in files:
                    checked_copy(source / name, name, size)
                include(source / name, name, size)
            except FileNotFoundError:
                if published:
                    missing[name] = size
            except (OSError, Closed):
                if published:
                    raise Closed("published source file damaged, seal and "
                                 "recover from a verified file snapshot (see operator guide)") from None
                raise
        # Recheck once under the same locks. Keep the original fence: the
        # second inventory may include new publications we haven't scanned.
        if missing:
            current = read()[2]
            missing = {name: size for name, size in missing.items() if current.get(name, (0, False))[1]}
        held = set(hold.iterdir())
        require(held.issuperset(ready), "missing file handoff")
        recovered = set()
        for path in held:
            require(re.fullmatch(HASH + r"\.[0-9a-f-]{36}", path.name), "invalid file handoff")
            name = path.name[:64]
            if name in missing:
                require(current[name][0] == missing[name], "conflicting file sizes")
                if name in files:
                    checked_copy(path, name, missing[name])
                recovered.add(name)
            include(path, name, rows.get(name, (None, False))[0])
            files[name][1] = None
        require(recovered == missing.keys(), "published source file missing, seal and "
                "recover from a verified file snapshot (see operator guide)")
        require(all(name in files for name, (_, published) in rows.items() if published),
                "publication missing both archived bytes and handoff at inventory")
        for name, record in files.items():
            if name in rows:
                record[1] = None
            elif record[1] is None:
                record[1] = lsn
        state.setdefault("first", lsn)
        state.update(through=lsn, utc=utc)
        blobs = self.backup(state, stage) if "snapshot" not in state or before != len(files) else 0
        if validate:
            validate()
        self.commit(state)
        for path in ready:
            if path.name[:64] not in recovered:
                path.unlink()
        return summary(state, blobs) | dict(missing_live=len(recovered))

    def expire(self, stage, owner, report):
        state = self.load()
        require(state["system"] == owner, "foreign file archive")
        floor = oldest(report, owner)
        require(position(floor) <= position(state["through"]), "run files before expiration")
        self.restore(state, stage)
        files = state["files"]
        gone = [name for name, (_, retired) in files.items()
                if retired and position(retired) < position(floor)]
        if gone:
            for name in gone:
                (stage / name).unlink()
                del files[name]
            state["first"] = max(state["first"], floor, key=position)
            self.backup(state, stage)
            self.commit(state)
        # Reconcile a kill between snapshot creation, commit and collection.
        ids = {s["id"] for s in json.loads(self.restic("snapshots", "--json"))}
        require(state["snapshot"] in ids, "missing current snapshot")
        old = list(ids - {state["snapshot"]})
        for start in range(0, len(old), 100):
            self.restic("forget", *old[start:start + 100])
        self.restic("prune", "--max-unused", "0")
        shutil.rmtree(stage)
        self.restore(state, stage)
        return summary(state)


def summary(state, blobs=0):
    return {k: v for k, v in state.items() if k != "files"} | dict(objects=len(state["files"]), new_blobs=blobs)


if __name__ == "__main__":
    try:
        os.umask(0o077)
        path, password, scratch = map(Path, sys.argv[1:])
        archive = Archive(path.resolve(), password.resolve())
        coverage = archive.load()
        archive.restore(coverage, scratch)
        print(json.dumps(summary(coverage)))
    except Closed as error:
        sys.exit(str(error))
    except Exception:
        sys.exit("file archive inspection failed, check repository, key and new scratch path")

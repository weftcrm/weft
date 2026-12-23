#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""One root-owned Compose project. No command ever prints subprocess output."""
import base64
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import ec
from storage import Closed, Witness, decrypt, digest, encode, encrypt, publish, require

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "test-server"
ROOT = HERE.parents[1]
ROLES = ("runtime", "business", "jobs", "indexer", "assistant")
PASSWORDS = ["POSTGRES_PASSWORD", *[f"WEFT_{role.upper()}_PASSWORD" for role in (*ROLES, "migrator")]]
KEYS = [*PASSWORDS, "WEFT_AUTH_SECRET", "WEFT_EDGE_SECRET", "WEFT_VAULT_KEY"]
SERVICES = ("edge", "work", "retain", "mcp", "app")
CLEAN = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/root"}
OBJECTS = """
select encode(sha256,'hex'), byte_size from weft.files
union select encode(sha256,'hex'), byte_size from weft.quote_prints
union select encode(signed_sha256,'hex'), signed_size from weft.quotes where signed_sha256 is not null
union select encode(sha256,'hex'), byte_size from weft.file_uploads where signed_quote is not null
"""


def run(*args, env=None, **options):
    result = subprocess.run(args, env={**CLEAN, **(env or {})}, stderr=subprocess.DEVNULL,
                            **{"stdout": subprocess.PIPE, **options})
    require(result.returncode == 0, "failed during " + phase)
    return result.stdout


def parameter(name):
    value = os.getenv(name)
    require(value, "missing " + name)
    return value


def private(path, directory=False):
    require(path.is_absolute() and path.resolve() == path and
            (path.is_dir() if directory else path.is_file()) and
            path.stat().st_uid == 0 and not path.stat().st_mode & 0o077,
            "need root-only directories and settings without symlinks")
    for parent in path.parents:
        require(parent.stat().st_uid == 0 and not parent.stat().st_mode & 0o022,
                "unsafe parent directory")
    return path


def initialize():
    site, tls = parameter("WEFT_SITE_ADDRESS"), parameter("WEFT_EDGE_TLS")
    require(re.fullmatch(r"[a-z0-9.-]+", site), "invalid WEFT_SITE_ADDRESS")
    require(re.fullmatch(r"[\w.+-]+@[\w.-]+", tls), "invalid WEFT_EDGE_TLS")
    require(not settings.exists() and not keyfile.exists(), "settings already exist")
    numbers = ec.generate_private_key(ec.SECP256R1()).private_numbers()
    point = numbers.public_numbers

    def vapid(raw):
        return base64.urlsafe_b64encode(raw).decode().rstrip("=")

    values = {name: secrets.token_hex(32) for name in KEYS}
    values.update(WEFT_SITE_ADDRESS=site, WEFT_EDGE_TLS=tls, WEFT_COMPANY_ID=str(uuid.uuid4()),
                  WEFT_VAPID_PRIVATE_KEY=vapid(numbers.private_value.to_bytes(32, "big")),
                  WEFT_POSTGRES_IMAGE=re.search(r"image: (postgres:\S+)", (BASE / "compose.yaml").read_text())[1])
    values["WEFT_VAPID_PUBLIC_KEY"] = vapid(
        b"\x04" + point.x.to_bytes(32, "big") + point.y.to_bytes(32, "big"))
    keyfile.write_bytes(secrets.token_bytes(32))
    settings.write_text("".join(f"{k}={v}\n" for k, v in values.items()))


def configuration():
    values = {}
    for line in private(settings).read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"""([A-Z][A-Z_0-9]*)=([^\s'"#$\x60\\\[\]]*)""", line)
        require(match and match[1] not in values and match[1].startswith(("WEFT_", "POSTGRES_")),
                "invalid or duplicate setting")
        values[match[1]] = match[2]
    for name in KEYS:
        require(re.fullmatch("[0-9a-f]{64}", values.get(name, "")), "missing or invalid " + name)
    for name, pattern in [
        ("WEFT_COMPANY_ID", "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}"),
        ("WEFT_VAPID_PUBLIC_KEY", "B[0-9a-zA-Z_-]{86}"), ("WEFT_VAPID_PRIVATE_KEY", "[0-9a-zA-Z_-]{43}"),
        ("WEFT_SITE_ADDRESS", "[a-z0-9.-]+"), ("WEFT_EDGE_TLS", r"[\w.+-]+@[\w.-]+"),
        ("WEFT_POSTGRES_IMAGE", r"postgres:(18|19)[.\w-]*(@sha256:[a-f0-9]{64})?"),
    ]:
        require(re.fullmatch(pattern, values.get(name, "")), "missing or invalid " + name)
    return values


def render():
    caddy = (BASE / "Caddyfile").read_text() + '\nhttp://:8081 {\n bind 127.0.0.1\n respond /ready 200\n}\n'
    inbound = (ROOT / "packages/core/src/connectors/inbound.ts").read_text()
    limit = re.search(r"export const MAIL_BYTES = (\d+);", inbound)[1]
    compose = (BASE / "compose.yaml").read_text().replace("@MAIL_BYTES@", limit)
    (home / "compose.yaml").write_text(compose.replace("@CADDYFILE_SHA256@", digest(caddy.encode())))
    (home / "Caddyfile").write_text(caddy)
    shutil.copyfile(HERE / "compose.yaml", home / "compose.override.yaml")
    shutil.copyfile(BASE / "weft-disk.sh", home / "weft-disk.sh")
    (home / "weft-disk.sh").chmod(0o700)


def dc(*args, env=None, **options):
    files = ["-f", home / "compose.yaml", "-f", home / "compose.override.yaml"]
    if uid := cfg.get("WEFT_PLUGIN_BROKER_UID"):
        require(uid.isdigit() and 1000 <= int(uid) <= 65528, "invalid WEFT_PLUGIN_BROKER_UID")
        files.extend(["-f", BASE / "compose.plugins.yaml"])
        env = {**(env or {}), "WEFT_PLUGIN_CORE_GID": str(int(uid) + 4)}
    return run("docker", "compose", "-p", "weft", "--env-file", settings, *files, *args,
               env={"WEFT_RELEASE": release, **(env or {})}, **options)


def sql(query, db="weft"):
    return dc("exec", "-T", "db", "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
              "-U", "postgres", "-d", db, input=query.encode()).decode().strip()


def core(command, data=b""):
    global phase
    phase = command
    env = {}
    if command == "provision":
        env.update(WEFT_ADMIN_DATABASE_URL="postgres://postgres:" + cfg["POSTGRES_PASSWORD"] + "@db/postgres",
                   WEFT_DATABASE_NAME="weft")
    elif command != "bootstrap":
        env["WEFT_MIGRATOR_DATABASE_URL"] = "postgres://weft_migrator:" + cfg["WEFT_MIGRATOR_PASSWORD"] + "@db/weft"
    flags = [part for name in env for part in ("-e", name)]
    script = "src/cli.ts" if command in ("provision", "migrate") else "recovery.mjs"
    return dc("run", "--rm", "--no-deps", "-T", "-w", "/srv/weft/packages/core",
              *flags, "offline", "node", script, command, input=data, env=env)


def snapshot():
    return json.loads(core("snapshot"))


def login(enabled):
    mode = "login" if enabled else "nologin"
    sql("".join(f"alter role weft_{role} {mode};" for role in ROLES))


def offline():
    global phase
    phase = "stopping consumers"
    dc("rm", "--stop", "--force", *SERVICES)
    login(False)
    require(sql("select count(*) from pg_stat_activity where datname=current_database() and "
                "pid<>pg_backend_pid() and backend_type='client backend'") == "0", "database still in use")


def objects():
    require(sql("select id from weft.companies") == company, "wrong company")
    result = {}
    for line in sql(OBJECTS).splitlines():
        name, size = line.split("|")
        require(re.fullmatch("[0-9a-f]{64}", name) and name not in result, "invalid object record")
        result[name] = int(size)
    return result


def checked(data, name, size):
    require(len(data) == size and digest(data) == name, "file and record disagree")
    return data


def verify_files():
    for name, size in objects().items():
        path = folder / name
        require(path.is_file() and not path.is_symlink(), "missing file")
        checked(path.read_bytes(), name, size)


def archive_names():
    return sorted(p.name for p in backups.iterdir() if re.fullmatch(company + r"-\d{19}\.weft", p.name)
                  and p.is_file() and not p.is_symlink())


def backup():
    global phase
    phase = "database and files backup"
    name = f"{company}-{time.time_ns()}.weft"
    with tempfile.TemporaryDirectory(dir=home) as tmp:
        dump = Path(tmp) / "database"
        with dump.open("wb") as stream:
            dc("exec", "-T", "db", "pg_dump", "-U", "postgres", "-Fc", "weft", stdout=stream)
        with tempfile.TemporaryFile(dir=tmp) as raw:
            with zipfile.ZipFile(raw, "w") as archive:
                archive.write(dump, "database")
                archive.writestr("release", release)
                archive.writestr("vault", digest(cfg["WEFT_VAULT_KEY"].encode()))
                for obj, size in objects().items():
                    path = folder / obj
                    require(path.is_file() and not path.is_symlink(), "missing file")
                    archive.writestr(obj, checked(path.read_bytes(), obj, size))
            raw.seek(0)
            with publish(backups / name) as out:
                encrypt(key, name, raw, out)
                out.seek(0)
                with tempfile.TemporaryFile(dir=tmp) as check:
                    decrypt(key, name, out, check)
                    with zipfile.ZipFile(check) as archive:
                        require(archive.testzip() is None, "backup readback failed")
    with publish(witness.path.with_suffix(".last")) as out:
        out.write(encode([name, fingerprint(backups / name)]))
    for old in archive_names()[:-keep]:
        (backups / old).unlink()
    print("Backup complete", name[-24:])


def replay(journal):
    core("replay", encode(journal))
    require(snapshot() == journal, "incomplete rights replay")
    require(sql(f"set weft.company_id='{company}'; select count(*) from weft.contacts "
                "where weft.rights_pending(id)") == "0", "rights review pending")


def restore(name, journal):
    global phase
    phase = "archive authentication"
    require(name in archive_names(), "backup unavailable")
    with tempfile.TemporaryFile(dir=home) as raw, (backups / name).open("rb") as source:
        decrypt(key, name, source, raw)
        with zipfile.ZipFile(raw) as archive:
            require(archive.read("release").decode() == release, "use the archived release first")
            require(archive.read("vault").decode() == digest(cfg["WEFT_VAULT_KEY"].encode()), "wrong WEFT_VAULT_KEY")
            phase = "database restore"
            with tempfile.TemporaryFile(dir=home) as dump, archive.open("database") as stream:
                shutil.copyfileobj(stream, dump)
                dump.seek(0)
                dc("exec", "-T", "db", "pg_restore", "--exit-on-error", "--single-transaction",
                   "-U", "postgres", "-d", "weft", stdin=dump)
            core("migrate")
            replay(journal)
            # Materialize only the surviving records. An erased shared object
            # remains only if another record still refers to these bytes.
            for obj, size in objects().items():
                with (folder / obj).open("xb") as out:
                    out.write(checked(archive.read(obj), obj, size))
                    os.fchown(out.fileno(), 1000, 1000)
                    out.flush()
                    os.fsync(out.fileno())
            verify_files()
    with publish(witness.path.with_suffix(".tested")) as out:
        out.write(str(int(time.time())).encode())


def measure():
    global phase
    phase = "disk measurement"
    sql("select weft.manage_disk_budget()")
    run(home / "weft-disk.sh", "measure", "--wait", env={"WEFT_HOME": str(home), "WEFT_RELEASE": release})


def ready(state):
    with publish(home / "ready") as out:
        out.write(encode([owner, state["generation"], release]))


def start():
    global phase
    state, journal = witness.read(sealed=True)
    require((home / "ready").read_bytes() == encode([owner, state["generation"], release]),
            "missing or stale recovery approval")
    offline()
    core("migrate")
    replay(journal)
    verify_files()
    phase = "preparing services"
    dc("up", "--no-start", "--no-deps", *SERVICES)
    measure()
    phase = "starting services"
    witness.write({**state, "sealed": False, "owner": owner})
    try:
        login(True)
        dc("up", "-d", "--wait", "app", "mcp")
        dc("up", "-d", "--wait", "edge")
        dc("up", "-d", "--wait", "work", "retain")
    except BaseException:
        offline()
        witness.certify(owner, snapshot())
        raise
    print("Open")


def fingerprint(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(1024 * 1024):
            checksum.update(block)
    return checksum.hexdigest()


def status():
    record = witness.path.with_suffix(".last")
    last = 0
    if record.exists():
        name, expected = json.loads(record.read_bytes())
        if name in archive_names() and fingerprint(backups / name) == expected:
            last = int(name[-24:-5]) // 10**9
    tested = witness.path.with_suffix(".tested")
    now = time.time()
    print("Release", release, "migration", sql("select max(version) from weft_meta.schema_migrations"),
          "waiting", sql("select count(*) from weft.jobs where state in ('queued','leased','failed')"))
    print("Backup UTC", time.strftime("%FT%TZ", time.gmtime(last)) if last else "never",
          "restore UTC", time.strftime("%FT%TZ", time.gmtime(int(tested.read_text()))) if tested.exists() else "never")
    warning = not 0 <= now - last <= max_age
    if warning:
        print("WARNING backup missing or overdue")
    for label, path in [("Docker", folder), ("scratch", home), ("backup", backups), ("rights", heads)]:
        usage = shutil.disk_usage(path)
        print(label, "free bytes", usage.free)
        if usage.free < usage.total // 10:
            warning = True
            print("WARNING disk nearly full")
    print("Database and objects, cap, alert (bytes)", sql(
        "select database_bytes + files_bytes, cap_bytes, alert_bytes from weft_meta.disk_budget"))
    state, _ = witness.read()
    print("Rights journal", "sealed" if state["sealed"] else "live, final sync required")
    require(not warning, "operator attention required")


def fresh():
    global phase
    phase = "checking isolated target"
    require(not run("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=weft").strip()
            and not run("docker", "volume", "ls", "-q", "--filter", "name=^weft_").strip(),
            "need an empty dedicated Docker host")
    render()
    dc("up", "-d", "--wait", "db")
    core("provision")
    login(False)
    sql("".join(f"alter role weft_{role} password '{cfg['WEFT_' + role.upper() + '_PASSWORD']}';"
                for role in (*ROLES, "migrator")))
    phase = "file store"
    dc("run", "--rm", "--no-deps", "-T", "--user", "0", "--entrypoint", "sh", "retain",
       "-ec", 'cd /var/lib/weft/files; mkdir "$1"; chown node:node "$1" tmp; chmod 700 "$1" tmp',
       "sh", company)


def main():
    global home, settings, keyfile, cfg, key, company, backups, heads, witness, owner, folder
    global release, phase, keep, max_age
    phase = "configuration"
    os.umask(0o077)
    require(os.geteuid() == 0, "root required")
    command = sys.argv[1]
    require(command in ("init", "install", "backup", "seal", "restore", "open", "update", "status", "sync"),
            "unknown command")
    home = private(Path(parameter("WEFT_HOME")), True)
    backups = private(Path(parameter("WEFT_BACKUPS")), True)
    heads = private(Path(parameter("WEFT_HEADS")), True)
    require(len({p.stat().st_dev for p in (home, backups, heads)}) == 3,
            "settings, backups and independent rights head need separate filesystems")
    settings, keyfile = home / "weft.env", home / "backup.key"
    with (heads / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if command == "init":
            initialize()
            return
        cfg = configuration()
        company = cfg["WEFT_COMPANY_ID"]
        key = private(keyfile).read_bytes()
        require(len(key) == 32, "invalid backup.key")
        keep = int(os.getenv("WEFT_KEEP", "14"))
        max_age = int(os.getenv("WEFT_MAX_AGE_HOURS", "30")) * 3600
        require(keep >= 2 and max_age > 0, "invalid WEFT_KEEP or WEFT_MAX_AGE_HOURS")
        ledger = backups / "rights"
        ledger.mkdir(exist_ok=True)
        witness = Witness(heads, private(ledger, True), company, key)
        version = home / "release"
        target = run("git", "-c", f"safe.directory={ROOT}", "-C", ROOT, "rev-parse", "HEAD").decode().strip()
        new = command in ("install", "restore")
        release = target if new else version.read_text().strip()
        require(re.fullmatch("[a-f0-9]{40}", release), "invalid release")
        if new:
            if command == "restore":
                state, journal = witness.read(sealed=True)
            else:
                require(not witness.path.exists(), "existing rights head")
                parameter("WEFT_COMPANY_NAME")
            fresh()
            version.write_text(release)
        phase = "identifying database"
        owner = sql("select system_identifier from pg_control_system()")
        folder = Path(run("docker", "volume", "inspect", "-f", "{{.Mountpoint}}",
                          "weft_file_objects").decode().strip()) / company
        require(folder.is_dir() and not folder.is_symlink() and
                folder.stat().st_dev not in (heads.stat().st_dev, backups.stat().st_dev),
                "check Docker storage and external mounts")
        if command == "status":
            return status()
        if command == "open":
            require(sys.argv[2:] == ["--allow-delivery"] and sys.stdin.isatty(),
                    "human release requires an interactive terminal and --allow-delivery")
            return start()
        if command == "install":
            core("migrate")
            sql("alter role weft_runtime login")
            try:
                core("bootstrap", parameter("WEFT_COMPANY_NAME").encode())
            finally:
                login(False)
            witness.certify(owner, snapshot(), initial=True)
        elif command == "restore":
            restore(company + "-" + sys.argv[2], journal)
        else:
            state, _ = witness.read()
            require(owner == state["owner"], "restored copy cannot certify itself")
            if command == "sync":
                if state["sealed"]:
                    return
                measure()
                return witness.certify(owner, snapshot(), sealed=False)
            was_sealed = state["sealed"]
            offline()
            witness.certify(owner, snapshot())
            if command in ("backup", "update"):
                backup()
            if command == "update":
                release = target
                render()
                core("migrate")
                verify_files()
                version.write_text(release)
        state, journal = witness.read(sealed=True)
        replay(journal)
        verify_files()
        ready(state)
        if command == "backup" and not was_sealed:
            return start()
        print("Closed. Review before opening.")


if __name__ == "__main__":
    try:
        main()
    except Closed as error:
        sys.exit(f"Weft refused: {error}")
    except Exception:
        sys.exit(f"Weft refused during {phase}. Check settings, storage and service health.")

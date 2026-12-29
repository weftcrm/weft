#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""One root-owned Compose project. A failed step prints no words of a child, except those of isolate.sh."""
import base64
import calendar
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
import zipfile
from collections import Counter
from contextlib import contextmanager
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import ec
from storage import Closed, Sealer, Witness, decrypt, digest, encode, publish, require, rights, sweep

HERE = Path(__file__).resolve().parent
BASE = HERE.parent / "test-server"
ROOT = HERE.parents[1]
ROLES = ("runtime", "business", "jobs", "indexer", "assistant")
PASSWORDS = ["POSTGRES_PASSWORD", *[f"WEFT_{role.upper()}_PASSWORD" for role in (*ROLES, "migrator")]]
KEYS = [*PASSWORDS, "WEFT_AUTH_SECRET", "WEFT_EDGE_SECRET", "WEFT_VAULT_KEY"]
# What opens the data and runs the server. A restore empties every other setting,
# because it may still be a way to an outside service. A test knows all of them.
KEPT = {*KEYS, "WEFT_COMPANY_ID", "WEFT_SITE_ADDRESS", "WEFT_EDGE_TLS", "WEFT_POSTGRES_IMAGE",
        "WEFT_VAPID_PUBLIC_KEY", "WEFT_VAPID_PRIVATE_KEY",
        *[f"WEFT_{part}_MEMORY" for part in ("DATABASE", "WEB", "PROCESS", "EDGE")]}
SERVICES = ("edge", "work", "retain", "mcp", "app")
# The first step of a restored copy: the web behind the secret of the console,
# and the erasures, which have no provider setting and no way out.
REVIEW_SERVICES, REVIEW_ROLES = ("app", "edge", "retain"), ("runtime", "business", "jobs")
DRILL_MARK = "Weft recovery drill"
TRUST = "/var/lib/weft-plugin-launcher/trust"
CLEAN = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/root"}
# A row is written before its bytes. Until it is published, no bytes is a
# normal state: the retain process drops the row when the upload never ends.
OBJECTS = """
select encode(sha256,'hex'), byte_size, bool_or(published) from (
 select sha256, byte_size, published_at is not null as published from weft.files
 union all select sha256, byte_size, published_at is not null from weft.quote_prints
 union all select signed_sha256, signed_size, true from weft.quotes where signed_sha256 is not null
 union all select sha256, byte_size, false from weft.file_uploads where signed_quote is not null
) o group by 1, 2
"""
LONG_GAP = 15 * 60
# An address for the public certificates, or the authority of the edge itself.
EDGE_TLS = r"internal|[\w.+-]+@[\w.-]+"
RESUME = "Weft is CLOSED"
ATTENTION = "operator attention required"


def own_words(said):
    """The last line that isolate.sh wrote itself: fixed words, an image or a line number.
    What docker or nft wrote beside it does not begin like this, and stays out."""
    own = re.findall(rb"^isolate: ([ -~]{1,300})", said or b"", re.M)
    return ": " + own[-1].decode() if own else ""


def run(*args, env=None, sink=None, accept=(0,), **options):
    # A child never reads what a person types for this command.
    if "input" not in options:
        options.setdefault("stdin", subprocess.DEVNULL)
    options = {"env": {**CLEAN, **(env or {})}, "stderr": subprocess.DEVNULL,
               "stdout": subprocess.PIPE, **options}
    why = ""
    if sink:
        with subprocess.Popen(args, **options) as process:
            try:
                shutil.copyfileobj(process.stdout, sink, 1024 * 1024)
            except BaseException:
                process.kill()
                raise
        code, output = process.returncode, None
    else:
        result = subprocess.run(args, **options)
        code, output = result.returncode, result.stdout
        why = own_words(result.stderr)
    require(code in accept, "failed during " + phase + why)
    return output


def parameter(name):
    value = os.getenv(name)
    require(value, "missing " + name)
    return value


def device(path):
    return path.stat().st_dev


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
    require(re.fullmatch(EDGE_TLS, tls), "invalid WEFT_EDGE_TLS")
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
    for number, line in enumerate(private(settings).read_text().splitlines(), 1):
        if not line or line.startswith("#"):
            continue
        match = re.fullmatch(r"""([A-Z][A-Z_0-9]*)=([^\s'"#$\x60\\\[\]]*)""", line)
        require(match and match[1].startswith(("WEFT_", "POSTGRES_")),
                f"invalid setting on line {number} of weft.env")
        require(match[1] not in values, f"{match[1]} is twice in weft.env")
        values[match[1]] = match[2]
    for name in KEYS:
        require(re.fullmatch("[0-9a-f]{64}", values.get(name, "")), "missing or invalid " + name)
    for name, pattern in [
        ("WEFT_COMPANY_ID", "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}"),
        ("WEFT_VAPID_PUBLIC_KEY", "B[0-9a-zA-Z_-]{86}"), ("WEFT_VAPID_PRIVATE_KEY", "[0-9a-zA-Z_-]{43}"),
        ("WEFT_SITE_ADDRESS", "[a-z0-9.-]+"), ("WEFT_EDGE_TLS", EDGE_TLS),
        ("WEFT_POSTGRES_IMAGE", r"postgres:(18|19)[.\w-]*(@sha256:[a-f0-9]{64})?"),
    ]:
        require(re.fullmatch(pattern, values.get(name, "")), "missing or invalid " + name)
    return values


def forget_outside():
    """Leaves only what KEPT names in weft.env, and says the names to type again."""
    global cfg
    others = [name for name in cfg if name not in KEPT]
    with publish(settings) as out:
        out.write(re.sub(r"(?m)^([A-Z][A-Z_0-9]*)=.*", lambda line: line[0] if line[1] in KEPT else line[1] + "=",
                         settings.read_text()).encode())
    cfg = configuration()
    return ["Settings left empty in weft.env, because they may reach an outside service. After the review, "
            "type again only the ones you still want: " + " ".join(others)] if others else []


def render():
    ready = '\nhttp://:8081 {\n bind 127.0.0.1\n respond /ready 200\n}\n'
    base = (BASE / "Caddyfile").read_text()
    options, site, _ = base.partition("\n{$WEFT_SITE_ADDRESS} {\n")
    require(site, "the edge file has no site")
    caddy = base + ready
    inbound = (ROOT / "packages/core/src/connectors/inbound.ts").read_text()
    limit = re.search(r"export const MAIL_BYTES = (\d+);", inbound)[1]
    compose = (BASE / "compose.yaml").read_text().replace("@MAIL_BYTES@", limit)
    (home / "compose.yaml").write_text(compose.replace("@CADDYFILE_SHA256@", digest(caddy.encode())))
    (home / "Caddyfile").write_text(caddy)
    (home / "Caddyfile.review").write_text(options + "\n" + (HERE / "review.caddy").read_text() + ready)
    shutil.copyfile(HERE / "compose.yaml", home / "compose.override.yaml")
    shutil.copyfile(BASE / "weft-disk.sh", home / "weft-disk.sh")
    (home / "weft-disk.sh").chmod(0o700)


def prepare():
    """The files of this release, and proof that this Compose understands them."""
    global phase
    render()
    phase = "the check of the Compose files. Install the Docker Compose version named in the guide"
    dc("config", "--quiet")


def dc(*args, env=None, **options):
    files = ["-f", home / "compose.yaml", "-f", home / "compose.override.yaml"]
    # A logical restore clears both settings. A drill reads the original
    # settings unchanged and must never mount the source's physical repository.
    if (cfg.get("WEFT_PITR_IMAGE") or cfg.get("WEFT_PITR_REPO")) and not drill:
        require(re.fullmatch(r"weft-postgres:" + major() + r"-[a-z0-9._-]+", cfg.get("WEFT_PITR_IMAGE", ""))
                and re.fullmatch(r"/[a-zA-Z0-9_-]+(/[a-zA-Z0-9_-]+)+", cfg.get("WEFT_PITR_REPO", "")),
                "need a matching WEFT_PITR_IMAGE and absolute WEFT_PITR_REPO")
        files.extend(["-f", HERE / "pitr/compose.yaml"])
    if uid := cfg.get("WEFT_PLUGIN_BROKER_UID"):
        require(uid.isdigit() and 1000 <= int(uid) <= 65528, "invalid WEFT_PLUGIN_BROKER_UID")
        files.extend(["-f", BASE / "compose.plugins.yaml"])
        env = {**(env or {}), "WEFT_PLUGIN_CORE_GID": str(int(uid) + 4)}
        if "app" in args:
            # The web app mounts it. The operator puts the public keys of signed packages here.
            run("install", "-d", "-m", "755", TRUST)
    return run("docker", "compose", "-p", "weft", "--env-file", settings, *files, *args,
               env={"WEFT_RELEASE": release, **entry(), **(env or {})}, **options)


def entry():
    """The hash of the secret is here only during a review, and the edge follows it."""
    gate = home / "gate"
    if gate.exists():
        return {"WEFT_EDGE_FILE": "Caddyfile.review", "WEFT_GATE": gate.read_text()}
    return {"WEFT_EDGE_FILE": "Caddyfile", "WEFT_GATE": ""}


def close_gate():
    """A new secret for the edge. Only its hash reaches a disk."""
    global phase
    phase = "making the secret of the review"
    secret = secrets.token_urlsafe(24)
    made = dc("run", "--rm", "--no-deps", "-T", "edge", "caddy", "hash-password", "--algorithm", "bcrypt",
              "--bcrypt-cost", "10", input=secret.encode() + b"\n").decode().strip()
    require(re.fullmatch(r"\$2a\$10\$[./0-9A-Za-z]{53}", made), "the edge made no hash")
    with publish(home / "gate") as out:
        out.write(made.encode())
    return secret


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
        if command == "owner":
            env.update(WEFT_AUTH_SECRET=cfg["WEFT_AUTH_SECRET"],
                       WEFT_BASE_URL="https://" + cfg["WEFT_SITE_ADDRESS"])
        env["WEFT_MIGRATOR_DATABASE_URL"] = "postgres://weft_migrator:" + cfg["WEFT_MIGRATOR_PASSWORD"] + "@db/weft"
    flags = [part for name in env for part in ("-e", name)]
    script = "src/cli.ts" if command in ("provision", "migrate") else "recovery.mjs"
    return dc("run", "--rm", "--no-deps", "-T", "-w", "/srv/weft/packages/core",
              *flags, "offline", "node", script, command, input=data, env=env)


def snapshot():
    return json.loads(core("snapshot"))


def login(*allowed):
    sql("".join(f"alter role weft_{role} {'login' if role in allowed else 'nologin'};" for role in ROLES))


def reviewing():
    """The database declares the phase, in the same transaction as the decision."""
    found = sql("select coalesce(obj_description('weft_meta'::regnamespace,'pg_namespace'),'')")
    require(found in ("open", "review"), "the database does not say if this copy is in review")
    return found == "review"


def isolate(*args):
    return run(HERE / "isolate.sh", *args, stderr=subprocess.PIPE)


def isolation():
    """off, unproved or on."""
    return isolate("check").decode().strip()


def offline():
    global phase
    phase = "stopping consumers"
    guard = None
    if (home / "file-source").exists():
        try:
            guard = file_source()
        except (Closed, OSError, ValueError) as error:
            # Always allow sealing an interrupted source for repair.
            print("WARNING", reason(error))
    dc("rm", "--stop", "--force", *SERVICES)
    login()
    for _ in range(20):
        clients = sql("select count(*) from pg_stat_activity where datname=current_database() and "
                      "pid<>pg_backend_pid() and backend_type='client backend'")
        if clients == "0":
            if guard:
                try:
                    save_source(guard, [])
                except OSError:
                    interrupt_coverage()
                    print("WARNING", GAP)
            return
        time.sleep(0.5)
    raise Closed("database still in use")


def objects():
    require(sql("select id from weft.companies") == company, "wrong company")
    result = {}
    for line in sql(OBJECTS).splitlines():
        name, size, published = line.split("|")
        require(re.fullmatch("[0-9a-f]{64}", name) and name not in result, "invalid object record")
        result[name] = int(size), published == "t"
    return result


def checked(data, name, size):
    require(len(data) == size and digest(data) == name, "file and record disagree")
    return data


def stored(name, size, published):
    """The verified bytes, or None for an upload that never ended."""
    path = folder / name
    try:
        require(path.is_file() and not path.is_symlink(), "missing file")
        return checked(path.read_bytes(), name, size)
    except Closed:
        if published:
            raise
        return None


def verify_files():
    for name, (size, published) in objects().items():
        stored(name, size, published)


def archive_names():
    return sorted(p.name for p in backups.iterdir() if re.fullmatch(company + r"-\d{19}\.weft", p.name)
                  and p.is_file() and not p.is_symlink())


def room():
    """Before anything stops. The last archive is the best guess of the next."""
    names = archive_names()
    needed = int(sql("select pg_database_size(current_database())")) + \
        sum(size for name, (size, published) in objects().items() if published or (folder / name).is_file())
    if names:
        needed = min(needed, (backups / names[-1]).stat().st_size * 5 // 4)
    require(shutil.disk_usage(backups).free > needed, "not enough free space for a backup")


def backup():
    global phase
    phase = "database and files backup"
    name = f"{company}-{time.time_ns()}.weft"
    unfinished = 0
    with publish(backups / name) as out:
        sealer = Sealer(key, name, out)
        with zipfile.ZipFile(sealer, "w") as archive:
            archive.writestr("release", release)
            archive.writestr("vault", digest(cfg["WEFT_VAULT_KEY"].encode()))
            archive.writestr("postgres", major())
            with archive.open("database", "w", force_zip64=True) as entry:
                dc("exec", "-T", "db", "pg_dump", "-U", "postgres", "-Fc", "weft", sink=entry)
            for obj, (size, published) in objects().items():
                data = stored(obj, size, published)
                if data is None:
                    unfinished += 1
                else:
                    archive.writestr(obj, data)
        sealer.seal(True)
        out.flush()
        out.seek(0)
        phase = "backup readback"
        with open(os.devnull, "wb") as nowhere:
            decrypt(key, name, out, nowhere)
    with publish(witness.path.with_suffix(".last")) as out:
        out.write(encode([name, fingerprint(backups / name)]))
    others = [old for old in archive_names() if old != name]
    if others and others[-1] > name:
        print("WARNING an older backup has a later date. Check the clock of this machine.")
    for old in others[:-(keep - 1)]:
        (backups / old).unlink()
    if unfinished:
        print(unfinished, "upload(s) that never ended were left out")
    print("Backup complete", name[-24:])


def major():
    return re.match(r"postgres:(\d+)", cfg["WEFT_POSTGRES_IMAGE"])[1]


def unchanged(journal):
    require(rights(snapshot()) == rights(journal), "incomplete rights replay")


def plain(text):
    """What people wrote reaches a root terminal without control characters."""
    return "".join(c if c.isprintable() else "?" for c in str(text))


def report():
    """Only information: a count that fails never decides whether Weft opens."""
    try:
        found = json.loads(core("review"))
    except Exception:
        print("WARNING the waiting work and requests could not be counted")
        return False
    if found["requests"]:
        print(found["requests"], "privacy request(s) wait for a decision. Their data stay held.")
    for kind, count in Counter(item["kind"] for item in found["waiting"]).items():
        print("Waiting:", count, plain(kind))
    for table, count in found["custody"].items():
        print("Without a holder:", count, plain(table))
    if found["open"]:
        waiting = [person for person in found["owners"] if not person["active"]]
        print("IN REVIEW. Not admitted:", len(waiting), "owner(s),", len(found["people"]), "other person(s).")
    return True


def show_notices():
    path = home / "notices"
    for notice in json.loads(path.read_bytes()) if path.exists() else []:
        print("-", plain(notice))


@contextmanager
def opened(name):
    """The whole archive is authentic before a byte of it is used."""
    global phase
    phase = "archive authentication"
    require(name in archive_names(), "backup unavailable")
    # The clear archive and the clear dump stay here together, without a name.
    needed = (backups / name).stat().st_size * 2
    require(shutil.disk_usage(home).free > needed,
            f"not enough free space beside the settings: a restore needs {needed} bytes")
    with tempfile.TemporaryFile(dir=home) as raw:
        with (backups / name).open("rb") as source:
            decrypt(key, name, source, raw)
        with zipfile.ZipFile(raw) as archive:
            require(archive.read("release").decode() == release,
                    "use the archived release first: " + archive.read("release").decode()[:40])
            require(archive.read("vault").decode() == digest(cfg["WEFT_VAULT_KEY"].encode()),
                    "wrong WEFT_VAULT_KEY")
            archived = archive.read("postgres").decode()
            require(archived == major(), "this archive needs PostgreSQL " + archived[:4])
            yield archive


def restore(archive, journal, receipt, notices):
    global phase
    phase = "database restore"
    with tempfile.TemporaryFile(dir=home) as dump, archive.open("database") as stream:
        shutil.copyfileobj(stream, dump)
        dump.seek(0)
        dc("exec", "-T", "db", "pg_restore", "--exit-on-error", "--single-transaction",
           "-U", "postgres", "-d", "weft", stdin=dump)
    core("migrate")
    notices += json.loads(core("replay", encode(journal)))
    unchanged(journal)
    phase = "file restore"
    # Materialize only the surviving records. An erased shared object
    # remains only if another record still refers to these bytes.
    kept = set(archive.namelist())
    for obj, (size, published) in objects().items():
        if obj not in kept:
            require(not published, "missing file in the archive")
            continue
        with (folder / obj).open("xb") as out:
            out.write(checked(archive.read(obj), obj, size))
            os.fchown(out.fileno(), 1000, 1000)
            out.flush()
            os.fsync(out.fileno())
    verify_files()
    # The archive holds no statistics. Without them a page can take many seconds,
    # and autovacuum may not measure these tables before a person opens it.
    phase = "database statistics"
    sql("analyze")
    require(isolation() == "on", "the isolation ended during the restore")
    with publish(home / "notices") as out:
        out.write(encode(notices))
    with publish(tested()) as out:
        out.write(encode(dict(receipt, at=int(time.time()))))
    show_notices()


def tested():
    return (home if drill else heads) / (company + ".tested")


def last_restore():
    """The text, and whether the receipt can be read."""
    if not tested().exists():
        return "never", True
    try:
        found = json.loads(tested().read_bytes())
        return f"{utc(found['at'])} {plain(found['kind'])} of {plain(found['archive'])}", True
    except Exception:
        return "WARNING unreadable receipt", False


def utc(seconds):
    return time.strftime("%FT%TZ", time.gmtime(seconds))


def accept_gap(state, name):
    """A person answers for the decisions nobody can recover."""
    require(sys.stdin.isatty(), "--accept-gap requires an interactive terminal")
    last, now = state["at"], int(time.time())
    print("The source never sealed its rights journal. Last synchronization:", utc(last))
    print("What people decided later is NOT in this copy: erasures, withdrawn consent, STOP,",
          "objections, dismissed users, reduced roles, new passwords, revoked links.")
    answer = input("When did the source stop? UTC, as 2030-01-31T08:15Z. Enter for now: ").strip()
    try:
        # The answer has no seconds, so the whole minute may hold a decision.
        stop = calendar.timegm(time.strptime(answer, "%Y-%m-%dT%H:%MZ")) + 59 if answer else now
    except ValueError:
        raise Closed("use a UTC time as 2030-01-31T08:15Z") from None
    require(last <= stop < now + 60, "the source stopped after its last synchronization and before now")
    stop = max(stop, last + 1)
    interval = f"{utc(last)}/{utc(stop)}"
    print("Not covered:", interval, f"({(stop - last + 59) // 60} minutes, by the time you declared)")
    long = stop - last > LONG_GAP
    if long:
        print("WARNING: this is far longer than a normal interval between two synchronizations.",
              "Ask the people of the company what they decided in it BEFORE you open this copy.")
    require(input("Type the interval to accept it: ").strip() == interval, "interval not accepted")
    if long:
        require(input("Type I WILL CHECK EVERY DECISION OF THIS INTERVAL: ").strip()
                == "I WILL CHECK EVERY DECISION OF THIS INTERVAL", "interval not accepted")
    attempt = dict(id=str(uuid.uuid4()), interval=interval, at=utc(now), serial=state["serial"], archive=name)
    witness.record_gap(attempt)
    return attempt["id"]


def measure():
    global phase
    phase = "disk measurement"
    try:
        take_measure()
    except Exception:
        print("WARNING the disk could not be measured")
        return False
    return True


def take_measure():
    sql("select weft.manage_disk_budget()")
    # 10, 11 and 12 say how full the disk is. The measure itself succeeded.
    run(home / "weft-disk.sh", "measure", "--wait", accept=(0, 10, 11, 12),
        env={"WEFT_HOME": str(home), "WEFT_RELEASE": release})


def approval(state):
    return encode([owner, state["serial"], state["blob"], state["generation"], release])


def approve(state):
    with publish(home / "ready") as out:
        out.write(approval(state))
    unfinished().unlink(missing_ok=True)


def unfinished():
    """Here from the first change of an empty machine until an approval: nobody opened this copy."""
    return home / "unfinished"


def approved(state):
    ready = home / "ready"
    return ready.is_file() and ready.read_bytes() == approval(state)


def gaps():
    """Every accepted interval, with the moment its restore was complete, or None."""
    records = witness.gaps()
    done = {record["completed"]: record["at"] for record in records if "completed" in record}
    return [(record, done.get(record["id"])) for record in records if "id" in record]


def accepted(state):
    return any(done and gap["serial"] == state["serial"] for gap, done in gaps())


def serve(resuming=False):
    """Never more than the phase the database declares."""
    global phase
    phase = "starting services"
    review = reviewing()
    require(review == (home / "gate").exists(), "the edge file is not the one of this phase")
    if review:
        login(*REVIEW_ROLES)
        # The edge normally waits for the assistant service, which stays off.
        for service in REVIEW_SERVICES:
            dc("up", "-d", "--wait", "--no-deps", service)
        print("Open for the review only")
        return

    def launch(env):
        dc("up", "-d", "--wait", "app", "mcp", env=env)
        dc("up", "-d", "--wait", "edge", env=env)
        dc("up", "-d", "--wait", "work", "retain", env=env)

    continuous = bool(cfg.get("WEFT_PITR_REPO"))
    try:
        if continuous:
            # Only explicit open has already prepared stopped containers.
            guard = file_source(prepared=not resuming)
            dc("up", "--no-start", "--no-deps", *PUBLISHERS)
            save_source(guard, publishers(required=True))
        else:
            require_stopped_archive()
    except (Closed, OSError, ValueError):
        print("WARNING", GAP)
        interrupt_coverage()
        continuous = False
    login(*ROLES)
    disabled = {"WEFT_HOLD_PUBLICATIONS": "0"}
    launch(None if continuous else disabled)
    if continuous:
        try:
            if file_source().get("pending"):
                print("WARNING", PENDING)
        except (Closed, OSError, ValueError):
            print("WARNING", GAP)
            interrupt_coverage()
            launch(disabled)
    print("Open")


def live(takeover=False):
    """Unseal first: from here on this database is the only source."""
    global phase
    phase = "writing the witness"
    try:
        witness.certify(owner, snapshot(), sealed=False, takeover=takeover)
    except Exception as error:
        raise Closed(f"{reason(error)}. {RESUME}") from None
    try:
        serve(resuming=not takeover)
    except BaseException as error:
        why = reason(error)
        offline()
        witness.certify(owner, snapshot())
        raise Closed(f"{why}. {RESUME}") from None


def reason(error):
    return str(error) if isinstance(error, Closed) else "failed during " + phase


def start(review):
    global phase
    declared = reviewing()
    require(declared or not review, "this copy has no review to do")
    require(review or not declared, "the review of this restored copy is not closed")
    require(isolation() == "off", "the containers are cut off from every network, run isolate.sh off")
    state, journal = witness.read(newest=True)
    if not accepted(state):
        state, journal = witness.read(sealed=True)
    require(approved(state), "missing or stale recovery approval")
    if cfg.get("WEFT_PITR_REPO"):
        # A previous initialization leaves a marker even when continuity
        # breaks. offline checks it before removal and serve can fall back.
        require_initialized()
    else:
        require_stopped_archive()
    show_notices()
    offline()
    core("migrate")
    unchanged(journal)
    verify_files()
    if review:
        secret = close_gate()
    else:
        (home / "gate").unlink(missing_ok=True)
    phase = "preparing services"
    dc("up", "--no-start", "--no-deps", *(REVIEW_SERVICES if review else SERVICES))
    measure()
    live(takeover=True)
    if review:
        print("The browser asks for a name and a password before every page. Weft shows them only now:")
        print("  name      review")
        print("  password ", secret)
        print("Give them only to the owners. A new open --review makes a new password.")


def pick(question, items):
    """All, none, or some numbers. A wrong answer is asked again."""
    while items:
        answer = input(f"{question} all, none, or numbers as 1 3 5-9 [none]: ").split() or ["none"]
        if answer in (["all"], ["none"]):
            return items if answer == ["all"] else []
        spans = [re.fullmatch(r"(\d{1,9})(?:-(\d{1,9}))?", part) for part in answer]
        if all(spans):
            spans = [(int(span[1]), int(span[2] or span[1])) for span in spans]
            if all(1 <= first <= last <= len(items) for first, last in spans):
                return [item for n, item in enumerate(items, 1) if any(a <= n <= b for a, b in spans)]
        print("No such number.")
    return []


def close_review():
    """The decisions about people and waiting work, then the end of step 1."""
    require(sys.stdin.isatty(), "review requires an interactive terminal")
    require(reviewing(), "no review is open")
    require(json.loads(core("review"))["owner"], "no owner has a complete sign-in in this copy. "
                                                 "The command owner admits one")
    # From here on nothing starts by itself, whatever happens: only the database
    # knows if the decision was written. The list below cannot change any more.
    offline()
    witness.certify(owner, snapshot())
    found = json.loads(core("review"))
    print("Before you go on, repeat in Weft the decisions you rebuilt with the people.")
    show_notices()
    for gap, done in gaps():
        if done:
            print("- Decisions of", gap["interval"], "are not in this copy")
    if found["codes"]:
        print("WARNING", found["codes"], "owner(s) have no recovery codes. The command owner gives new ones.")
    waiting, people = found["waiting"], found["people"]
    if waiting:
        print("This work waited when the backup was made. The source may have done it already.")
    for number, item in enumerate(waiting, 1):
        # The end of the identifier in the database, and nothing that somebody wrote.
        print(f"{number}. {plain(item['kind'])}", item["id"][-12:], (item["at"] or "time unknown")[:19])
    release = pick("Which work may go on?", waiting)
    for number, person in enumerate(people, 1):
        print(f"{number}. {plain(person['name'])} <{plain(person['email'])}>",
              ", ".join(plain(role) for role in person["roles"]) or "no role")
    enter = pick("Who may enter again?", people)
    out = [person for person in [*found["owners"], *people] if person not in enter and not person.get("active")]
    print("Released:", len(release), "of", len(waiting), "- the rest is cancelled for good")
    print("Enter again:", ", ".join(plain(person["name"]) for person in enter) or "nobody")
    print("Dismissed, owners included:", ", ".join(plain(person["name"]) for person in out) or "nobody")
    require(input("Type CLOSE THE REVIEW: ").strip() == "CLOSE THE REVIEW", "the review stays open")
    core("close", encode(dict(shown=[item["id"] for item in waiting], release=[item["id"] for item in release],
                              enter=[person["id"] for person in enter])))
    (home / "notices").unlink(missing_ok=True)
    witness.certify(owner, snapshot())
    print("The review is closed.")


def renew_owner(state):
    """A new sign-in for one owner. In a review nobody enters in another way."""
    require(sys.stdin.isatty(), "owner requires an interactive terminal")
    owners = json.loads(core("review"))["owners"]
    site = "https://" + cfg["WEFT_SITE_ADDRESS"]
    for person in owners:
        print("-", plain(person["name"]), f"<{plain(person['email'])}>",
              "active" if person["active"] else "NOT ADMITTED")
    print("The old password, authenticator, recovery codes and sessions of the owner you name stop now.")
    nobody = not any(person["active"] for person in owners)
    if nobody:
        print("Is none of them still an owner? Then type NEW OWNER: a new person becomes the owner.")
    answer = input("Type the email address of one owner: ").strip()
    if nobody and answer == "NEW OWNER":
        code = json.loads(core("setup"))
        print("Give this code only to the new owner. The page is", site + "/setup")
        print(code)
    else:
        person = next((person for person in owners if person["email"] == answer), None)
        require(person, "nothing changed")
        link = json.loads(core("owner", encode(dict(owner=person["id"]))))
        print("Give this link only to that person. It works once, for 24 hours:")
        print(link)
    print("Weft wrote this step in its history. Clear this terminal.")
    # A later loss must not bring the old sign-in back.
    if owner == state["owner"]:
        witness.certify(owner, snapshot(), sealed=state["sealed"])


# The way on from every state of a machine. Each line counts when all its marks
# are there. A line that ends with "then" goes on to the next one that counts.
NEXT = [
    ("unread", "check the original mounts of WEFT_HOME, WEFT_BACKUPS and WEFT_HEADS, or repair what "
               "Weft refused, then status. Make nothing new"),
    ("blind", "connect the genuine witness and its journal, then status. Never make new ones"),
    ("half present", "empty unfinished, then"),
    ("bare history uncut", "isolate.sh on, then"),
    ("bare drill", "restore --drill"),
    ("bare history unsealed", "restore a backup made after the command seal on the source, "
                              "or use --accept-gap when the source is lost"),
    ("bare history", "restore. Nobody opened a copy on this machine"),
    ("bare", "install. Nobody opened a copy on this machine"),
    ("unnamed", "write the commit of the running release in WEFT_HOME/release, then status"),
    ("drill", "copy the receipt to the source, then empty"),
    ("asleep", "weft up -d --wait db, with the helper of the guide, then status"),
    ("overtaken", "find the source: it wrote decisions after this restore. "
                  "Nobody ever opened this copy, so empty and a new restore lose nothing"),
    ("cut running", "isolate.sh off, then status"),
    ("cut", "isolate.sh off, then"),
    ("running review", "owner for every owner who may enter, then review"),
    ("running", "nothing, Weft is open"),
    ("old", "update, then"),
    ("stale", "seal, then"),
    ("review", "open --review"),
    ("", "open --allow-delivery"),
]


def marks():
    """What this machine says now, in the words of NEXT."""
    there, history = present(), not witness.blank()
    services = set(dc("ps", "--services", "--status", "running").decode().split()) if there else set()
    named, awake = recorded(), "db" in services
    state = sealed = None
    try:
        state, _ = witness.read(newest=True)
        sealed, _ = witness.read(sealed=True)
    except Closed:
        pass
    legible = awake and named and not drill
    if legible:
        identify()
    # An installation counts from its first witness, before its approval too.
    mine = state and named and not drill and (not awake or owner == state["owner"])
    half = unfinished().exists() and not mine and "app" not in services
    bare, cut = half or not there, isolation()
    found = dict(drill=drill, history=history, present=there, half=half, bare=bare, unnamed=not named,
                 asleep=not awake, unsealed=not sealed, uncut=cut != "on", cut=cut != "off",
                 blind=not state and (history or drill or not bare))
    if legible and state and not half:
        review, ready = reviewing(), approved(state)
        old = mine and not review and target != named
        found.update(review=review, old=old, stale=not ready and not old, overtaken=not mine and not ready,
                     running=mine and services >= set(REVIEW_SERVICES if review else SERVICES))
    return {mark for mark, here in found.items() if here}


def way(found):
    words = []
    for needed, step in NEXT:
        if found.issuperset(needed.split()):
            words.append(step)
            if not step.endswith("then"):
                return " ".join(words)


def next_step():
    """The command that goes on from here, by what the machine says now."""
    try:
        return way(marks())
    except Exception:
        return "repair what stopped, then status. Delete nothing"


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
    now = time.time()
    print("Release", release, "migration", sql("select max(version) from weft_meta.schema_migrations"),
          "PostgreSQL", major())
    active = dc("ps", "--services", "--status", "running").decode().split()
    print("Services", " ".join(sorted(active)) if "app" in active else "Weft is closed")
    warning = not report()
    show_notices()
    receipt, readable = last_restore()
    warning |= not readable
    print("Last tested restore UTC", receipt)
    if drill:
        print("This is a recovery drill. It never opens.")
        require(readable, ATTENTION)
        return
    if cfg.get("WEFT_PITR_REPO"):
        try:
            require(not file_source(invalidate=False).get("pending"), PENDING)
        except (Closed, OSError, ValueError) as error:
            warning = True
            print("WARNING", reason(error))
    print("Backup UTC", utc(last) if last else "never")
    if not 0 <= now - last <= max_age:
        warning = True
        print("WARNING backup missing or overdue")
    for label, path in [("Docker", folder), ("scratch", home), ("backup", backups), ("rights", heads)]:
        usage = shutil.disk_usage(path)
        print(label, "free bytes", usage.free)
        if usage.free < usage.total // 10:
            warning = True
            print("WARNING disk nearly full")
    print("Database and objects, cap, alert (bytes)", sql(
        "select database_bytes + files_bytes, cap_bytes, alert_bytes from weft_meta.disk_budget"))
    state, _ = witness.read(newest=True)
    print("Rights journal", "sealed" if state["sealed"] else "live, last synchronization", utc(state["at"]))
    if not state["sealed"] and not 0 <= now - state["at"] <= max_sync:
        warning = True
        print("WARNING rights synchronization overdue: a disaster now would lose recent decisions")
    for gap, done in gaps():
        print("Restored on " + done if done else "Tried on " + gap["at"] + ", never completed,",
              "without the decisions of", gap["interval"], "from archive", gap["archive"][-24:] + ".",
              "A person declared when the source stopped.")
    require(not warning, ATTENTION)


PROJECT = "label=com.docker.compose.project=weft"


def empty(name):
    """Removes this project from this machine, once what it needs to come back is proven."""
    global phase
    require(sys.stdin.isatty(), "empty requires an interactive terminal")
    state = None
    if not unfinished().exists():
        state, _ = witness.read(newest=True)
        with opened(name):
            print("Archive", name, "is complete and opens with this key.")
        if name != archive_names()[-1]:
            print("WARNING a newer archive exists")
    phase = "listing this project"
    require(not run("docker", "ps", "-q", "--filter", PROJECT, "--filter",
                    "label=com.docker.compose.service=app").strip(), "Weft is open here. Run seal first")
    if state:
        print("Witness", "sealed" if state["sealed"] else "NOT SEALED: the last decisions of the source may be lost",
              utc(state["at"]))
    found = []
    for kind, names in [("container", "{{.Names}}"), ("volume", "{{.Name}}"), ("network", "{{.Name}}")]:
        listed = run("docker", kind, "ls", *(["-a"] if kind == "container" else []),
                     "--filter", PROJECT, "--format", names).decode().split()
        found += [(kind, item) for item in listed]
    require(found, "nothing of Weft is on this machine")
    for item in found:
        print("-", *item)
    print("This deletes the database and the files of this machine for good.")
    if state:
        print("What was written after", utc(int(name[-24:-5]) // 10**9), "is only here.")
    else:
        print("The restore or install here never ended, and nobody opened this copy.")
    host = os.uname().nodename
    require(input(f"Type the name of this machine, {host}: ").strip() == host, "nothing was removed")
    phase = "removing this project"
    for kind, item in found:
        run("docker", kind, "rm", *(["-f"] if kind == "container" else []), item)
    for left in ("ready", "gate", "notices", "unfinished", "file-source"):
        (home / left).unlink(missing_ok=True)
    print("Empty. Keep weft.env and backup.key for the next restore.")


def recorded():
    """The release this copy runs, also while an update goes on, or None."""
    path = home / "release"
    found = re.fullmatch(r"([a-f0-9]{40})\n?", path.read_text()) if path.is_file() else None
    return found and found[1]


def record():
    with publish(home / "release") as out:
        out.write(release.encode())


def present():
    return bool(run("docker", "ps", "-aq", "--filter", PROJECT).strip()
                or run("docker", "volume", "ls", "-q", "--filter", "name=^weft_").strip())


def fresh(copy=False):
    """An empty database. For a copy, cut off before its first process starts."""
    global phase
    phase = "checking isolated target"
    require(not present(), "need an empty dedicated Docker host, see the command empty")
    prepare()
    for left in ("ready", "gate"):
        (home / left).unlink(missing_ok=True)
    unfinished().touch()
    emptied = forget_outside() if copy and not drill else []
    if copy:
        # Compose makes the networks here, and the rules need their names.
        phase = "the isolation of the new networks"
        dc("up", "--no-start", "db")
        isolate("on", "weft-app:" + release)
        require(isolation() == "on", "the containers of this copy are not cut off")
    phase = "database start"
    dc("up", "-d", "--wait", "db")
    core("provision")
    if drill:
        # The database itself says it, so no other setting can open this copy.
        sql(f"comment on database weft is '{DRILL_MARK}'")
    login()
    sql("".join(f"alter role weft_{role} password '{cfg['WEFT_' + role.upper() + '_PASSWORD']}';"
                for role in (*ROLES, "migrator")))
    phase = "file store"
    dc("run", "--rm", "--no-deps", "-T", "--user", "0", "--cap-add", "CHOWN", "--cap-add", "FOWNER",
       "--entrypoint", "sh", "retain",
       "-ec", 'cd /var/lib/weft/files; mkdir "$1"; chown node:node "$1" tmp; chmod 700 "$1" tmp',
       "sh", company)
    return emptied


def secured(copy=False):
    """Stop, seal, copy. When any of it fails, a source that was open opens again."""
    state, _ = witness.read(newest=True)
    if copy:
        room()
    try:
        offline()
        witness.certify(owner, snapshot())
        if copy:
            backup()
    except BaseException as error:
        if state["sealed"]:
            raise
        why = reason(error)
        live()
        raise Closed(why + ". Weft is open again, and this command did not finish") from None
    return not state["sealed"]


def wait_for(lock, seconds):
    until = time.monotonic() + seconds
    while True:
        try:
            return fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            require(time.monotonic() < until, "another Weft command is still running, try again later")
            time.sleep(min(1, seconds))


def number(name, default, least):
    value = os.getenv(name, str(default))
    require(value.isdigit() and int(value) >= least, "invalid " + name)
    return int(value)


COMMANDS = {"files-stop": 0, "files-init": 0, "files": 0, "files-expire": 0,
            "init": 0, "install": 0, "backup": 0, "seal": 0, "restore": 1, "open": 1, "review": 0,
            "owner": 0, "update": 0, "status": 0, "sync": 0, "empty": 1}


PUBLISHERS = ("app", "work", "retain")
GAP = ("file coverage interrupted. Preserve the old archive and key. For a short stop, "
       "seal, files-stop, files-init --defer with a fresh repository and key, then open and run files")
PENDING = "file archive initialized but coverage pending, run files after opening"


def require_stopped_archive():
    require(not (folder / ".archive").exists() and not (home / "file-source").exists(),
            "run files-stop before opening without continuous archiving")


def publishers(required=False):
    ids = dc("ps", "--all", "--quiet", *PUBLISHERS).decode().split()
    if not ids and not required:
        return []
    require(len(ids) == len(PUBLISHERS), GAP)
    # Never request the environment as output. It includes credentials.
    template = ('{{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} '
                '{{index .Config.Labels "org.weft.file-handoff"}} '
                '{{range .Config.Env}}{{if eq . "WEFT_HOLD_PUBLICATIONS=1"}}yes{{end}}{{end}}')
    actual = run("docker", "inspect", "--format", template, *ids).decode().splitlines()
    require(set(actual) == {f"{name} weft-app:{release} 1 yes" for name in PUBLISHERS}, GAP)
    return sorted(ids)


def save_source(guard, ids):
    with publish(home / "file-source") as out:
        out.write(encode(dict(guard, writers=ids)))


def source_identity(state):
    hold = folder / ".archive"
    require(hold.is_dir() and not hold.is_symlink() and hold.stat().st_uid == 1000, GAP)
    return dict(system=owner, company=company, repo=cfg.get("WEFT_PITR_REPO"),
                inode=hold.stat().st_ino, epoch=state.get("file_epoch", state["generation"]))


def interrupt_coverage():
    # A missing marker already blocks files, including on database-only hosts.
    # Even if the marker is unwritable, unhooked containers cannot pass inspection.
    try:
        if (home / "file-source").exists():
            with publish(home / "file-source") as out:
                out.write(b'{}')
    except OSError:
        print("WARNING could not record the interruption, check the settings disk")


def require_initialized():
    path = home / "file-source"
    require(path.is_file(), "continuous files not initialized, seal and run files-init")
    return path


def file_source(prepared=False, invalidate=True):
    path = require_initialized()
    state, _ = witness.read(newest=True)
    # A recreated container has a new identity even after its overlay returns.
    # A normal stop checks those identities before removing the containers.
    try:
        guard = json.loads(path.read_bytes())
        require(isinstance(guard, dict) and "writers" in guard and source_identity(state) ==
                {k: v for k, v in guard.items() if k not in ("writers", "pending")}, GAP)
        require(guard["writers"] == ([] if prepared else publishers()), GAP)
    except (Closed, OSError, ValueError):
        if invalidate:
            interrupt_coverage()
        raise Closed(GAP) from None
    return guard


@contextmanager
def file_lock(command):
    # Always take this lock first. Neither sync nor backup ever waits on it.
    if drill or command in ("sync", "status", "backup"):
        yield
        return
    with (heads / ".files-lock").open("a") as lock:
        wait_for(lock, number("WEFT_WAIT_SECONDS", 600, 0))
        yield


def check_handoffs(hold, repair=False):
    """Only on a sealed source. Never put back a name after an erasure."""
    from file_archive import HASH, checked_copy

    require(hold.is_dir() and not hold.is_symlink(), "invalid handoff directory")
    rows = objects()
    paths = list(hold.iterdir())
    for path in paths:
        require(re.fullmatch(HASH + r"\.[0-9a-f-]{36}", path.name), "invalid handoff entry")
        name = path.name[:64]
        if name not in rows:
            continue
        size, published = rows[name]
        live = folder / name
        if repair:
            if published and not live.exists():
                checked_copy(path, name, size)
                os.link(path, live, follow_symlinks=False)
                fd = os.open(folder, os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
                print("WARNING recovered a missing published file from its handoff")
        else:
            try:
                checked_copy(live, name, size)
            except (OSError, Closed):
                raise Closed("handoff may be the only copy, recover the live file before files-stop") from None
    return paths


def file_archive(command, state, lock, defer=False):
    from file_archive import Archive, inventory, mounted

    global phase
    phase = "continuous file archive"
    hold, stage = folder / ".archive", home / ".file-readback"
    if command == "files-stop":
        require(state["sealed"] and not publishers_present(), "seal before files-stop")
        paths = check_handoffs(hold) if hold.exists() else []
        (home / "file-source").unlink(missing_ok=True)
        if hold.exists():
            for path in paths:
                path.unlink()
            hold.rmdir()
        if stage.exists():
            shutil.rmtree(stage)
        print("File coverage ended. Keep the archived interval and its key together.")
        return
    require(cfg.get("WEFT_PITR_REPO"), "enable continuous archiving first")
    initial = command == "files-init"
    if initial:
        require(state["sealed"] and release == target and not publishers_present(),
                "update and seal before starting file coverage")
        require(not (home / "file-source").exists(), "run files-stop before starting a new interval")
        if not hold.exists():
            hold.mkdir(mode=0o700)
            os.chown(hold, 1000, 1000)
        guard = source_identity(state)
    else:
        guard = file_source()
        require(command == "files" or not guard.get("pending"), PENDING)
    if state["sealed"] and command != "files-expire":
        require(not publishers_present(), "seal before repairing file handoffs")
        check_handoffs(hold, repair=True)

    # Keep lifecycle changes out, but release the operator during all scans.
    fcntl.flock(lock, fcntl.LOCK_UN)

    def validate(read=False):
        wait_for(lock, number("WEFT_WAIT_SECONDS", 600, 0))
        try:
            if initial:
                require(not publishers_present() and guard == source_identity(witness.read(sealed=True)[0]), GAP)
            else:
                file_source()
            if read:
                return inventory(sql, OBJECTS, company)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)

    repo = Path(cfg["WEFT_PITR_REPO"])
    destination = private(repo.with_name(repo.name + "-files"), True)
    password = private(home / "files.key")
    with mounted(destination, (folder, home, backups, heads)) as fd:
        archive = Archive(Path(f"/proc/self/fd/{fd}"), password, fd)
        sweep(archive.path)
        config = archive.path / "restic/config"
        pending = guard.get("pending")
        if pending:
            require(pending == fingerprint(config), "wrong prepared file archive")
        if stage.exists():
            shutil.rmtree(stage)
        try:
            if command == "files-expire":
                report = dc("exec", "-T", "-u", "postgres", "db", "weft-pgbackrest", "info")
                validate()
                result = archive.expire(stage, owner, report)
            else:
                if defer:
                    archive.prepare()
                    guard["pending"] = fingerprint(config)
                else:
                    result = archive.advance(stage, folder, hold, lambda: validate(True), owner,
                                             initial, validate, prepared=bool(pending))
                if initial or pending:
                    wait_for(lock, number("WEFT_WAIT_SECONDS", 600, 0))
                    try:
                        if initial:
                            save_source(guard, [])
                        else:
                            # A nightly backup can recreate the publishers
                            # during readback. Keep the newly verified IDs.
                            guard = file_source()
                            require(guard.pop("pending", None) == pending, GAP)
                            save_source(guard, guard["writers"])
                    finally:
                        fcntl.flock(lock, fcntl.LOCK_UN)
                if defer:
                    print(PENDING)
                    return
            print(json.dumps(result))
            require(not result.get("missing_live"), "file archive verified using handoff, "
                    "published source file missing, seal and run files to repair")
        finally:
            if stage.exists():
                shutil.rmtree(stage)


def publishers_present():
    return dc("ps", "--all", "--quiet", *PUBLISHERS).strip()


def identify():
    global phase, owner, folder
    phase = "identifying database"
    # Physical replay preserves system_identifier. A dedicated installation
    # starts on timeline one. Even a promoted copy must not certify this source.
    require(sql("select case when pg_is_in_recovery() then 1 "
                "when (pg_stat_file('WEFT_PHYSICAL_DRILL', true)).size is not null then 1 "
                "when left(pg_walfile_name(pg_current_wal_insert_lsn()),8) <> '00000001' then 1 "
                "else 0 end") == "0", "a physical recovery copy cannot serve as the source")
    owner = sql("select system_identifier from pg_control_system()")
    folder = Path(run("docker", "volume", "inspect", "-f", "{{.Mountpoint}}",
                      "weft_file_objects").decode().strip()) / company
    require(folder.is_dir() and not folder.is_symlink() and (drill or
            device(folder) not in (device(heads), device(backups))),
            "check Docker storage and external mounts")
    require(drill or sql("select coalesce(shobj_description(oid,'pg_database'),'') from pg_database "
                         "where datname=current_database()") != DRILL_MARK,
            "this is a recovery drill, it never opens")


def main():
    """status says the way on also when it stops before it can read the state."""
    global begun
    begun = False
    try:
        operate()
    except BaseException:
        if sys.argv[1:2] == ["status"] and not begun:
            print("Next:", way({"unread"}), file=sys.stderr)
        raise


def operate():
    global begun, home, settings, keyfile, cfg, key, company, backups, heads, witness
    global release, target, phase, keep, max_age, max_sync, drill
    phase = "configuration"
    os.umask(0o077)
    require(os.geteuid() == 0, "root required")
    command, *options = sys.argv[1:] or [""]
    require(command in COMMANDS, "unknown command, use one of " + " ".join(COMMANDS))
    # A drill reads the three places and writes only in its own.
    drill = bool(os.getenv("WEFT_DRILL"))
    gap = command == "restore" and "--accept-gap" in options
    defer = command == "files-init" and options == ["--defer"]
    require(len(options) == COMMANDS[command] + (gap or defer or (drill and command == "restore")),
            "wrong options for " + command)
    require(drill == ("--drill" in options) or command != "restore", "a drill needs WEFT_DRILL and --drill")
    require(not drill or (command in ("restore", "status", "empty") and not gap),
            "this is a recovery drill, it never opens")
    home = private(Path(parameter("WEFT_HOME")), True)
    backups = private(Path(parameter("WEFT_BACKUPS")), True)
    heads = private(Path(parameter("WEFT_HEADS")), True)
    require(drill or len({device(p) for p in (home, backups, heads)}) == 3,
            "settings, backups and independent rights head need separate filesystems")
    settings, keyfile = home / "weft.env", home / "backup.key"
    if drill:
        inputs, home = (home, backups, heads), private(Path(parameter("WEFT_DRILL")), True)
        require(not any(home == p or p in home.parents or home in p.parents for p in inputs),
                "WEFT_DRILL needs its own directory")
    with file_lock(command), ((home if drill else heads) / ".lock").open("a") as lock:
        wait_for(lock, number("WEFT_WAIT_SECONDS", 600, 0))
        # A stopped command unwinds: partial files go, an open source reopens.
        signal.signal(signal.SIGTERM, lambda *_: sys.exit("Weft was stopped"))
        if command == "init":
            initialize()
            return
        ledger = backups / "rights"
        if drill:
            sweep(home)
        else:
            ledger.mkdir(exist_ok=True)
            sweep(home, backups, heads, private(ledger, True))
        cfg = configuration()
        company = cfg["WEFT_COMPANY_ID"]
        key = private(keyfile).read_bytes()
        require(len(key) == 32, "invalid backup.key")
        keep = number("WEFT_KEEP", 14, 2)
        max_age = number("WEFT_MAX_AGE_HOURS", 30, 1) * 3600
        max_sync = number("WEFT_MAX_SYNC_MINUTES", 15, 1) * 60
        witness = Witness(heads, ledger, company, key)
        target = run("git", "-c", f"safe.directory={ROOT}", "-C", ROOT, "rev-parse", "HEAD").decode().strip()
        release = target
        require(re.fullmatch("[a-f0-9]{40}", target), "invalid release")
        begun = True
        try:
            if command not in ("install", "restore", "empty"):
                require(recorded(), "missing or invalid WEFT_HOME/release")
                release = recorded()
            work(command, options, gap, lock)
        except BaseException:
            print("Next:", next_step(), file=sys.stderr)
            raise
        if command == "status":
            print("Next:", next_step())


def work(command, options, gap, lock):
    global release, phase
    if command == "empty":
        return empty(f"{company}-{options[0]}")
    if command == "install":
        require(witness.blank(), "existing rights history")
        parameter("WEFT_COMPANY_NAME")
        fresh()
        record()
        identify()
        core("migrate")
        sql("alter role weft_runtime login")
        try:
            core("bootstrap", parameter("WEFT_COMPANY_NAME").encode())
            sql("comment on schema weft_meta is 'open'")
        finally:
            login()
        witness.certify(owner, snapshot(), initial=True)
    elif command == "restore":
        name = f"{company}-{options[0]}"
        require(isolation() == "on", "the containers may reach other machines, run isolate.sh on")
        state, journal = witness.read(newest=drill or gap)
        attempt = None
        if gap and not state["sealed"]:
            attempt = accept_gap(state, name)
        elif not drill:
            state, journal = witness.read(sealed=True)
        with opened(name) as archive:
            notices = fresh(copy=True)
            record()
            identify()
            restore(archive, journal, dict(archive=options[0], kind="drill" if drill else "restore"), notices)
        report()
        if drill:
            unfinished().unlink()
            print("Drill passed. This copy stays closed. Copy", tested(),
                  "to WEFT_HEADS of the source, then empty this machine.")
            return
        if attempt:
            witness.record_gap(dict(completed=attempt, at=utc(time.time())))
        approve(state)
        print("Closed. Next:", next_step())
        return
    else:
        identify()
    if command == "status":
        return status()
    if command == "open":
        require(options[0] in ("--review", "--allow-delivery") and sys.stdin.isatty(),
                "human release requires an interactive terminal and --review or --allow-delivery")
        return start(options[0] == "--review")
    if command != "install":
        state, _ = witness.read(newest=True)
        if command == "owner":
            renew_owner(state)
            if owner != state["owner"] or not state["sealed"]:
                return
        else:
            require(owner == state["owner"], "restored copy cannot certify itself")
        if command in ("files-init", "files", "files-expire", "files-stop"):
            return file_archive(command, state, lock, defer=bool(options))
        if command == "sync":
            if state["sealed"]:
                return
            witness.certify(owner, snapshot(), sealed=False)
            require(measure(), "the rights are synchronized, and the disk was not measured")
            return
        require(command != "update" or not reviewing(), "close the review of this copy before an update")
        if command == "review":
            close_review()
        elif command != "owner":
            was_open = secured(copy=command in ("backup", "update"))
        if command == "backup" and was_open:
            live()
            report()
            return
        if command == "update":
            release = target
            prepare()
            core("migrate")
            record()
    state, journal = witness.read(sealed=True)
    unchanged(journal)
    verify_files()
    approve(state)
    report()
    print("Closed. Next:", next_step())


if __name__ == "__main__":
    try:
        main()
    except Closed as error:
        sys.exit(f"Weft refused: {error}")
    except Exception:
        sys.exit(f"Weft refused during {phase}. Check settings, storage and service health.")

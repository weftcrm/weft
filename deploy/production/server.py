#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""One root-owned Compose project. A failed step never prints what a child said."""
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
SERVICES = ("edge", "work", "retain", "mcp", "app")
# The first step of a restored copy: the web, with the two logins it needs.
REVIEW_SERVICES, REVIEW_ROLES = ("app", "edge"), ("runtime", "business")
DRILL_MARK = "Weft recovery drill"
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
RESUME = "Weft is CLOSED. Repair the cause, then run seal and open again"


def run(*args, env=None, sink=None, accept=(0,), **options):
    # A child never reads what a person types for this command.
    if "input" not in options:
        options.setdefault("stdin", subprocess.DEVNULL)
    options = {"env": {**CLEAN, **(env or {})}, "stderr": subprocess.DEVNULL,
               "stdout": subprocess.PIPE, **options}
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
    require(code in accept, "failed during " + phase)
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
    """A restored copy whose owner has not closed the review. The database says it."""
    return sql("select not has_function_privilege('weft_business',"
               "'weft.team_reactivate_person(uuid,uuid)','execute')") == "t"


def offline():
    global phase
    phase = "stopping consumers"
    dc("rm", "--stop", "--force", *SERVICES)
    login()
    for _ in range(20):
        clients = sql("select count(*) from pg_stat_activity where datname=current_database() and "
                      "pid<>pg_backend_pid() and backend_type='client backend'")
        if clients == "0":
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
    for item in found["waiting"]:
        print("Waiting:", item["count"], plain(item["kind"]))
    if found["open"]:
        print("REVIEW OPEN: only the owners may enter.", len(found["people"]), "person(s) are suspended.")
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


def restore(archive, journal, receipt):
    global phase
    phase = "database restore"
    with tempfile.TemporaryFile(dir=home) as dump, archive.open("database") as stream:
        shutil.copyfileobj(stream, dump)
        dump.seek(0)
        dc("exec", "-T", "db", "pg_restore", "--exit-on-error", "--single-transaction",
           "-U", "postgres", "-d", "weft", stdin=dump)
    core("migrate")
    notices = json.loads(core("replay", encode(journal)))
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
    with publish(home / "notices") as out:
        out.write(encode(notices))
    with publish(tested()) as out:
        out.write(encode(dict(receipt, at=int(time.time()))))
    show_notices()


def tested():
    return (home if drill else heads) / (company + ".tested")


def last_restore():
    if not tested().exists():
        return "never"
    try:
        found = json.loads(tested().read_bytes())
        return f"{utc(found['at'])} {plain(found['kind'])} of {plain(found['archive'])}"
    except Exception:
        return "unreadable receipt"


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


def gaps():
    """Every accepted interval, with the moment its restore was complete, or None."""
    records = witness.gaps()
    done = {record["completed"]: record["at"] for record in records if "completed" in record}
    return [(record, done.get(record["id"])) for record in records if "id" in record]


def accepted(state):
    return any(done and gap["serial"] == state["serial"] for gap, done in gaps())


def serve():
    global phase
    phase = "starting services"
    if reviewing():
        login(*REVIEW_ROLES)
        # The edge normally waits for the assistant service, which stays off.
        for service in REVIEW_SERVICES:
            dc("up", "-d", "--wait", "--no-deps", service)
        print("Open for the owners only")
        return
    login(*ROLES)
    dc("up", "-d", "--wait", "app", "mcp")
    dc("up", "-d", "--wait", "edge")
    dc("up", "-d", "--wait", "work", "retain")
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
        serve()
    except BaseException as error:
        why = reason(error)
        offline()
        witness.certify(owner, snapshot())
        raise Closed(f"{why}. {RESUME}") from None


def reason(error):
    return str(error) if isinstance(error, Closed) else "failed during " + phase


def start(review):
    global phase
    require(reviewing() or not review, "this copy has no review to do, use open --allow-delivery")
    require(review or not reviewing(), "the review of this restored copy is not closed. "
                                       "Use open --review, then review")
    state, journal = witness.read(newest=True)
    if not accepted(state):
        state, journal = witness.read(sealed=True)
    ready = home / "ready"
    require(ready.is_file() and ready.read_bytes() == approval(state),
            "missing or stale recovery approval, run seal or restore again")
    show_notices()
    offline()
    core("migrate")
    unchanged(journal)
    verify_files()
    phase = "preparing services"
    dc("up", "--no-start", "--no-deps", *(REVIEW_SERVICES if review else SERVICES))
    measure()
    live(takeover=True)


def choose(question, allowed, default):
    answer = input(f"{question} [{default}]: ").strip().lower() or default
    require(answer in allowed, "answer " + " or ".join(allowed))
    return answer


def close_review():
    """The owner's decisions about people and waiting work, then the end of step 1."""
    require(sys.stdin.isatty(), "review requires an interactive terminal")
    require(reviewing(), "no review is open")
    found = json.loads(core("review"))
    require(found["owner"], "no owner has a complete sign-in in this copy. Use open --review, "
                            "and the command owner when an owner cannot sign in")
    print("Before you go on, repeat in Weft the decisions you rebuilt with the people.")
    show_notices()
    for gap, done in gaps():
        if done:
            print("- Decisions of", gap["interval"], "are not in this copy")
    if found["codes"]:
        print("WARNING", found["codes"], "owner(s) have no recovery codes. The command owner gives new ones.")
    release = []
    if found["waiting"]:
        print("This work waited when the backup was made. The source may have done it already.")
    for item in found["waiting"]:
        if choose(f"{item['count']} {plain(item['kind'])}: cancel or release?",
                  ("cancel", "release"), "cancel") == "release":
            release.append(item["kind"])
    people = found["people"]
    for index, person in enumerate(people, 1):
        print(f"{index}. {plain(person['name'])} <{plain(person['email'])}>",
              ", ".join(plain(role) for role in person["roles"]) or "no role")
    enter = []
    if people:
        answer = input("Who may enter again? all, nobody, or numbers as 1 3 [nobody]: ").split() or ["nobody"]
        if answer == ["all"]:
            enter = people
        elif answer != ["nobody"]:
            require(all(n.isdecimal() and 1 <= int(n) <= len(people) for n in answer), "no such person")
            enter = [people[int(n) - 1] for n in answer]
    print("Enter again:", ", ".join(plain(person["name"]) for person in enter) or "nobody")
    print("Released:", ", ".join(plain(kind) for kind in release) or "nothing", "- the rest is cancelled for good")
    require(input("Type CLOSE THE REVIEW: ").strip() == "CLOSE THE REVIEW", "the review stays open")
    was_open = secured()
    try:
        core("close", encode(dict(release=release, enter=[person["id"] for person in enter])))
    except BaseException as error:
        why = reason(error)
        if was_open:
            live()
        raise Closed(why + ". The review stays open, run review again") from None
    (home / "notices").unlink(missing_ok=True)
    witness.certify(owner, snapshot())
    print("The review is closed. Weft opens for everybody with open --allow-delivery.")


def renew_owner(state):
    """A new sign-in for an owner, or the way in for a new one when nobody is left."""
    require(sys.stdin.isatty(), "owner requires an interactive terminal")
    owners = json.loads(core("review"))["owners"]
    site = "https://" + cfg["WEFT_SITE_ADDRESS"]
    if owners:
        for index, person in enumerate(owners, 1):
            print(f"{index}. {plain(person['name'])} <{plain(person['email'])}>")
        answer = input("Which owner needs a new sign-in? Number: ").strip()
        require(answer.isdecimal() and 1 <= int(answer) <= len(owners), "no such owner")
        person = owners[int(answer) - 1]
        print("The old password, authenticator, recovery codes and sessions of this person stop now.")
        require(input("Type the email address of this owner: ").strip() == person["email"], "nothing changed")
        link = json.loads(core("owner", encode(dict(owner=person["id"]))))
        print("Give this link only to that person. It works once, for 24 hours:")
        print(link)
    else:
        print("No active owner is left. A NEW person becomes the owner. A removed one stays removed.")
        require(input("Type NEW OWNER: ").strip() == "NEW OWNER", "nothing changed")
        code = json.loads(core("setup"))
        print("Give this code only to the new owner. The page is", site + "/setup")
        print(code)
    print("Weft wrote this step in its history. Clear this terminal.")
    # A later loss must not bring the old sign-in back.
    if owner == state["owner"]:
        witness.certify(owner, snapshot(), sealed=state["sealed"])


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
    print("Last tested restore UTC", last_restore())
    if drill:
        print("This is a recovery drill. It never opens.")
        return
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
    require(not warning, "operator attention required")


PROJECT = "label=com.docker.compose.project=weft"


def empty(name):
    """Removes this project from this machine, once what it needs to come back is proven."""
    global phase
    require(sys.stdin.isatty(), "empty requires an interactive terminal")
    state, _ = witness.read(newest=True)
    with opened(name):
        print("Archive", name, "is complete and opens with this key.")
    if name != archive_names()[-1]:
        print("WARNING a newer archive exists")
    phase = "listing this project"
    require(not run("docker", "ps", "-q", "--filter", PROJECT, "--filter",
                    "label=com.docker.compose.service=app").strip(), "Weft is open here. Run seal first")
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
    print("This deletes the database and the files of this machine for good. "
          "What was written after", utc(int(name[-24:-5]) // 10**9), "is only here.")
    host = os.uname().nodename
    require(input(f"Type the name of this machine, {host}: ").strip() == host, "nothing was removed")
    phase = "removing this project"
    for kind, item in found:
        run("docker", kind, "rm", *(["-f"] if kind == "container" else []), item)
    print("Empty. Keep weft.env and backup.key for the next restore.")


def fresh():
    global phase
    phase = "checking isolated target"
    require(not run("docker", "ps", "-aq", "--filter", PROJECT).strip()
            and not run("docker", "volume", "ls", "-q", "--filter", "name=^weft_").strip(),
            "need an empty dedicated Docker host, see the command empty")
    render()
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


COMMANDS = {"init": 0, "install": 0, "backup": 0, "seal": 0, "restore": 1, "open": 1, "review": 0,
            "owner": 0, "update": 0, "status": 0, "sync": 0, "empty": 1}


def main():
    global home, settings, keyfile, cfg, key, company, backups, heads, witness, owner, folder
    global release, phase, keep, max_age, max_sync, drill
    phase = "configuration"
    os.umask(0o077)
    require(os.geteuid() == 0, "root required")
    command, *options = sys.argv[1:] or [""]
    require(command in COMMANDS, "unknown command, use one of " + " ".join(COMMANDS))
    # A drill reads the three places and writes only in its own.
    drill = bool(os.getenv("WEFT_DRILL"))
    gap = command == "restore" and "--accept-gap" in options
    require(len(options) == COMMANDS[command] + (gap or (drill and command == "restore")),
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
    with ((home if drill else heads) / ".lock").open("a") as lock:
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
        version = home / "release"
        target = run("git", "-c", f"safe.directory={ROOT}", "-C", ROOT, "rev-parse", "HEAD").decode().strip()
        release = target if command in ("install", "restore", "empty") else version.read_text().strip()
        require(re.fullmatch("[a-f0-9]{40}", release), "invalid release")

        def identify():
            global phase, owner, folder
            phase = "identifying database"
            owner = sql("select system_identifier from pg_control_system()")
            folder = Path(run("docker", "volume", "inspect", "-f", "{{.Mountpoint}}",
                              "weft_file_objects").decode().strip()) / company
            require(folder.is_dir() and not folder.is_symlink() and (drill or
                    device(folder) not in (device(heads), device(backups))),
                    "check Docker storage and external mounts")
            require(drill or sql("select coalesce(shobj_description(oid,'pg_database'),'') from pg_database "
                                 "where datname=current_database()") != DRILL_MARK,
                    "this is a recovery drill, it never opens")

        if command == "empty":
            return empty(f"{company}-{options[0]}")
        if command == "install":
            require(not witness.path.exists() and not witness.journals(), "existing rights history")
            parameter("WEFT_COMPANY_NAME")
            fresh()
            version.write_text(release)
            identify()
            core("migrate")
            sql("alter role weft_runtime login")
            try:
                core("bootstrap", parameter("WEFT_COMPANY_NAME").encode())
            finally:
                login()
            witness.certify(owner, snapshot(), initial=True)
        elif command == "restore":
            name = f"{company}-{options[0]}"
            state, journal = witness.read(newest=drill or gap)
            attempt = None
            if gap and not state["sealed"]:
                attempt = accept_gap(state, name)
            elif not drill:
                state, journal = witness.read(sealed=True)
            with opened(name) as archive:
                fresh()
                version.write_text(release)
                identify()
                restore(archive, journal, dict(archive=options[0], kind="drill" if drill else "restore"))
            report()
            if drill:
                print("Drill passed. This copy stays closed. Copy", tested(),
                      "to WEFT_HEADS of the source, then empty this machine.")
                return
            if attempt:
                witness.record_gap(dict(completed=attempt, at=utc(time.time())))
            approve(state)
            print("Closed. Go on with open --review.")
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
                render()
                core("migrate")
                version.write_text(release)
        state, journal = witness.read(sealed=True)
        unchanged(journal)
        verify_files()
        approve(state)
        report()
        print("Closed")


if __name__ == "__main__":
    try:
        main()
    except Closed as error:
        sys.exit(f"Weft refused: {error}")
    except Exception:
        sys.exit(f"Weft refused during {phase}. Check settings, storage and service health.")

# SPDX-License-Identifier: AGPL-3.0-only
"""Run inside a fresh networkless runner. Never invoke a login flow."""
import asyncio
import os
import secrets
import ssl
import subprocess
import sys
import time
from contextlib import suppress
from pathlib import Path

from cryptography.exceptions import InvalidTag

from gateway import client_hello
from runner import Job, Store, signed_in
from store import HOME, prepare


async def check_sni():
    ctx = ssl.create_default_context()
    outgoing = ssl.MemoryBIO()
    client = ctx.wrap_bio(ssl.MemoryBIO(), outgoing, server_hostname="auth.openai.com")
    with suppress(ssl.SSLWantReadError):
        client.do_handshake()
    hello = outgoing.read()
    for host in ("auth.openai.com", "accounts.google.com"):
        reader = asyncio.StreamReader()
        reader.feed_data(hello)
        reader.feed_eof()
        try:
            assert await client_hello(reader, host) == hello
            assert host == "auth.openai.com"
        except ValueError:
            assert host == "accounts.google.com"


def check_storage(store):
    path = store.root / secrets.token_hex(32)
    other = store.root / secrets.token_hex(32)
    prepare(HOME)
    file = HOME / "private"
    file.write_bytes(b"synthetic-profile")
    (HOME / "symlink").symlink_to("/storage.key")
    store.save(path, "generation")
    assert b"synthetic-profile" not in path.read_bytes()
    prepare(HOME)
    stamp = path.stat().st_mtime_ns
    assert store.load(path) == "generation" and file.read_bytes() == b"synthetic-profile"
    assert not (HOME / "symlink").is_symlink() and path.stat().st_mtime_ns == stamp
    other.write_bytes(path.read_bytes())
    try:
        store.load(other)
        raise AssertionError("profile substitution")
    except InvalidTag:
        other.unlink()
    old = time.time() - store.lifetime - 1
    os.utime(path, (old, old))
    store.purge()
    assert not path.exists()


async def check(provider):
    prepare(HOME)
    job = Job(provider, {"directory": secrets.token_hex(32)}, Store(provider))
    async with asyncio.timeout(25):
        rc, output = await job.invoke("status")
    if signed_in(provider, rc, output):
        raise SystemExit("empty home reported a connected account")
    if provider == "Grok":
        assert rc == 0 and b"You are not authenticated." in output
        subprocess.run([sys.executable, "-B", "-c", """
import os
import threading
from isolate import threads_only

threads_only()
thread = threading.Thread(target=lambda: None)
thread.start()
thread.join()
try:
    if os.fork() == 0:
        os._exit(1)
except PermissionError:
    pass
else:
    raise AssertionError("child process permitted")
"""], user=65534, group=65534, extra_groups=[], check=True)
    elif rc != 1:
        raise SystemExit(f"{provider} unexpected signed-out status {rc}")
    await check_sni()
    check_storage(job.store)
    print(provider, "empty profile, signed out", rc)


if __name__ == "__main__":
    assert not list(Path("/session").iterdir())
    asyncio.run(check(sys.argv[1]))

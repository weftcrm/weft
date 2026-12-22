# SPDX-License-Identifier: AGPL-3.0-only
"""Run inside a fresh networkless runner. Never invoke a login flow."""
import asyncio
import os
import secrets
import ssl
import subprocess
import sys
import time
from unittest.mock import patch, Mock
from contextlib import suppress
from pathlib import Path

from cryptography.exceptions import InvalidTag

from gateway import tunnel
from runner import Job, Store, signed_in
from store import HOME, prepare


async def check_tunnel():
    # Exercise CONNECT and the real TLS parser. Only the test override resolves
    # claude.ai to 10.0.0.1. Observe all dial attempts without sending packets.
    loop = asyncio.get_running_loop()
    for sni, public in (("example.com", False), ("claude.ai", False), ("claude.ai", True)):
        outgoing = ssl.MemoryBIO()
        client = ssl.create_default_context().wrap_bio(
            ssl.MemoryBIO(), outgoing, server_hostname=sni)
        with suppress(ssl.SSLWantReadError):
            client.do_handshake()
        reader = asyncio.StreamReader()
        reader.feed_data(b"CONNECT claude.ai:443 HTTP/1.1\r\n\r\n" + outgoing.read())
        reader.feed_eof()
        writer = Mock()
        with (patch.object(loop, "getaddrinfo", wraps=loop.getaddrinfo) as dns,
              patch.object(asyncio, "open_connection", side_effect=ConnectionRefusedError) as dial):
            if public:
                dns.return_value = [(None, None, None, None, ("1.1.1.1", 443))]
            await tunnel("Claude", reader, writer)
            writer.write.assert_called_once_with(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            writer.close.assert_called_once()
            if sni != "claude.ai":
                dns.assert_not_awaited()
            else:
                dns.assert_awaited_once()
                if not public:
                    answers = await loop.getaddrinfo("claude.ai", 443)
                    assert {a[4][0] for a in answers} == {"10.0.0.1"}
            if public:
                dial.assert_awaited_once_with("1.1.1.1", 443)
            else:
                dial.assert_not_awaited()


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
    marker = path.with_suffix(".removed")
    marker.touch()
    os.utime(marker, (old, old))
    store.save(path, "generation", preserve_activity=True)
    store.purge()
    assert not path.exists() and marker.exists()
    os.utime(marker, (old - 86400, old - 86400))
    store.purge()
    assert not marker.exists()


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
    check_storage(job.store)
    print(provider, "empty profile, signed out", rc)


if __name__ == "__main__":
    if sys.argv[1] == "tunnel":
        asyncio.run(check_tunnel())
        sys.exit(0)
    assert not list(Path("/session").iterdir())
    asyncio.run(check(sys.argv[1]))

# SPDX-License-Identifier: AGPL-3.0-only
"""Run inside a fresh networkless runner. Never invoke a login flow."""
import asyncio
import secrets
import sys
from pathlib import Path

from runner import Job, Store, signed_in
from store import HOME, prepare


async def check(provider):
    prepare(HOME)
    job = Job(provider, {"directory": secrets.token_hex(32)}, Store(provider))
    async with asyncio.timeout(25):
        rc, output = await job.invoke("status")
    if signed_in(provider, rc, output):
        raise SystemExit("empty home reported a connected account")
    if provider == "Grok":
        assert rc == 0 and b"You are not authenticated." in output
    elif rc != 1:
        raise SystemExit(f"{provider} unexpected signed-out status {rc}")
    print(provider, "empty profile, signed out", rc)


if __name__ == "__main__":
    assert not list(Path("/session").iterdir())
    asyncio.run(check(sys.argv[1]))

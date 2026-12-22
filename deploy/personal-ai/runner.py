# SPDX-License-Identifier: AGPL-3.0-only
"""One PID namespace per program. PID 1 admits one profile at a time."""
import asyncio
import json
import os
import re
import secrets
import signal
import sys
from contextlib import suppress
from pathlib import Path

from protocol import LIMITS, PROGRAMS, PROMPT, bridge, challenge, valid
from store import HOME, TEMP, WORK, Store, clear, prepare

AVAILABLE = {"state": "available"}
UNAVAILABLE = {"state": "unavailable"}
PIPE = asyncio.subprocess.PIPE


def signed_in(provider, rc, output):
    if rc != 0:
        return False
    if provider == "Grok":
        # Public 1.0.116 treats "whoami" as a prompt. Even signed-out
        # "models" exits zero. Accept only the explicit account message.
        return bool(re.search(rb"(?m)^You are logged in with [^\r\n]+\.\s*$", output))
    return PROGRAMS[provider]["statusVerified"]


async def stop_tree(process):
    # Private PID namespace. Never rely on process groups (setsid survives).
    if os.getpid() != 1:
        raise RuntimeError("private PID namespace required")
    with suppress(ProcessLookupError):
        os.kill(-1, signal.SIGKILL)
    while process.returncode is None:
        await asyncio.sleep(0.01)
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0] == 0:
                os.kill(-1, signal.SIGKILL)
                await asyncio.sleep(0.01)
        except ChildProcessError:
            return


class Job:
    def __init__(self, provider, request, store):
        self.provider = provider
        self.program = PROGRAMS[provider]
        self.request = request
        self.store = store
        self.path = store.root / request["directory"]
        self.ready = asyncio.get_running_loop().create_future()
        self.attempt = self.details = self.process = None
        self.connections = set()
        self.remaining = LIMITS["outputBytes"]
        self.cancelled = False

    async def proxy(self, reader, writer):
        task = asyncio.current_task()
        if len(self.connections) >= 16:
            writer.close()
            return
        self.connections.add(task)
        try:
            remote = await asyncio.open_unix_connection("/bus/" + self.provider + ".proxy")
            await bridge((reader, writer), remote)
        except Exception:
            pass
        finally:
            writer.close()
            self.connections.discard(task)

    def resume(self, attempt, code):
        if not self.attempt or not secrets.compare_digest(self.attempt, attempt):
            return UNAVAILABLE
        self.attempt = None
        if code:
            if self.details is None and self.process:
                self.process.stdin.write(code.encode() + b"\n")
                return AVAILABLE
            return UNAVAILABLE
        if not self.details:
            return UNAVAILABLE
        result, self.details = self.details, None
        if result["manual"]:
            self.attempt = secrets.token_urlsafe(24)
            result["next"] = self.attempt
        return result

    async def invoke(self, action):
        prepare(WORK, TEMP)
        proxy = "http://127.0.0.1:8123"
        env = dict(HOME=str(HOME), TMPDIR=str(TEMP), PATH="/programs", LANG="C.UTF-8",
                   NO_COLOR="1", TERM="dumb", HTTPS_PROXY=proxy, https_proxy=proxy,
                   HTTP_PROXY=proxy, http_proxy=proxy, DISABLE_AUTOUPDATER="1",
                   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   CLAUDE_CODE_DISABLE_AUTO_MEMORY="1")
        if self.cancelled:
            raise asyncio.CancelledError
        async with await asyncio.start_server(self.proxy, "127.0.0.1", 8123):
            process = self.process = await asyncio.create_subprocess_exec(
                sys.executable, "-I", "-B", "/service/isolate.py",
                "/programs/" + self.program["program"], *self.program[action],
                stdin=PIPE, stdout=PIPE, stderr=asyncio.subprocess.STDOUT,
                user=65534, group=65534, extra_groups=[], env=env, cwd=WORK, umask=0o077)
            try:
                if self.cancelled:
                    raise asyncio.CancelledError
                if action == "ask":
                    process.stdin.write(PROMPT.encode() + b"\n")
                if action != "remoteConnect":
                    process.stdin.close()
                output = bytearray()
                while chunk := await process.stdout.read(4096):
                    self.remaining -= len(chunk)
                    if self.remaining < 0:
                        raise ValueError("output overflow")
                    output.extend(chunk)
                    if action == "remoteConnect" and not self.ready.done():
                        self.details = challenge(self.provider, output)
                        if self.details:
                            self.attempt = secrets.token_urlsafe(24)
                            self.ready.set_result({"login": self.attempt})
                rc = await process.wait()
                if rc == 125:
                    raise RuntimeError("sandbox unavailable")
                return rc, bytes(output)
            finally:
                self.process = self.attempt = self.details = None
                await stop_tree(process)
                for task in list(self.connections):
                    task.cancel()
                await asyncio.gather(*self.connections, return_exceptions=True)

    async def execute(self):
        op = self.request["operation"]
        prepare(HOME)
        if op == "disconnect":
            if self.path.is_file():
                self.store.load(self.path)
                await self.invoke("disconnect")
            return AVAILABLE
        if op == "connect":
            rc, _ = await self.invoke("remoteConnect")
            if rc:
                return UNAVAILABLE
            generation = secrets.token_hex(16)
        else:
            generation = self.store.load(self.path)
        if op == "probe" and self.request["generation"] != generation:
            return UNAVAILABLE
        if not signed_in(self.provider, *await self.invoke("status")):
            return AVAILABLE
        result = dict(state="connected", generation=generation)
        if op == "probe":
            rc, output = await self.invoke("ask")
            answer = json.loads(output)
            if rc or answer.get("is_error") or answer.get("result") != "OK":
                return UNAVAILABLE
            result["answer"] = "OK"
        if op != "status" and not self.cancelled:
            self.store.save(self.path, generation)
        return result

    async def run(self):
        result = UNAVAILABLE
        try:
            async with asyncio.timeout(28):
                result = await self.execute()
        except (Exception, asyncio.CancelledError):
            pass
        finally:
            clear(HOME, WORK, TEMP)
            if not self.ready.done():
                self.ready.set_result(result)


class Runner:
    def __init__(self, provider):
        self.provider = provider
        self.store = Store(provider)
        self.active = None
        self.lock = asyncio.Lock()

    async def dispatch(self, body, attempt):
        path = self.store.root / body["directory"]
        op = body["operation"]
        if attempt:
            if self.active and path == self.active.path:
                job = self.active
                result = job.resume(attempt, body["code"])
                if body["code"] and result == AVAILABLE:
                    await asyncio.shield(job.task)
                    if not path.is_file():
                        return UNAVAILABLE
                return result
            return UNAVAILABLE
        revoked = path.with_suffix(".removed")
        if op == "disconnect":
            revoked.touch()
            if self.active and self.active.path == path:
                self.active.cancelled = True
                if self.active.process and not self.active.task.cancelling():
                    self.active.task.cancel()
        elif not os.access("/programs/" + PROGRAMS[self.provider]["program"], os.X_OK):
            return UNAVAILABLE
        elif revoked.exists():
            return UNAVAILABLE
        elif op == "probe" and not PROGRAMS[self.provider]["toolsDisabled"]:
            return UNAVAILABLE
        elif op == "status" and not path.exists():
            return AVAILABLE
        async with self.lock:
            if self.active:
                await asyncio.shield(self.active.task)
            self.store.expire(path)
            if op != "disconnect" and revoked.exists():
                return UNAVAILABLE
            if op in ("status", "probe", "disconnect") and not path.is_file():
                return AVAILABLE
            job = self.active = Job(self.provider, body, self.store)
            job.task = asyncio.create_task(job.run())
            result = await asyncio.shield(job.ready)
            if op == "disconnect":
                path.unlink(missing_ok=True)
                return AVAILABLE
            return result

    async def serve(self, reader, writer):
        try:
            async with asyncio.timeout(29):
                body, attempt = json.loads(await reader.readline())
                if valid(body, attempt) and body["provider"] == self.provider:
                    result = await self.dispatch(body, attempt)
                    writer.write(json.dumps(result).encode() + b"\n")
                    await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def run(self):
        clear(HOME, WORK, TEMP)
        socket = Path("/bus", self.provider)
        socket.unlink(missing_ok=True)
        async with await asyncio.start_unix_server(self.serve, socket):
            while True:
                self.store.purge()
                await asyncio.sleep(3600)


if __name__ == "__main__":
    if os.getpid() != 1 or os.listdir("/sys/class/net") != ["lo"]:
        raise RuntimeError("private namespaces required")
    os.umask(0o077)
    asyncio.run(Runner(sys.argv[1]).run())

# SPDX-License-Identifier: AGPL-3.0-only
"""Each PID 1 runs either short operations or one interactive login at a time."""
import asyncio
import fcntl
import json
import os
import re
import secrets
import signal
import sys
from contextlib import asynccontextmanager, contextmanager, suppress
from pathlib import Path

from questions import CANDIDATES, RENEWAL, STATED, TRIALS, destinations, filtered, profile, receipt, word
from protocol import ASK_SECONDS, FRAME, LIMITS, PROGRAMS, PROMPT, bridge, challenge, valid
from store import HOME, TEMP, WORK, Store, clear, prepare

AVAILABLE = {"state": "available"}
UNAVAILABLE = {"state": "unavailable"}
BUSY = {"state": "busy"}
PENDING = {"state": "pending"}
# A stored profile that no longer signs in. Settings offers to connect again.
EXPIRED = {"state": "available", "expired": True}
# Why the filter did not release a reply.
FILTER = {"private answer": "held", "unsafe answer": "held", "unreadable answer": "unreadable",
          "oversized answer": "long", "profile too large": "server", "program error": "ended"}
BUS = Path("/bus")
EVENTS = Path("/sys/fs/cgroup/pids.events")
PIPE = asyncio.subprocess.PIPE


def signed_in(provider, rc, output):
    if rc != 0:
        return False
    if provider == "Grok":
        # Public 1.0.116 treats "whoami" as a prompt. Even signed-out
        # "models" exits zero. Accept only the explicit account message.
        return bool(re.search(rb"(?m)^You are logged in with [^\r\n]+\.\s*$", output))
    return PROGRAMS[provider]["statusVerified"]


def denied_threads():
    # How often the kernel refused a thread of this container (cgroup v2).
    with suppress(OSError):
        if found := re.search(r"(?m)^max (\d+)$", EVENTS.read_text()):
            return int(found[1])
    return 0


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
        self.submitted = False
        self.redemption = None
        self.hosts = None
        self.observed = set()
        self.refused = set()
        # Connections closed without a host name to report.
        self.unnamed = 0
        self.denied = denied_threads()
        self.errors = b""
        # Why a sent question has no answer, from a closed list.
        self.reason = None
        self.returned = False

    async def proxy(self, reader, writer):
        task = asyncio.current_task()
        if len(self.connections) >= 16:
            self.unnamed += 1
            writer.close()
            return
        self.connections.add(task)
        try:
            header = b""
            if self.hosts is not None:
                self.unnamed += 1
                header = await reader.readuntil(b"\r\n\r\n")
                # A host name has at most 253 characters. Longer is refused unrecorded.
                match = re.fullmatch(rb"CONNECT ([a-z0-9.-]{1,253}):443 HTTP/1\.[01]",
                                     header.split(b"\r\n", 1)[0])
                if not match:
                    return
                self.unnamed -= 1
                if (host := match[1].decode()) not in self.hosts:
                    # Names only, for the operator of a local trial.
                    if len(self.refused) < 16:
                        self.refused.add(host)
                    return
                self.observed.add(host)
            remote = await asyncio.open_unix_connection("/bus/" + self.provider + ".proxy")
            remote[1].write(header)
            await bridge((reader, writer), remote)
        except Exception:
            pass
        finally:
            writer.close()
            self.connections.discard(task)

    def resume(self, code):
        self.attempt = None
        self.redemption.cancel()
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

    def cancel(self):
        self.cancelled = True
        # Never interrupt spawn or process-tree cleanup.
        if self.process and not self.task.cancelling():
            self.task.cancel()

    async def read_output(self, stream, transcript):
        data = bytearray()
        while chunk := await stream.read(4096):
            self.remaining -= len(chunk)
            if self.remaining < 0:
                raise ValueError("output overflow")
            data.extend(chunk)
            if transcript is not None and not self.ready.done():
                transcript.extend(chunk)
                self.details = challenge(self.provider, transcript)
                if self.details:
                    self.attempt = secrets.token_urlsafe(24)
                    self.redemption = asyncio.get_running_loop().call_later(28, self.cancel)
                    self.ready.set_result({"login": self.attempt})
        return bytes(data)

    async def invoke(self, action):
        # A previous invocation must never leave a daemon or zombie behind.
        if any(pid.isdigit() and pid != "1" for pid in os.listdir("/proc")):
            raise RuntimeError("unclean PID namespace")
        prepare(WORK, TEMP, uid=self.store.uid)
        proxy = "http://127.0.0.1:8123"
        env = dict(HOME=str(HOME), TMPDIR=str(TEMP), PATH="/programs", LANG="C.UTF-8",
                   NO_COLOR="1", TERM="dumb", HTTPS_PROXY=proxy, https_proxy=proxy,
                   HTTP_PROXY=proxy, http_proxy=proxy, DISABLE_AUTOUPDATER="1",
                   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1", GROK_TELEMETRY_ENABLED="0",
                   # Codex starts one worker for each processor of the host.
                   TOKIO_WORKER_THREADS="2",
                   CLAUDE_CODE_DISABLE_AUTO_MEMORY="1")
        if self.cancelled:
            raise asyncio.CancelledError
        async with await asyncio.start_server(self.proxy, "127.0.0.1", 8123):
            process = self.process = await asyncio.create_subprocess_exec(
                sys.executable, "-I", "-B", "/service/isolate.py",
                "/programs/" + self.program["program"], *self.program[action],
                stdin=PIPE, stdout=PIPE, stderr=PIPE,
                user=self.store.uid, group=self.store.uid, extra_groups=[], env=env, cwd=WORK, umask=0o077)
            try:
                if self.cancelled:
                    raise asyncio.CancelledError
                if action == "ask":
                    process.stdin.write(self.request.get("prompt", PROMPT).encode() + b"\n")
                    self.submitted = self.request["operation"] == "ask"
                if action != "remoteConnect":
                    process.stdin.close()
                transcript = bytearray() if action == "remoteConnect" else None
                async with asyncio.TaskGroup() as group:
                    stdout = group.create_task(self.read_output(process.stdout, transcript))
                    stderr = group.create_task(self.read_output(process.stderr, transcript))
                rc = await process.wait()
                if rc == 125:
                    raise RuntimeError("sandbox unavailable")
                if action != "ask":
                    return rc, stdout.result() + stderr.result()
                self.errors = stderr.result()
                return rc, stdout.result()
            finally:
                self.process = None
                await stop_tree(process)
                for task in list(self.connections):
                    task.cancel()
                await asyncio.gather(*self.connections, return_exceptions=True)

    @asynccontextmanager
    async def profile_access(self):
        # Serialize trusted refreshes for one account across supervisors. Byte-range
        # locks need no per-account files and vanish on exit. One job per PID 1.
        with (BUS / "refresh").open("a") as lock:
            while True:
                if self.cancelled:
                    raise asyncio.CancelledError
                try:
                    fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, int(self.path.name[:15], 16))
                    break
                except BlockingIOError:
                    await asyncio.sleep(.02)
            yield

    async def refresh(self):
        op = self.request["operation"]
        prepare(HOME, uid=self.store.uid)
        if op == "disconnect":
            if self.path.is_file():
                self.store.load(self.path)
                await self.invoke("disconnect")
            return AVAILABLE
        if op == "connect":
            rc, _ = await self.invoke("remoteConnect")
            if rc or self.attempt or self.cancelled:
                return UNAVAILABLE
            generation = secrets.token_hex(16)
        else:
            generation = self.store.load(self.path)
        if op in ("ask", "probe") and self.request["generation"] != generation:
            return UNAVAILABLE
        # A device flow can complete without an open HTTP request.
        # Its follow-up status still has the ordinary invocation deadline.
        async with asyncio.timeout(28 if op == "connect" else None):
            if not signed_in(self.provider, *await self.invoke("status")):
                return EXPIRED if op == "status" else AVAILABLE
        result = dict(state="connected", generation=generation)
        if op == "status":
            result["questions"] = bool(destinations(self.provider))
        if op == "ask":
            if self.cancelled or self.path.with_suffix(".removed").exists():
                return UNAVAILABLE
            # Never persist changes made after writing the question to stdin.
            self.store.save(self.path, generation, preserve_activity=True)
            return result
        if op == "probe":
            rc, output = await self.invoke("ask")
            answer = json.loads(output)
            if rc or answer.get("is_error") or answer.get("result") != "OK":
                return UNAVAILABLE
            result["answer"] = "OK"
        if self.cancelled or self.path.with_suffix(".removed").exists():
            return UNAVAILABLE
        self.store.save(self.path, generation, preserve_activity=op == "status")
        return result

    def failed(self, reason):
        # Only a local trial gets a reason, from a closed list. Never the answer.
        return dict(reason=reason, hosts=sorted(self.observed), refused=sorted(self.refused),
                    unnamed=self.unnamed)

    def stopped(self, rc):
        # Why the program ended with an error. First what the program states
        # itself, then what this supervisor saw. Never a guess.
        if rc < 0:
            # Killed by a signal, for example when the memory is full.
            return "threads" if denied_threads() > self.denied else "server"
        for reason, message in STATED.get(self.provider, {}).items():
            # Without a permitted CONNECT the provider cannot have answered.
            if message.search(self.errors) and (self.observed or reason == "turns"):
                return reason
        if self.refused & RENEWAL.get(self.provider, set()):
            return "host"
        if denied_threads() > self.denied:
            return "threads"
        # The proxy is the only way out, so no permitted CONNECT means that
        # the question never left. One such CONNECT proves only an attempt.
        return "ended" if self.observed else "start"

    def broken(self):
        # A fault of this supervisor. The program explains it only while it runs.
        if not self.returned:
            if denied_threads() > self.denied:
                return "threads"
            if self.remaining < 0:
                return "output"
        return "server"

    async def verdict(self, rc, output, before):
        if self.cancelled or self.path.with_suffix(".removed").exists():
            return self.failed("signin")
        if rc:
            return self.failed(self.stopped(rc))
        try:
            answer = await asyncio.to_thread(
                filtered, self.provider, output, self.request["maxOutputBytes"], before,
                self.request["prompt"])
        except ValueError as error:
            reason = FILTER.get(str(error), "server")
            # Too long for the challenge code is only another wrong answer.
            return self.failed("answer" if reason == "long" else reason)
        reply = word(answer)
        if reply == "FAIL":
            return self.failed("tool")
        if reply != self.request["trial"]:
            return self.failed("answer")
        if not self.observed:
            return self.failed("nohost")
        if self.provider not in TRIALS:
            return dict(matched=True)
        return dict(hosts=sorted(self.observed), refused=sorted(self.refused), unnamed=self.unnamed,
                    receipt=receipt(self.provider, self.observed))

    async def execute(self):
        async with self.profile_access():
            if self.request["operation"] != "disconnect" and self.path.with_suffix(".removed").exists():
                return UNAVAILABLE
            result = await self.refresh()
        trial = self.request.get("trial")
        if self.request["operation"] != "ask" or result["state"] != "connected":
            return self.failed("signin") if trial else result
        self.hosts = CANDIDATES[self.provider] if trial else destinations(self.provider)
        if not self.hosts or self.path.with_suffix(".removed").exists():
            return self.failed("signin") if trial else UNAVAILABLE
        # The profile comparison is CPU-bound. Run it off the event loop, so a
        # disconnect or a deadline still reaches this supervisor while it runs.
        before = await asyncio.to_thread(lambda: list(profile()))
        rc, output = await self.invoke("ask")
        self.returned = True
        if trial:
            return await self.verdict(rc, output, before)
        if rc:
            self.reason = self.stopped(rc)
        if rc or self.cancelled or self.path.with_suffix(".removed").exists():
            return UNAVAILABLE
        try:
            answer = await asyncio.to_thread(
                filtered, self.provider, output, self.request["maxOutputBytes"], before,
                self.request["prompt"])
        except ValueError as error:
            self.reason = FILTER.get(str(error), "server")
            return UNAVAILABLE
        if self.hosts != destinations(self.provider):
            return UNAVAILABLE
        os.utime(self.path)
        return dict(state="answered", generation=result["generation"], answer=answer)

    async def run(self, timeout=28):
        result = UNAVAILABLE
        try:
            async with asyncio.timeout(timeout):
                result = await self.execute()
        except TimeoutError:
            if self.request.get("trial"):
                late = denied_threads() > self.denied and not self.returned
                result = self.failed("threads" if late else "time")
            elif self.submitted:
                result = {"state": "uncertain"}
        except asyncio.CancelledError:
            if self.submitted:
                result = {"state": "uncertain"}
        except Exception:
            self.reason = self.broken()
            if self.request.get("trial"):
                result = self.failed(self.reason)
        finally:
            if self.submitted and result == UNAVAILABLE:
                result = {"state": "unanswered"}
                # "ended" says nothing that a person could use.
                if self.reason not in (None, "ended"):
                    result["reason"] = self.reason
            if self.redemption:
                self.redemption.cancel()
            self.attempt = self.details = None
            clear(HOME, WORK, TEMP)
            if not self.ready.done():
                self.ready.set_result(result)
        return result


@contextmanager
def admission():
    # A short cross-container critical section. No awaits or CLI calls here.
    with (BUS / "admission").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        leases = {}
        for path in BUS.glob("*.lease"):
            # PID 1 holds this lock for the entire job. A stopped container
            # releases it even when its socket and lease remain on the volume.
            with path.open() as lease:
                try:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    directory, company, *person = json.load(lease)
                    leases[path.stem] = (directory, company, person[0] if person else None)
                else:
                    path.unlink()
        yield leases


def claim_slot(provider):
    # Stable bounded names let a replacement clean up a dead replica's staging
    # file, lease and socket. Hold this descriptor for the container lifetime.
    for uid in range(62001, 62033):
        slot = (BUS / f"{provider}.slot-{uid}").open("a")
        try:
            fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return uid, slot
        except BlockingIOError:
            slot.close()
    raise RuntimeError("too many question replicas")


class Runner:
    def __init__(self, provider, role=None):
        self.provider = provider
        self.question = role == "ask"
        self.login = role is not None and not self.question
        if self.question:
            uid, self.slot = claim_slot(provider)
            self.name = f"{provider}.ask-{uid}"
        else:
            uid = int(role) if self.login else 65534
            self.name = f"{provider}-{uid}" if self.login else provider
        self.store = Store(provider, uid)
        self.lease = BUS / (self.name + ".lease")
        self.login_seconds = int(os.environ["LOGIN_SECONDS"])
        self.total = int(os.environ["LOGIN_TOTAL"])
        self.per_company = int(os.environ["LOGIN_PER_COMPANY"])
        if not (1 <= self.login_seconds <= 900 and self.total > 0 and self.per_company > 0):
            raise ValueError("invalid login limits")
        self.active = None
        self.lock = asyncio.Lock()

    async def execute(self, job, lease):
        with lease:
            try:
                return await job.run(self.login_seconds if self.login else
                                     ASK_SECONDS if self.question else 28)
            finally:
                with admission():
                    self.lease.unlink(missing_ok=True)
                self.active = None

    def start(self, body):
        # Called under admission. Only trusted PID 1 can access the bus.
        lease = self.lease.open("x")
        fcntl.flock(lease, fcntl.LOCK_EX)
        json.dump([body["directory"], body.get("company"), body.get("person")], lease)
        lease.flush()
        job = self.active = Job(self.provider, body, self.store)
        job.task = asyncio.create_task(self.execute(job, lease))
        return job

    async def interactive(self, body, attempt):
        job = self.active
        if body["operation"] == "disconnect":
            if job and job.request["directory"] == body["directory"]:
                job.cancel()
                await asyncio.shield(job.task)
            return AVAILABLE
        if body["operation"] != "connect":
            return UNAVAILABLE
        if attempt:
            if not job or job.request != {k: v for k, v in body.items() if k != "code"}:
                return UNAVAILABLE
            if not job.attempt or not secrets.compare_digest(job.attempt, attempt):
                return UNAVAILABLE
            try:
                result = job.resume(body["code"])
                if result == UNAVAILABLE:
                    job.cancel()
                    await asyncio.shield(job.task)
                elif body["code"]:
                    async with asyncio.timeout(28):
                        final = await asyncio.shield(job.task)
                    return AVAILABLE if final["state"] == "connected" else UNAVAILABLE
                return result
            except (Exception, asyncio.CancelledError):
                job.cancel()
                raise
        if job:
            return {"occupied": True}
        with admission() as leases:
            if (self.store.root / body["directory"]).with_suffix(".removed").exists():
                return UNAVAILABLE
            if any(d == body["directory"] for d, _, _ in leases.values()):
                return BUSY
            # Keep the second login slot available to another company.
            if any(name.startswith(self.provider + "-") and c == body["company"]
                   for name, (_, c, _) in leases.items()):
                return BUSY
            companies = [c for _, c, _ in leases.values() if c]
            if len(companies) >= self.total or companies.count(body["company"]) >= self.per_company:
                return BUSY
            job = self.start(body)
        try:
            async with asyncio.timeout(28):
                return await asyncio.shield(job.ready)
        except (Exception, asyncio.CancelledError):
            job.cancel()
            raise

    async def forward(self, name, body, attempt):
        reader, writer = await asyncio.open_unix_connection(BUS / name, limit=FRAME)
        try:
            frame = [body, attempt]
            if "trial" in body:
                frame = [{k: v for k, v in body.items() if k != "trial"}, attempt, body["trial"]]
            writer.write(json.dumps(frame).encode() + b"\n")
            await writer.drain()
            return json.loads(await reader.readline())
        finally:
            writer.close()

    def pending(self, leases, body):
        return next((name for name, (directory, company, _) in leases.items()
                     if company and directory == body["directory"]
                     and name.startswith(self.provider + "-")), None)

    async def question_slot(self, body, attempt):
        job = self.active
        if body["operation"] == "disconnect":
            if job and job.request["directory"] == body["directory"]:
                job.cancel()
                await asyncio.shield(job.task)
            return AVAILABLE
        if body["operation"] != "ask":
            return UNAVAILABLE
        if job:
            return {"occupied": True}
        path = self.store.root / body["directory"]
        with admission() as leases:
            if any(p == body["person"] for _, _, p in leases.values()):
                return BUSY
            if self.pending(leases, body) or path.with_suffix(".removed").exists():
                return UNAVAILABLE
            self.store.expire(path)
            if not path.is_file():
                return AVAILABLE
            job = self.start(body)
        try:
            return await asyncio.shield(job.task)
        except asyncio.CancelledError:
            job.cancel()
            raise

    async def dispatch(self, body, attempt):
        path = self.store.root / body["directory"]
        op = body["operation"]
        revoked = path.with_suffix(".removed")
        with admission() as leases:
            if op == "disconnect":
                revoked.touch()
            elif revoked.exists() or not os.access(
                    "/programs/" + PROGRAMS[self.provider]["program"], os.X_OK):
                return UNAVAILABLE
            slot = self.pending(leases, body)
            questions = [name for name, (directory, _, person) in leases.items()
                         if person and directory == body["directory"]
                         and name.startswith(self.provider + ".ask-")]
        if op == "ask":
            # Skip occupied slots even while a synchronous reply filter is running.
            # The selected replica rechecks the live lease under admission.
            occupied = False
            for socket in sorted(BUS.glob(self.provider + ".ask-*")):
                if socket.name in leases:
                    occupied = True
                    continue
                if not socket.is_socket():
                    continue
                with suppress(ConnectionRefusedError, FileNotFoundError):
                    result = await self.forward(socket.name, body, None)
                    if "occupied" not in result:
                        return result
                    occupied = True
            return BUSY if occupied else UNAVAILABLE
        if op == "connect":
            if attempt:
                return await self.forward(slot, body, attempt) if slot else UNAVAILABLE
            if slot:
                return PENDING
            for socket in sorted(BUS.glob(self.provider + "-*")):
                if not socket.is_socket():
                    continue
                with suppress(ConnectionRefusedError, FileNotFoundError):
                    result = await self.forward(socket.name, body, None)
                    if "occupied" not in result:
                        return result
            return BUSY
        if op == "disconnect":
            for name in questions:
                with suppress(ConnectionRefusedError, FileNotFoundError):
                    await self.forward(name, body, None)
            if self.active and self.active.path == path:
                self.active.cancel()
            if slot:
                # If the slot stopped after lookup, admission below reaps its
                # lease. A live lease still prevents local deletion.
                with suppress(ConnectionRefusedError, FileNotFoundError):
                    await self.forward(slot, body, None)
        elif slot:
            return PENDING if op == "status" else UNAVAILABLE
        elif op == "probe" and not PROGRAMS[self.provider]["toolsDisabled"]:
            return UNAVAILABLE
        elif op == "status" and not path.exists():
            return AVAILABLE
        async with self.lock:
            if self.active:
                await asyncio.shield(self.active.task)
            with admission() as leases:
                if self.pending(leases, body):
                    return PENDING if op == "status" else UNAVAILABLE
                self.store.expire(path)
                if op != "disconnect" and revoked.exists():
                    return UNAVAILABLE
                if not path.is_file():
                    return AVAILABLE
                job = self.start(body)
            result = await asyncio.shield(job.task)
            if op == "disconnect":
                path.unlink(missing_ok=True)
                return AVAILABLE
            return result

    async def serve(self, reader, writer):
        try:
            async with asyncio.timeout(29) as deadline:
                # Third frame element only exists on the root-only local trial channel.
                frame = json.loads(await reader.readline())
                body, attempt = frame[:2]
                if valid(body, attempt) and body["provider"] == self.provider:
                    if body["operation"] == "ask":
                        deadline.reschedule(asyncio.get_running_loop().time() + ASK_SECONDS + 1)
                    handler = self.interactive if self.login else self.dispatch
                    if self.question:
                        handler = self.question_slot
                    if body["operation"] == "ask":
                        if len(frame) == 3:
                            body["trial"] = frame[2]
                        # Closing HTTP closes the gateway socket. Cancel queued or active work.
                        async with asyncio.TaskGroup() as group:
                            work = group.create_task(handler(body, attempt))
                            closed = group.create_task(reader.read(1))
                            await asyncio.wait((work, closed), return_when=asyncio.FIRST_COMPLETED)
                            if closed.done():
                                work.cancel()
                                return
                            closed.cancel()
                        result = work.result()
                    else:
                        result = await handler(body, attempt)
                    writer.write(json.dumps(result).encode() + b"\n")
                    await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def run(self):
        clear(HOME, WORK, TEMP)
        socket = BUS / self.name
        socket.unlink(missing_ok=True)
        with admission() as leases:
            if self.name in leases:
                raise RuntimeError("slot already active")
        async with await asyncio.start_unix_server(self.serve, socket, limit=FRAME):
            if self.login or self.question:
                await asyncio.Future()
            while True:
                with admission() as leases:
                    self.store.purge({d for d, _, _ in leases.values()})
                await asyncio.sleep(3600)


if __name__ == "__main__":
    if os.getpid() != 1 or os.listdir("/sys/class/net") != ["lo"]:
        raise RuntimeError("private namespaces required")
    os.umask(0o077)
    asyncio.run(Runner(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None).run())

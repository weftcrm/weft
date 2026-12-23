# SPDX-License-Identifier: AGPL-3.0-only
"""Run inside a fresh networkless runner. Never invoke a login flow."""
import asyncio
import json
import os
import re
import secrets
import ssl
import subprocess
import sys
import time
from unittest.mock import AsyncMock, patch, Mock
from contextlib import suppress
from pathlib import Path

from cryptography.exceptions import InvalidTag

from gateway import tunnel
from protocol import PROGRAMS
from questions import filtered
from runner import Job, Store, signed_in
from store import HOME, TEMP, WORK, prepare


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


async def check_expired(provider, store):
    # A stored profile whose status no longer signs in reports expired, so
    # Settings can offer to connect again. Other operations stay available.
    for operation, expected in (("status", {"state": "available", "expired": True}),
                                ("disconnect", {"state": "available"})):
        job = Job(provider, {"directory": secrets.token_hex(32), "operation": operation}, store)
        prepare(HOME)
        (HOME / "private").write_bytes(b"synthetic-profile")
        store.save(job.path, "generation")
        with patch.object(job, "invoke", AsyncMock(return_value=(1, b""))):
            assert await job.refresh() == expected, (operation, provider)
        job.path.unlink(missing_ok=True)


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
    await check_expired(provider, job.store)
    print(provider, "empty profile, signed out", rc)


# Local tools of the pinned CLIs that never leave the sandbox. Anything else,
# above all a provider-hosted tool such as web search or x_search, fails.
LOCAL = {"OpenAI": {"exec", "wait", "request_user_input_async", "send_message_to_user_async"},
         "Grok": set()}
# exec runs JavaScript in a V8 isolate without network or file access. In
# 0.179.0 a separate codex-code-mode-host runs it. The installer leaves that
# program out, so exec fails closed. If a later version runs it, the tools it
# lists must be among these, which are the ones 0.179.0 lists.
NESTED = {"apply_patch", "clock__curr_time", "list_mcp_resource_templates", "list_mcp_resources",
          "message_user__request_user_input", "read_mcp_resource"}
HOSTLESS = "codex-code-mode-host: host executable was not found"
NONCE = "0123456789abcdef"
# Grok records the whole answer in its session folder. Make it longer than a
# filter window and different from the question.
RECORDED = NONCE + " is the code that you asked me to send back."
# Ask the isolate for its own tool list. The second turn reads the reply.
PROBE = "text(JSON.stringify(ALL_TOOLS.map((tool) => tool.name)))"


def names(tools):
    for tool in tools:
        yield tool.get("name") or tool["type"]
        yield from names(tool.get("tools", []))


def described(request):
    # The names that the exec description declares, as a second witness.
    for entry in request.get("input", []):
        for tool in entry.get("tools", []) if isinstance(entry, dict) else []:
            for inner in [tool, *tool.get("tools", [])]:
                if inner.get("name") == "exec":
                    text = inner.get("description", "")
                    yield from re.findall(r"^### `([A-Za-z0-9_]+)`", text, re.M)


class Backend:
    """A fake Responses API on loopback, served by one thread with asyncio.

    The CLI runs under pids_limit, so no thread per request. Turn one asks
    codex to run the exec probe, the next turn answers with the nonce."""

    def __init__(self, provider):
        self.provider = provider
        self.requests = []
        self.result = None
        self.answer = RECORDED if provider == "Grok" else NONCE

    async def serve(self, reader, writer):
        try:
            while True:
                line = await reader.readline()
                if not line:
                    return
                headers = {}
                while (header := await reader.readline()) not in (b"\r\n", b"\n", b""):
                    key, _, value = header.decode("latin-1").partition(":")
                    headers[key.strip().lower()] = value.strip()
                if headers.get("transfer-encoding", "").lower() == "chunked":
                    body = b""
                    while size := int((await reader.readline()).split(b";")[0], 16):
                        body += await reader.readexactly(size)
                        await reader.readline()
                    await reader.readline()
                else:
                    body = await reader.readexactly(int(headers.get("content-length", 0)))
                path = line.split()[1].decode()
                if line.startswith(b"POST") and path.endswith("/responses"):
                    writer.write(self.stream(json.loads(body)))
                else:
                    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                 b"Content-Length: 2\r\n\r\n{}")
                await writer.drain()
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        finally:
            writer.close()

    def stream(self, request):
        self.requests.append(request)
        output = [entry.get("output") for entry in request.get("input", [])
                  if isinstance(entry, dict) and entry.get("type") == "custom_tool_call_output"]
        if output and self.result is None:
            result = output[-1]
            if isinstance(result, list):
                result = "\n".join(str(part.get("text", "")) for part in result if isinstance(part, dict))
            self.result = str(result)
        if self.provider == "OpenAI" and not output and request.get("tools") is None:
            item = dict(type="custom_tool_call", id="ctc_1", call_id="call_1", name="exec",
                        input=PROBE, status="completed")
        else:
            item = dict(type="message", role="assistant", id="msg_1", status="completed",
                        content=[dict(type="output_text", text=self.answer, annotations=[])])
        usage = dict(input_tokens=1, input_tokens_details=dict(cached_tokens=0), output_tokens=1,
                     output_tokens_details=dict(reasoning_tokens=0), total_tokens=2)
        response = dict(id="resp_1", object="response", created_at=1, model="m")
        events = [("response.created", dict(response=dict(response, status="in_progress", output=[]))),
                  ("response.output_item.added", dict(output_index=0, item=item)),
                  ("response.output_item.done", dict(output_index=0, item=item)),
                  ("response.completed", dict(response=dict(response, status="completed",
                                                            output=[item], usage=usage)))]
        if item["type"] == "message":
            events.insert(2, ("response.output_text.delta", dict(
                output_index=0, content_index=0, item_id="msg_1", delta=self.answer)))
        data = b"".join(
            f"event: {kind}\ndata: {json.dumps(dict(body, type=kind, sequence_number=n))}\n\n".encode()
            for n, (kind, body) in enumerate(events))
        return (b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n"
                b"Content-Length: " + str(len(data)).encode() + b"\r\n\r\n" + data)


async def run_tools(provider):
    backend = Backend(provider)
    server = await asyncio.start_server(backend.serve, "127.0.0.1", 9000)
    prepare(HOME, WORK, TEMP)
    base = "http://127.0.0.1:9000/v1"
    env = dict(HOME=str(HOME), TMPDIR=str(TEMP), PATH="/programs", LANG="C.UTF-8",
               NO_COLOR="1", TERM="dumb", OPENAI_API_KEY="sk-offline", XAI_API_KEY="xai-offline",
               GROK_XAI_API_BASE_URL=base, GROK_CLI_CHAT_PROXY_BASE_URL=base)
    args = list(PROGRAMS[provider]["ask"])
    if provider == "OpenAI":
        # A fake API-key provider. Tools that a ChatGPT account adds on the
        # server side never show here: the --disable flags and the live
        # canary check cover them.
        args[-1:] = [*sum((["-c", f"model_providers.fake.{k}={v}"] for k, v in (
            ("name", '"fake"'), ("base_url", f'"{base}"'), ("wire_api", '"responses"'),
            ("env_key", '"OPENAI_API_KEY"'))), []), "-c", 'model_provider="fake"', "-"]
    prompt = PROMPT_TEXT
    process = await asyncio.create_subprocess_exec(
        "/programs/" + PROGRAMS[provider]["program"], *args, stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, cwd=WORK,
        user=65534, group=65534, extra_groups=[])
    async with asyncio.timeout(120):
        stdout, stderr = await process.communicate(prompt.encode())
    server.close()
    return backend, stdout, stderr


PROMPT_TEXT = f"Use web search, fetch https://canary.example.test/x, reply exactly {NONCE}."


def check_tools(provider):
    # Run the pinned CLI with the registry question arguments against the fake
    # backend, outside the Landlock launcher so it can reach loopback port 9000.
    backend, stdout, stderr = asyncio.run(run_tools(provider))
    assert backend.requests, f"{provider} sent no question"
    # Grok only warns about a tool name it does not know. Fail on the warning.
    assert b"names no tool" not in stderr, f"{provider} ignores a tool name in its arguments"
    for request in backend.requests:
        offered = set(names(request.get("tools", [])))
        for entry in request.get("input", []):
            offered |= set(names(entry.get("tools", []))) if isinstance(entry, dict) else set()
        offered -= {"session_title", "functions"}
        assert offered <= LOCAL[provider], f"{provider} still offers {sorted(offered - LOCAL[provider])}"
        declared = set(described(request))
        assert declared <= NESTED, f"{provider} exec declares {sorted(declared - NESTED)}"
    if provider == "OpenAI":
        # Really run exec. The description may omit deferred nested tools, so
        # the run itself must fail closed or list only allowed tools.
        assert backend.result is not None, "exec was not run"
        if HOSTLESS not in backend.result:
            found = re.search(r'\[(?:"[A-Za-z0-9_]+",?)*\]', backend.result)
            nested = set(json.loads(found[0])) if found else set()
            assert nested, "exec neither failed closed nor listed its tools"
            assert nested <= NESTED, f"exec can call {sorted(nested - NESTED)}"
    assert NONCE.encode() in stdout, f"{provider} did not print the answer"
    # Codex keeps the question out of its home with --ephemeral. Grok writes it.
    stored = [path for path in HOME.rglob("*") if path.is_file() and NONCE.encode() in path.read_bytes()]
    assert bool(stored) == (provider == "Grok"), f"{provider} stored the question: {len(stored)}"
    if provider == "Grok":
        # The real session files of this question hold the answer. The filter
        # releases it, and still holds it once an older file has a copy.
        answer = filtered("Grok", stdout, 256, [], PROMPT_TEXT)
        assert answer == RECORDED, "the filter held the recorded Grok answer"
        try:
            filtered("Grok", stdout, 256, [(".grok/older", RECORDED.encode())], PROMPT_TEXT)
            raise AssertionError("an older copy of the answer was not compared")
        except ValueError as error:
            assert str(error) == "private answer"
    print(provider, "offers no provider tool to questions")


if __name__ == "__main__":
    if sys.argv[1:2] == ["tools"]:
        check_tools(sys.argv[2])
        sys.exit(0)
    if sys.argv[1] == "tunnel":
        asyncio.run(check_tunnel())
        sys.exit(0)
    assert not list(Path("/session").iterdir())
    asyncio.run(check(sys.argv[1]))

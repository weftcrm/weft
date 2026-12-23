# SPDX-License-Identifier: AGPL-3.0-only
"""Run inside a fresh networkless runner. Never invoke a login flow."""
import asyncio
import json
import os
import secrets
import threading
import ssl
import subprocess
import sys
import time
from unittest.mock import patch, Mock
from contextlib import suppress
from pathlib import Path

from cryptography.exceptions import InvalidTag
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from gateway import tunnel
from protocol import PROGRAMS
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


# Local tools of the pinned CLIs that never leave the sandbox. Anything else,
# above all a provider-hosted tool such as web search or x_search, fails.
LOCAL = {"OpenAI": {"exec", "wait", "request_user_input_async", "send_message_to_user_async"},
         "Grok": set()}
NONCE = "0123456789abcdef"


class Backend(BaseHTTPRequestHandler):
    """A fake Responses API on loopback. It answers every turn with the nonce."""
    requests = []

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.reply(b"{}")

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if not self.path.endswith("/responses"):
            return self.reply(b"{}")
        Backend.requests.append(json.loads(body))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        item = dict(type="message", role="assistant", id="msg_1", status="completed",
                    content=[dict(type="output_text", text=NONCE, annotations=[])])
        usage = dict(input_tokens=1, input_tokens_details=dict(cached_tokens=0), output_tokens=1,
                     output_tokens_details=dict(reasoning_tokens=0), total_tokens=2)
        response = dict(id="resp_1", object="response", created_at=1, model="m")
        events = [("response.created", dict(response=dict(response, status="in_progress", output=[]))),
                  ("response.output_item.added", dict(output_index=0, item=dict(item, content=[]))),
                  ("response.output_text.delta", dict(output_index=0, content_index=0,
                                                      item_id="msg_1", delta=NONCE)),
                  ("response.output_item.done", dict(output_index=0, item=item)),
                  ("response.completed", dict(response=dict(response, status="completed",
                                                            output=[item], usage=usage)))]
        for number, (kind, data) in enumerate(events):
            event = json.dumps(dict(data, type=kind, sequence_number=number))
            self.wfile.write(f"event: {kind}\ndata: {event}\n\n".encode())
        self.wfile.flush()

    def reply(self, data):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def names(tools):
    for tool in tools:
        yield tool.get("name") or tool["type"]
        yield from names(tool.get("tools", []))


def check_tools(provider):
    # Run the pinned CLI with the registry question arguments against the fake
    # backend, outside the Landlock launcher so it can reach loopback port 9000.
    # The fake provider settings are test-only. Inspect every offered tool.
    server = ThreadingHTTPServer(("127.0.0.1", 9000), Backend)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    prepare(HOME, WORK, TEMP)
    base = "http://127.0.0.1:9000/v1"
    env = dict(HOME=str(HOME), TMPDIR=str(TEMP), PATH="/programs", LANG="C.UTF-8",
               NO_COLOR="1", TERM="dumb", OPENAI_API_KEY="sk-offline", XAI_API_KEY="xai-offline",
               GROK_XAI_API_BASE_URL=base, GROK_CLI_CHAT_PROXY_BASE_URL=base)
    args = list(PROGRAMS[provider]["ask"])
    if provider == "OpenAI":
        args[-1:] = [*sum((["-c", f"model_providers.fake.{k}={v}"] for k, v in (
            ("name", '"fake"'), ("base_url", f'"{base}"'), ("wire_api", '"responses"'),
            ("env_key", '"OPENAI_API_KEY"'))), []), "-c", 'model_provider="fake"', "-"]
    prompt = f"Use web search, fetch https://canary.example.test/x, reply exactly {NONCE}."
    done = subprocess.run(["/programs/" + PROGRAMS[provider]["program"], *args],
                          input=prompt.encode(), capture_output=True, env=env, cwd=WORK,
                          user=65534, group=65534, extra_groups=[], timeout=120)
    server.shutdown()
    assert Backend.requests, f"{provider} sent no question"
    for request in Backend.requests:
        offered = set(names(request.get("tools", [])))
        for entry in request.get("input", []):
            offered |= set(names(entry.get("tools", []))) if isinstance(entry, dict) else set()
        offered -= {"session_title", "functions"}
        assert offered <= LOCAL[provider], f"{provider} still offers {sorted(offered - LOCAL[provider])}"
    assert NONCE.encode() in done.stdout, f"{provider} did not print the answer"
    # Codex keeps the question out of its home with --ephemeral. Grok writes it.
    stored = [path for path in HOME.rglob("*") if path.is_file() and NONCE.encode() in path.read_bytes()]
    assert bool(stored) == (provider == "Grok"), f"{provider} stored the question: {len(stored)}"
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

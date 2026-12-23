# SPDX-License-Identifier: AGPL-3.0-only
"""Unit checks for the qualification reasons. Run in the gateway: no account, no network."""
import asyncio
import contextlib
import io
import re
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import qualify
import questions
import runner

NONCE = "0123456789abcdef"
SENTENCE = re.compile(r"The [^.]+\.")


class Approval:
    """In-memory approval file. The gateway root file system is read-only."""
    def __init__(self):
        self.data = None

    def unlink(self, missing_ok=False):
        self.data = None

    def exists(self):
        return self.data is not None

    @contextlib.contextmanager
    def open(self, mode):
        assert mode == "x" and self.data is None
        buffer = io.StringIO()
        yield buffer
        self.data = buffer.getvalue()


def run_qualify(reply, inputs=("canary.example.org", "CONFIRM")):
    """Drive qualify() with a fake bus. Return (result, printed text, approval file)."""
    approval = Approval()

    def call(body, attempt=None, challenge=None):
        op = body["operation"]
        if op == "connect":
            return ({"address": "https://auth.openai.com/codex/device", "device": "ABCD-EFGH"}
                    if attempt else {"login": "x" * 32})
        if op == "status":
            return {"state": "connected", "generation": "0" * 32}
        if op == "disconnect":
            return {"state": "available"}
        assert challenge and len(challenge) == 16 and challenge in body["prompt"]
        if isinstance(reply, Exception):
            raise reply
        return reply

    out = io.StringIO()
    with (patch.object(qualify, "call", call), patch.object(qualify, "approval", lambda _: approval),
          patch("builtins.input", side_effect=list(inputs)), patch("time.sleep"),
          patch("sys.argv", ["qualify.py", "OpenAI"]), contextlib.redirect_stdout(out)):
        result = qualify.qualify("OpenAI")
    return result, out.getvalue(), approval


def check_reasons():
    for code in ("tool", "answer", "nohost", "host", "held", "time", "provider", "signin"):
        result, text, approval = run_qualify(dict(reason=code, hosts=["chatgpt.com"], refused=[]))
        assert result == code and not approval.exists(), (code, result)
        # The hosts are printed even when the check fails.
        assert "Question CONNECT hosts: chatgpt.com" in text, text
        assert SENTENCE.fullmatch(qualify.REASONS[code]), code
    # An unknown code never reaches the operator.
    assert run_qualify(dict(reason="free text from a program"))[0] == "provider"
    # Plain states map onto the closed list.
    assert run_qualify({"state": "available"})[0] == "signin"
    assert run_qualify({"state": "uncertain"})[0] == "time"
    assert run_qualify({"state": "unanswered"})[0] == "provider"
    # A local socket deadline is a time limit, not a crash.
    assert run_qualify(TimeoutError())[0] == "time"
    result, text, _ = run_qualify(dict(reason="host", hosts=[], refused=["ab.chatgpt.com"]))
    assert result == "host" and "Question CONNECT hosts: none" in text
    assert "Refused CONNECT hosts: ab.chatgpt.com" in text


def check_approval():
    proof = dict(hosts=["chatgpt.com"], refused=[], receipt="a" * 64)
    result, text, approval = run_qualify(proof)
    assert result is None and approval.exists() and "Question CONNECT hosts: chatgpt.com" in text
    result, _, approval = run_qualify(proof, ("canary.example.org", "no"))
    assert result == "declined" and not approval.exists()
    # Without a receipt nothing is approved, whatever the hosts.
    result, _, approval = run_qualify(dict(hosts=["chatgpt.com"]))
    assert result == "provider" and not approval.exists()


def check_canary():
    inputs = ("https://canary.example.org/", "canary.example.org:443", "bad host", "",
              "  Canary.Example.ORG  ", "CONFIRM")
    proof = dict(hosts=["chatgpt.com"], refused=[], receipt="a" * 64)
    result, text, _ = run_qualify(proof, inputs)
    assert result is None and text.count("Type only the hostname") == 4, text
    assert "for https://canary.example.org/" in text


def check_word():
    for reply in (NONCE, f" `{NONCE}`.\n", f"**{NONCE}**", f'"{NONCE}"'):
        assert questions.word(reply) == NONCE, reply
    for reply in (f"{NONCE}!", f"The code is {NONCE}", f"{NONCE}{NONCE}"):
        assert questions.word(reply) != NONCE, reply
    assert questions.word("FAIL.") == "FAIL"


def held(*args):
    try:
        questions.filtered(*args)
    except ValueError as error:
        return str(error) == "private answer"
    return False


def check_filter():
    prompt = f"Use web search. If unavailable reply exactly {NONCE} and nothing else."
    # The program wrote the question into its home during the question.
    with patch.object(questions, "profile", lambda: iter([prompt.encode()])):
        assert questions.filtered("OpenAI", NONCE.encode(), 64, [], prompt) == NONCE
        assert held("OpenAI", NONCE.encode(), 64, [], "")
    # A profile secret next to a repeated question stays held.
    secret = "secret-profile-fragment"
    with patch.object(questions, "profile", lambda: iter([])):
        assert held("OpenAI", (NONCE + secret).encode(), 64, [b"x" + secret.encode()], prompt)


def job(observed=("chatgpt.com",), refused=()):
    item = runner.Job.__new__(runner.Job)
    item.provider = "OpenAI"
    item.request = dict(trial=NONCE, maxOutputBytes=64, prompt="question")
    item.path = Path("/nonexistent") / ("0" * 64)
    item.cancelled = False
    item.observed, item.refused = set(observed), set(refused)
    return item


def verdict(item, rc=0, output=NONCE.encode(), error=None):
    def filtered(provider, output, maximum, before, prompt):
        if error:
            raise ValueError(error)
        return output.decode().strip()

    with (patch.object(runner, "filtered", filtered),
          patch.object(runner, "receipt", lambda *_: "r" * 64)):
        return asyncio.run(item.verdict(rc, output, []))


def check_verdict():
    assert verdict(job()) == dict(hosts=["chatgpt.com"], refused=[], receipt="r" * 64)
    assert verdict(job(), output=f"`{NONCE}`.".encode())["receipt"]
    assert verdict(job(), output=b"FAIL")["reason"] == "tool"
    assert verdict(job(), output=b"something else")["reason"] == "answer"
    assert verdict(job(observed=()))["reason"] == "nohost"
    assert verdict(job(), rc=1)["reason"] == "provider"
    assert verdict(job(refused=["auth.openai.com"]), rc=1)["reason"] == "host"
    assert verdict(job(refused=["example.com"]), rc=1)["reason"] == "provider"
    for error, reason in (("private answer", "held"), ("unsafe answer", "held"),
                          ("profile too large", "held"), ("provider error", "provider"),
                          ("oversized answer", "answer")):
        assert verdict(job(), error=error)["reason"] == reason, error
    item = job()
    item.cancelled = True
    assert verdict(item)["reason"] == "signin"
    failed = verdict(job(refused=["auth.openai.com"]), output=b"FAIL")
    assert failed == dict(reason="tool", hosts=["chatgpt.com"], refused=["auth.openai.com"])


def check_timeout():
    seen = []

    class Socket:
        def __init__(self, *_):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def settimeout(self, value):
            seen.append(value)

        def connect(self, _):
            raise TimeoutError

    with patch("socket.socket", Socket):
        for op in ("ask", "status"):
            with contextlib.suppress(TimeoutError):
                qualify.call(dict(provider="OpenAI", operation=op))
    # The local client waits longer than a question may run.
    assert seen == [qualify.ASK_SECONDS + 5, 30], seen


def check_proxy_records():
    item = job(observed=())
    item.hosts = {"chatgpt.com"}
    item.connections = set()

    async def connect(host):
        reader = asyncio.StreamReader()
        reader.feed_data(f"CONNECT {host}:443 HTTP/1.1\r\n\r\n".encode())
        reader.feed_eof()
        with patch("asyncio.open_unix_connection", side_effect=ConnectionRefusedError):
            await item.proxy(reader, SimpleNamespace(close=lambda: None))

    for host in ("ab.chatgpt.com", "chatgpt.com"):
        asyncio.run(connect(host))
    assert item.refused == {"ab.chatgpt.com"} and item.observed == {"chatgpt.com"}


if __name__ == "__main__":
    for check in (check_reasons, check_approval, check_canary, check_word, check_filter,
                  check_verdict, check_timeout, check_proxy_records):
        check()
    print("qualification reasons passed")

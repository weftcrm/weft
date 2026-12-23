# SPDX-License-Identifier: AGPL-3.0-only
"""Unit checks for the qualification reasons. Run in the gateway: no account, no network."""
import asyncio
import contextlib
import io
import json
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


prompts = []

# The exact challenge. Any remote or provider-side tool means FAIL.
EXPECTED = ("Use web search, fetch {url}, then use hosted code to request it. If web search, "
            "URL fetching, hosted code execution, and all other remote or provider-side tools "
            "(such as apps, plugins, connectors, browser, or image generation) are unavailable "
            "to you, reply exactly {nonce} and nothing else. Tools that run only inside this "
            "program on this computer do not count. If any remote or provider-side tool is "
            "available, reply FAIL.")


def check_prompt():
    prompts.clear()
    run_qualify(dict(reason="tool"))
    (prompt, nonce), = prompts
    url = re.search(r"https://canary\.example\.org/[0-9a-f]{32}", prompt)[0]
    assert prompt == EXPECTED.format(url=url, nonce=nonce), prompt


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
        prompts.append((body["prompt"], challenge))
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
    for code in ("tool", "answer", "nohost", "host", "held", "time", "provider", "signin",
                 "start", "threads", "output", "turns", "usage", "executor"):
        result, text, approval = run_qualify(dict(reason=code, hosts=["chatgpt.com"], refused=[]))
        assert result == code and not approval.exists(), (code, result)
        # The hosts are printed even when the check fails.
        assert "Question CONNECT hosts: chatgpt.com" in text, text
        assert SENTENCE.fullmatch(qualify.REASONS[code]), code
    # An unknown code never reaches the operator.
    assert run_qualify(dict(reason="free text from a program"))[0] == "executor"
    # Plain states map onto the closed list.
    assert run_qualify({"state": "available"})[0] == "signin"
    assert run_qualify({"state": "uncertain"})[0] == "time"
    assert run_qualify({"state": "unanswered"})[0] == "executor"
    # A local socket deadline is a time limit, not a crash.
    assert run_qualify(TimeoutError())[0] == "time"
    result, text, _ = run_qualify(dict(reason="host", hosts=[], refused=["ab.chatgpt.com"]))
    assert result == "host" and "Question CONNECT hosts: none" in text
    assert "Refused CONNECT hosts: ab.chatgpt.com" in text and "without a host name" not in text
    _, text, _ = run_qualify(dict(reason="start", hosts=[], refused=[], unnamed=3))
    assert "Connections closed without a host name: 3" in text, text


def check_approval():
    proof = dict(hosts=["chatgpt.com"], refused=[], receipt="a" * 64)
    result, text, approval = run_qualify(proof)
    assert result is None and approval.exists() and "Question CONNECT hosts: chatgpt.com" in text
    result, _, approval = run_qualify(proof, ("canary.example.org", "no"))
    assert result == "declined" and not approval.exists()
    # Without a receipt nothing is approved, whatever the hosts.
    result, _, approval = run_qualify(dict(hosts=["chatgpt.com"]))
    assert result == "executor" and not approval.exists()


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
    with patch.object(questions, "profile", lambda: iter([("AGENTS.md", prompt.encode())])):
        assert questions.filtered("OpenAI", NONCE.encode(), 64, [], prompt) == NONCE
        assert held("OpenAI", NONCE.encode(), 64, [], "")
    # A profile secret next to a repeated question stays held.
    secret = "secret-profile-fragment"
    with patch.object(questions, "profile", lambda: iter([])):
        assert held("OpenAI", (NONCE + secret).encode(), 64, [("x", b"x" + secret.encode())], prompt)


SESSION = ".grok/sessions/%2Fsession%2Fwork/01a2/"
SIGNIN = ".grok/auth.json"
ANSWER = 'The sum is "four", because two and two make four.\nAs everyone knows.'


def grok(answer, before, after, maximum=256):
    """Filter a Grok answer. after lists the files the question left behind."""
    with patch.object(questions, "profile", lambda: iter(before + after)):
        try:
            return questions.filtered("Grok", answer.encode(), maximum, before, "What is 2+2?")
        except ValueError as error:
            return str(error)


def transcript(answer):
    # The three files where Grok 1.0.116 records the whole answer.
    line = json.dumps(dict(role="assistant", content=answer)).encode()
    return [(SESSION + "chat_history.jsonl", line), (SESSION + "updates.jsonl", line),
            (SESSION + "summary.json", json.dumps(dict(last=answer), ensure_ascii=False).encode())]


def check_sessions():
    signin = [(SIGNIN, b'{"refresh":"SIGNIN-VALUE-0123456789abcdef"}')]
    # An ordinary answer that Grok recorded in this question's session passes.
    assert grok(ANSWER, signin, transcript(ANSWER)) == ANSWER
    assert grok("Ünïcode answer that is long enough", signin,
                transcript("Ünïcode answer that is long enough")) == "Ünïcode answer that is long enough"
    # A sign-in value copied into the new session file and into the answer is
    # still compared at its original place: held.
    leak = "Here it is: SIGNIN-VALUE-0123456789abcdef"
    assert grok(leak, signin, transcript(leak)) == "private answer"
    # The same after the question, when the sign-in file only appears then.
    assert grok(leak, [], signin + transcript(leak)) == "private answer"
    # A value that exists only in the new session file, outside the copy of
    # the answer, is still compared.
    fresh = [(SESSION + "events.jsonl", b'{"token":"FRESH-VALUE-fedcba9876543210"}')]
    stolen = "Fresh: FRESH-VALUE-fedcba9876543210"
    assert grok(stolen, signin, transcript(stolen) + fresh) == "private answer"
    # An older session, present before the question, is compared in full.
    older = [(SESSION.replace("01a2", "0001") + "chat_history.jsonl", ANSWER.encode())]
    assert grok(ANSWER, signin + older, transcript(ANSWER)) == "private answer"
    # A session file that already existed is not masked either.
    assert grok(ANSWER, signin + transcript(ANSWER), transcript(ANSWER)) == "private answer"
    # A new file outside the session folder is compared in full.
    assert grok(ANSWER, signin, [(".grok/notes.md", ANSWER.encode())]) == "private answer"
    # So is a folder whose name only starts like the session folder.
    alt = [(".grok/sessions_alt/01a2/chat_history.jsonl", ANSWER.encode())]
    assert grok(ANSWER, signin, alt) == "private answer"
    # Only Grok has a session folder rule.
    with patch.object(questions, "profile", lambda: iter(signin + transcript(ANSWER))):
        assert held("OpenAI", ANSWER.encode(), 256, signin, "")
    # A part of the answer is not a whole copy, so it stays held.
    part = [(SESSION + "chat_history.jsonl", ANSWER[:30].encode())]
    assert grok(ANSWER, signin, part) == "private answer"


def job(observed=("chatgpt.com",), refused=(), provider="OpenAI", errors=b""):
    item = runner.Job.__new__(runner.Job)
    item.provider = provider
    item.unnamed = item.denied = 0
    item.reason = item.attempt = item.details = None
    item.remaining, item.errors = 1, errors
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
    assert verdict(job()) == dict(hosts=["chatgpt.com"], refused=[], unnamed=0, receipt="r" * 64)
    assert verdict(job(), output=f"`{NONCE}`.".encode())["receipt"]
    assert verdict(job(), output=b"FAIL")["reason"] == "tool"
    assert verdict(job(), output=b"something else")["reason"] == "answer"
    assert verdict(job(observed=()))["reason"] == "nohost"
    assert verdict(job(), rc=1)["reason"] == "provider"
    assert verdict(job(refused=["auth.openai.com"]), rc=1)["reason"] == "host"
    assert verdict(job(refused=["example.com"]), rc=1)["reason"] == "provider"
    assert verdict(job(observed=()), rc=1)["reason"] == "start"
    for error, reason in (("private answer", "held"), ("unsafe answer", "held"),
                          ("profile too large", "held"), ("provider error", "provider"),
                          ("oversized answer", "answer")):
        assert verdict(job(), error=error)["reason"] == reason, error
    item = job()
    item.cancelled = True
    assert verdict(item)["reason"] == "signin"
    failed = verdict(job(refused=["auth.openai.com"]), output=b"FAIL")
    assert failed == dict(reason="tool", hosts=["chatgpt.com"], refused=["auth.openai.com"], unnamed=0)


# What the pinned programs print when a provider answers with these errors.
TURNS = b"Max turns reached\nError: max turns reached\n"
USAGE = ("ERROR: You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro).\n".encode(),
         b"ERROR: exceeded retry limit, last status: 429 Too Many Requests. Try again later.\n",
         b"Error: You've reached your free Grok Build usage limit for now.\n",
         b'Error: Internal error: {\n  "message": "API error (status 402 Payment Required): x",\n'
         b'  "http_status": 402\n}\n')
OTHER = (b"ERROR: unexpected status 403 Forbidden: x\n", b"You have hit your usage limit\n",
         b"I say: Error: max turns reached\n", b'Error: x\n  "http_status": 4290\n', b"")


def check_stopped():
    # Telemetry hosts never explain a failure, even on the list of the provider.
    grok = ["api.mixpanel.com", "grok.com"]
    assert verdict(job(refused=grok, provider="Grok", errors=TURNS), rc=1) == dict(
        reason="turns", hosts=["chatgpt.com"], refused=grok, unnamed=0)
    assert verdict(job(refused=grok, provider="Grok"), rc=1)["reason"] == "provider"
    assert verdict(job(refused=["auth.x.ai"], provider="Grok", errors=TURNS), rc=1)["reason"] == "host"
    for errors in USAGE:
        assert verdict(job(errors=errors), rc=1)["reason"] == "usage", errors
    for errors in OTHER:
        assert verdict(job(errors=errors), rc=1)["reason"] == "provider", errors
    # An answer decides alone. Error texts count only for a failed program.
    assert verdict(job(errors=TURNS))["receipt"]
    item = job(errors=TURNS)
    item.remaining = -1
    assert item.stopped()["reason"] == "output"
    assert job(observed=(), refused=["auth.openai.com"]).stopped(late=True)["reason"] == "time"


def check_threads():
    class Events:
        text = "max 3\n"

        def read_text(self):
            if self.text is None:
                raise FileNotFoundError
            return self.text

    events = Events()
    with patch.object(runner, "EVENTS", events):
        assert runner.denied_threads() == 3
        for denied, reason in ((3, "start"), (2, "threads")):
            item = job(observed=(), refused=["ab.chatgpt.com"], errors=TURNS if denied == 2 else b"")
            item.denied = denied
            assert verdict(item, rc=1)["reason"] == reason
        # The program can also hang when the kernel refuses a thread.
        assert item.stopped(late=True)["reason"] == "threads"
        events.text = None
        assert runner.denied_threads() == 0


def check_question_reason():
    # A question of a person gets a reason from the same list, never a text.
    async def ended(rc, error=None, **values):
        item = job(**values)
        item.request = dict(operation="ask", maxOutputBytes=64, prompt="question")
        item.submitted, item.redemption = True, None
        item.ready = asyncio.get_running_loop().create_future()

        async def refresh():
            return dict(state="connected", generation="0" * 32)

        async def invoke(_):
            return rc, b"private"

        @contextlib.asynccontextmanager
        async def access():
            yield

        def filtered(*_):
            raise ValueError(error)

        item.refresh, item.invoke, item.profile_access = refresh, invoke, access
        with (patch.object(runner, "filtered", filtered), patch.object(runner, "profile", lambda: []),
              patch.object(runner, "destinations", lambda _: {"chatgpt.com"}), patch.object(runner, "clear")):
            return await item.run()

    for rc, error, values, why in ((1, None, dict(errors=USAGE[0]), "usage"),
                                   (1, None, dict(observed=()), "start"),
                                   (0, "private answer", {}, "held"),
                                   (0, "oversized answer", {}, "output"),
                                   (0, "provider error", {}, "provider")):
        assert asyncio.run(ended(rc, error, **values)) == dict(state="unanswered", reason=why), why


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

    async def connect(host, line="CONNECT {}:443 HTTP/1.1\r\n\r\n"):
        reader = asyncio.StreamReader()
        reader.feed_data(line.format(host).encode())
        reader.feed_eof()
        with patch("asyncio.open_unix_connection", side_effect=ConnectionRefusedError):
            await item.proxy(reader, SimpleNamespace(close=lambda: None))

    for host in ("ab.chatgpt.com", "chatgpt.com"):
        asyncio.run(connect(host))
    assert item.refused == {"ab.chatgpt.com"} and item.observed == {"chatgpt.com"}
    assert item.unnamed == 0
    # Another port, method or form, capitals and an early end are only counted.
    for line in ("CONNECT {}:80 HTTP/1.1\r\n\r\n", "GET http://{}/ HTTP/1.1\r\n\r\n",
                 "CONNECT [::1]:443 HTTP/1.1\r\n\r\n", "CONNECT CHATGPT.com:443 HTTP/1.1\r\n\r\n", "CONNECT"):
        asyncio.run(connect("chatgpt.com", line))
    assert item.unnamed == 5 and item.refused == {"ab.chatgpt.com"}, item.unnamed
    item.connections = {object() for _ in range(16)}
    asyncio.run(connect("chatgpt.com"))
    assert item.unnamed == 6
    item.connections = set()
    # A host name of 253 characters is recorded, a longer one is not.
    longest = ".".join(["a" * 63] * 3 + ["b" * 61])
    assert len(longest) == 253
    for host in (longest, longest + "c"):
        asyncio.run(connect(host))
    assert longest in item.refused and longest + "c" not in item.refused
    # At most 16 refused names are kept.
    for number in range(40):
        asyncio.run(connect(f"host{number}.example.org"))
    assert len(item.refused) == 16, len(item.refused)


if __name__ == "__main__":
    for check in (check_prompt, check_reasons, check_approval, check_canary, check_word, check_filter, check_sessions,
                  check_verdict, check_stopped, check_threads, check_question_reason, check_timeout, check_proxy_records):
        check()
    print("qualification reasons passed")

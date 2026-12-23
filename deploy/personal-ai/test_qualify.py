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
                 "start", "threads", "output", "turns", "usage", "executor",
                 "limited", "unreadable", "ended", "server"):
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
    item.returned = False
    item.remaining, item.errors = 1, errors
    item.request = dict(trial=NONCE, maxOutputBytes=64, prompt="question")
    item.path = Path("/nonexistent") / ("0" * 64)
    item.cancelled = False
    item.observed, item.refused = set(observed), set(refused)
    return item


def verdict(item, rc=0, output=NONCE.encode()):
    def filtered(provider, output, maximum, before, prompt):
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
    assert verdict(job(), rc=1)["reason"] == "ended"
    assert verdict(job(refused=["auth.openai.com"]), rc=1)["reason"] == "host"
    assert verdict(job(refused=["example.com"]), rc=1)["reason"] == "ended"
    assert verdict(job(observed=()), rc=1)["reason"] == "start"
    item = job()
    item.cancelled = True
    assert verdict(item)["reason"] == "signin"
    failed = verdict(job(refused=["auth.openai.com"]), output=b"FAIL")
    assert failed == dict(reason="tool", hosts=["chatgpt.com"], refused=["auth.openai.com"], unnamed=0)


# Every accepted message, quoted from the pinned programs. They printed them for
# invented answers of the provider. offline.py repeats the main ones in CI.
TURNS = b"Max turns reached\nError: max turns reached\n"
LIMIT = "ERROR: You’ve hit your usage limit. "
CREDITS = "https://chatgpt.com/settings/usage to purchase more credits or try again "
RETRY = "ERROR: exceeded retry limit, last status: 429 Too Many Requests{}. Try again later. " \
        "If this keeps happening, check your provider's rate limits.\n"
URL = "url: https://chatgpt.com/backend-api/codex/responses"
QUOTED = [
    ("OpenAI", "usage", LIMIT + "Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), "
                                "or try again later.\n"),
    ("OpenAI", "usage", LIMIT + "Upgrade to Pro (https://chatgpt.com/explore/pro), visit " + CREDITS + "later.\n"),
    ("OpenAI", "usage", LIMIT + "Upgrade to Pro (https://chatgpt.com/explore/pro), visit " + CREDITS + "at 6:50 PM.\n"),
    ("OpenAI", "usage", LIMIT + "Visit " + CREDITS + "at Dec 27th, 2026 4:10 AM.\n"),
    # A limit of the workspace, or one without a plan, is not the plan of the person.
    ("OpenAI", "limited", LIMIT + "To get more access now, send a request to your admin or try again later.\n"),
    ("OpenAI", "limited", LIMIT + "Try again later.\n"),
    ("OpenAI", "limited", RETRY.format("")),
    ("OpenAI", "limited", RETRY.format(", request id: 0a1b-req")),
    ("OpenAI", "provider", 'ERROR: unexpected status 403 Forbidden: {"detail": "x"}, ' + URL + "\n"),
    ("OpenAI", "provider", 'ERROR: unexpected status 503 Service Unavailable: {"detail": "x"}, ' + URL
     + ", cf-ray: 9abc-MXP, request id: 0a1b-req\n"),
    ("Grok", "turns", TURNS.decode()),
    ("Grok", "usage", "Error: You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher "
                      "limits, or try again later: https://grok.com/supergrok?referrer=grok-build\n"),
    ("Grok", "limited", "Error: Request failed (HTTP 429).\n"),
    ("Grok", "provider", 'Error: Internal error: {\n  "message": "API error (status 403 Forbidden): invented",\n'
                         '  "http_status": 403\n}\n'),
]
# Texts that only resemble a message, local notes and errors that name no cause.
OPEN = [
    "ERROR: You have hit your usage limit for this minute. Try again later.\n",
    "ERROR: You’ve hit your usage limit for GPT. Switch to another model now, or try again later.\n",
    "Error: You’ve hit the rate limit for your plan. Upgrade your account or try again later.\n",
    "ERROR: could not read local rate limit settings\n", "Error: Too many requests\n",
    "ERROR: unexpected status 503 Service Unavailable\n",
    "ERROR: unexpected status 503 Service Unavailable: x, url: https://auth.openai.com/oauth/token\n",
    "ERROR: unexpected status 200 OK: x, " + URL + "\n", "ERROR: stream closed\n",
    'Error: Internal error: {\n  "message": "API error (status 403 Forbidden): x",\n  "http_status": 429\n}\n', "",
]


def stated(provider, text, **values):
    return verdict(job(provider=provider, errors=text.encode(), **values), rc=1)["reason"]


def check_stopped():
    # Telemetry hosts never explain a failure, even on the list of the provider.
    grok = ["api.mixpanel.com", "grok.com"]
    assert verdict(job(refused=grok, provider="Grok", errors=TURNS), rc=1) == dict(
        reason="turns", hosts=["chatgpt.com"], refused=grok, unnamed=0)
    assert verdict(job(refused=grok, provider="Grok"), rc=1)["reason"] == "ended"
    for provider, reason, text in QUOTED:
        case = (provider, reason, text)
        assert stated(provider, text) == stated(provider, "warning: x\n" + text) == reason, case
        # The message decides before a refused renewal. It is about the same failure.
        assert stated(provider, text, refused=["auth.openai.com", "auth.x.ai"]) == reason, case
        # No permitted CONNECT, no answer of the provider.
        assert stated(provider, text, observed=()) == ("turns" if reason == "turns" else "start"), case
        # The whole message, at the start of a line, as the last one, from its own program.
        line = text.removeprefix("Max turns reached\n")
        for other in ("note: " + line, line + "Another message\n", line.rstrip()[:-12] + "\n",
                      line.rstrip() + " for this minute\n", line.rstrip(), line + "\n", line + "\f",
                      line.rstrip() + "\f\n", line.rstrip() + "\v\n", line.rstrip() + "\t\n", line.rstrip() + "\r\n", line.replace("rror: ", "rror: local ", 1)
                      .replace("RROR: ", "RROR: local ", 1)):
            assert stated(provider, other) == "ended", (case, other)
        for stranger in {"OpenAI", "Grok", "Claude", "Gemini"} - {provider}:
            assert stated(stranger, text) == "ended", (case, stranger)
    for text in OPEN:
        for provider in ("OpenAI", "Grok"):
            assert stated(provider, text) == "ended", (provider, text)
    assert stated("OpenAI", "", refused=["auth.openai.com"]) == "host"
    # A program that something killed is a fault of this server.
    for values in ({}, dict(observed=()), dict(refused=["auth.openai.com"]), dict(provider="Grok", errors=TURNS)):
        assert verdict(job(**values), rc=-9)["reason"] == "server", values
    # An answer decides alone. Error texts count only for a failed program.
    assert verdict(job(provider="Grok", errors=TURNS))["receipt"]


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
            item = job(observed=(), refused=["grok.com"], provider="Grok")
            item.denied = denied
            assert verdict(item, rc=1)["reason"] == reason
        # What the program states itself comes first.
        item.errors = TURNS
        assert verdict(item, rc=1)["reason"] == "turns"
        assert verdict(item, rc=-6)["reason"] == "threads"
        assert item.broken() == "threads"
        # After the program ended, a fault is never its own.
        item.returned, item.remaining = True, -1
        assert item.broken() == "server"
        item.returned, item.denied = False, 3
        assert item.broken() == "output"
        events.text = None
        assert runner.denied_threads() == 0


async def ask(output=b"", rc=0, home=(), late=False, trial=None, **values):
    """Run a whole question with the real filter. Only the program and the files are simulated."""
    item = job(**values)
    item.request = dict(operation="ask", maxOutputBytes=64, prompt="question", **({"trial": trial} if trial else {}))
    item.submitted, item.redemption = True, None
    item.ready = asyncio.get_running_loop().create_future()

    async def refresh():
        return dict(state="connected", generation="0" * 32)

    async def invoke(_):
        if late:
            await asyncio.sleep(9)
        if isinstance(output, int):
            # The real reader and the limit that stdout and stderr share.
            item.remaining = runner.LIMITS["outputBytes"]
            stream = asyncio.StreamReader()
            stream.feed_data(b"x" * output)
            stream.feed_eof()
            async with asyncio.TaskGroup() as group:
                group.create_task(item.read_output(stream, None))
        return rc, output

    @contextlib.asynccontextmanager
    async def access():
        yield

    snapshots = iter([[], list(home)])

    def profile():
        files = next(snapshots)
        if None in files:
            raise ValueError("profile too large")
        return files

    item.refresh, item.invoke, item.profile_access = refresh, invoke, access
    with (patch.object(runner, "profile", profile), patch.object(questions, "profile", profile),
          patch.object(runner, "destinations", lambda _: {"chatgpt.com"}), patch.object(runner, "clear"),
          patch.object(runner, "receipt", side_effect=OSError)):
        return await item.run(.05 if late else 5)


LONG_WORD = b"SIGNIN-VALUE-0123456789"
BROKEN = [  # The reason for a person, the reason of the check when it differs, the case.
    ("long", "answer", dict(output=b"four " * 20)),
    ("held", None, dict(output=LONG_WORD, home=[("auth.json", b"x" + LONG_WORD)])),
    ("held", None, dict(output=b"sk-abcdefghijklmnopqrstuvwx")),
    ("unreadable", None, dict(output=b" \n")),
    ("unreadable", None, dict(output=b"four \xff")),
    ("unreadable", None, dict(output=b"four", provider="Claude")),
    ("unreadable", None, dict(output=b"[]", provider="Claude")),
    ("unreadable", None, dict(output=b"{}", provider="Claude")),
    ("unreadable", None, dict(output=b'{"result":" "}', provider="Claude")),
    # Half a character: valid JSON that no text can hold.
    ("unreadable", None, dict(output=b'{"result":"\\ud800"}', provider="Claude")),
    # More text than all output may hold, whatever the length of the answer.
    ("output", None, dict(output=65537)),
    # Faults of this server: a home that grew too large, and a killed program.
    ("server", None, dict(output=LONG_WORD, home=[None])),
    ("server", None, dict(rc=-9)),
    ("start", None, dict(rc=1, observed=())),
    # The program failed and names no cause. A person gets no reason.
    (None, "ended", dict(rc=1)),
    (None, "ended", dict(output=b'{"is_error":true,"result":"x"}', provider="Claude")),
]


def check_question_reason():
    # A question of a person and the check both get only what is known.
    for person, check, case in BROKEN:
        reply = asyncio.run(ask(**case))
        assert reply == dict(state="unanswered", **({"reason": person} if person else {})), (case, reply)
        reply = asyncio.run(ask(**case, trial=NONCE))
        assert reply["reason"] == (check or person), (case, reply)
    # The answer is fine, and then a file of this server fails. Never the provider.
    assert asyncio.run(ask(b"four")) == dict(state="unanswered", reason="server")
    assert asyncio.run(ask(NONCE.encode(), trial=NONCE))["reason"] == "server"
    with patch.object(runner, "denied_threads", lambda: 1):
        # Refused threads explain a failed program, not a later fault.
        assert asyncio.run(ask(rc=1))["reason"] == "threads"
        assert asyncio.run(ask(b"four"))["reason"] == "server"
    # After a deadline nobody knows whether the provider answered.
    assert asyncio.run(ask(late=True)) == dict(state="uncertain")
    assert asyncio.run(ask(late=True, trial=NONCE))["reason"] == "time"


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
    # The gateway socket refused this one, so nothing may claim a connection.
    assert verdict(item, rc=1)["reason"] == "ended"
    assert "tried a permitted connection" in qualify.REASONS["ended"]
    assert "opened" not in " ".join(qualify.REASONS.values())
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

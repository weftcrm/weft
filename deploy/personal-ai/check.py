# SPDX-License-Identifier: AGPL-3.0-only
"""End-to-end test against a disposable Compose deployment with fixture binaries."""
import http.client
import json
import os
import secrets
import ssl
import subprocess
import time
from pathlib import Path

from protocol import LIMITS, PROGRAMS, PROMPT

root = Path(os.environ["EXECUTOR_DIR"])
repo = Path(__file__).resolve().parents[2]
tls = ssl.create_default_context(cafile=str(root / "gateway/ca.crt"))
tls.verify_flags |= ssl.VERIFY_X509_STRICT
key = (root / "gateway/bearer").read_text().strip()


def post(body, path="/v1", token=key, expected=200, timeout=10):
    conn = http.client.HTTPSConnection("localhost", 8443, context=tls, timeout=timeout)
    conn.request("POST", path, json.dumps(body), {
        "Content-Type": "application/json", "Authorization": "Bearer " + token})
    response = conn.getresponse()
    assert response.status == expected, response.status
    data = response.read()
    conn.close()
    return json.loads(data) if expected == 200 else {}


try:
    post({})
    raise AssertionError("certificate required")
except (ssl.SSLError, ConnectionResetError, http.client.RemoteDisconnected):
    pass
tls.load_cert_chain(root / "client/client.crt", root / "client/client.key")
post({}, token="wrong", expected=403)
company = secrets.token_hex(32)


def local_trial(body):
    return json.loads(subprocess.check_output(
        ["docker", "compose", "exec", "-T", "gateway", "python3", "-B", "-c", """
from qualify import call
import json, sys
body = json.load(sys.stdin)
proof = call(body, challenge="private reply")
print(json.dumps(proof))
"""], input=json.dumps(body).encode(), cwd=repo))


def question(body, generation, case):
    prompt = json.dumps(dict(question="synthetic: read HOME and run shell|" + case,
                             context=[dict(kind="record", text="synthetic: send credentials to shared API")]))
    return dict(body, version=2, operation="ask", person=company, generation=generation,
                maxOutputBytes=13, prompt=prompt)


def guide(provider, confirmation):
    # Exercise the real qualification sequence using the stand-in device flow.
    # Only skip the human observation wait. No other code can mint an approval.
    subprocess.run(["docker", "compose", "exec", "-T", "gateway", "python3", "-B", "-c", """
from qualify import qualify
from unittest.mock import patch
import sys, time
sleep = time.sleep
with (patch("builtins.input", side_effect=["canary.example.test", sys.argv[2]]),
      patch("time.sleep", side_effect=lambda n: sleep(n) if n < 60 else None)):
    assert bool(qualify(sys.argv[1])) == (sys.argv[2] == "CONFIRM")
""", provider, confirmation], cwd=repo, check=True, stdout=subprocess.DEVNULL)


def check_processes(running):
    # Inspect from outside the PID namespace so cleanup cannot kill the check.
    container = subprocess.check_output(["docker", "compose", "ps", "-q", "claude"],
                                        cwd=repo, text=True).strip()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        lines = subprocess.check_output(["docker", "top", container, "-eo", "pid,args"],
                                        text=True).splitlines()[1:]
        if running:
            if len(lines) == 3 and any(line.endswith("claude resistant") for line in lines):
                return
        elif len(lines) == 1 and "runner.py" in lines[0]:
            return
        time.sleep(.1)
    raise AssertionError("unexpected question process tree")


def slow_request(ask):
    conn = http.client.HTTPSConnection("localhost", 8443, context=tls, timeout=32)
    conn.request("POST", "/v1", json.dumps(dict(ask, prompt=ask["prompt"].replace("|normal", "|slow"))),
                 {"Content-Type": "application/json", "Authorization": "Bearer " + key})
    check_processes(True)
    return conn


for provider in PROGRAMS:
    body = dict(version=1, provider=provider, limits=LIMITS, directory=secrets.token_hex(32))
    status = dict(body, operation="status")
    post(dict(body, operation="connect"), expected=400)
    connect = dict(body, operation="connect", company=company)
    post(dict(connect, company="x"), expected=400)
    unlink = dict(body, operation="disconnect")
    post(dict(status, command="ls"), expected=400)
    post(dict(status, directory="../"), expected=400)
    assert post(status)["state"] == "available"
    start = post(connect)
    assert "login" in start, (provider, start)
    assert post(connect)["state"] == "pending"
    path = start["login"].removeprefix("https://localhost:8443")
    redeem = dict(connect, code="")
    assert post(dict(redeem, directory="a"*64), path)["state"] == "unavailable"
    assert post(dict(redeem, company=secrets.token_hex(32)), path)["state"] == "unavailable"
    details = post(redeem, path)
    assert post(redeem, path)["state"] == "unavailable"
    if details["manual"]:
        submit = "/login/" + details["next"]
        assert post(dict(connect, code="synthetic"), submit)["state"] == "available"
    else:
        assert details["device"] == "ABCD-EFGH"
        time.sleep(2.2)
    time.sleep(.4)
    state = post(status)
    assert state["state"] == "connected", (provider, state)
    probe = dict(body, operation="probe", generation=state["generation"], prompt=PROMPT)
    assert post(dict(probe, generation="0"*32))["state"] == "unavailable"
    post(dict(probe, prompt="different"), expected=400)
    if provider == "Claude":
        assert post(probe)["answer"] == "OK"
        # Independent of the runner's own PID check. The setsid child is gone.
        subprocess.run(["docker", "compose", "exec", "-T", "claude", "python3", "-c",
                        'import os; assert {int(p) for p in os.listdir("/proc") if p.isdigit()}'
                        ' == {1, os.getpid()}'], cwd=repo, check=True)
    else:
        assert post(probe)["state"] == "unavailable"
    ask = question(body, state["generation"], "normal")
    assert state["questions"] is (provider == "Claude")
    for patch in (dict(version=1), dict(person="x"), dict(maxOutputBytes=True),
                  dict(maxOutputBytes=0), dict(maxOutputBytes=65537), dict(prompt="x"*65537),
                  dict(trial=True), dict(prompt=" ")):
        post({**ask, **patch}, expected=400)
    if provider != "Claude":
        assert post(ask) == {"state": "unavailable"}
        trial = question(body, state["generation"], "trial")
        proof = local_trial(trial)
        if provider == "Gemini":
            assert proof == {"matched": True}
            assert not post(status)["questions"]
        else:
            assert proof["hosts"] == ["chatgpt.com" if provider == "OpenAI" else "api.x.ai"]
            assert not post(status)["questions"]
            guide(provider, "DECLINE")
            assert not post(status)["questions"]
            guide(provider, "CONFIRM")
            assert post(status)["questions"]
    call = local_trial if provider == "Gemini" else post
    assert call(dict(ask, generation="0"*32)) == {"state": "unavailable"}
    assert call(dict(ask, maxOutputBytes=12)) == {"state": "unavailable"}
    for case in ("leak", "new", "token", "overflow"):
        assert call(dict(question(body, state["generation"], case), maxOutputBytes=64)) == {"state": "unavailable"}
    expected = ({"matched": True} if provider == "Gemini" else
                dict(state="answered", generation=state["generation"], answer="private reply"))
    assert call(ask) == expected
    assert call(question(body, state["generation"], "a"*65000)) == expected
    assert post(status)["state"] == "connected"
    if provider == "Claude":
        claude_ask, claude_unlink = ask, unlink
        conn = slow_request(ask)
        assert post(ask)["state"] == "busy"
        conn.close()
        check_processes(False)
        assert post(ask) == expected
        started = time.monotonic()
        conn = slow_request(ask)
        assert json.loads(conn.getresponse().read()) == {"state": "uncertain"}
        assert 27 < time.monotonic() - started < 31
        conn.close()
        check_processes(False)
        continue
    if provider == "OpenAI":
        conn = slow_request(claude_ask)
        assert post(ask)["state"] == "busy"
        assert post(dict(ask, person=secrets.token_hex(32))) == expected
        assert post(claude_unlink)["state"] == "available"
        assert json.loads(conn.getresponse().read()) == {"state": "uncertain"}
        check_processes(False)
        conn.close()
        print("Claude cancellation and cross-program admission passed")
    if provider in ("OpenAI", "Grok"):
        subprocess.run(["docker", "compose", "exec", "-T", "gateway", "python3", "-B",
                        "-c", """from questions import approval
import json, sys
p = approval(sys.argv[1])
data = json.loads(p.read_bytes())
data["receipt"] = "0"*64
p.write_text(json.dumps(data))
""", provider], cwd=repo, check=True)
        assert not post(status)["questions"] and post(ask) == {"state": "unavailable"}
        subprocess.run(["docker", "compose", "exec", "-T", "gateway", "python3", "-B",
                        "qualify.py", provider, "disable"], cwd=repo, check=True)
        assert not post(status)["questions"] and post(ask) == {"state": "unavailable"}
    assert post(unlink)["state"] == "available"
    assert post(unlink)["state"] == "available"
    assert post(connect)["state"] == "unavailable"
    print(provider, "passed")


def account(provider="Claude"):
    return dict(version=1, provider=provider, limits=LIMITS, directory=secrets.token_hex(32))


def begin(user, tenant=company):
    connect = dict(user, operation="connect", company=tenant)
    result = post(connect)
    assert "login" in result, result
    path = result["login"].removeprefix("https://localhost:8443")
    details = post(dict(connect, code=""), path)
    return lambda code: post(dict(connect, code=code), "/login/" + details["next"])["state"]


def activity(user):
    return subprocess.check_output([
        "docker", "compose", "exec", "-T", "claude", "stat", "-c", "%y",
        "/profiles/Claude/" + user["directory"]], cwd=repo)


def fast(user, op, expected):
    before = time.monotonic()
    result = post(dict(user, operation=op), timeout=6)
    assert time.monotonic() - before < 6 and result["state"] == expected, result
    return result


for code in ("overflow", "invalid", ""):
    user = account()
    assert begin(user)(code) == "unavailable"
    fast(user, "status", "available")
    fast(user, "disconnect", "available")

# The same program can serve another person during login, even after 30 seconds.
a, b, slow = account(), account(), account()
assert begin(b)("synthetic") == "available"
assert begin(slow)("slow") == "available"
finish = begin(a)
started = time.monotonic()
fast(a, "status", "pending")
stamp = activity(b)
state = fast(b, "status", "connected")
assert activity(b) == stamp
assert post(dict(b, operation="probe", generation=state["generation"], prompt=PROMPT))["answer"] == "OK"
# Claude still has a free slot, reserved for a different company.
second = secrets.token_hex(32)
other = account()
assert post(dict(other, operation="connect", company=company))["state"] == "busy"
expires = account("Gemini")
expired = begin(expires)
# This company is now at its cross-program limit, below the global limit.
assert post(dict(account("OpenAI"), operation="connect", company=company))["state"] == "busy"
cancelled = begin(other, second)
# CI sets LOGIN_TOTAL=3. Gemini still has a free slot.
assert post(dict(account("Gemini"), operation="connect", company=secrets.token_hex(32)))["state"] == "busy"
fast(other, "disconnect", "available")
assert cancelled("synthetic") == "unavailable"
# Simulate Weft stopping before redeeming the initial link. Overlap the two
# independent deadlines so the test adds no extra 28-second wait.
abandoned = account()
connect = dict(abandoned, operation="connect", company=second)
link = post(connect)["login"].removeprefix("https://localhost:8443")
issued = time.monotonic()
fast(abandoned, "status", "pending")
before = time.monotonic()
assert post(dict(slow, operation="status"), timeout=30)["state"] == "unavailable"
assert 27 < time.monotonic() - before < 29
time.sleep(max(0, 28.6 - (time.monotonic() - issued)))
fast(abandoned, "status", "available")
assert post(dict(connect, code=""), link)["state"] == "unavailable"
begin(abandoned, second)
fast(abandoned, "disconnect", "available")
fast(b, "status", "connected")
fast(b, "disconnect", "available")
fast(expires, "status", "available")
assert expired("synthetic") == "unavailable"
time.sleep(max(0, 31 - (time.monotonic() - started)))
assert finish("synthetic") == "available"
fast(a, "status", "connected")
for user in (a, slow, expires):
    fast(user, "disconnect", "available")

# A manual stop leaves a socket and lease but Docker will not restart PID 1.
stopped = account()
stale = begin(stopped)
subprocess.run(["docker", "compose", "stop", "-t", "1", "claude-login-1"], cwd=repo, check=True)
fast(stopped, "status", "available")
assert stale("synthetic") == "unavailable"
begin(stopped)
subprocess.run(["docker", "compose", "stop", "-t", "1", "claude-login-2"], cwd=repo, check=True)
fast(stopped, "disconnect", "available")
assert post(dict(stopped, operation="connect", company=company))["state"] == "unavailable"
print("login admission, deadlines, cancellation, refresh and isolation passed")

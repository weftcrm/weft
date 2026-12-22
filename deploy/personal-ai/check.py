# SPDX-License-Identifier: AGPL-3.0-only
"""End-to-end test against a disposable Compose deployment with fixture binaries."""
import http.client
import json
import os
import secrets
import ssl
import time
import subprocess
from pathlib import Path

from protocol import LIMITS, PROGRAMS, PROMPT

root = Path(os.environ["EXECUTOR_DIR"])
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
for provider in PROGRAMS:
    body = dict(version=1, provider=provider, limits=LIMITS, directory=secrets.token_hex(32))
    status = dict(body, operation="status")
    post(dict(body, operation="connect"), expected=400)
    connect = dict(body, operation="connect", company=company)
    unlink = dict(body, operation="disconnect")
    post(dict(status, command="ls"), expected=400)
    post(dict(status, directory="../"), expected=400)
    assert post(status)["state"] == "available"
    start = post(connect)
    assert "login" in start, (provider, start)
    path = start["login"].removeprefix("https://localhost:8443")
    redeem = dict(connect, code="")
    assert post(dict(redeem, directory="a"*64), path)["state"] == "unavailable"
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
    else:
        assert post(probe)["state"] == "unavailable"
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
        "/profiles/Claude/" + user["directory"]], cwd=Path(__file__).resolve().parents[2])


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
other = account()
cancelled = begin(other)
# Two occupied Claude slots, one tenant at capacity across all providers.
assert post(dict(account("Gemini"), operation="connect", company=company))["state"] == "busy"
assert post(dict(account(), operation="connect", company=secrets.token_hex(32)))["state"] == "busy"
expires = account("Gemini")
expired = begin(expires, secrets.token_hex(32))
# CI sets LOGIN_TOTAL=3. Gemini still has a free slot.
assert post(dict(account("Gemini"), operation="connect", company=secrets.token_hex(32)))["state"] == "busy"
fast(other, "disconnect", "available")
assert cancelled("synthetic") == "unavailable"
replacement = account()
begin(replacement)
fast(replacement, "disconnect", "available")
before = time.monotonic()
assert post(dict(slow, operation="status"), timeout=30)["state"] == "unavailable"
assert 27 < time.monotonic() - before < 29
fast(b, "status", "connected")
fast(b, "disconnect", "available")
fast(expires, "status", "available")
assert expired("synthetic") == "unavailable"
time.sleep(max(0, 31 - (time.monotonic() - started)))
assert finish("synthetic") == "available"
fast(a, "status", "connected")
for user in (a, slow, expires):
    fast(user, "disconnect", "available")
print("login admission, deadlines, cancellation, refresh and isolation passed")

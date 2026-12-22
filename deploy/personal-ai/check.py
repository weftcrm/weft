# SPDX-License-Identifier: AGPL-3.0-only
"""End-to-end test against a disposable Compose deployment with fixture binaries."""
import http.client
import json
import os
import secrets
import ssl
import time
from pathlib import Path

from protocol import LIMITS, PROGRAMS, PROMPT

root = Path(os.environ["EXECUTOR_DIR"])
tls = ssl.create_default_context(cafile=str(root / "gateway/ca.crt"))
tls.verify_flags |= ssl.VERIFY_X509_STRICT
key = (root / "gateway/bearer").read_text().strip()


def post(body, path="/v1", token=key, expected=200):
    conn = http.client.HTTPSConnection("localhost", 8443, context=tls, timeout=10)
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
for provider in PROGRAMS:
    body = dict(version=1, provider=provider, limits=LIMITS, directory=secrets.token_hex(32))
    status = dict(body, operation="status")
    connect = dict(body, operation="connect")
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
for code in ("overflow", "wait"):
    body = dict(body, directory=secrets.token_hex(32), provider="Claude")
    connect = dict(body, operation="connect")
    path = post(connect)["login"].removeprefix("https://localhost:8443")
    details = post(dict(connect, code=""), path)
    if code == "wait":
        # Disconnect while the CLI is still listening for input.
        pass
    else:
        post(dict(connect, code=code), "/login/" + details["next"])
    time.sleep(.5)
    if code == "overflow":
        assert post(dict(body, operation="status"))["state"] == "available"
    assert post(dict(body, operation="disconnect"))["state"] == "available"

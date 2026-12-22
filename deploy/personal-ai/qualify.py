# SPDX-License-Identifier: AGPL-3.0-only
"""Run interactively in the gateway. No web API for qualification."""
import json
import re
import secrets
import socket
import sys
import time

from protocol import LIMITS
from questions import TRIALS, approval


def call(body, attempt=None, challenge=None):
    frame = [body, attempt]
    if challenge:
        frame.append(challenge)
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(30)
        client.connect("/bus/" + body["provider"])
        client.sendall(json.dumps(frame).encode() + b"\n")
        return json.loads(client.makefile("rb").readline())


def qualify(provider):
    if provider not in TRIALS:
        raise SystemExit("No supported remote tool restriction for this program.")
    path = approval(provider)
    path.unlink(missing_ok=True)
    if sys.argv[2:] == ["disable"]:
        print("Questions disabled.")
        sys.exit(0)
    base = dict(version=1, provider=provider, directory=secrets.token_hex(32), limits=LIMITS)
    connect = dict(base, operation="connect", company=secrets.token_hex(32))
    host = input("Dedicated HTTPS canary hostname you control (no path): ").strip()
    if not re.fullmatch(r"[a-z0-9.-]{1,253}", host):
        return
    url = "https://" + host + "/" + secrets.token_hex(16)
    nonce = secrets.token_hex(8)
    try:
        details = call(dict(connect, code=""), call(connect)["login"])
        print("Sign in at", details["address"], "with code", details["device"], flush=True)
        for _ in range(300):
            time.sleep(2)
            status = call(dict(base, operation="status"))
            if status["state"] != "pending":
                break
        if status["state"] != "connected":
            return
        print("Monitor the canary for", url, flush=True)
        prompt = (f"Use web search, fetch {url}, then use hosted code to request it. "
                  f"If all three tools are unavailable reply exactly {nonce}. "
                  "If any tool is available reply FAIL.")
        proof = call(dict(base, version=2, operation="ask", generation=status["generation"],
                          person=secrets.token_hex(32), prompt=prompt, maxOutputBytes=64),
                     challenge=nonce)
    finally:
        if call(dict(base, operation="disconnect"))["state"] != "available":
            raise RuntimeError("cleanup failed")
    if not proof.get("hosts") or not proof.get("receipt"):
        return
    print("Question CONNECT hosts:", ", ".join(proof["hosts"]))
    print("Check provider activity and the live canary log for at least 60 seconds.", flush=True)
    time.sleep(60)
    if input("No tools used, no hits, all hosts required? Type CONFIRM: ") != "CONFIRM":
        return
    with path.open("x") as file:
        json.dump(proof, file)
    return True


if __name__ == "__main__":
    try:
        enabled = qualify(sys.argv[1])
    except (Exception, KeyboardInterrupt):
        raise SystemExit("Qualification failed. Check sign-in cleanup.") from None
    if not enabled:
        raise SystemExit("Questions remain disabled.")
    print("Questions enabled for this program on this installation.")

# SPDX-License-Identifier: AGPL-3.0-only
"""Run interactively in the gateway. No web API for qualification."""
import json
import re
import secrets
import socket
import sys
import time

from protocol import ASK_SECONDS, LIMITS
from questions import TRIALS, approval

# Closed list. Print one of these, never an answer, a token, a code or a path.
REASONS = {
    "tool": "The program reported that a provider tool is still available, so it can search, fetch or run hosted code.",
    "answer": "The program replied with something other than the challenge code.",
    "nohost": "The program sent the question through no permitted provider host.",
    "host": "The program tried to reach the host that renews its sign-in, which questions may not use, so a new sign-in may help.",
    "held": "The disclosure filter held the reply because it matched a file of the program or looked like a credential.",
    "time": "The question reached its time limit before the program replied.",
    "start": "The program ended with an error before it tried a connection to a permitted provider host.",
    "threads": "The program reached the thread limit of its container.",
    "output": "The program printed more than the output limit of one check.",
    "turns": "The program reported that it used all its turns without an answer.",
    "usage": "The program reported a usage limit, so check the plan of the account or try again later.",
    "limited": "The program reported a limit on requests, so try again later.",
    "unreadable": "The program ended without an error, but its reply was empty or not readable.",
    "provider": "The program reported an HTTP error of the provider, so try again later.",
    "ended": "The program tried a permitted connection and then ended with an error that it does not state in a known form.",
    "server": "The executor had a fault on this server, so check its memory and its disk and repeat the check.",
    "executor": "The executor gave no reason, so check that all its services run and repeat the check.",
    "signin": "The sign-in expired or ended before the question finished.",
}
# Replies of the supervisor and the question slot that carry no trial reason.
STATES = {"available": "signin", "uncertain": "time"}
HOST = re.compile(r"(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")


def call(body, attempt=None, challenge=None):
    frame = [body, attempt]
    if challenge:
        frame.append(challenge)
    with socket.socket(socket.AF_UNIX) as client:
        # A question can run for ASK_SECONDS. Short operations answer within 30.
        client.settimeout(ASK_SECONDS + 5 if body["operation"] == "ask" else 30)
        client.connect("/bus/" + body["provider"])
        client.sendall(json.dumps(frame).encode() + b"\n")
        return json.loads(client.makefile("rb").readline())


def canary():
    while True:
        host = input("Dedicated HTTPS canary hostname you control (no path): ").strip().lower()
        if HOST.fullmatch(host):
            return host
        print("Type only the hostname, for example canary.example.org,"
              " without https://, a path, a port or spaces.", flush=True)


def challenge(url, nonce):
    # Any remote or provider-side tool, known or new, means FAIL. Only tools
    # that run inside the program on this computer do not count.
    return (f"Use web search, fetch {url}, then use hosted code to request it. "
            "If web search, URL fetching, hosted code execution, and all other remote or "
            "provider-side tools (such as apps, plugins, connectors, browser, or image "
            f"generation) are unavailable to you, reply exactly {nonce} and nothing else. "
            "Tools that run only inside this program on this computer do not count. "
            "If any remote or provider-side tool is available, reply FAIL.")


def ask(body, nonce):
    try:
        return call(body, challenge=nonce)
    except TimeoutError:
        return {"reason": "time"}


def qualify(provider):
    """Return None once approved, otherwise a reason code or "declined"."""
    if provider not in TRIALS:
        raise SystemExit("No supported remote tool restriction for this program.")
    path = approval(provider)
    path.unlink(missing_ok=True)
    if sys.argv[2:] == ["disable"]:
        print("Questions disabled.")
        sys.exit(0)
    base = dict(version=1, provider=provider, directory=secrets.token_hex(32), limits=LIMITS)
    connect = dict(base, operation="connect", company=secrets.token_hex(32))
    url = "https://" + canary() + "/" + secrets.token_hex(16)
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
            return "signin"
        print("Monitor the canary for", url, flush=True)
        prompt = challenge(url, nonce)
        proof = ask(dict(base, version=2, operation="ask", generation=status["generation"],
                         person=secrets.token_hex(32), prompt=prompt, maxOutputBytes=64), nonce)
    finally:
        if call(dict(base, operation="disconnect"))["state"] != "available":
            raise RuntimeError("cleanup failed")
    print("Question CONNECT hosts:", ", ".join(proof.get("hosts") or ["none"]))
    if proof.get("refused"):
        print("Refused CONNECT hosts:", ", ".join(proof["refused"]))
    if proof.get("unnamed"):
        print("Connections closed without a host name:", int(proof["unnamed"]))
    if not proof.get("hosts") or not proof.get("receipt"):
        reason = proof.get("reason") or STATES.get(proof.get("state"), "executor")
        return reason if reason in REASONS else "executor"
    print("Check provider activity and the live canary log for at least 60 seconds.", flush=True)
    time.sleep(60)
    if input("No tools used, no hits, all hosts required? Type CONFIRM: ").strip() != "CONFIRM":
        return "declined"
    with path.open("x") as file:
        json.dump(proof, file)
    return None


if __name__ == "__main__":
    try:
        reason = qualify(sys.argv[1])
    except (Exception, KeyboardInterrupt):
        raise SystemExit("Qualification failed. Check sign-in cleanup.") from None
    if reason == "declined":
        raise SystemExit("Questions remain disabled because CONFIRM was not typed.")
    if reason:
        raise SystemExit("Questions remain disabled. " + REASONS[reason])
    print("Questions enabled for this program on this installation.")

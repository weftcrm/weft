# SPDX-License-Identifier: AGPL-3.0-only
"""Question-only egress and disclosure policy. Never persist CLI changes from a question."""
import hashlib
import hmac
import json
import re
from pathlib import Path

from protocol import PROGRAMS
from store import HOME, MAX_PROFILE

# Exclude login, general Google APIs and unrelated shared services even during trials.
CANDIDATES = {
    "Claude": {"api.anthropic.com"},
    "OpenAI": {"chatgpt.com", "api.openai.com"},
    "Grok": {"api.x.ai", "cli-chat-proxy.grok.com"},
    "Gemini": {"cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com",
               "antigravity-pa.googleapis.com"},
}
TRIALS = {"OpenAI", "Grok"}


def profile():
    total = 0
    for parent, _, names in HOME.walk(on_error=raise_error):
        for name in names:
            file = parent / name
            if file.is_symlink() or not file.is_file():
                continue
            total += file.stat().st_size
            if total > MAX_PROFILE:
                raise ValueError("profile too large")
            yield file.read_bytes()


def raise_error(error):
    raise error


def filtered(provider, output, maximum, before):
    if provider == "Claude":
        result = json.loads(output)
        if result.get("is_error"):
            raise ValueError("provider error")
        answer = result["result"]
    else:
        answer = output.decode().strip()
    if not answer.strip() or re.search(r"\x00|eyJ|sk-|ya29\.|1//", answer):
        raise ValueError("unsafe answer")
    data = answer.encode()
    if len(data) > maximum:
        raise ValueError("oversized answer")
    if len(data) >= 16:
        windows = {data[i:i+16] for i in range(len(data)-15)}
        for files in (before, profile()):
            for blob in files:
                if any(blob[i:i+16] in windows for i in range(len(blob)-15)):
                    raise ValueError("private answer")
    return answer


def approval(provider):
    return Path("/bus", provider + ".approved")


def receipt(provider, hosts):
    # Bind operator evidence to this installation, binary and registry revision.
    program = PROGRAMS[provider]
    with Path("/programs", program["program"]).open("rb") as binary:
        digest = hashlib.file_digest(binary, "sha256").hexdigest()
    message = json.dumps(["questions-v1", provider, program, digest, sorted(hosts)]).encode()
    return hmac.digest(Path("/storage.key").read_bytes(), message, "sha256").hex()


def destinations(provider):
    if provider == "Claude":
        return CANDIDATES[provider]
    if provider in TRIALS and approval(provider).is_file():
        try:
            proof = json.loads(approval(provider).read_bytes())
            hosts = set(proof["hosts"])
            if hosts and hosts <= CANDIDATES[provider] and hmac.compare_digest(
                    proof["receipt"], receipt(provider, hosts)):
                return hosts
        except (OSError, KeyError, ValueError, TypeError):
            pass
    return set()

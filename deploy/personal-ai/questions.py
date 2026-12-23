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


TOKEN = re.compile(r"\x00|\bsk-[A-Za-z0-9_-]{20,}|\beyJ[A-Za-z0-9_-]{8,}\."
                   r"|(?:ya29\.|1//)[A-Za-z0-9_-]{20,}")


def sensitive(window):
    # Skip formatting runs only. Even a low-variety alphanumeric credential
    # fragment must still match the before/after profile.
    return len(set(window)) > 3 or re.search(rb"[A-Za-z0-9\x80-\xff]", window) is not None


def word(answer):
    # A challenge reply may carry quotes, emphasis or a final period. Nothing else.
    return re.fullmatch(r"[\s`'\"*]*(.*?)[\s`'\"*]*\.?[\s`'\"*]*", answer, re.S)[1]


def filtered(provider, output, maximum, before, prompt=""):
    if provider == "Claude":
        result = json.loads(output)
        if result.get("is_error"):
            raise ValueError("provider error")
        answer = result["result"]
    else:
        answer = output.decode().strip()
    if not answer.strip() or TOKEN.search(answer):
        raise ValueError("unsafe answer")
    data = answer.encode()
    if len(data) > maximum:
        raise ValueError("oversized answer")
    if len(data) >= 16:
        # The person asking already knows the question. Grok 1.0.116 always
        # writes it to its home, so skip windows that repeat it. Grok also
        # writes the answer there, which still holds its longer answers.
        asked = prompt.encode()
        known = {asked[i:i+16] for i in range(len(asked)-15)}
        windows = {window for i in range(len(data)-15)
                   if sensitive(window := data[i:i+16]) and window not in known}
        if not windows:
            return answer
        pieces = {data[i:i+8] for i in range(len(data)-7)}
        for files in (before, profile()):
            for blob in files:
                if leaked(blob, pieces, windows):
                    raise ValueError("private answer")
    return answer


def leaked(blob, pieces, windows):
    # Any 16-byte window of the blob starting at p contains the 8-byte block at
    # the next multiple of 8, between p and p+7. Probe only those blocks, then
    # check the eight windows that can contain a matching block.
    for q in range(0, len(blob) - 7, 8):
        if blob[q:q+8] in pieces:
            for p in range(max(0, q - 7), min(q, len(blob) - 16) + 1):
                if blob[p:p+16] in windows:
                    return True
    return False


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
    if not PROGRAMS[provider]["questions"]:
        return set()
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

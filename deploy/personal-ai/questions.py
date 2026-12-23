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
# The programs renew the sign-in at these hosts, which questions may not use. They
# also try hosts for usage events and go on without them.
RENEWAL = {"OpenAI": {"auth.openai.com"}, "Grok": {"auth.x.ai"}, "Gemini": {"oauth2.googleapis.com"}}
# Fixed texts of the pinned programs on stderr. They only select a reason, and
# each one states that reason itself. Any other text gives none.
TURNS = re.compile(rb"(?m)^Error: max turns reached\b")
# A quota of the plan, in the words of the program. A 429 alone can also be a
# short limit or a busy service.
USAGE = re.compile(rb"(?m)^E(?:RROR|rror): .*\b(?:(?:hit|reached) your (?:free )?(?:Grok Build )?"
                   rb"(?:usage|weekly) limit|hit the credit limit for your plan)\b")
LIMITED = re.compile(rb"(?m)^E(?:RROR|rror): .*(?:\brate limit\b|\bstatus: 429\b)"
                     rb"|^  \"http_status\": 429\r?$")
# An HTTP error status that came back over the encrypted connection.
STATUS = re.compile(rb"(?m)^ERROR: unexpected status [45]\d\d\b|^  \"http_status\": [45]\d\d\r?$")
# Where a program records each question. Grok 1.0.116 always writes the question
# and the whole answer there and has no option to stop it.
SESSIONS = {"Grok": ".grok/sessions/"}


def profile():
    """Yield (relative name, contents) for every regular file of the home."""
    total = 0
    for parent, _, names in HOME.walk(on_error=raise_error):
        for name in names:
            file = parent / name
            if file.is_symlink() or not file.is_file():
                continue
            total += file.stat().st_size
            if total > MAX_PROFILE:
                raise ValueError("profile too large")
            yield str(file.relative_to(HOME)), file.read_bytes()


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


def readable(provider, output):
    if provider != "Claude":
        try:
            return output.decode().strip()
        except UnicodeDecodeError:
            raise ValueError("unreadable answer") from None
    try:
        result = json.loads(output)
        failed, answer = result.get("is_error"), result.get("result")
    except (ValueError, AttributeError):
        raise ValueError("unreadable answer") from None
    if failed:
        # The program says that it failed, not who caused it.
        raise ValueError("program error")
    if not isinstance(answer, str):
        raise ValueError("unreadable answer")
    return answer


def filtered(provider, output, maximum, before, prompt=""):
    answer = readable(provider, output)
    if not answer.strip():
        raise ValueError("unreadable answer")
    if TOKEN.search(answer):
        raise ValueError("unsafe answer")
    data = answer.encode()
    if len(data) > maximum:
        raise ValueError("oversized answer")
    if len(data) >= 16:
        # The person asking already knows the question. Grok 1.0.116 always
        # writes it to its home, so skip windows that repeat it.
        asked = prompt.encode()
        known = {asked[i:i+16] for i in range(len(asked)-15)}
        windows = {window for i in range(len(data)-15)
                   if sensitive(window := data[i:i+16]) and window not in known}
        if not windows:
            return answer
        pieces = {data[i:i+8] for i in range(len(data)-7)}
        old = {name for name, _ in before}
        for files in (before, profile()):
            for name, blob in files:
                if name not in old and name.startswith(SESSIONS.get(provider, "\0")):
                    blob = recorded(blob, answer)
                if leaked(blob, pieces, windows):
                    raise ValueError("private answer")
    return answer


def recorded(blob, answer):
    # A session file that this question created holds the whole answer as the
    # program recorded it. Remove only those whole copies. Every other byte of
    # the file, every older file and every sign-in file is still compared, so a
    # profile value in the answer still matches at its original place.
    for copy in {answer, json.dumps(answer)[1:-1], json.dumps(answer, ensure_ascii=False)[1:-1]}:
        blob = blob.replace(copy.encode(), b"\0")
    return blob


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

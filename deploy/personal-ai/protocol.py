# SPDX-License-Identifier: AGPL-3.0-only
import asyncio
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit, parse_qsl

PROGRAMS = json.loads(Path("registry.json").read_text())
DESTINATIONS = {
    "Claude": {"claude.com", "claude.ai", "platform.claude.com", "console.anthropic.com",
               "api.anthropic.com", "platform.claude.ai"},
    "OpenAI": {"auth.openai.com", "chatgpt.com", "api.openai.com"},
    "Gemini": {"accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com",
               "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com",
               "antigravity-pa.googleapis.com", "antigravity.google"},
    "Grok": {"accounts.x.ai", "auth.x.ai", "grok.com", "api.x.ai",
             "code.grok.com", "cli-chat-proxy.grok.com"},
}
LIMITS = dict(timeoutMs=30000, memoryMiB=1024, processes=32, diskMiB=512, outputBytes=65536)
# A question has its own deadline, apart from the 28 seconds of short operations.
# Weft waits 100 seconds for an answer, so the maximum leaves transport margin.
ASK_SECONDS = int(os.environ.get("ASK_SECONDS", "90"))
if not 28 <= ASK_SECONDS <= 95:
    raise ValueError("invalid question deadline")
FRAME = 512 * 1024
PROMPT = "Reply with exactly OK."


def valid(body, attempt):
    base = {"version", "directory", "provider", "operation", "limits"}
    if not isinstance(body, dict) or not base <= body.keys():
        return False
    if (body["version"] != (2 if body["operation"] == "ask" else 1) or type(body["version"]) is not int
            or body["limits"] != LIMITS or body["provider"] not in PROGRAMS
            or not re.fullmatch("[0-9a-f]{64}", body["directory"])):
        return False
    op = body["operation"]
    if op == "connect":
        base.add("company")
        if not re.fullmatch("[0-9a-f]{64}", body.get("company", "")):
            return False
    if attempt:
        return (op == "connect" and set(body) == base | {"code"}
                and re.fullmatch(r"[!-~]{0,2048}", body["code"]))
    if op == "ask":
        return (set(body) == base | {"prompt", "generation", "person", "maxOutputBytes"}
                and re.fullmatch("[0-9a-f]{32}", body["generation"])
                and re.fullmatch("[0-9a-f]{64}", body["person"])
                and type(body["maxOutputBytes"]) is int
                and 1 <= body["maxOutputBytes"] <= LIMITS["outputBytes"]
                and isinstance(body["prompt"], str) and body["prompt"].strip()
                and "\x00" not in body["prompt"] and len(body["prompt"].encode()) <= 65536)
    if op == "probe":
        return (set(body) == base | {"prompt", "generation"} and body["prompt"] == PROMPT
                and re.fullmatch("[0-9a-f]{32}", body["generation"]))
    return set(body) == base and op in ("status", "connect", "disconnect")


def challenge(provider, output):
    # Return only a provider address and a short device code. Never forward a transcript.
    clean = re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]", "", output.decode(errors="replace"))
    device = provider in ("OpenAI", "Grok")
    for link in re.findall(r"https://[^\s\x00-\x1f<>\"']{1,4096}(?=\s)", clean):
        url = urlsplit(link)
        if (url.netloc not in DESTINATIONS[provider] or url.fragment or "\\" in link
                or any(k.lower() in ("code", "access_token", "token", "id_token",
                                     "refresh_token") for k, _ in parse_qsl(url.query))):
            continue
        if not device:
            if "authorize" in url.path or "oauth" in url.path:
                return dict(address=link, manual=True)
            continue
        code = re.search(r"(?m)(?:^|[ \t:])[ \t]*([A-Z0-9]{3,6}-[A-Z0-9]{3,6}|[A-Z0-9]{6,12})[ \t]*\r?$", clean)
        if code:
            # Grok prints this wording when its server sent a complete address.
            # The person then only confirms the code shown on the provider page.
            confirm = provider == "Grok" and "Confirm this code in your browser:" in clean
            return dict(address=link, device=code[1], manual=False, confirm=confirm)


async def bridge(client, remote):
    async def pump(reader, writer):
        while chunk := await reader.read(16384):
            writer.write(chunk)
            await writer.drain()

    tasks = [asyncio.create_task(pump(client[0], remote[1])),
             asyncio.create_task(pump(remote[0], client[1]))]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        client[1].close()
        remote[1].close()

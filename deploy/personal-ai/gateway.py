# SPDX-License-Identifier: AGPL-3.0-only
"""mTLS endpoint and destination firewall. No access to profiles."""
import asyncio
import hmac
import ipaddress
import json
import os
import re
import socket
import ssl
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import web
from protocol import ASK_SECONDS, DESTINATIONS, FRAME, PROGRAMS, bridge, valid


async def client_hello(reader, host):
    """Check SNI before dialing a shared provider IP. No TLS termination."""
    names = []
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)

    def capture(_, name, __):
        names.append(name)
        return ssl.ALERT_DESCRIPTION_USER_CANCELLED

    context.sni_callback = capture
    incoming = ssl.MemoryBIO()
    parser = context.wrap_bio(incoming, ssl.MemoryBIO(), server_side=True)
    data = bytearray()
    while len(data) < 32768:
        chunk = await reader.read(4096)
        if not chunk:
            break
        data.extend(chunk)
        incoming.write(chunk)
        try:
            parser.do_handshake()
        except ssl.SSLWantReadError:
            continue
        except ssl.SSLError:
            if names == [host]:
                return data
        break
    raise ValueError("provider mismatch")


async def tunnel(provider, reader, writer):
    try:
        # A provider connection can last as long as a question.
        async with asyncio.timeout(max(30, ASK_SECONDS + 2)):
            header = await reader.readuntil(b"\r\n\r\n")
            match = re.fullmatch(rb"CONNECT ([a-z0-9.-]+):443 HTTP/1\.[01]",
                                 header.split(b"\r\n", 1)[0])
            if not match or (host := match[1].decode()) not in DESTINATIONS[provider]:
                return
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            hello = await client_hello(reader, host)
            # Resolve once here. No DNS, numeric destinations or arbitrary ports for clients.
            answers = await asyncio.get_running_loop().getaddrinfo(
                host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
            ips = [ipaddress.ip_address(a[4][0]) for a in answers]
            if not ips or any(not ip.is_global or ip.is_multicast or str(ip) == "168.63.129.16" for ip in ips):
                return
            remote = await asyncio.open_connection(str(ips[0]), 443)
            remote[1].write(hello)
            await bridge((reader, writer), remote)
    except Exception:
        pass
    finally:
        writer.close()


async def handle(request):
    headers = {"Cache-Control": "no-store"}
    if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), bearer):
        raise web.HTTPForbidden()
    if request.content_type != "application/json" or request.query_string:
        raise web.HTTPBadRequest()
    attempt = request.match_info.get("attempt")
    try:
        body = await request.json()
        if not valid(body, attempt):
            raise ValueError()
    except Exception:
        raise web.HTTPBadRequest() from None
    try:
        async with asyncio.timeout(ASK_SECONDS + 2 if body["operation"] == "ask" else 30):
            reader, writer = await asyncio.open_unix_connection("/bus/" + body["provider"], limit=FRAME)
            try:
                writer.write(json.dumps([body, attempt]).encode() + b"\n")
                result = json.loads(await reader.readline())
            finally:
                writer.close()
            if "login" in result:
                result["login"] = origin + "/login/" + result["login"]
            return web.json_response(result, headers=headers)
    except Exception:
        state = "uncertain" if body["operation"] == "ask" else "unavailable"
        return web.json_response({"state": state}, headers=headers)


async def proxies(app):
    servers = []
    for provider in PROGRAMS:
        path = Path("/bus", provider + ".proxy")
        path.unlink(missing_ok=True)
        servers.append(await asyncio.start_unix_server(
            lambda r, w, p=provider: asyncio.create_task(tunnel(p, r, w)), path, limit=8192))
    yield
    for server in servers:
        server.close()


if __name__ == "__main__":
    os.umask(0o077)
    origin = os.environ["ORIGIN"]
    if urlsplit(origin).scheme != "https" or origin != "https://" + urlsplit(origin).netloc:
        raise ValueError("invalid origin")
    key = Path("/keys/bearer").read_bytes().strip()
    if not re.fullmatch(b"[a-f0-9]{64}", key):
        raise ValueError("invalid service key")
    bearer = b"Bearer " + key
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain("/keys/server.crt", "/keys/server.key")
    tls.load_verify_locations("/keys/ca.crt")
    tls.verify_mode = ssl.CERT_REQUIRED
    app = web.Application(client_max_size=FRAME, handler_args={"auto_decompress": False})
    app.cleanup_ctx.append(proxies)
    app.router.add_post("/v1", handle)
    app.router.add_post("/login/{attempt:[A-Za-z0-9_-]{32}}", handle)
    web.run_app(app, host="0.0.0.0", port=8443, ssl_context=tls, access_log=None, handler_cancellation=True)

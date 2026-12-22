// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { bridge, incoming, verify } from "./src/bridge.ts";

const line = { session: "sales", apiKey: "synthetic", phone: "12025550100" };
const origin = "https://bridge.example";
const data = {
  id: "m1",
  from: "123@lid",
  chatId: "123@lid",
  fromMe: false,
  isGroup: false,
  timestamp: 1706868000,
  body: " STOP ",
};
test("verifies the signed session before routing", () => {
  const raw = Buffer.from(
    JSON.stringify({
      event: "message.received",
      sessionId: "sales",
      idempotencyKey: "first",
      data,
    }),
  );
  const signature = "sha256=" + createHmac("sha256", "test").update(raw).digest("hex");
  expect(verify(raw, signature, "test", "sales")).toEqual({
    key: "first",
    event: "message.received",
    data,
  });
  expect(verify(raw, signature, "test", "support")).toBeNull();
  expect(verify(raw, signature, "other", "sales")).toBeNull();
  expect(verify(Buffer.concat([raw, Buffer.from(" ")]), signature, "test", "sales")).toBeNull();
  expect(verify(raw, "", "test", "sales")).toBeNull();
  expect(incoming(data)).toMatchObject({ user: "123@lid", phone: "", stop: true });
  expect(incoming({ ...data, senderPhone: "12025550101" })).toMatchObject({
    user: "123@lid",
    phone: "12025550101",
  });
  for (const unsafe of [
    { fromMe: true },
    { isGroup: true },
    { chatId: "456@lid" },
    { isStatusBroadcast: true },
    { timestamp: 1e12 },
  ])
    expect(incoming({ ...data, ...unsafe })).toBeNull();
});
test("checks session identity before claiming and never retries a lost reply", async () => {
  let sends = 0,
    claims = 0;
  let current: { id: string; phone: string | null; status: string } = {
    id: line.session,
    phone: line.phone,
    status: "ready",
  };
  const client = bridge(origin, line, async (url, init) => {
    expect(init.redirect).toBe("error");
    expect(init.headers).toMatchObject({ "X-API-Key": line.apiKey });
    if (url === origin + "/api/sessions/sales") return Response.json(current);
    sends++;
    expect(url).toBe(origin + "/api/sessions/sales/messages/send-text");
    expect(init.headers).toMatchObject({ "Idempotency-Key": "once" });
    throw Error("synthetic transport loss");
  });
  const send = () => client.send("once", "123@lid", "hello", async () => ++claims === 1);
  expect(await send()).toEqual({ status: "uncertain" });
  expect(await send()).toEqual({ status: "blocked" });
  current = { ...current, id: "support" };
  expect(await send()).toEqual({ status: "blocked" });
  current = { ...current, id: "sales", phone: "12025550101" };
  expect(await send()).toEqual({ status: "blocked" });
  current = { ...current, phone: null };
  expect(await send()).toEqual({ status: "blocked" });
  expect(claims).toBe(2);
  expect(sends).toBe(1);
});
test("restricts pairing to PNG and redacts remote errors", async () => {
  const qr = "data:image/png;base64,ZmFrZQ==";
  const urls: string[] = [];
  const client = bridge(origin, line, async (url) => {
    urls.push(url);
    if (url.endsWith("/logout")) throw Error(qr);
    return Response.json({ status: "qr_ready", id: "sales", qrCode: qr, lastError: line.apiKey });
  });
  expect(await client.manage("qr")).toEqual({
    status: "qr_ready",
    qr,
    expires: expect.any(Number),
  });
  await expect(client.manage("logout")).rejects.toThrow(/^Line unavailable$/);
  expect(urls.map((url) => url.slice(origin.length))).toEqual([
    "/api/sessions/sales",
    "/api/sessions/sales/qr",
    "/api/sessions/sales/logout",
  ]);
});
test("sends a single direct reply with the expected key and refuses other targets", async () => {
  const writes: RequestInit[] = [];
  const client = bridge(origin, line, async (_url, init) => {
    if (init.method === "GET")
      return Response.json({ id: line.session, phone: line.phone, status: "ready" });
    writes.push(init);
    return new Response(null, { status: 429 });
  });
  for (const target of ["", "123@g.us", "status@broadcast", "123@c.us/extra"])
    expect(await client.send("message", target, "Hello", async () => true)).toEqual({
      status: "blocked",
    });
  expect(await client.send("message", "123@c.us", "Hello", async () => true)).toEqual({
    status: "limited",
  });
  expect(writes).toMatchObject([
    {
      redirect: "error",
      headers: { "X-API-Key": line.apiKey, "Idempotency-Key": "message" },
      body: JSON.stringify({ chatId: "123@c.us", text: "Hello" }),
    },
  ]);
  expect(() => bridge(origin, { ...line, session: "../support" })).toThrow();
  expect(() => bridge(origin + "/elsewhere", line)).toThrow();
});
test("rejects executable QR formats and never returns diagnostic fields", async () => {
  const client = bridge(origin, line, async () =>
    Response.json({
      id: "sales",
      status: "qr_ready",
      qrCode: "data:image/svg+xml;base64,ZmFrZQ==",
      lastError: line.apiKey,
    }),
  );
  expect(await client.manage("status")).toEqual({ status: "qr_ready" });
  await expect(client.manage("qr")).rejects.toThrow(/^Line unavailable$/);
});

test("allows five minutes of skew and verifies resolved IDs", async () => {
  const now = Math.floor(Date.now() / 1000);
  expect(incoming({ ...data, timestamp: now + 300 })).toBeTruthy();
  expect(incoming({ ...data, timestamp: now + 310 })).toBeNull();
  const client = bridge(origin, line, async () =>
    Response.json({ contactId: "555@lid", phone: line.phone }),
  );
  expect(await client.resolve("123@lid")).toBe("");
  expect(await client.resolve("555@lid")).toBe(line.phone);
});

// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "../app/document/route";

const open = vi.hoisted(() => vi.fn());
const live = vi.hoisted(() => vi.fn());
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  openLinkedDocument: open,
  linkedDocumentLive: live,
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));

const base = "https://example.test";
const edge = randomBytes(32).toString("hex");
const token = randomBytes(32).toString("base64url");
const drawn = { lang: "en", style: "", body: ["Fit"], fonts: [] };
let network = 0;
beforeEach(() => {
  vi.stubEnv("WEFT_EDGE_SECRET", edge);
  vi.stubEnv("WEFT_BASE_URL", base);
  network++;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  open.mockReset();
  live.mockReset();
});
const headers = (patch: Record<string, string> = {}) => ({
  "x-weft-edge-secret": edge,
  "x-weft-client-ip": `198.51.100.${network}`,
  origin: base,
  "content-type": "application/json",
  ...patch,
});
const get = (path = "/document", patch = {}) =>
  GET(new Request(new URL(path, base), { headers: headers(patch) }));
const post = (body: string | object, patch: Record<string, string> = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return POST(
    new Request(new URL("/document", base), {
      method: "POST",
      body: text,
      headers: headers({ "content-length": String(text.length), ...patch }),
    }),
  );
};
const said = async (response: Response) => ({
  status: response.status,
  body: await response.text(),
  headers: [...response.headers],
});

it.each([
  ["en", "This link is no longer active. Ask whoever gave it to you."],
  ["it", "Questo link non è più attivo. Chiedi a chi te lo ha dato."],
])("is one page for every link, that says nothing of the document (%s)", async (locale, gone) => {
  const page = await get("/document", { "accept-language": locale });
  expect(page.status).toBe(200);
  const policy = page.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("connect-src 'self'");
  expect(policy).not.toMatch(/unsafe|img-src|https?:/);
  for (const [name, value] of [
    ["cache-control", "no-store"],
    ["referrer-policy", "no-referrer"],
    ["x-robots-tag", "noindex, nofollow, noarchive"],
    ["x-frame-options", "DENY"],
    ["x-content-type-options", "nosniff"],
  ] as const)
    expect(page.headers.get(name), name).toContain(value);
  const html = await page.text();
  expect(html).toContain(gone);
  // The head has the two technical tags, the neutral title and the style: nothing for a preview.
  const head = html.slice(html.indexOf("<head>"), html.indexOf("</head>"));
  expect(head.replace(/<style[\s\S]*<\/style>/, "")).toBe(
    `<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${locale === "en" ? "Your document" : "Il tuo documento"}</title>`,
  );
  const words = html.slice(html.indexOf("<body>")).replace(/<script nonce[\s\S]*/, "");
  expect(words).not.toMatch(/weft|plugin|contact|health|consen|salute|contatto/i);
  // No store, no markup from a text, and none of the controls of who works in the company.
  expect(html).not.toMatch(/localStorage|sessionStorage|indexedDB|innerHTML|serviceWorker/);
  expect(html).not.toMatch(/id="share"|\/contacts\//);
  const nonces = /nonce="[^"]+"|nonce-[^']+'/g;
  const again = await (await get("/document", { "accept-language": locale })).text();
  expect(again.replace(nonces, "")).toBe(html.replace(nonces, ""));
});

it("takes the secret from the body only, and answers in an address to nobody", async () => {
  for (const path of [`/document?token=${token}`, "/document?a"])
    expect(await said(await get(path))).toMatchObject({ status: 404, body: "" });
  expect((await get("/document", { "x-weft-edge-secret": "bad" })).status).toBe(404);
  open.mockResolvedValue(drawn);
  const answer = await post({ op: "open", token });
  expect(await answer.json()).toEqual(drawn);
  expect(answer.headers.get("cache-control")).toContain("no-store");
  expect(open).toHaveBeenCalledWith({}, "fixture", token);
  live.mockResolvedValue(true);
  expect((await post({ op: "check", token })).status).toBe(204);
  for (const patch of [
    { origin: "https://other.example.test" },
    { "content-type": "text/plain" },
    { "content-length": "12345" },
    { "x-weft-edge-secret": "bad" },
    { "next-action": "action" },
  ] as Record<string, string>[])
    expect(await said(await post({ op: "open", token }, patch))).toMatchObject({
      status: 404,
      body: "",
    });
  expect(open).toHaveBeenCalledTimes(1);
});

it("gives one answer for every link that does not open, after the same time", async () => {
  const late = randomBytes(32).toString("base64url");
  open.mockImplementation(
    (_pool, _company, asked: string) =>
      new Promise((resolve) => setTimeout(resolve, asked === late ? 90 : 0, undefined)),
  );
  live.mockResolvedValue(false);
  const cases: [string, string | object][] = [
    ["never was", { op: "open", token }],
    ["found late", { op: "open", token: late }],
    ["check", { op: "check", token }],
    ["short", { op: "open", token: token.slice(1) }],
    ["no JSON", `${token}{`],
    ["another key", { op: "open", token, more: 1 }],
  ];
  const answers = await Promise.all(
    cases.map(async ([name, body], i) => {
      network += 1;
      const started = performance.now();
      const answer = await said(await post(body));
      return { name: `${name} ${i}`, answer, took: performance.now() - started };
    }),
  );
  for (const { name, answer, took } of answers) {
    expect(answer, name).toEqual(answers[0]?.answer);
    expect(answer, name).toMatchObject({ status: 404, body: "" });
    // One beat, whatever the search took. The clock of a timer can be a little early.
    expect(took, name).toBeGreaterThan(195);
    expect(took, name).toBeLessThan(390);
  }
});

it("never writes the secret in a log or an answer", async () => {
  const written: string[] = [];
  for (const name of ["log", "info", "warn", "error"] as const)
    vi.spyOn(console, name).mockImplementation((...all) => void written.push(all.join(" ")));
  open.mockRejectedValue(new Error(`no row for ${token}`));
  const failed = await said(await post({ op: "open", token }));
  expect(failed).toMatchObject({ status: 503, body: "" });
  const broken = await said(await post(`{"op":"open","token":"${token}"`));
  expect(broken).toMatchObject({ status: 404, body: "" });
  expect(written).toHaveLength(1);
  expect(written.join()).toContain("personal_document.unavailable");
  expect(JSON.stringify([written, failed, broken])).not.toContain(token);
});

it("limits each network and all together, and wrong tries block nobody else", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1_000_000);
  const from = (ip: string, body: object = { op: "check", token }) =>
    post(body, { "x-weft-client-ip": ip });
  const wrong = { op: "check", token: "x" };
  live.mockResolvedValue(true);
  for (let i = 0; i < 10; i++) expect((await from("192.0.2.2")).status).toBe(204);
  expect((await from("192.0.2.2")).status).toBe(429);
  // Another network opens the same link, and its own wrong tries do not count against it later.
  expect((await from("192.0.2.3")).status).toBe(204);
  await Promise.all(Array.from({ length: 4 }, () => from("192.0.2.4", wrong)));
  expect((await from("192.0.2.5")).status).toBe(204);
  let taken = 16;
  for (let i = 0; taken < 48; i++, taken++)
    expect((await from(`203.0.113.${i}`)).status, String(taken)).toBe(204);
  expect((await from("203.0.113.200")).status).toBe(429);
  vi.spyOn(performance, "now").mockReturnValue(1_001_001);
  expect((await from("192.0.2.2")).status).toBe(204);
});

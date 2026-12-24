// SPDX-License-Identifier: AGPL-3.0-only

import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  configuredPrivateTrustConfig,
  encodePrivateTrustConfig,
  interactiveSettings,
  interactiveTrustConfig,
  trustServes,
} from "../src/plugin-integrity/private.ts";
import { RunnerError } from "../src/plugin-runner/errors.ts";
import {
  type InteractiveWork,
  interactiveRefusal,
  queueTicket,
} from "../src/plugin-runner/index.ts";
import { queueWait, toolError } from "../src/plugin-runner/mcp-tools.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("gives the names of the published web app to interactive operations alone", () => {
  const names = {
    WEFT_PLUGIN_ARTEFACT_STORE: undefined,
    WEFT_PRIVATE_PLUGIN_KEYS: undefined,
    WEFT_INTERACTIVE_PLUGIN_STORE: "/published",
    WEFT_INTERACTIVE_PLUGIN_KEYS: "/published-keys",
  };
  const given = (own: Partial<Record<keyof typeof names, string>>) => {
    for (const [name, value] of Object.entries({ ...names, ...own })) vi.stubEnv(name, value);
    return interactiveSettings();
  };
  const published = { store: "/published", published: true };
  expect(given({})).toEqual({ ...published, keys: "/published-keys", codeOnly: true });
  // Keys of the installation itself go on serving packages without code.
  expect(given({ WEFT_PRIVATE_PLUGIN_KEYS: "/own-keys" })).toEqual({
    ...published,
    keys: "/own-keys",
    codeOnly: false,
  });
  // A store of the installation itself is never mixed with the published names.
  expect(given({ WEFT_PLUGIN_ARTEFACT_STORE: "/own" })).toEqual({
    store: "/own",
    keys: undefined,
    published: false,
    codeOnly: false,
  });

  type Args = Parameters<typeof trustServes>;
  const card = (...actions: object[]) => ({ actions }) as unknown as Args[1];
  const serves = (scope: string | undefined, manifest: Args[1], code: string | null) =>
    trustServes({ serves: scope } as unknown as Args[0], manifest, code);
  const interactive = card({}, { interactive: {} });
  const table = [undefined, "interactive", "interactive_or_data"].map((scope) => [
    serves(scope, interactive, "digest"),
    serves(scope, card({}), "digest"),
    serves(scope, card({}), null),
    serves(scope, interactive, null),
  ]);
  expect(table).toEqual([
    [true, true, true, true],
    [true, false, false, false],
    [true, false, true, true],
  ]);
  expect(trustServes(null, interactive, "digest")).toBe(false);
});

it("reads the published keys for nothing but the interactive settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "weft-interactive-keys-"));
  try {
    const path = join(directory, "keys.json");
    const { publicKey } = generateKeyPairSync("ed25519");
    const publishers = { bottega: [generateKeyPairSync("ed25519").publicKey] };
    await writeFile(path, encodePrivateTrustConfig({ reviewerActive: publicKey, publishers }));
    vi.stubEnv("WEFT_PLUGIN_ARTEFACT_STORE", undefined);
    vi.stubEnv("WEFT_PRIVATE_PLUGIN_KEYS", undefined);
    vi.stubEnv("WEFT_INTERACTIVE_PLUGIN_STORE", directory);
    vi.stubEnv("WEFT_INTERACTIVE_PLUGIN_KEYS", path);
    expect(await interactiveTrustConfig()).toMatchObject({ serves: "interactive" });
    expect(await configuredPrivateTrustConfig()).toBeNull();
    vi.stubEnv("WEFT_PRIVATE_PLUGIN_KEYS", path);
    expect(await configuredPrivateTrustConfig()).not.toBeNull();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("labels a queue ticket without a name, and apart for each company", () => {
  const ticket = queueTicket("person", "Company-A", "Person-A", "com.example.panels");
  expect(ticket).toEqual({
    kind: "person",
    caller: expect.stringMatching(/^[0-9a-f]{64}$/),
    plugin: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(JSON.stringify(ticket)).not.toMatch(/person-a|company-a|panels/i);
  // The same person counts as one, however the id is written.
  expect(queueTicket("person", "company-a", "person-a", "com.example.panels")).toEqual(ticket);
  const other = queueTicket("person", "company-b", "person-a", "com.example.panels");
  expect(other.caller).not.toBe(ticket.caller);
  expect(other.plugin).not.toBe(ticket.plugin);
  // A person and a plugin with the same text are not the same label.
  const same = queueTicket("person", "company-a", "x", "x");
  expect(same.caller).not.toBe(same.plugin);
  expect(queueTicket("background", "company-a")).toEqual({ kind: "background" });
});

it("leaves an assistant call time for its job, and never waits past its end", () => {
  expect(queueWait(20_000, 0)).toBe(16_000);
  expect(queueWait(20_000.9, 10_000.2)).toBe(6_000);
  // Too late to run: only a free runner takes it.
  for (const expires of [4_000, 1_000, -5]) expect(queueWait(expires, 0)).toBe(1);
});

it("tells an assistant that the server is busy, apart from a plugin that is unavailable", () => {
  for (const code of ["runner_busy", "busy", "not_started"])
    expect(toolError(new RunnerError(code))).toBe("plugin_busy");
  expect(toolError(new RunnerError("plugin_result_withdrawn"))).toBe("plugin_result_withdrawn");
  for (const error of [new RunnerError("launcher_unavailable"), new Error("runner_busy"), null])
    expect(toolError(error)).toBe("plugin_unavailable");
});

it("asks the database for a consent only in a read, for its own contact and purpose", () => {
  const work = { writes: false, purpose: "suggestions", reads: [], manifest: { data: {} } };
  const ask = (params: object, patch: object = {}, method = "consent.status") =>
    interactiveRefusal({ ...work, ...patch } as unknown as InteractiveWork, "contact", {
      id: "1",
      token: "t",
      method,
      params,
    } as Parameters<typeof interactiveRefusal>[2]);
  const own = { purpose: "suggestions" };
  expect(ask(own)).toBeUndefined();
  expect(ask({ ...own, subject: "contact" })).toBeUndefined();
  expect(ask({ ...own, subject: "other" })).toBe("denied");
  expect(ask({ purpose: "archive" })).toBe("denied");
  expect(ask(own, { writes: true })).toBe("denied");
  expect(ask({}, { purpose: undefined })).toBe("denied");
  for (const method of [
    "consent.declared",
    "consent.history",
    "actions.call",
    "numbers.read",
    "records.series",
  ])
    expect(ask(own, {}, method), method).toBe("denied");
});

it("stages only a new record or an update, of a type of the contact", () => {
  const manifest = { data: { adds: { recordTypes: ["panels.note"] } }, ui: [], actions: [] };
  const work = { writes: true, reads: ["panels.stock"], linked: [], manifest, staged: [] };
  const write = (params: object, patch: object = {}) =>
    interactiveRefusal({ ...work, ...patch } as unknown as InteractiveWork, "contact", {
      id: "1",
      token: "t",
      method: "records.write",
      params: { resource: "panels.note", op: "create", ...params },
    } as Parameters<typeof interactiveRefusal>[2]);
  for (const op of ["create", "update"]) expect(write({ op }), op).toBeUndefined();
  for (const op of ["link", "undo", "delete", undefined])
    expect(write({ op }), String(op)).toBe("denied");
  expect(write({ resource: "panels.stock" })).toBe("denied");
  expect(write({}, { writes: false })).toBe("denied");
});

it("reads and creates a linked type, only when it is named and for its purpose", () => {
  const erased = { resource: "panels.fitting", purpose: "suggestions", erase: "record" };
  const data = { adds: { recordTypes: [] }, purposeErasure: { records: [erased] } };
  const work = {
    writes: true,
    purpose: "suggestions",
    reads: ["panels.stock"],
    linked: ["panels.fitting"],
    manifest: { data, ui: [], actions: [] },
    staged: [],
  };
  const ask = (method: string, params: object = {}, patch: object = {}) =>
    interactiveRefusal({ ...work, ...patch } as unknown as InteractiveWork, "contact", {
      id: "1",
      token: "t",
      method,
      params: { resource: "panels.fitting", op: "create", ...params },
    } as Parameters<typeof interactiveRefusal>[2]);
  const policy = (...subjects: string[]) => ({ policy: { subjects } });
  for (const method of ["records.read", "records.series", "records.write"]) {
    expect(ask(method, policy("contact")), method).toBeUndefined();
    expect(ask(method, {}, { linked: [] }), method).toBe("denied");
    expect(ask(method, {}, { purpose: undefined }), method).toBe("denied");
  }
  expect(ask("records.write", policy("contact", "other"))).toBe("denied");
  expect(ask("records.write", {}, { writes: false })).toBe("denied");
  for (const op of ["update", "link", "unlink", "bindAsset"])
    expect(ask("records.write", { op }), op).toBe("denied");
  expect(ask("numbers.assign")).toBe("denied");
});

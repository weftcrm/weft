// SPDX-License-Identifier: AGPL-3.0-only
import { checkStoredManifest } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import * as context from "../src/plugin-context.ts";
import { RunnerError } from "../src/plugin-runner/errors.ts";
import { queueTicket, runHostedPlugin } from "../src/plugin-runner/index.ts";
import { receiptWrites } from "../src/plugin-runner/interactive.ts";
import {
  LAUNCHER_SOCKET,
  MCP_ARTEFACT_STORE,
  MCP_LAUNCHER_SOCKET,
} from "../src/plugin-runner/launcher-protocol.ts";
import * as supervisor from "../src/plugin-runner/supervisor.ts";
import { sampleConsentCard } from "../src/testing.ts";

afterEach(() => {
  vi.restoreAllMocks();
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

it("accepts a purpose only when its saved answers leave with it", () => {
  const { data, ...card } = sampleConsentCard();
  const receipt = "courses.answer";
  const closed = { type: "object", additionalProperties: false, properties: {} };
  const manifest = (erase: "record" | "none") => ({
    ...card,
    actions: [
      {
        id: "courses.suggest",
        version: 1,
        risk: "internal_write",
        effects: ["records.write"],
        interactive: { inputSchema: closed, outputSchema: closed, purpose: "suggestions", receipt },
      },
    ],
    data: {
      ...data,
      adds: { ...data.adds, recordTypes: [receipt] },
      purposeErasure: {
        version: 1,
        records: ["courses.proof", "courses.state", receipt].map((resource) => ({
          resource,
          purpose: "suggestions",
          erase: resource === receipt ? erase : "record",
        })),
      },
      grants: [
        ...data.grants,
        { resource: receipt, op: "read", fields: ["value"] },
        { resource: receipt, op: "create", fields: ["record_key", "label", "value"] },
      ],
    },
  });
  expect(checkStoredManifest(manifest("record"))).toMatchObject({ ok: true });
  expect(checkStoredManifest(manifest("none"))).toMatchObject({
    issue: { code: "reference", path: "manifest.actions[0].interactive.receipt" },
  });
});

it("cuts a receipt between characters and keeps the whole answer", () => {
  const output = JSON.stringify({ text: "è€𝄞a".repeat(6_000) });
  const writes = receiptWrites("panels.answer", "key", "hash", output);
  expect(writes.map(({ recordKey }) => recordKey)).toEqual(writes.map((_, n) => `key-${n}`));
  const values = writes.map(({ fields }) => fields.value as Record<string, unknown>);
  expect(values[0]).toMatchObject({ hash: "hash", parts: writes.length });
  expect(values.map((value) => value.output).join("")).toBe(output);
  for (const value of values)
    expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThanOrEqual(16_384);
  expect(receiptWrites("panels.answer", "key", "hash", "{}")).toHaveLength(1);
});

it("reaches the persistent launcher only from the published store", () => {
  expect(supervisor.launcherSocket(MCP_ARTEFACT_STORE)).toBe(MCP_LAUNCHER_SOCKET);
  expect(supervisor.launcherSocket(`${MCP_ARTEFACT_STORE}-other`)).toBe(LAUNCHER_SOCKET);
});

it("gives an event one background turn for each plugin, and a busy runner stops only that one", async () => {
  vi.spyOn(context, "projectPluginEventForDispatch").mockResolvedValue([
    { plugin_id: "com.example.one" },
    { plugin_id: "com.example.two" },
  ] as unknown as Awaited<ReturnType<typeof context.projectPluginEventForDispatch>>);
  const queues: unknown[] = [];
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async ({ queue }) => {
    queues.push(queue);
    throw new RunnerError(queues.length === 1 ? "runner_busy" : "launcher_unavailable");
  });
  const pool = {} as pg.Pool;
  await expect(
    runHostedPlugin(pool, pool, { companyId: "company", fact: "fact" }, { store: "/store" }),
  ).rejects.toMatchObject({ code: "runner_busy" });
  expect(queues).toEqual(
    ["com.example.one", "com.example.two"].map((plugin) =>
      queueTicket("background", "company", undefined, plugin),
    ),
  );
});

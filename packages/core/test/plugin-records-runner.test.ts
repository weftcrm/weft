// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { dispatchResponse } from "../src/connectors/responses.ts";
import { startTargetPluginRunner } from "../src/plugin-runner/index.ts";

const state = vi.hoisted(() => ({
  live: true,
  person: "00000000-0000-4000-8000-0000000000aa",
  installation: "00000000-0000-4000-8000-0000000000bb",
  manifest: {
    actions: [{ id: "bottega.shelf.undo", version: 1, calls: ["core.plugin.record.reverted@1"] }],
  } as {
    data?: {
      adds: { companyRecordTypes: string[] };
      consentRequests?: Record<string, object>;
      companySchemas?: Record<string, { immutable?: boolean; scope?: "company" }>;
      grants?: { resource: string; op: string; fields: string[] }[];
    };
    actions?: { id: string; version: number; calls?: string[] }[];
  },
  calls: [] as { id: string; method: string; params: Record<string, unknown> }[],
  replies: [] as unknown[],
  inputs: [] as unknown[],
  start: { mergedFrom: ["00000000-0000-4000-8000-0000000000dd"] } as unknown,
  timeouts: [] as string[],
  simulateTimeout: false,
  series: {} as Record<string, unknown>,
  writeAnswer: {
    status: "saved",
    record_key: "r1",
    version: 1,
    fact_id: "00000000-0000-4000-8000-0000000000cc",
  } as Record<string, unknown>,
}));

vi.mock("../src/connectors/responses.ts", () => ({
  dispatchResponse: vi.fn(async () => ({ width: 42 })),
  connectorStatus: vi.fn(async () => "sent"),
}));
vi.mock("../src/plugin-runner/supervisor.ts", () => ({
  startEngineeringSupervisor: () => {
    throw new Error("engineering supervisor is unused");
  },
  startTargetSupervisor: async () => ({
    async run(work: {
      token: string;
      start: (emit: (input: unknown) => void, signal: AbortSignal) => Promise<void>;
      call: (call: unknown, signal: AbortSignal) => Promise<unknown>;
    }) {
      const signal = AbortSignal.timeout(5_000);
      try {
        await work.start((input) => state.inputs.push(input), signal);
      } catch (error) {
        return (error as { code: string }).code;
      }
      for (const next of state.calls) {
        try {
          const reply = await work.call({ ...next, token: work.token }, signal);
          state.replies.push(reply);
        } catch (error) {
          const code =
            typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
          if (typeof code === "string") return code;
          throw error;
        }
      }
      return "complete";
    },
    async close() {
      return undefined;
    },
  }),
}));

const stores: string[] = [];

function client() {
  return {
    on() {
      return undefined;
    },
    removeListener() {
      return undefined;
    },
    release() {
      return undefined;
    },
    async query(sql: string, args?: readonly unknown[]) {
      if (sql.includes("current_setting")) return { rows: [{ company: "" }], command: "SELECT" };
      if (sql === "begin" || sql === "rollback" || sql === "commit") {
        return { rows: [], command: sql.toUpperCase() };
      }
      if (sql.includes("set_config")) {
        return { rows: [{ company: args?.[1] ?? "" }], command: "SELECT" };
      }
      if (sql.includes("statement_timeout")) {
        state.timeouts.push(sql);
        return { rows: [], command: "SET" };
      }
      if (sql.includes("consent_live"))
        return {
          rows: [{ declared: args?.[3] === state.person ? "renew" : "declared" }],
          command: "SELECT",
        };
      if (sql.includes("consent_history"))
        return {
          rows: [{ declared: { declaredYesAt: null, declarationOpen: true } }],
          command: "SELECT",
        };
      if (sql.includes("prove_session") || sql.includes("bind_assistant")) {
        return { rows: [{ person: state.person }], command: "SELECT" };
      }
      if (sql.includes("plugin_runner_records_person")) {
        return {
          rows: state.live
            ? [
                {
                  installation: state.installation,
                  publisher: "example",
                  version: "1.0.0",
                  manifest: state.manifest,
                },
              ]
            : [],
          command: "SELECT",
        };
      }
      if (sql.includes("plugin_records_start"))
        return { rows: [{ start: state.start }], command: "SELECT" };
      if (sql.includes("plugin_private_live")) {
        return { rows: [], command: "SELECT" };
      }
      if (state.simulateTimeout) {
        const err = new Error("canceling statement due to statement timeout") as Error & {
          code: string;
        };
        err.code = "57014";
        throw err;
      }
      if (sql.includes("plugin_record_list")) {
        return {
          rows: [
            {
              answer: {
                status: "ok",
                items: [{ record_key: "r1", label: "One", version: 1 }],
                next_cursor: null,
              },
            },
          ],
          command: "SELECT",
        };
      }
      if (sql.includes("plugin_record_series")) {
        expect(args?.slice(1, 2)).toEqual(["com.example.bottega"]);
        expect(args?.slice(3)).toEqual(["bottega.shelf", "visit-1_left_"]);
        return { rows: [{ answer: state.series }], command: "SELECT" };
      }
      if (sql.includes("plugin_record_read")) {
        return {
          rows: [
            { answer: { status: "ok", record: { record_key: "r1", label: "One", version: 1 } } },
          ],
          command: "SELECT",
        };
      }
      if (sql.includes("weft.plugin_number(")) {
        const assign = args?.[7];
        expect(args?.slice(3)).toEqual([
          "ticket",
          assign ? "bottega.shelf" : undefined,
          assign ? "r1" : undefined,
          "11111111-1111-4111-8111-111111111111",
          assign,
        ]);
        return { rows: [{ answer: { status: "ok", number: 42 } }], command: "SELECT" };
      }
      if (sql.includes("plugin_record_write")) {
        return { rows: [{ answer: state.writeAnswer }], command: "SELECT" };
      }
      if (sql.includes("plugin_record_undo")) {
        return {
          rows: [
            {
              answer: {
                status: "reverted",
                record_key: "r1",
                label: "One",
                value: "v1",
                version: 3,
                fact_id: "00000000-0000-4000-8000-0000000000dd",
              },
            },
          ],
          command: "SELECT",
        };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

const pool = { connect: async () => client() };

afterEach(async () => {
  state.live = true;
  state.manifest = {
    actions: [{ id: "bottega.shelf.undo", version: 1, calls: ["core.plugin.record.reverted@1"] }],
  };
  state.calls = [];
  state.replies = [];
  state.inputs = [];
  state.start = { mergedFrom: ["00000000-0000-4000-8000-0000000000dd"] };
  state.timeouts = [];
  state.simulateTimeout = false;
  state.writeAnswer = {
    status: "saved",
    record_key: "r1",
    version: 1,
    fact_id: "00000000-0000-4000-8000-0000000000cc",
  };
  await Promise.all(stores.splice(0).map((store) => rm(store, { recursive: true, force: true })));
});

it("dispatches paged list, read, versioned write, conflict, manifest-gated revert and timeouts through runPluginRecords", async () => {
  const store = await mkdtemp(join(tmpdir(), "weft-records-runner-"));
  stores.push(store);
  const runner = await startTargetPluginRunner(
    {
      releaseRoot: store,
      artefactStore: store,
      artefacts: {
        "com.example.bottega": {
          publisher: "example",
          version: "1.0.0",
          digest: "a".repeat(64),
        },
      },
    },
    { business: pool as never, jobs: pool as never },
  );

  const token = randomBytes(32).toString("hex");
  const factId = "00000000-0000-4000-8000-0000000000cc";
  const target = {
    companyId: randomUUID(),
    actor: {
      kind: "user" as const,
      id: state.person,
      credential: { kind: "web" as const, session: "session-token" },
    },
    pluginId: "com.example.bottega",
    publisher: "example",
    operation: "core.plugin.records@1" as const,
    targetId: randomUUID(),
  };

  state.calls = [
    {
      id: "call-list",
      method: "records.list",
      params: { resource: "bottega.shelf", fields: ["record_key", "label", "version"], limit: 10 },
    },
    {
      id: "call-read",
      method: "records.read",
      params: { resource: "bottega.shelf", recordId: "r1", fields: ["record_key", "label"] },
    },
    {
      id: "call-create",
      method: "records.write",
      params: {
        resource: "bottega.shelf",
        op: "create",
        fields: { record_key: "r1", label: "One", value: "v1" },
      },
    },
    {
      id: "call-revert",
      method: "actions.call",
      params: {
        ref: "core.plugin.record.reverted@1",
        input: { resource: "bottega.shelf", recordKey: "r1", factId },
      },
    },
  ];

  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.inputs).toEqual([
    {
      operation: "core.plugin.records@1",
      recordId: target.targetId,
      mergedFrom: ["00000000-0000-4000-8000-0000000000dd"],
    },
  ]);
  // Without an answer about the contact the job gets nothing at all.
  state.start = null;
  const replies = state.replies;
  state.replies = [];
  expect(await runner.runPluginRecords(target, token)).toBe("context_denied");
  expect([state.inputs.length, state.replies]).toEqual([1, []]);
  state.start = { mergedFrom: [] };
  state.replies = replies;
  expect(state.timeouts.every((sql) => sql.includes("500ms"))).toBe(true);
  expect(state.timeouts.length).toBeGreaterThanOrEqual(4);
  expect(state.replies).toEqual([
    {
      id: "call-list",
      ok: true,
      result: { items: [{ record_key: "r1", label: "One", version: 1 }], nextCursor: null },
    },
    { id: "call-read", ok: true, result: { record_key: "r1", label: "One", version: 1 } },
    {
      id: "call-create",
      ok: true,
      result: {
        status: "saved",
        recordKey: "r1",
        version: 1,
        factId,
      },
    },
    {
      id: "call-revert",
      ok: true,
      result: {
        status: "reverted",
        recordKey: "r1",
        label: "One",
        value: "v1",
        version: 3,
        factId: "00000000-0000-4000-8000-0000000000dd",
      },
    },
  ]);

  state.replies = [];
  const effect = randomUUID();
  const delivery = {
    connector: "render",
    action: "measure",
    effect,
    subjects: [
      {
        subject: target.targetId,
        proof: "document",
        state: "decision",
        proofVersion: 1,
        version: 1,
      },
    ],
    body: { width: 21 },
  };
  const writes = state.calls.slice(2);
  state.manifest.data = { adds: { companyRecordTypes: [] }, consentRequests: { archive: {} } };
  const consent = {
    id: "status-read",
    method: "consent.status",
    params: { purpose: "archive", subject: state.person },
  };
  state.calls = [
    { ...consent, id: "unknown", params: { purpose: "other" } },
    consent,
    ...writes,
    { id: "external", method: "connectors.call", params: delivery },
  ];
  const denied = { ok: false, error: { code: "denied" } };
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject([
    denied,
    { ok: true, result: "renew" },
    denied,
    denied,
    denied,
  ]);
  state.replies = [];
  state.calls = [consent];
  expect(
    await runner.runPluginRecords(
      { ...target, actor: { ...target.actor, credential: { kind: "assistant", token } } },
      token,
    ),
  ).toBe("complete");
  expect(state.replies).toMatchObject([denied]);
  // consent.history stays behind the internalDeclaration gate.
  state.replies = [];
  state.manifest.data = {
    adds: { companyRecordTypes: [] },
    consentRequests: { archive: { internalDeclaration: false } },
  };
  state.calls = [
    { id: "history-closed", method: "consent.history", params: { purpose: "archive" } },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject([denied]);
  state.replies = [];
  state.manifest.data = {
    adds: { companyRecordTypes: [] },
    consentRequests: { archive: { internalDeclaration: true } },
  };
  state.calls = [{ id: "history-open", method: "consent.history", params: { purpose: "archive" } }];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject([
    { ok: true, result: { declaredYesAt: null, declarationOpen: true } },
  ]);
  state.replies = [];
  delete state.manifest.data;
  state.calls = [
    { id: "measurement", method: "connectors.call", params: delivery },
    { id: "status", method: "connectors.status", params: { effect } },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toEqual([
    { id: "measurement", ok: true, result: { width: 42 } },
    { id: "status", ok: true, result: "sent" },
  ]);
  state.replies = [];
  state.calls = [{ id: "lost", method: "connectors.call", params: delivery }];
  vi.mocked(dispatchResponse).mockImplementationOnce(async () => {
    state.live = false;
    return { assetId: randomUUID() };
  });
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toEqual([
    { id: "lost", ok: false, error: { code: "denied", message: "The call was refused." } },
  ]);
  state.live = true;
  state.calls = [
    {
      id: "forged",
      method: "connectors.call",
      params: { ...delivery, origin: "https://other.example" },
    },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("protocol");
  state.replies = [];
  const lookup = { series: "ticket", idempotencyKey: "11111111-1111-4111-8111-111111111111" };
  state.calls = [
    {
      id: "allocate",
      method: "numbers.assign",
      params: { ...lookup, resource: "bottega.shelf", recordId: "r1" },
    },
    { id: "lookup", method: "numbers.read", params: lookup },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toEqual([
    { id: "allocate", ok: true, result: 42 },
    { id: "lookup", ok: true, result: 42 },
  ]);
  state.replies = [];
  state.manifest = { data: { adds: { companyRecordTypes: ["bottega.shared"] } } };
  const create = {
    resource: "bottega.shared",
    op: "create",
    fields: { record_key: "r1", label: "One", value: "v1" },
  };
  state.calls = [
    { id: "missing-policy", method: "records.write", params: create },
    {
      id: "linked",
      method: "records.write",
      params: { ...create, policy: { subjects: [target.targetId] } },
    },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject([
    { ok: false, error: { code: "invalid" } },
    { ok: true, result: { status: "saved" } },
  ]);

  state.replies = [];
  state.manifest.data = {
    adds: { companyRecordTypes: [create.resource] },
    companySchemas: { [create.resource]: { scope: "company" } },
  };
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject([
    { ok: true, result: { status: "saved" } },
    { ok: false, error: { code: "invalid" } },
  ]);
  state.manifest.data = { adds: { companyRecordTypes: [create.resource] } };
  state.replies = [];
  state.calls = ["link", "unlink", "bindAsset"].map((op) => ({
    id: op,
    method: "records.write",
    params: {
      op,
      resource: create.resource,
      recordId: "r1",
      expectedVersion: 1,
      fields:
        op === "bindAsset"
          ? {
              subject: target.targetId,
              asset: randomUUID(),
              proof: "paper",
              proofVersion: 1,
              purpose: "archive",
            }
          : { subject: target.targetId },
    },
  }));
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies.slice(0, 2)).toMatchObject([
    { ok: false, error: { code: "denied" } },
    { ok: false, error: { code: "denied" } },
  ]);
  state.replies = [];
  state.manifest.data = {
    adds: { companyRecordTypes: [create.resource] },
    companySchemas: { [create.resource]: { immutable: true } },
    grants: [{ resource: create.resource, op: "link", fields: ["subject"] }],
  };
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject(
    state.calls.map(() => ({ ok: true, result: { status: "saved" } })),
  );
  state.replies = [];
  state.calls = [
    {
      id: "immutable",
      method: "records.write",
      params: {
        resource: create.resource,
        op: "update",
        recordId: "r1",
        expectedVersion: 1,
        fields: { value: "changed" },
      },
    },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toMatchObject([{ ok: false, error: { code: "denied" } }]);
  // Refuses revert when manifest does not declare core.plugin.record.reverted@1 in actions[].calls.
  state.replies = [];
  state.manifest = { actions: [] };
  state.calls = [
    {
      id: "call-undeclared-revert",
      method: "actions.call",
      params: {
        ref: "core.plugin.record.reverted@1",
        input: { resource: "bottega.shelf", recordKey: "r1", factId },
      },
    },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toEqual([
    {
      id: "call-undeclared-revert",
      ok: false,
      error: { code: "denied", message: "The call was refused." },
    },
  ]);

  // Stale version returns version_conflict error code.
  state.replies = [];
  state.writeAnswer = { status: "version_conflict", current_version: 2 };
  state.calls = [
    {
      id: "call-conflict",
      method: "records.write",
      params: {
        resource: "bottega.shelf",
        op: "update",
        recordId: "r1",
        fields: { label: "Stale" },
        expectedVersion: 1,
      },
    },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("complete");
  expect(state.replies).toEqual([
    {
      id: "call-conflict",
      ok: false,
      error: { code: "version_conflict", message: "The call was refused." },
    },
  ]);

  // Statement timeout terminates the work with "timeout".
  state.replies = [];
  state.simulateTimeout = true;
  state.calls = [
    {
      id: "call-timeout",
      method: "records.list",
      params: { resource: "bottega.shelf", fields: ["label"], limit: 10 },
    },
  ];
  expect(await runner.runPluginRecords(target, token)).toBe("timeout");

  // Refuses invalid operation before touching the database.
  state.simulateTimeout = false;
  expect(
    await runner.runPluginRecords({ ...target, operation: "core.contact.read@1" }, token),
  ).toBe("context_denied");

  await runner.close();
});

it("answers a series whole or refuses it with a reason, in the job of a contact only", async () => {
  const store = await mkdtemp(join(tmpdir(), "weft-records-runner-"));
  stores.push(store);
  const runner = await startTargetPluginRunner(
    {
      releaseRoot: store,
      artefactStore: store,
      artefacts: {
        "com.example.bottega": { publisher: "example", version: "1.0.0", digest: "a".repeat(64) },
      },
    },
    { business: pool as never, jobs: pool as never },
  );
  const token = randomBytes(32).toString("hex");
  const target = {
    companyId: randomUUID(),
    actor: {
      kind: "user" as const,
      id: state.person,
      credential: { kind: "web" as const, session: "session-token" },
    },
    pluginId: "com.example.bottega",
    publisher: "example",
    operation: "core.plugin.records@1" as const,
    targetId: randomUUID(),
  };
  const call = {
    id: "series",
    method: "records.series",
    params: { resource: "bottega.shelf", prefix: "visit-1_left_" },
  };
  state.manifest.data = {
    adds: { companyRecordTypes: [] },
    consentRequests: { archive: {} },
  };
  const answer = async (series: Record<string, unknown>, before: typeof state.calls = []) => {
    state.series = series;
    state.replies = [];
    state.calls = [...before, call];
    const ended = await runner.runPluginRecords(target, token);
    return ended === "complete" ? state.replies.at(-1) : ended;
  };
  const items = [{ record_key: "visit-1_left_001", value: "v1" }];
  const result = { items, highest: "visit-1_left_002" };
  expect(await answer({ status: "ok", ...result })).toEqual({ id: "series", ok: true, result });
  expect(state.timeouts.at(-1)).toContain("500ms");
  // It is a read: it stays open after a consent answer, when the job may only display.
  const consent = { id: "consent", method: "consent.status", params: { purpose: "archive" } };
  expect(await answer({ status: "ok", ...result }, [consent])).toMatchObject({ ok: true, result });

  const refused = async (series: Record<string, unknown>) => {
    const reply = (await answer(series)) as { ok: boolean; error: object };
    expect(Object.keys(reply).sort()).toEqual(["error", "id", "ok"]);
    return reply.error;
  };
  expect(await refused({ status: "too_many_records" })).toEqual({
    code: "too_many_records",
    message: "More than 99 records start with this prefix. Use a longer prefix.",
  });
  expect(await refused({ status: "unsupported_type" })).toEqual({
    code: "unsupported_type",
    message: "Only company record types with subjects have a series.",
  });
  const large = {
    code: "too_large",
    message: "These records do not fit in one message (64 KiB, 16 levels). Use a longer prefix.",
  };
  const sized = (bytes: number) => ({
    status: "ok",
    items: [{ record_key: "visit-1_left_001", value: "x".repeat(bytes) }],
    highest: null,
  });
  const empty = JSON.stringify({
    id: "series",
    ok: true,
    result: { items: sized(0).items, highest: null },
  }).length;
  expect(await answer(sized(64 * 1024 - empty))).toMatchObject({ ok: true });
  expect(await refused(sized(64 * 1024 - empty + 1))).toEqual(large);
  let deep: unknown = 1;
  for (let level = 0; level < 16; level++) deep = [deep];
  expect(
    await refused({ status: "ok", items: [{ record_key: "a_1", value: deep }], highest: null }),
  ).toEqual(large);
  for (const status of ["denied", "invalid", "budget_exceeded"])
    expect(await refused({ status })).toEqual({ code: status, message: "The call was refused." });
  state.simulateTimeout = true;
  expect(await answer({ status: "ok", ...result })).toBe("timeout");
  state.simulateTimeout = false;
  // A prefix that breaks the rule ends the work, as every malformed call does.
  state.calls = [{ ...call, params: { ...call.params, prefix: "visit-1" } }];
  expect(await runner.runPluginRecords(target, token)).not.toBe("complete");
  // The job that reads one contact field has no records.
  state.calls = [call];
  state.replies = [];
  await runner.runContact({ ...target, operation: "core.contact.read@1" }, token).catch(() => {});
  expect(state.replies.filter((reply) => (reply as { ok: boolean }).ok)).toEqual([]);
  await runner.close();
});

// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { createPluginClient } from "./client.ts";
import { createTestHarness } from "./harness.ts";
import { isDisplayRead, PluginRpcError, RPC_METHODS, type RpcTransport } from "./rpc.ts";
import { checkedRequest, isSeriesPrefix, MAX_SERIES_RECORDS } from "./wire.ts";

describe("plugin client", () => {
  it("sends the context token on every call and refuses an action id without a version", async () => {
    const harness = createTestHarness({
      handle: (request) =>
        request.method === "actions.call"
          ? { method: request.method, ref: request.params.ref }
          : {},
    });
    const client = createPluginClient(harness.transport, harness.token);
    await client.readRecord("core.contact", "anna", ["name", "phone"]);
    const result = await client.callAction("core.contact.read@1", { id: "anna" });
    expect(result).toEqual({ method: "actions.call", ref: "core.contact.read@1" });
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[0]?.token).toBe(harness.token);
    expect(harness.calls[1]?.token).toBe(harness.token);
    expect(harness.calls[0]?.method).toBe("records.read");

    await expect(client.callAction("core.contact.read", {})).rejects.toMatchObject({
      code: "action_ref",
      message: 'Name an action as "<id>@<version>".',
    });
    await expect(client.readRecord("core.contact", "anna", ["*"])).rejects.toMatchObject({
      code: "fields",
    });
    expect(() => createPluginClient(harness.transport, "")).toThrow(PluginRpcError);
    expect(harness.calls).toHaveLength(2);
  });

  it("refuses a missing or non-string context token", () => {
    let sent = false;
    const transport = {
      async send() {
        sent = true;
        return { id: "unused", ok: true as const, result: {} };
      },
    };
    expect(() => createPluginClient(transport, undefined as unknown as string)).toThrow(
      PluginRpcError,
    );
    expect(() => createPluginClient(transport, null as unknown as string)).toThrow(PluginRpcError);
    expect(() => createPluginClient(transport, 7 as unknown as string)).toThrow(PluginRpcError);
    expect(sent).toBe(false);
  });
});

describe("test harness", () => {
  it("rejects a context token it did not issue", async () => {
    const harness = createTestHarness();
    const client = createPluginClient(harness.transport, "not-the-issued-token");
    await expect(client.readRecord("core.contact", "anna", ["name"])).rejects.toMatchObject({
      code: "unauthorized",
    });
    expect(harness.calls).toHaveLength(1);
    expect(String(harness.calls[0]?.token)).not.toBe(harness.token);
  });

  it("awaits an async handler and turns a rejection into an error reply", async () => {
    const ok = createTestHarness({
      handle: async () => ({ ready: true }),
    });
    const client = createPluginClient(ok.transport, ok.token);
    await expect(client.readRecord("core.contact", "anna", ["name"])).resolves.toEqual({
      ready: true,
    });

    const bad = createTestHarness({
      handle: async () => {
        throw new Error("boom");
      },
    });
    const failing = createPluginClient(bad.transport, bad.token);
    await expect(failing.readRecord("core.contact", "anna", ["name"])).rejects.toMatchObject({
      code: "failed",
      message: "The test harness rejected the call.",
    });
  });
});

describe("bounded RPC", () => {
  const request = (id: string, token: string, text: string) => ({
    id,
    token,
    method: "actions.call" as const,
    params: { ref: "core.contact.read@1", input: { text } },
  });

  it("admits exactly 64 KiB in each direction and refuses one byte more", async () => {
    const harness = createTestHarness({ handle: () => ({}) });
    const id = "a".repeat(36);
    const overhead = Buffer.byteLength(JSON.stringify(request(id, harness.token, "")));
    const text = "a".repeat(65_536 - overhead);
    const client = createPluginClient(harness.transport, harness.token);
    await expect(client.callAction("core.contact.read@1", { text })).resolves.toEqual({});
    await expect(
      client.callAction("core.contact.read@1", { text: `${text}a` }),
    ).rejects.toMatchObject({ code: "size" });
    await expect(
      harness.transport.send(request(id, harness.token, `${text}a`)),
    ).rejects.toMatchObject({ code: "size" });
    expect(harness.calls).toHaveLength(1);
    const escaped = '\n\u0000\uD800\uDC00\uDC00"\\';
    const escapedBytes = Buffer.byteLength(JSON.stringify(escaped)) - 2;
    const padded = escaped + "a".repeat(65_536 - overhead - escapedBytes);
    await expect(client.callAction("core.contact.read@1", { text: padded })).resolves.toEqual({});
    await expect(
      client.callAction("core.contact.read@1", { text: `${padded}a` }),
    ).rejects.toMatchObject({ code: "size" });

    const responseOverhead = Buffer.byteLength(JSON.stringify({ id, ok: true, result: "" }));
    const response =
      "é".repeat(Math.floor((65_536 - responseOverhead) / 2)) +
      "a".repeat((65_536 - responseOverhead) % 2);
    let result = response;
    const returns = createPluginClient(
      {
        async send(call) {
          return { id: call.id, ok: true, result };
        },
      },
      harness.token,
    );
    await expect(returns.callAction("core.contact.read@1", {})).resolves.toBe(response);
    result += "a";
    await expect(returns.callAction("core.contact.read@1", {})).rejects.toMatchObject({
      code: "size",
    });
    const largeReply = createTestHarness({ handle: () => result });
    await expect(
      largeReply.run((rpc) => rpc.callAction("core.contact.read@1", {})),
    ).rejects.toMatchObject({ code: "size" });
  });

  it("applies the same operation and field rules to the client and fake core", async () => {
    const harness = createTestHarness({ handle: () => ({}) });
    const client = createPluginClient(harness.transport, harness.token);
    const fields = Array.from({ length: 64 }, (_, index) => `f${index}`);
    await expect(client.readRecord("core.contact", "contact-1", fields)).resolves.toEqual({});
    await expect(
      client.readRecord("core.contact", "contact-1", [...fields, "f64"]),
    ).rejects.toMatchObject({ code: "fields" });
    await expect(
      client.readRecord("core.contact", "contact-1", ["name", "name"]),
    ).rejects.toMatchObject({ code: "fields" });
    await expect(
      client.writeRecord("core.contact", "create", { name: "Example" }),
    ).resolves.toEqual({});
    await expect(
      client.writeRecord("core.contact", "update", { name: "Example" }, "contact-1", {
        expectedVersion: 1,
      }),
    ).resolves.toEqual({});
    await expect(
      client.writeRecord("core.contact", "update", { name: "Example" }, "contact-1"),
    ).rejects.toMatchObject({ code: "protocol" });
    await expect(
      client.writeRecord("core.contact", "create", { name: "Example" }, "contact-1"),
    ).rejects.toMatchObject({ code: "protocol" });
    await expect(
      client.writeRecord("core.contact", "update", { name: "Example" }),
    ).rejects.toMatchObject({ code: "protocol" });
    await expect(
      client.writeRecord("core.contact", "create", { "*": "Example" }),
    ).rejects.toMatchObject({ code: "fields" });
    await expect(
      harness.transport.send({
        id: "request",
        token: harness.token,
        method: "records.read",
        params: { resource: "core.contact", recordId: "contact-1", fields: ["*"] },
      }),
    ).rejects.toMatchObject({ code: "fields" });
    expect(harness.calls).toHaveLength(3);
  });

  it("rejects malformed, executable or overly nested RPC values", async () => {
    const harness = createTestHarness({ handle: () => ({}) });
    const client = createPluginClient(harness.transport, harness.token);
    const nested = (depth: number) =>
      Array.from({ length: depth }).reduce<unknown>((inner) => [inner], "end");
    await expect(client.callAction("core.contact.read@1", { data: nested(13) })).resolves.toEqual(
      {},
    );
    await expect(
      client.callAction("core.contact.read@1", { data: nested(14) }),
    ).rejects.toMatchObject({ code: "depth" });
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const trap = () => {
      throw new Error("untrusted code ran");
    };
    const accessor = Object.defineProperty({}, "value", { enumerable: true, get: trap });
    const payloads = [
      cycle,
      accessor,
      { data: new Proxy({}, { ownKeys: trap }) },
      { data: NaN },
      { data: undefined },
      { data: Array(3) },
      { toJSON: trap },
    ];
    for (const payload of payloads) {
      await expect(client.callAction("core.contact.read@1", payload)).rejects.toMatchObject({
        code: "protocol",
      });
    }
    const bogus = createPluginClient(
      {
        async send() {
          return { id: "wrong", ok: true, result: {} };
        },
      },
      harness.token,
    );
    await expect(bogus.callAction("core.contact.read@1", {})).rejects.toMatchObject({
      code: "protocol",
    });
    const broken = createPluginClient(
      {
        async send() {
          throw new Error("untrusted transport details");
        },
      },
      harness.token,
    );
    await expect(broken.callAction("core.contact.read@1", {})).rejects.toMatchObject({
      code: "transport",
      message: "The RPC transport failed.",
    });
  });

  it("bounds and signals a timed out call without reusing the call's abort signal", async () => {
    let calls = 0;
    let firstSignal: AbortSignal | undefined;
    const transport: RpcTransport = {
      async send(call, signal) {
        if (calls++ === 0) {
          firstSignal = signal;
          return new Promise(() => {});
        }
        expect(signal?.aborted).toBe(false);
        return { id: call.id, ok: true, result: null };
      },
    };
    expect(() =>
      createPluginClient(transport, "a".repeat(200), { timeoutMs: 30_000 }),
    ).not.toThrow();
    expect(() => createPluginClient(transport, "a".repeat(201))).toThrow(PluginRpcError);
    expect(() => createPluginClient(transport, "a\u001b")).toThrow(PluginRpcError);
    expect(() => createPluginClient(transport, "token", { timeoutMs: 30_001 })).toThrow(
      PluginRpcError,
    );
    expect(() => createPluginClient(transport, "token", { timeoutMs: 0 })).toThrow(PluginRpcError);
    const client = createPluginClient(transport, "token", { timeoutMs: 1 });
    await expect(client.callAction("core.contact.read@1", {})).rejects.toMatchObject({
      code: "timeout",
    });
    expect(firstSignal?.aborted).toBe(true);
    await expect(client.callAction("core.contact.read@1", {})).resolves.toBe(null);
  });

  it("runs a plugin handler with a manifest checked by the shared validator", async () => {
    const manifest = {
      format: 2,
      id: "com.example.plugin",
      version: "1.0.0",
      publisher: "example",
      engines: { weft: "^1" },
      requiresCapabilities: {},
      providesCapabilities: {},
      data: { grants: [], export: false, search: [] },
      actions: [
        { id: "test.read", version: 1, risk: "read", effects: [], calls: ["core.contact.read@1"] },
      ],
    };
    const harness = createTestHarness({ manifest, handle: ({ params }) => params.input });
    expect(harness.manifest?.id).toBe("com.example.plugin");
    await expect(
      harness.run((client) => client.callAction("core.contact.read@1", { id: "fictional" })),
    ).resolves.toEqual({ id: "fictional" });
    expect(() => createTestHarness({ manifest: { ...manifest, id: "*" } })).toThrow(
      "[pattern] manifest.id",
    );
  });
});

describe("harness grant checks", () => {
  const manifest = {
    format: 2,
    id: "it.example.contact",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: "^1" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: {
      grants: [
        { resource: "core.contact", op: "read", fields: ["name", "address"] },
        { resource: "core.contact", op: "update", fields: ["name"] },
      ],
      export: false,
      search: [],
    },
    actions: [
      { id: "test.read", version: 1, risk: "read", effects: [], calls: ["core.contact.read@1"] },
    ],
  };

  it("applies exact field, operation, resource and action grants before handling calls", async () => {
    const handle = vi.fn(() => ({ done: true }));
    const harness = createTestHarness({ manifest, handle });
    const client = createPluginClient(harness.transport, harness.token);
    await expect(
      client.readRecord("core.contact", "contact-1", ["name", "address"]),
    ).resolves.toEqual({ done: true });
    await expect(
      client.writeRecord("core.contact", "update", { name: "Example" }, "contact-1", {
        expectedVersion: 1,
      }),
    ).resolves.toEqual({ done: true });
    await expect(client.callAction("core.contact.read@1", {})).resolves.toEqual({ done: true });
    for (const call of [
      () => client.readRecord("core.contact", "contact-1", ["name", "phone"]),
      () => client.readRecord("core.contact", "contact-1", ["address.city"]),
      () => client.readRecord("core.user", "user-1", ["name"]),
      () => client.writeRecord("core.contact", "create", { name: "Example" }),
      () =>
        client.writeRecord("core.contact", "update", { address: "Example" }, "contact-1", {
          expectedVersion: 1,
        }),
      () => client.callAction("core.contact.read@2", {}),
      () => client.callAction("core.contact.deleted@1", {}),
    ])
      await expect(call()).rejects.toMatchObject({ code: "grant" });
    expect(handle).toHaveBeenCalledTimes(3);
  });

  it("refuses a default fake reply and keeps delete outside the current RPC methods", async () => {
    const harness = createTestHarness({ manifest });
    const client = createPluginClient(harness.transport, harness.token);
    await expect(client.readRecord("core.contact", "contact-1", ["name"])).rejects.toMatchObject({
      code: "unhandled",
    });
    await expect(
      harness.transport.send({
        id: "direct",
        token: harness.token,
        method: "records.write",
        params: {
          resource: "core.contact",
          op: "delete",
          fields: { name: "Example" },
          recordId: "contact-1",
        },
      }),
    ).rejects.toMatchObject({ code: "protocol" });
  });
});

describe("RPC boundary regressions", () => {
  function clientWith(transport: RpcTransport) {
    return createPluginClient(transport, "test-token");
  }

  it("refuses extra array keys and non-enumerable properties", async () => {
    const handle = vi.fn(() => ({}));
    const harness = createTestHarness({ handle });
    const client = createPluginClient(harness.transport, harness.token);
    const extraArrayKeys = Object.assign(["name"], { extra: true });
    const hiddenKey = Object.defineProperty({}, "field", { value: "description" });
    await expect(
      client.readRecord("core.contact", "contact-1", extraArrayKeys),
    ).rejects.toMatchObject({ code: "protocol" });
    await expect(client.callAction("core.contact.read@1", hiddenKey)).rejects.toMatchObject({
      code: "protocol",
    });
    expect(handle).not.toHaveBeenCalled();
  });

  it("checks remote error code and message before returning an RPC error", async () => {
    for (const [error, code] of [
      [{ code: "refused", message: "Permission refused." }, "refused"],
      [{ code: "bad code", message: "Permission refused." }, "protocol"],
      [{ code: "a".repeat(120), message: "Permission refused." }, "a".repeat(120)],
      [{ code: "a".repeat(121), message: "Permission refused." }, "protocol"],
      [{ code: "refused", message: "Control\u001b" }, "protocol"],
      [{ code: "refused", message: 17 }, "protocol"],
    ] as const) {
      const client = clientWith({
        async send({ id }) {
          return { id, ok: false, error: error as { code: string; message: string } };
        },
      });
      await expect(client.callAction("core.contact.read@1", {})).rejects.toMatchObject({ code });
    }
  });

  it("charges six wire bytes for each unpaired high or low surrogate", async () => {
    const harness = createTestHarness({ handle: () => null });
    const client = createPluginClient(harness.transport, harness.token);
    const fixed = Buffer.byteLength(
      JSON.stringify({
        id: "a".repeat(36),
        token: harness.token,
        method: "actions.call",
        params: { ref: "core.contact.read@1", input: { text: "" } },
      }),
    );
    for (const surrogate of ["\uD800", "\uDC00"]) {
      const text = `${surrogate}${"x".repeat(65_536 - fixed - 6)}`;
      await expect(client.callAction("core.contact.read@1", { text })).resolves.toBeNull();
      await expect(
        client.callAction("core.contact.read@1", { text: `${text}x` }),
      ).rejects.toMatchObject({ code: "size" });
    }
  });

  it("clears the deadline timer after success and transport failure", async () => {
    vi.useFakeTimers();
    try {
      const success = clientWith({
        async send({ id }) {
          return { id, ok: true, result: null };
        },
      });
      await expect(success.callAction("core.contact.read@1", {})).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      const failure = clientWith({
        async send() {
          throw new Error("transport fixture");
        },
      });
      await expect(failure.callAction("core.contact.read@1", {})).rejects.toMatchObject({
        code: "transport",
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("limits an assistant harness to the action-bound read list", async () => {
  const manifest = {
    format: 2,
    id: "com.example.assistant",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: "^1" },
    providesCapabilities: {},
    requiresCapabilities: {},
    data: {
      grants: [{ resource: "core.contact", op: "read", fields: ["name"] }],
      export: false,
      search: [],
    },
    actions: [
      {
        id: "example.contacts.list",
        version: 1,
        risk: "read",
        effects: [],
        mcp: {
          description: "List visible contacts.",
          inputSchema: { type: "object", additionalProperties: false, properties: {} },
          outputSchema: { type: "object", additionalProperties: false, properties: {} },
          read: [{ resource: "core.contact", fields: ["name"] }],
        },
      },
    ],
  };
  const harness = createTestHarness({
    manifest,
    assistantAction: "example.contacts.list@1",
    handle: () => [{ name: "Contact" }],
  });
  await harness.run(async (client) => {
    await expect(client.listRecords()).resolves.toEqual([{ name: "Contact" }]);
    await expect(client.hasInternalDeclaration("archive")).rejects.toMatchObject({ code: "grant" });
    await expect(client.hasDeclaredHistory("archive")).rejects.toMatchObject({ code: "grant" });
    await expect(client.readRecord("core.contact", "example", ["name"])).rejects.toMatchObject({
      code: "grant",
    });
    await expect(client.callAction("example.contacts.list@1", {})).rejects.toMatchObject({
      code: "grant",
    });
    await expect(
      client.writeRecord("core.contact", "create", { name: "Example" }),
    ).rejects.toMatchObject({ code: "grant" });
  });
});

describe("paged reads, versioned writes, and call budget", () => {
  const shelfManifest = {
    format: 2,
    id: "com.example.bottega",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    providesCapabilities: {},
    requiresCapabilities: {},
    data: {
      adds: { recordTypes: ["bottega.shelf"] },
      grants: [
        {
          resource: "bottega.shelf",
          op: "read",
          fields: ["record_key", "label", "value", "version"],
        },
        {
          resource: "bottega.shelf",
          op: "create",
          fields: ["record_key", "label", "value"],
        },
        {
          resource: "bottega.shelf",
          op: "update",
          fields: ["label", "value"],
        },
      ],
      export: false,
      search: ["bottega.shelf"],
    },
    actions: [],
  };

  it("checks declared series and distinct number lookup shapes", async () => {
    const manifest = {
      ...shelfManifest,
      data: {
        ...shelfManifest.data,
        adds: { ...shelfManifest.data.adds, numberSeries: ["invoice"] },
      },
    };
    const harness = createTestHarness({ manifest, handle: () => 17 });
    await harness.run(async (client) => {
      const idempotencyKey = "11111111-1111-4111-8111-111111111111";
      expect(await client.assignNumber("invoice", "bottega.shelf", "box", idempotencyKey)).toBe(17);
      expect(await client.readNumber("invoice", { idempotencyKey })).toBe(17);
      expect(
        await client.readNumber("invoice", { resource: "bottega.shelf", recordId: "box" }),
      ).toBe(17);
      await expect(client.readNumber("ticket", { idempotencyKey })).rejects.toMatchObject({
        code: "grant",
      });
      await expect(client.readNumber("invoice", { idempotencyKey: "bad" })).rejects.toMatchObject({
        code: "protocol",
      });
    });
  });

  it.each([{}, { access: "owner" }])(
    "creates and pages company data without a subject policy %j",
    async (access) => {
      const resource = "bottega.shelf";
      const manifest = {
        ...shelfManifest,
        data: {
          ...shelfManifest.data,
          adds: { companyRecordTypes: [resource] },
          companySchemas: { [resource]: { scope: "company", ...access } },
          search: [],
        },
      };
      const harness = createTestHarness({ manifest, handle: (req) => req.params });
      await harness.run(async (client) => {
        const fields = { record_key: "box", label: "Box", value: 1 };
        const blind = createTestHarness({
          manifest: {
            ...manifest,
            data: { ...manifest.data, grants: manifest.data.grants.filter((g) => g.op !== "read") },
          },
        });
        await expect(
          blind.run((c) => c.writeRecord(resource, "create", fields)),
        ).rejects.toMatchObject({ code: "grant" });
        await expect(client.writeRecord(resource, "create", fields)).resolves.toMatchObject({
          fields,
        });
        await expect(
          client.listRecords({ resource, fields: ["label"], cursor: "box" }),
        ).resolves.toMatchObject({ cursor: "box" });
        await expect(
          client.writeRecord(resource, "create", fields, undefined, {
            policy: { subjects: ["11111111-1111-4111-8111-111111111111"] },
          }),
        ).rejects.toMatchObject({ code: "grant" });
      });
    },
  );
  it("reads a series by a prefix that ends a part of the key, with the right to read keys", async () => {
    const resource = "bottega.shelf";
    const series = { items: [{ record_key: "visit-1_left_001" }], highest: "visit-1_left_002" };
    const handle = vi.fn((): unknown => series);
    const harness = createTestHarness({ manifest: shelfManifest, handle });
    const client = createPluginClient(harness.transport, harness.token);
    await expect(client.readSeries({ resource, prefix: "visit-1_left_" })).resolves.toEqual(series);
    expect(harness.calls[0]).toMatchObject({
      method: "records.series",
      params: { resource, prefix: "visit-1_left_" },
    });
    for (const prefix of ["", "_", "visit-1", "visit-1:", "Visit-1_", `a${"b".repeat(61)}_`]) {
      expect(isSeriesPrefix(prefix)).toBe(false);
      await expect(client.readSeries({ resource, prefix })).rejects.toMatchObject({
        code: "prefix",
      });
    }
    for (const prefix of ["visit-", "a_", `a${"b".repeat(60)}_`])
      expect(isSeriesPrefix(prefix)).toBe(true);
    expect(MAX_SERIES_RECORDS).toBe(99);
    await expect(
      client.readSeries({ resource: "bottega.other", prefix: "visit-1_" }),
    ).rejects.toMatchObject({ code: "grant" });
    expect(() =>
      checkedRequest({ ...harness.calls[0], params: { resource, prefix: "a_", limit: 9 } }),
    ).toThrow(PluginRpcError);
    for (const broken of [null, { items: "r1", highest: null }, { items: [] }]) {
      handle.mockReturnValueOnce(broken);
      await expect(client.readSeries({ resource, prefix: "visit-1_" })).rejects.toMatchObject({
        code: "protocol",
      });
    }
    // The key is part of every record of a series; a type of the company has no contact.
    const { data } = shelfManifest;
    const company = { adds: { companyRecordTypes: [resource] }, search: [] };
    for (const changed of [
      { grants: [{ resource, op: "read", fields: ["label", "value"] }] },
      { ...company, companySchemas: { [resource]: { scope: "company" } } },
    ]) {
      const host = createTestHarness({
        manifest: { ...shelfManifest, data: { ...data, ...changed } },
        handle,
      });
      await expect(
        host.run((c) => c.readSeries({ resource, prefix: "visit-1_" })),
      ).rejects.toMatchObject({ code: "grant" });
    }
    const people = createTestHarness({
      manifest: { ...shelfManifest, data: { ...data, ...company } },
      handle,
    });
    await expect(
      people.run((c) => c.readSeries({ resource, prefix: "visit-1_" })),
    ).resolves.toEqual(series);
  });

  it("uses the same keyed RPC for company types and refuses ambiguous scope", async () => {
    const resource = "bottega.shelf";
    const adds = { companyRecordTypes: [resource] };
    const manifest = { ...shelfManifest, data: { ...shelfManifest.data, adds, search: [] } };
    expect(() =>
      createTestHarness({
        manifest: {
          ...manifest,
          data: { ...manifest.data, adds: { ...adds, recordTypes: [resource] } },
        },
      }),
    ).toThrow();
    const harness = createTestHarness({ manifest, handle: (req) => req.params });
    await harness.run(async (client) => {
      const fields = { record_key: "box", label: "Box", value: "Sample" };
      await expect(client.writeRecord(resource, "create", fields)).rejects.toMatchObject({
        code: "grant",
      });
      const policy = { subjects: ["11111111-1111-4111-8111-111111111111"] };
      const blind = createTestHarness({
        manifest: {
          ...manifest,
          data: { ...manifest.data, grants: manifest.data.grants.filter((g) => g.op !== "read") },
        },
      });
      await expect(
        blind.run((c) => c.writeRecord(resource, "create", fields, undefined, { policy })),
      ).rejects.toMatchObject({ code: "grant" });
      await expect(
        client.writeRecord(resource, "create", fields, undefined, { policy }),
      ).resolves.toMatchObject({ policy });
      await expect(client.readRecord(resource, "box", ["value", "version"])).resolves.toMatchObject(
        { recordId: "box" },
      );
      await expect(
        client.writeRecord(resource, "update", { value: "New" }, "box", { expectedVersion: 1 }),
      ).resolves.toMatchObject({ expectedVersion: 1 });
      await expect(client.listRecords({ resource, fields: ["value"] })).rejects.toMatchObject({
        code: "grant",
      });
    });
  });

  it("validates public consent mappings and versioned subject operations", async () => {
    const state = "bottega.shelf",
      proof = "bottega.proof";
    const subject = "11111111-1111-4111-8111-111111111111";
    const fields = { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" };
    const manifest = {
      ...shelfManifest,
      data: {
        ...shelfManifest.data,
        search: [],
        grants: [
          ...shelfManifest.data.grants,
          { resource: proof, op: "read", fields: ["version"] },
          { resource: proof, op: "update", fields: ["value"] },
          { resource: proof, op: "link", fields: ["subject"] },
          { resource: state, op: "link", fields: ["subject"] },
        ],
        adds: { companyRecordTypes: [state, proof] },
        companySchemas: {
          [proof]: { immutable: true },
          [state]: {
            visibility: "all",
            publicFields: { use: "text", ref: "text", withdrawn: "boolean", when: "timestamp" },
          },
        },
        consentEvidence: { state, proof, purposes: ["archive"], fields },
      },
    };
    const copy = {
      question: "Ask?",
      explanation: "Why",
      decline: "Skip",
      detail: "More",
      yes: "OK",
      no: "No",
    };
    expect(RPC_METHODS.filter(isDisplayRead)).toEqual([
      "records.list",
      "records.read",
      "records.series",
      "consent.declared",
      "consent.history",
      "consent.status",
    ]);
    for (const internalDeclaration of [true, false]) {
      const consentRequests = {
        archive: { version: "1", self: copy, parent: copy, soleParent: copy, internalDeclaration },
      };
      const host = createTestHarness({
        manifest: { ...manifest, data: { ...manifest.data, consentRequests } },
        handle: (request) =>
          request.method === "consent.status"
            ? "renew"
            : request.method === "consent.history"
              ? { declaredYesAt: null, declarationOpen: true }
              : true,
      });
      await host.run(async (client) => {
        expect(await client.consentStatus("archive")).toBe("renew");
        expect(await client.consentStatus("archive", subject)).toBe("renew");
        await expect(client.consentStatus("archive", "bad")).rejects.toThrow();
        await expect(
          client.writeRecord(state, "link", { subject }, "entry", { expectedVersion: 1 }),
        ).rejects.toMatchObject({ code: "grant" });
        await expect(client.consentStatus("other")).rejects.toThrow();
        if (internalDeclaration) expect(await client.hasInternalDeclaration("archive")).toBe(true);
        else await expect(client.hasInternalDeclaration("archive")).rejects.toThrow();
        await expect(client.hasInternalDeclaration("other")).rejects.toThrow();
        if (internalDeclaration)
          expect(await client.hasDeclaredHistory("archive")).toEqual({
            declaredYesAt: null,
            declarationOpen: true,
          });
        else await expect(client.hasDeclaredHistory("archive")).rejects.toThrow();
        await expect(client.hasDeclaredHistory("other")).rejects.toThrow();
      });
    }
    for (const revoked of ["use", "missing"]) {
      expect(() =>
        createTestHarness({
          manifest: {
            ...manifest,
            data: {
              ...manifest.data,
              consentEvidence: { ...manifest.data.consentEvidence, fields: { ...fields, revoked } },
            },
          },
        }),
      ).toThrow();
    }
    await createTestHarness({ manifest, handle: (req) => req.params }).run(async (client) => {
      await expect(
        client.writeRecord(proof, "update", { value: "replacement" }, "paper", {
          expectedVersion: 1,
        }),
      ).rejects.toThrow();
      for (const op of ["link", "unlink", "bindAsset"] as const) {
        const payload =
          op === "bindAsset"
            ? { subject, asset: subject, proof: "paper", proofVersion: 1, purpose: "archive" }
            : { subject };
        await expect(
          client.writeRecord(state, op, payload, "entry", { expectedVersion: 1 }),
        ).resolves.toMatchObject({ op });
        await expect(client.writeRecord(state, op, payload, "entry")).rejects.toThrow();
      }
    });
  });
  it("carries a bounded subject set only on create", async () => {
    const harness = createTestHarness({ manifest: shelfManifest, handle: (req) => req.params });
    const fields = { record_key: "shelf-1", label: "Box", value: "Sample" };
    const a = "11111111-1111-4111-8111-111111111111";
    const policy = { subjects: [a], origin: "memory" };
    await harness.run(async (client) => {
      for (const subjects of [[], [a, a], ["invalid"]]) {
        await expect(
          client.writeRecord("bottega.shelf", "create", fields, undefined, {
            policy: { subjects },
          }),
        ).rejects.toMatchObject({ code: "protocol" });
      }
      await expect(
        client.writeRecord("bottega.shelf", "update", { label: "Shelf" }, "shelf-1", {
          policy,
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ code: "protocol" });
      await expect(
        client.writeRecord("bottega.shelf", "create", fields, undefined, { policy }),
      ).resolves.toMatchObject({ fields, policy });
    });
  });
  it("enforces field grants, page limits, expectedVersion, and call budgets", async () => {
    const harness = createTestHarness({
      manifest: shelfManifest,
      maxCalls: 3,
      handle: (req) => ({ method: req.method, params: req.params }),
    });
    expect(harness.remainingCalls).toBe(3);

    await harness.run(async (client) => {
      expect(client.remainingCalls).toBe(3);

      // Invalid bounds are rejected client-side without consuming budget.
      await expect(
        client.listRecords({ resource: "bottega.shelf", fields: ["*"], limit: 10 }),
      ).rejects.toMatchObject({ code: "fields" });
      await expect(
        client.listRecords({ resource: "bottega.shelf", fields: ["label"], limit: 51 }),
      ).rejects.toMatchObject({ code: "limit" });
      await expect(
        client.writeRecord("bottega.shelf", "update", { label: "Top" }, "shelf-1", {
          expectedVersion: 0,
        }),
      ).rejects.toMatchObject({ code: "version" });
      await expect(
        client.listRecords({ resource: "bottega.shelf", fields: ["label"], cursor: "Bad.Cursor" }),
      ).rejects.toMatchObject({ code: "protocol" });
      await expect(client.readRecord("bottega.shelf", "Bad.Key", ["label"])).rejects.toMatchObject({
        code: "protocol",
      });
      await expect(
        client.writeRecord("bottega.shelf", "create", { label: "Missing key", value: "v" }),
      ).rejects.toMatchObject({ code: "fields" });
      await expect(
        client.writeRecord("bottega.shelf", "create", {
          record_key: "shelf-1",
          label: "Too big",
          value: "x".repeat(16 * 1024),
        }),
      ).rejects.toMatchObject({ code: "size" });
      await expect(
        client.writeRecord("bottega.shelf", "update", { label: "Top" }, "shelf-1", {
          expectedVersion: 1,
          idempotencyKey: "not-a-uuid",
        }),
      ).rejects.toMatchObject({ code: "idempotency" });
      expect(client.remainingCalls).toBe(3);

      // Call 1: paged list with cursor and limit.
      await expect(
        client.listRecords({
          resource: "bottega.shelf",
          fields: ["record_key", "label", "version"],
          limit: 10,
          cursor: "shelf-0",
        }),
      ).resolves.toEqual({
        method: "records.list",
        params: {
          resource: "bottega.shelf",
          fields: ["record_key", "label", "version"],
          limit: 10,
          cursor: "shelf-0",
        },
      });
      expect(client.remainingCalls).toBe(2);

      // Call 2: versioned update with expectedVersion and idempotencyKey.
      await expect(
        client.writeRecord("bottega.shelf", "update", { label: "Updated shelf" }, "shelf-1", {
          expectedVersion: 2,
          idempotencyKey: "11111111-1111-4111-8111-111111111111",
        }),
      ).resolves.toEqual({
        method: "records.write",
        params: {
          resource: "bottega.shelf",
          op: "update",
          recordId: "shelf-1",
          fields: { label: "Updated shelf" },
          expectedVersion: 2,
          idempotencyKey: "11111111-1111-4111-8111-111111111111",
        },
      });
      expect(client.remainingCalls).toBe(1);

      // Call 3: undeclared field is refused by manifest grant check (still consumes budget).
      await expect(
        client.listRecords({ resource: "bottega.shelf", fields: ["secret"] }),
      ).rejects.toMatchObject({ code: "grant" });
      expect(client.remainingCalls).toBe(0);
      expect(harness.remainingCalls).toBe(0);

      // Call 4: client budget exhausted before transport is called.
      await expect(
        client.listRecords({ resource: "bottega.shelf", fields: ["label"] }),
      ).rejects.toMatchObject({ code: "budget" });
    });

    // Harness also rejects raw transport calls once its budget is spent.
    await expect(
      harness.transport.send({
        id: "over-budget",
        token: harness.token,
        method: "records.list",
        params: { resource: "bottega.shelf", fields: ["label"] },
      }),
    ).resolves.toMatchObject({ ok: false, error: { code: "budget" } });
    expect(harness.calls).toHaveLength(3);

    expect(() => createPluginClient(harness.transport, harness.token, { maxCalls: 0 })).toThrow(
      PluginRpcError,
    );
    expect(() => createPluginClient(harness.transport, harness.token, { maxCalls: 17 })).toThrow(
      PluginRpcError,
    );
    expect(() => createTestHarness({ maxCalls: 0 })).toThrow(PluginRpcError);
  });
});

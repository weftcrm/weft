// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { createPluginClient } from "./client.ts";
import { createTestHarness } from "./harness.ts";
import { PluginRpcError } from "./rpc.ts";

describe("plugin client", () => {
  it("sends the context token on every call and refuses an action id without a version", async () => {
    const harness = createTestHarness({
      handle: (request) => ({ method: request.method, ref: request.params.ref }),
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

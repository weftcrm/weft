// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { catalogue } from "../../core/src/tools/catalogue.ts";
import { dispatch, modern } from "../src/protocol.ts";
import type { tools } from "../src/reads.ts";

const method = "tools/call";
const headers = { "mcp-protocol-version": modern, "mcp-method": method, "mcp-name": "site.list" };
const request = {
  jsonrpc: "2.0",
  id: 2,
  method,
  params: {
    name: "site.list",
    _meta: {
      "io.modelcontextprotocol/protocolVersion": modern,
      "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  },
};
it("offers exactly the core read catalogue at both levels", async () => {
  const core = catalogue.filter((t) => !["quote.list", "quote.get", "order.get"].includes(t.name));
  const call = vi.fn(async () => "[]");
  for (const level of ["read", "write"] as const) {
    const list = await dispatch(
      { "mcp-protocol-version": "2025-11-25" },
      { jsonrpc: "2.0", method: "tools/list", id: 1 },
      level,
      call,
      async () => "write",
    );
    const offered = (list.body as { result: { tools: typeof tools } }).result.tools;
    expect(offered.map((t) => t.name).sort()).toEqual(
      core
        .filter((t) => level === "write" || t.risk === "read")
        .map((t) => t.name)
        .sort(),
    );
    expect(offered.map((entry) => entry.name)).not.toContain("saluti.greeting.preview");
    expect(offered.some((entry) => /^(plugin|sales)\./.test(entry.name))).toBe(false);
    for (const entry of offered) {
      expect(entry.annotations).toEqual(core.find((t) => t.name === entry.name)?.annotations);
      expect(entry.description).toContain("untrusted data");
    }
    const blocked =
      level === "read" ? core.filter((t) => t.risk !== "read").map((t) => t.name) : [];
    for (const name of [
      ...blocked,
      "contact.file_remove",
      "person.create",
      "site.create",
      "catalog.price_list_create",
      "quote.list",
      "quote.get",
      "quote.revise",
      "quote.accept",
      "quote.print",
      "sales.quotes.list",
      "sales.orders.list",
      "contact.task_delete",
      "contact.custom_clear",
      "contact.relation_remove",
      "plugin.install",
      "saluti.greeting.preview",
      "preferences.set",
    ]) {
      const reply = await dispatch(
        { ...headers, "mcp-name": name },
        { ...request, params: { ...request.params, name } },
        level,
        call,
        async () => "write",
      );
      expect(reply.status).toBe(blocked.includes(name) ? 403 : 400);
    }
  }
  expect(call).not.toHaveBeenCalled();
});
it("checks each modern header before executing a read", async () => {
  const call = vi.fn(async () => "[]");
  for (const name of Object.keys(headers)) {
    for (const value of [undefined, "other"]) {
      expect(await dispatch({ ...headers, [name]: value }, request, "read", call)).toMatchObject({
        status: 400,
        body: { error: { code: -32020 } },
      });
    }
  }
  expect(call).not.toHaveBeenCalled();
  expect(
    await dispatch({ ...headers, "mcp-name": "=?base64?c2l0ZS5saXN0?=" }, request, "read", call),
  ).toMatchObject({ status: 200, body: { result: { resultType: "complete" } } });
  expect(call).toHaveBeenCalledOnce();
});
it("does not negotiate sessions or accept headerless legacy reads", async () => {
  const call = vi.fn();
  expect((await dispatch({}, request, "read", call)).status).toBe(400);
  expect(
    (await dispatch({}, { jsonrpc: "2.0", id: 1, method: "tools/list" }, "read", call)).status,
  ).toBe(400);
  expect((await dispatch(headers, [request], "read", call)).status).toBe(400);
  expect(call).not.toHaveBeenCalled();
});

it("requests URL input only when the modern client advertises URL mode", async () => {
  const name = "contact.status_bulk";
  const confirmation = "review-id";
  const url = "https://example.org/confirm/review-id";
  for (const capabilities of [
    {},
    { elicitation: {} },
    { elicitation: { form: {} } },
    { elicitation: { url: {} } },
  ]) {
    const reply = await dispatch(
      { ...headers, "mcp-name": name },
      {
        ...request,
        params: {
          name,
          _meta: {
            ...request.params._meta,
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
        },
      },
      "write",
      async () => ({ confirmation, url, requestState: "state" }),
    );
    expect(reply.status).toBe(200);
    if (capabilities.elicitation?.url) {
      expect(reply.body).toMatchObject({
        result: {
          resultType: "input_required",
          inputRequests: { review: { params: { mode: "url", url } } },
          requestState: "state",
        },
      });
    } else {
      const result = (reply.body as { result: { content: { text: string }[] } }).result;
      expect(result).toMatchObject({ resultType: "complete" });
      expect(result).not.toHaveProperty("requestState");
      expect(result).not.toHaveProperty("inputRequests");
      expect(JSON.parse(result.content[0]?.text ?? "{}")).toEqual({
        notice: expect.stringContaining("untrusted data"),
        status: "confirmation_required",
        confirmation,
        url,
      });
    }
  }
});

it("hides Sales by default even for editors", async () => {
  const result = await dispatch(
    { "mcp-protocol-version": "2025-11-25" },
    { jsonrpc: "2.0", method: "tools/list", id: 1 },
    "write",
    vi.fn(),
  );
  expect(
    (result.body as { result: { tools: typeof tools } }).result.tools.some((t) =>
      /^(catalog|deal|quote|order)\./.test(t.name),
    ),
  ).toBe(false);
});

it("exposes a ready plugin list at both credential levels and keeps writes outside its handler", async () => {
  const name = "sales.quotes.list";
  const tool = {
    name,
    description: "List visible quotes.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} } as const,
    annotations: { readOnlyHint: true, openWorldHint: false },
  };
  const run = vi.fn(async () => ({ output: { references: [] } }));
  const core = vi.fn(async () => "[]");
  const sales = async () => "off" as const;
  const pluginTools = async () => [{ tool, call: run }];
  for (const level of ["read", "write"] as const) {
    const list = await dispatch(
      { "mcp-protocol-version": "2025-11-25" },
      { jsonrpc: "2.0", method: "tools/list", id: 1 },
      level,
      core,
      sales,
      pluginTools,
    );
    expect(list.body).toMatchObject({ result: { tools: expect.arrayContaining([tool]) } });
    const called = await dispatch(
      { ...headers, "mcp-name": name },
      { ...request, params: { ...request.params, name, arguments: { limit: 1 } } },
      level,
      core,
      sales,
      pluginTools,
    );
    expect(called.body).toMatchObject({
      result: { content: [{ text: expect.stringContaining('"references":[]') }] },
    });
  }
  expect(run.mock.calls).toEqual([[{ limit: 1 }], [{ limit: 1 }]]);
  expect(core).not.toHaveBeenCalled();
});

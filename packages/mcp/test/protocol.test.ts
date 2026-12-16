// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { catalogue } from "../../core/src/tools/catalogue.ts";
import { dispatch, modern } from "../src/protocol.ts";
import { tools } from "../src/reads.ts";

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
  const names = tools.map((t) => t.name);
  expect(names).toEqual(
    catalogue
      .filter((t) => t.risk === "read" && !/^(deal|catalog|quote|order)\./.test(t.name))
      .map((t) => t.name),
  );
  const call = vi.fn(async () => "[]");
  for (const level of ["read", "write"] as const) {
    for (const name of [
      "contact.merge",
      "contact.create",
      "history.undo",
      "quote.cancel",
      "confirmation.result",
    ]) {
      const reply = await dispatch(
        { ...headers, "mcp-name": name },
        { ...request, params: { ...request.params, name } },
        level,
        call,
      );
      expect(reply.status).toBe(
        level === "read" && !name.includes("quote.") && !name.includes("confirmation.") ? 403 : 400,
      );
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

// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { isPluginMcpTool, PLUGIN_MCP_TOOL_KEYS } from "../src/plugin-runner/mcp-tools.ts";
import { catalogue, exclusions } from "../src/tools/catalogue.ts";
import {
  MCP_TOOL_NAME,
  mcpToolName,
  mcpToolNames,
  pluginMcpToolNames,
} from "../src/tools/mcp-name.ts";

it("exposes every catalogue tool under a name MCP clients accept", () => {
  const keys = [...catalogue.map((t) => t.name), ...exclusions.flatMap((e) => e.variants)];
  const names = mcpToolNames(keys);
  expect(names.size).toBe(new Set(keys).size);
  for (const [name, key] of names) {
    expect(name).toMatch(MCP_TOOL_NAME);
    expect(name).not.toContain(".");
    expect(mcpToolName(key)).toBe(name);
  }
  expect(mcpToolName("quote.create")).toBe("quote_create");
  expect(mcpToolName("contact.status_bulk")).toBe("contact_status_bulk");
});

it("exposes the Sales plugin reads only under their underscore names", () => {
  expect(isPluginMcpTool("sales_quotes_list")).toBe(true);
  expect(isPluginMcpTool("sales_orders_list")).toBe(true);
  expect(isPluginMcpTool("sales.quotes.list")).toBe(false);
  expect(isPluginMcpTool("sales.orders.list")).toBe(false);
});

it("refuses a tool name outside letters, digits, underscore and hyphen, or over 64 characters", () => {
  for (const key of [
    "",
    "quote create",
    "quote/create",
    "quote:create",
    "café.list",
    "a".repeat(65),
  ])
    expect(() => mcpToolName(key), key).toThrow(/Invalid MCP tool name/);
  expect(mcpToolName("a".repeat(64))).toHaveLength(64);
  expect(mcpToolName("x-y_Z.9")).toBe("x-y_Z_9");
  expect(() => mcpToolNames(["contact.note_add", "contact_note.add"])).toThrow(/shared by/);
});

it("refuses a plugin tool that would take a core tool name", () => {
  const core = catalogue.map((t) => t.name);
  expect([...pluginMcpToolNames(core, PLUGIN_MCP_TOOL_KEYS).keys()]).toEqual([
    "sales_quotes_list",
    "sales_orders_list",
    "sales_products_list",
    "sales_deals_list",
  ]);
  for (const key of ["site.list", "site_list", "quote.create"])
    expect(() => pluginMcpToolNames(core, [key]), key).toThrow(/takes the core tool name/);
});

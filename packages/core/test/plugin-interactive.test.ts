// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import * as context from "../src/plugin-context.ts";
import { RunnerError } from "../src/plugin-runner/errors.ts";
import {
  type InteractiveWork,
  interactiveRefusal,
  queueTicket,
  runHostedPlugin,
} from "../src/plugin-runner/index.ts";
import {
  LAUNCHER_SOCKET,
  MCP_ARTEFACT_STORE,
  MCP_LAUNCHER_SOCKET,
} from "../src/plugin-runner/launcher-protocol.ts";
import { queueWait, toolError } from "../src/plugin-runner/mcp-tools.ts";
import * as supervisor from "../src/plugin-runner/supervisor.ts";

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

it("leaves an assistant call time for its job, and never waits past its end", () => {
  expect(queueWait(20_000, 0)).toBe(16_000);
  expect(queueWait(20_000.9, 10_000.2)).toBe(6_000);
  // Too late to run: only a free runner takes it.
  for (const expires of [4_000, 1_000, -5]) expect(queueWait(expires, 0)).toBe(1);
});

it("tells an assistant that the server is busy, apart from a plugin that is unavailable", () => {
  for (const code of ["runner_busy", "busy"])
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
  for (const method of ["consent.declared", "consent.history", "actions.call", "numbers.read"])
    expect(ask(own, {}, method), method).toBe("denied");
});

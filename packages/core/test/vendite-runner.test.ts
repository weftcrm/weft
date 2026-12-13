// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkManifestJson } from "@weft/plugin-manifest";
import { afterEach, expect, it, vi } from "vitest";
import { startTargetPluginRunner } from "../src/plugin-runner/index.ts";

const state = vi.hoisted(() => ({
  live: true,
  manifest: null as unknown,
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
      await work.start(() => undefined, signal);
      state.live = false;
      try {
        await work.call(
          {
            id: "vendite-1",
            token: work.token,
            method: "actions.call",
            params: { ref: "sales.products.list@1", input: {} },
          },
          signal,
        );
        return "complete";
      } catch (error) {
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string") return code;
        throw error;
      }
    },
    async close() {
      return undefined;
    },
  }),
}));

const stores: string[] = [];

function client() {
  const listeners = new Map<string, (error: Error) => void>();
  return {
    on(event: string, fn: (error: Error) => void) {
      listeners.set(event, fn);
    },
    removeListener(event: string, fn: (error: Error) => void) {
      if (listeners.get(event) === fn) listeners.delete(event);
    },
    release() {
      return undefined;
    },
    async query(sql: string, args?: readonly unknown[]) {
      if (sql.includes("current_setting")) return { rows: [{ company: "" }], command: "SELECT" };
      if (sql === "begin") return { rows: [], command: "BEGIN" };
      if (sql === "rollback") return { rows: [], command: "ROLLBACK" };
      if (sql === "commit") return { rows: [], command: "COMMIT" };
      if (sql.includes("set_config") && sql.includes("''")) {
        return { rows: [{ company: "" }], command: "SELECT" };
      }
      if (sql.includes("set_config")) {
        return { rows: [{ company: args?.[1] ?? "" }], command: "SELECT" };
      }
      if (sql.includes("statement_timeout")) return { rows: [], command: "SET" };
      if (sql.includes("pg_locks")) return { rows: [{ n: 0 }], command: "SELECT" };
      if (sql.includes("count(*)")) return { rows: [{ result: state.live }], command: "SELECT" };
      if (sql.includes("plugin_integrity_live")) {
        return {
          rows: [{ manifest: state.manifest, revision: "00000000-0000-4000-8000-000000000001" }],
          command: "SELECT",
        };
      }
      throw new Error(`unexpected sql: ${sql}`);
    },
  };
}

const pool = {
  connect: async () => client(),
};

afterEach(async () => {
  delete process.env.WEFT_PLUGIN_ARTEFACT_STORE;
  state.live = true;
  await Promise.all(stores.splice(0).map((store) => rm(store, { recursive: true, force: true })));
});

it("runDeclaredAction refuses a call after Vendite is no longer live", async () => {
  const text = await readFile(
    new URL("../../../plugins/vendite/release/manifest.json", import.meta.url),
    "utf8",
  );
  const checked = checkManifestJson(text);
  expect(checked.ok).toBe(true);
  if (!checked.ok) return;
  state.manifest = checked.manifest;
  state.live = true;
  const store = await mkdtemp(join(tmpdir(), "weft-vendite-runner-"));
  stores.push(store);
  process.env.WEFT_PLUGIN_ARTEFACT_STORE = store;
  const runner = await startTargetPluginRunner(
    { releaseRoot: store, artefactStore: store, artefacts: {} },
    { business: pool as never, jobs: pool as never },
  );
  try {
    expect(
      await runner.runDeclaredAction(randomUUID(), "com.weft.vendite", "sales.products.list@1"),
    ).toBe("context_denied");
  } finally {
    await runner.close();
  }
});

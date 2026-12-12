// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { startTargetPluginRunner } from "../../src/plugin-runner/index.ts";
import { startTargetSupervisor } from "../../src/plugin-runner/supervisor.ts";

const [releaseRoot, artefactStore] = process.argv.slice(2);
assert.ok(releaseRoot && artefactStore);
assert.notEqual(process.getuid?.(), 0);
const digest = createHash("sha256")
  .update(await readFile(new URL("plugin.mjs", import.meta.url)))
  .digest("hex");
const supervisor = await startTargetSupervisor({ releaseRoot, artefactStore });
try {
  const outcome = await supervisor.run({
    digest,
    installation: randomUUID(),
    token: randomBytes(32).toString("hex"),
    async current() {
      return true;
    },
    async start(emit) {
      emit({});
    },
    async call() {
      throw new Error("unexpected_call");
    },
  });
  assert.equal(outcome, "complete");
} finally {
  await supervisor.close();
}
const business = new pg.Pool();
const jobs = new pg.Pool();
try {
  const runner = await startTargetPluginRunner(
    { releaseRoot, artefactStore, artefacts: {} },
    { business, jobs },
  );
  await runner.close();
} finally {
  await Promise.all([business.end(), jobs.end()]);
}
console.log("target launcher and core verified");

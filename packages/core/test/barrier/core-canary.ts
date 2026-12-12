// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { startEngineeringSupervisor } from "../../src/plugin-runner/supervisor.ts";

const [image, artefactStore, digest] = process.argv.slice(2);
assert.ok(image && artefactStore && digest);
const runner = await startEngineeringSupervisor({ mode: "ci", image, artefactStore });
try {
  await runner.run({
    digest,
    installation: randomUUID(),
    token: randomBytes(32).toString("hex"),
    async current() {
      return true;
    },
    async start(emit) {
      emit({ probe: "idle" });
      process.stdout.write("ready\n");
    },
    async call() {
      throw new Error("idle fixture called the core");
    },
  });
} finally {
  await runner.close();
}

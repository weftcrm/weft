// SPDX-License-Identifier: AGPL-3.0-only
// One run of an approved bundle through the persistent service of an installation.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  MCP_ARTEFACT_STORE,
  MCP_LAUNCHER_SOCKET,
} from "../../src/plugin-runner/launcher-protocol.ts";
import { startTargetSupervisor } from "../../src/plugin-runner/supervisor.ts";

const [releaseRoot, expected] = process.argv.slice(2);
assert.ok(releaseRoot && expected);
assert.notEqual(process.getuid?.(), 0);
const supervisor = await startTargetSupervisor({
  releaseRoot,
  artefactStore: MCP_ARTEFACT_STORE,
  socketPath: MCP_LAUNCHER_SOCKET,
});
try {
  const outcome = await supervisor.run({
    digest: createHash("sha256")
      .update(await readFile(new URL("plugin.mjs", import.meta.url)))
      .digest("hex"),
    installation: randomUUID(),
    token: randomBytes(32).toString("hex"),
    current: async () => true,
    start: async (emit) => emit({}),
    call: async () => {
      throw new Error("unexpected_call");
    },
  });
  assert.equal(outcome, expected);
} finally {
  await supervisor.close();
}

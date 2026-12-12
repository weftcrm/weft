// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cleanContainer,
  containerOptions,
  DEFAULT_LIMITS,
  DOCKER,
  DOCKER_HOST,
  docker,
  ENV,
  verifyContainer,
} from "../../src/plugin-runner/linux.ts";

const image = process.argv[2];
assert.ok(image && /^sha256:[0-9a-f]{64}$/.test(image));
const root = await mkdtemp("/run/weft-barrier-settings-");
const file = join(root, "fixture.mjs");
await writeFile(file, "// The trusted bootstrap never imports this control.\n");

const deviations = {
  network: ["none", "bridge"],
  rootfs: ["--read-only"],
  cpu: ["cpu=2:3", "cpu=1:3"],
  nofile: ["nofile=64:64", "nofile=65:65"],
  tmpfs: [
    "/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777",
    "/tmp:rw,noexec,nosuid,nodev,size=17m,mode=1777",
  ],
};
try {
  for (const [label, [before, after]] of Object.entries(deviations)) {
    const name = `weft-plugin-${randomUUID()}`;
    const args = containerOptions(name, image, file, DEFAULT_LIMITS);
    const offset = label === "network" ? args.indexOf("--network") + 1 : args.indexOf(before ?? "");
    assert.ok(offset > 0, label);
    assert.equal(args[offset], before, label);
    args.splice(offset, 1, ...(after === undefined ? [] : [after]));
    await docker(args);
    const attached = spawn(DOCKER, [...DOCKER_HOST, "start", "-ai", name], {
      env: ENV,
      stdio: ["pipe", "ignore", "ignore"],
    });
    attached.on("error", () => undefined);
    try {
      await assert.rejects(
        () => verifyContainer(name, DEFAULT_LIMITS),
        { code: "barrier_unavailable" },
        label,
      );
    } finally {
      attached.kill("SIGKILL");
      await cleanContainer(name);
    }
  }
} finally {
  await rm(root, { force: true, recursive: true });
}

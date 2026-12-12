// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, chown, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  verifyLauncherNode,
} from "../../src/plugin-runner/linux.ts";

const image = process.argv[2];
const node = process.argv[3];
assert.ok(image && /^sha256:[0-9a-f]{64}$/.test(image));
assert.ok(node);
const root = await mkdtemp("/run/weft-barrier-settings-");
const file = join(root, "fixture.mjs");
await writeFile(file, "// The trusted bootstrap never imports this control.\n");

const deviations: Record<string, [string, string, string[]]> = {
  network: ["--network", "none", ["--network", "bridge"]],
  rootfs: ["--read-only", "--read-only", []],
  cpu: ["cpu=2:3", "cpu=2:3", ["cpu=1:3"]],
  nofile: ["nofile=64:64", "nofile=64:64", ["nofile=65:65"]],
  tmpfs: [
    "/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777",
    "/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777",
    ["/tmp:rw,noexec,nosuid,nodev,size=17m,mode=1777"],
  ],
  seccomp: [
    "--security-opt",
    "no-new-privileges",
    ["--security-opt", "no-new-privileges", "--security-opt", "seccomp=unconfined"],
  ],
  noNewPrivileges: ["--security-opt", "no-new-privileges", []],
  capabilities: ["--cap-drop", "ALL", ["--cap-drop", "ALL", "--cap-add", "NET_RAW"]],
  uid: ["--user", "65534:65534", ["--user", "0:0"]],
};

async function checkContainer(
  name: string,
  args: string[],
  check: () => Promise<void>,
  start = true,
) {
  await docker(args);
  const attached = start
    ? spawn(DOCKER, [...DOCKER_HOST, "start", "-ai", name], {
        env: ENV,
        stdio: ["pipe", "ignore", "ignore"],
      })
    : undefined;
  attached?.on("error", () => undefined);
  try {
    await check();
  } finally {
    attached?.kill("SIGKILL");
    await cleanContainer(name);
  }
}

try {
  await verifyLauncherNode(node);
  const writable = join(root, "writable");
  await writeFile(writable, "");
  await chmod(writable, 0o777);
  await assert.rejects(() => verifyLauncherNode(writable), { code: "invalid_launcher_node" });
  await chmod(writable, 0o755);
  await chown(writable, 65534, 65534);
  await assert.rejects(() => verifyLauncherNode(writable), { code: "invalid_launcher_node" });

  const stopped = `weft-plugin-${randomUUID()}`;
  await checkContainer(
    stopped,
    containerOptions(stopped, image, file, DEFAULT_LIMITS),
    async () => {
      await assert.rejects(() => verifyContainer(stopped, DEFAULT_LIMITS), {
        code: "barrier_unavailable",
        reason: "start_timeout",
      });
    },
    false,
  );

  for (const [label, [flag, expected, replacement]] of Object.entries(deviations)) {
    const baseline = `weft-plugin-${randomUUID()}`;
    await checkContainer(baseline, containerOptions(baseline, image, file, DEFAULT_LIMITS), () =>
      verifyContainer(baseline, DEFAULT_LIMITS),
    );
    const name = `weft-plugin-${randomUUID()}`;
    const args = containerOptions(name, image, file, DEFAULT_LIMITS);
    const offset = args.indexOf(flag);
    assert.ok(offset > 0, label);
    const length = flag === expected ? 1 : 2;
    assert.equal(args[offset + length - 1], expected, label);
    args.splice(offset, length, ...replacement);
    await checkContainer(name, args, async () => {
      await assert.rejects(
        () => verifyContainer(name, DEFAULT_LIMITS),
        { code: "barrier_unavailable", reason: label },
        label,
      );
    });
  }
} finally {
  await rm(root, { force: true, recursive: true });
}

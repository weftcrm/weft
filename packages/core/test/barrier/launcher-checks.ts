// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, chown, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  cleanContainer,
  containerOptions,
  DEFAULT_LIMITS,
  DOCKER,
  DOCKER_HOST,
  docker,
  ENV,
  type Limits,
  verifyContainer,
  verifyLauncherNode,
} from "../../src/plugin-runner/linux.ts";
import { TARGET_LIMITS } from "../../src/plugin-runner/target-profile.ts";

const image = process.argv[2];
const node = process.argv[3];
const evidence = process.argv[4];
const limits = evidence ? TARGET_LIMITS : DEFAULT_LIMITS;
assert.ok(image && /^sha256:[0-9a-f]{64}$/.test(image));
assert.ok(node);
const root = await mkdtemp(join(evidence ? dirname(evidence) : "/run", "weft-barrier-settings-"));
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
  noNewPrivileges: [
    "--security-opt",
    "no-new-privileges",
    ["--security-opt", "no-new-privileges=false"],
  ],
  capabilities: ["--cap-drop", "ALL", ["--cap-drop", "ALL", "--cap-add", "NET_RAW"]],
  uid: ["--user", "65534:65534", ["--user", "0:0"]],
};

async function checkContainer<T>(
  name: string,
  args: string[],
  check: () => Promise<T>,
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
    return await check();
  } finally {
    attached?.kill("SIGKILL");
    await cleanContainer(name);
  }
}

try {
  const results: Record<string, string> = {};
  let observed: Limits | undefined;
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
    containerOptions(stopped, image, file, limits),
    async () => {
      await assert.rejects(() => verifyContainer(stopped, limits), {
        code: "barrier_unavailable",
        reason: "start_timeout",
      });
    },
    false,
  );
  results.settings_start_timeout = "start_timeout";

  for (const [label, [flag, expected, replacement]] of Object.entries(deviations)) {
    const baseline = `weft-plugin-${randomUUID()}`;
    observed = await checkContainer(baseline, containerOptions(baseline, image, file, limits), () =>
      verifyContainer(baseline, limits),
    );
    results[`settings_${label}_control`] = "verified";
    const name = `weft-plugin-${randomUUID()}`;
    const args = containerOptions(name, image, file, limits);
    const offset = args.indexOf(flag);
    assert.ok(offset > 0, label);
    const length = flag === expected ? 1 : 2;
    assert.equal(args[offset + length - 1], expected, label);
    args.splice(offset, length, ...replacement);
    await checkContainer(name, args, async () => {
      await assert.rejects(
        () => verifyContainer(name, limits),
        { code: "barrier_unavailable", reason: label },
        label,
      );
    });
    results[`settings_${label}`] = label;
  }
  assert.ok(observed);
  results.settings_deviations = "verified";
  if (evidence) await writeFile(evidence, JSON.stringify({ limits: observed, results }));
} finally {
  await rm(root, { force: true, recursive: true });
}

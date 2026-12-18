// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  copyArtefact,
  DEFAULT_LIMITS,
  engineering,
  limitsFor,
} from "../src/plugin-runner/linux.ts";
import { frames, request } from "../src/plugin-runner/protocol.ts";

async function* chunks(...buffers: Buffer[]) {
  yield* buffers;
}

it("bounds RPC before parsing at 65536 bytes and rejects the next byte", async () => {
  const exact = Buffer.from(`"${"x".repeat(65_534)}"\n`);
  const split = chunks(exact.subarray(0, 9), exact.subarray(9));
  expect((await frames(split).next()).value).toHaveLength(65_534);
  const extra = chunks(Buffer.from(`"${"x".repeat(65_535)}"\n`));
  await expect(frames(extra).next()).rejects.toMatchObject({ code: "size" });
  await expect(frames(chunks(Buffer.from([0x22, 0xff, 0x22, 0x0a]))).next()).rejects.toMatchObject({
    code: "protocol",
  });
  await expect(frames(chunks(Buffer.from("{}"))).next()).rejects.toMatchObject({
    code: "protocol",
  });
  const token = "1".repeat(64);
  const call = {
    id: "read",
    method: "records.read",
    token,
    params: { resource: "core.contact", recordId: "id", fields: ["name"] },
  };
  expect(request(call, token)).toEqual(call);
  expect(() => request(call, "2".repeat(64))).toThrow("context_denied");
});

it("requires a supported engineering platform and never increases proof limits", () => {
  if (process.platform !== "linux") {
    expect(() => engineering("development")).toThrow("unsupported_platform");
    expect(() => engineering("ci")).toThrow("unsupported_platform");
  } else {
    expect(() => engineering("production")).toThrow("engineering_only");
    expect(() => engineering(undefined)).toThrow("engineering_only");
  }
  expect(limitsFor()).toEqual(DEFAULT_LIMITS);
  expect(limitsFor({ tasks: 64 }).tasks).toBe(64);
  expect(() => limitsFor({ tasks: 65 })).toThrow("invalid_limits");
  expect(() => limitsFor({ cpuSoftSeconds: 2, cpuHardSeconds: 2 })).toThrow("invalid_limits");
  expect(() => limitsFor({ totalTasks: 63 })).toThrow("invalid_limits");
});

it("pins the verified bytes and rejects an oversize source and a symlink", async () => {
  const source = await mkdtemp(join(tmpdir(), "weft-source-"));
  const destination = await mkdtemp(join(tmpdir(), "weft-copy-"));
  const previousUmask = process.umask(0o077);
  try {
    const bytes = Buffer.alloc(1024 * 1024, 97);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const path = join(source, `${digest}.mjs`);
    await writeFile(path, bytes);
    const copy = await copyArtefact(source, digest, destination);
    expect((await stat(copy)).mode & 0o777).toBe(0o444);
    await writeFile(path, Buffer.concat([bytes, Buffer.from("x")]));
    expect((await readFile(copy)).equals(bytes)).toBe(true);
    await expect(copyArtefact(source, digest, destination)).rejects.toMatchObject({
      code: "invalid_artefact",
    });
    await rm(path);
    await symlink(copy, path);
    await expect(copyArtefact(source, digest, destination)).rejects.toMatchObject({
      code: "invalid_artefact",
    });
  } finally {
    process.umask(previousUmask);
    await rm(source, { recursive: true, force: true });
    await rm(destination, { recursive: true, force: true });
  }
});

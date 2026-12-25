// SPDX-License-Identifier: AGPL-3.0-only
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateRelease } from "../build-tools/official-plugins.ts";
import {
  copyOfficialPlugin,
  listedOfficialPlugins,
  officialPlugin,
} from "../src/plugin-integrity/index.ts";
import { readPackage } from "../src/plugin-integrity/package.ts";
import { sweepOfficialPluginStages } from "../src/plugin-integrity/stages.ts";
import { artefactPath, readArtefactFile, sha256 } from "../src/plugin-runner/artefact-store.ts";
import { copyArtefact } from "../src/plugin-runner/linux.ts";

vi.mock("node:fs/promises", { spy: true });

const root = fileURLToPath(new URL("../../../plugins", import.meta.url));
const compiled = new URL("../src/plugin-integrity/release.ts", import.meta.url);
const original = await readFile(join(root, "saluti/release/manifest.json"));
const saluti = officialPlugin("com.example.saluti");
if (!saluti) throw new Error("Missing Saluti release");

let fixture: string;
let release: string;
let inventory: string;
beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), "weft-integrity-test-"));
  release = join(fixture, "saluti", "release");
  inventory = join(fixture, "saluti", "release-files.json");
  await mkdir(release, { recursive: true });
  await writeFile(join(release, "manifest.json"), original);
  await writeFile(inventory, '["manifest.json"]');
  vi.stubEnv("WEFT_OFFICIAL_PLUGIN_ROOT", fixture);
  vi.stubEnv("WEFT_PLUGIN_ARTEFACT_STORE", undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(fixture, { recursive: true, force: true });
});

it("rebuilds the official manifest exactly and hashes all listed bytes in path order", async () => {
  expect(await generateRelease(root)).toBe(await readFile(compiled, "utf8"));
  expect(saluti.files).toEqual({
    "manifest.json": "7685eeeda9521ee8f8c27b42616d9245b26e8c7ca060abaad0db4e53b7d73917",
  });
  const extra = "hello\n";
  await mkdir(join(release, "content"));
  await writeFile(join(release, "content", ".sample"), extra);
  await writeFile(inventory, '["manifest.json","content/.sample"]');
  const first = await generateRelease(fixture);
  expect(first).toContain(`"content/.sample": "${sha256(extra)}"`);
  expect(first.indexOf('"content/.sample"')).toBeLessThan(first.indexOf('"manifest.json"'));
  await writeFile(inventory, '["content/.sample","manifest.json"]');
  expect(await generateRelease(fixture)).toBe(first);
});

it("wants the work of an official plugin, and gives the page what it needs to know", async () => {
  const card = join(fixture, "saluti", "package.json");
  for (const wrong of ["{}", '{"weft":{}}', '{"weft":{"work":"kitchen"}}']) {
    await writeFile(card, wrong);
    await expect(generateRelease(fixture)).rejects.toThrow("Official plugin work required");
  }
  await writeFile(card, '{"weft":{"work":"sell","offered":false,"partial":true}}');
  const made = await generateRelease(fixture);
  for (const line of ['"work": "sell"', '"offered": false', '"partial": true'])
    expect(made).toContain(line);
  const needs = new Map(listedOfficialPlugins().map((entry) => [entry.folder, entry.needs]));
  expect(needs.get("email")).toEqual(["conversations.channel"]);
  expect(needs.get("saluti")).toBeUndefined();
});

it("refuses missing, extra, linked and noncanonical release entries", async () => {
  const manifest = join(release, "manifest.json");
  const extra = join(release, ".extra");
  await writeFile(extra, "");
  await expect(generateRelease(fixture)).rejects.toThrow(
    "Unlisted or invalid official plugin entry",
  );
  expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_mismatch" });
  await rm(extra);
  await rm(manifest);
  await expect(generateRelease(fixture)).rejects.toThrow("Missing official plugin entry");
  const outside = join(fixture, "original.json");
  await writeFile(outside, original);
  await symlink(outside, manifest);
  await expect(generateRelease(fixture)).rejects.toThrow(
    "Unlisted or invalid official plugin entry",
  );
  expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_mismatch" });
  await rm(manifest);
  await link(outside, manifest);
  await expect(generateRelease(fixture)).rejects.toThrow("Invalid artefact file");
  expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_mismatch" });
  await rm(manifest);
  await writeFile(manifest, original);
  for (const [path, message] of [
    ["../original.json", "Invalid official plugin path"],
    ["/manifest.json", "Invalid official plugin path"],
    ["content\\fake.json", "Invalid official plugin path"],
    ["Manifest.json", "Duplicate or colliding official plugin paths"],
  ] as const) {
    await writeFile(inventory, JSON.stringify(["manifest.json", path]));
    await expect(generateRelease(fixture)).rejects.toThrow(message);
  }
  await writeFile(inventory, '["manifest.json"]');
  await rm(release, { recursive: true });
  await symlink(fixture, release, "dir");
  await expect(generateRelease(fixture)).rejects.toThrow("Invalid official plugin directory");
  expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_mismatch" });
  await rm(release);
  await rm(inventory);
  await writeFile(join(fixture, "saluti", "package.json"), "{}");
  await expect(generateRelease(fixture)).rejects.toThrow(
    "Official plugin release and inventory required",
  );
});

it("checks file, package, path and count limits at the limit and one beyond", async () => {
  const manifest = join(release, "manifest.json");
  await writeFile(manifest, Buffer.alloc(131_072));
  const manifestBytes: number[] = [];
  await readPackage(release, ["manifest.json"], async (_path, data) => {
    manifestBytes.push(data.length);
  });
  expect(manifestBytes).toEqual([131_072]);
  await writeFile(manifest, Buffer.alloc(131_073));
  await expect(readPackage(release, ["manifest.json"], async () => {})).rejects.toThrow(
    "Invalid artefact file",
  );
  await rm(join(release, "manifest.json"));
  const bytes = 1024 * 1024;
  const visit = vi.fn(async (_: string, _bytes: Buffer) => undefined);
  const names = Array.from({ length: 16 }, (_, index) => `file-${index}`);
  for (const name of names) await writeFile(join(release, name), Buffer.alloc(bytes));
  await readPackage(release, names, visit);
  expect(visit.mock.calls.map(([, file]) => file.length)).toEqual(Array(16).fill(1_048_576));
  await writeFile(join(release, "past"), "x");
  await expect(readPackage(release, [...names, "past"], visit)).rejects.toThrow(
    "Invalid artefact file",
  );
  await writeFile(join(release, names[0] ?? ""), Buffer.alloc(bytes + 1));
  await expect(readPackage(release, [...names, "past"], visit)).rejects.toThrow(
    "Invalid artefact file",
  );
  await rm(release, { recursive: true });
  await mkdir(release);

  const paths = Array.from({ length: 256 }, (_, index) => String(index).padStart(240, "0"));
  for (const path of paths) await writeFile(join(release, path), "");
  visit.mockClear();
  await readPackage(release, paths, visit);
  expect(visit).toHaveBeenCalledTimes(256);
  await expect(readPackage(release, [...paths, "past"], visit)).rejects.toThrow(
    "Invalid release file count",
  );
  await expect(readPackage(release, ["x".repeat(241)], visit)).rejects.toThrow(
    "Official plugin path is too long",
  );
});

it("verifies offline and hands the runner only the copied bundle", async () => {
  const fetch = vi.fn(() => {
    throw new Error("Offline");
  });
  vi.stubGlobal("fetch", fetch);
  const store = await mkdtemp(join(tmpdir(), "weft-integrity-store-"));
  const launch = await mkdtemp(join(store, ".launch-"));
  const source = join(release, "plugin.mjs");
  const code = 'export const greeting = "hello";\n';
  const digest = sha256(code);
  const files = { ...saluti.files, "plugin.mjs": digest };
  const plugin = { ...saluti, files, digest: sha256(JSON.stringify(files)) };
  try {
    await writeFile(source, code);
    expect(await copyOfficialPlugin(plugin, store)).toMatchObject({
      manifest: { id: "com.example.saluti", version: "1.3.0", publisher: "example" },
      digest,
    });
    expect((await readdir(store)).sort()).toEqual([launch.split("/").at(-1), `${digest}.mjs`]);
    await writeFile(source, code.replace("hello", "Hello"));
    expect(await readFile(await copyArtefact(store, digest, launch), "utf8")).toBe(code);
    expect(await copyOfficialPlugin(plugin, store)).toEqual({ answer: "integrity_mismatch" });
    expect(await readFile(artefactPath(store, digest), "utf8")).toBe(code);
    expect(fetch).toHaveBeenCalledTimes(0);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("reuses a verified snapshot and rehashes after a same-size edit or added file", async () => {
  const path = join(release, "manifest.json");
  const mtime = 1_767_225_600;
  await utimes(path, mtime, mtime);
  const first = await copyOfficialPlugin(saluti);
  expect(first).toMatchObject({ answer: "verified" });
  expect(await copyOfficialPlugin(saluti)).toBe(first);
  const before = await stat(path, { bigint: true });
  const edited = original.toString("utf8").replace("Ciao da Saluti!", "Ciao da saluti!");
  expect(Buffer.byteLength(edited)).toBe(original.length);
  await writeFile(path, edited);
  await utimes(path, mtime, mtime);
  const after = await stat(path, { bigint: true });
  expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
  expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_mismatch" });
  await writeFile(path, original);
  const restored = await copyOfficialPlugin(saluti);
  expect(restored).toEqual(first);
  expect(restored).not.toBe(first);
  await writeFile(join(release, ".extra"), "");
  expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_mismatch" });
});

async function holdStageWrites(store: string) {
  await mkdir(store);
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writes = 0;
  const writer = vi.mocked(writeFile).mockImplementation(async (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith(join(store, "."))) {
      writes++;
      if (writes === 4) markStarted();
      await released;
    }
    return actual.writeFile(...args);
  });
  return { started, release, writer, writes: () => writes };
}

it("queues a fifth fresh verification without delaying cache hits", async () => {
  const cached = await copyOfficialPlugin(saluti);
  const store = join(fixture, "store");
  const held = await holdStageWrites(store);
  const checks = Array.from({ length: 4 }, () => copyOfficialPlugin(saluti, store));
  try {
    await held.started;
    const fifth = copyOfficialPlugin(saluti, store);
    checks.push(fifth);
    expect(await copyOfficialPlugin(saluti)).toBe(cached);
    expect(await Promise.race([fifth, sleep(20, "waiting")])).toBe("waiting");
    expect(held.writes()).toBe(4);
    held.release();
    expect((await Promise.all(checks)).map(({ answer }) => answer)).toEqual(
      Array(5).fill("verified"),
    );
    expect(held.writes()).toBe(5);
  } finally {
    held.release();
    await Promise.all(checks);
    held.writer.mockRestore();
  }
});

it("caps the verification queue at eight and times out stalled waiters", async () => {
  const store = join(fixture, "store");
  const held = await holdStageWrites(store);
  const active = Array.from({ length: 4 }, () => copyOfficialPlugin(saluti, store));
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await held.started;
    const waiting = Array.from({ length: 9 }, () => copyOfficialPlugin(saluti, store));
    const results = await Promise.all(waiting);
    expect(results.map(({ answer }) => answer)).toEqual(Array(9).fill("integrity_unavailable"));
    expect(log.mock.calls.map(([, reason]) => reason)).toEqual([
      "verification_queue_full",
      ...Array(8).fill("verification_queue_timeout"),
    ]);
    expect(held.writes()).toBe(4);
  } finally {
    held.release();
    await Promise.all(active);
    held.writer.mockRestore();
    log.mockRestore();
  }
});

it("reports an unreadable entry and still checks the rest of the package", async () => {
  const manifest = join(release, "manifest.json");
  const extra = "content/example.txt";
  await mkdir(join(release, "content"));
  await writeFile(join(release, extra), "original");
  const files = { ...saluti.files, [extra]: sha256("original") };
  const plugin = { ...saluti, files, digest: sha256(JSON.stringify(files)) };
  expect(await copyOfficialPlugin(plugin)).toMatchObject({ answer: "verified" });
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await chmod(manifest, 0o000);
    expect(await copyOfficialPlugin(plugin)).toEqual({ answer: "integrity_unavailable" });
    const expected = [
      "weft plugin integrity: verification unavailable",
      "entry_unreadable",
      "EACCES",
      "manifest.json",
    ];
    expect(log.mock.calls).toEqual([expected]);
    await writeFile(join(release, extra), "modified");
    expect(await copyOfficialPlugin(plugin)).toEqual({ answer: "integrity_mismatch" });
    expect(log.mock.calls).toEqual([expected, expected]);
  } finally {
    log.mockRestore();
    await chmod(manifest, 0o644);
  }
});

it("keeps complete bytes when a post-read stat loses access", async () => {
  const cause = Object.assign(new Error("Fixture lost access"), { code: "EACCES" });
  vi.mocked(lstat).mockRejectedValueOnce(cause);
  await expect(readArtefactFile(join(release, "manifest.json"))).rejects.toMatchObject({
    message: "Artefact file changed during copy",
    completeBytes: original,
    cause,
  });
});

it("reports a short read during a rewrite as unavailable without hashing the prefix", async () => {
  const manifest = join(release, "manifest.json");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const fd = await actual.open(...args);
    const before = await fd.stat();
    vi.spyOn(fd, "stat").mockResolvedValueOnce(before);
    await writeFile(manifest, original.subarray(0, -1));
    return fd;
  });
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    expect(await copyOfficialPlugin(saluti)).toEqual({ answer: "integrity_unavailable" });
    expect(log.mock.calls).toEqual([
      ["weft plugin integrity: verification unavailable", "entry_changed", "manifest.json"],
    ]);
  } finally {
    log.mockRestore();
    await writeFile(manifest, original);
  }
  expect(await copyOfficialPlugin(saluti)).toMatchObject({ answer: "verified" });
});

it("sweeps only abandoned private stages older than one hour", async () => {
  const store = join(fixture, "store");
  await mkdir(store);
  const prefix = `.${saluti.digest}-`;
  const names = [`${prefix}OLDold`, `${prefix}EDGE00`, `${prefix}NEWnew`, "unrelated"];
  const now = 1_767_225_600_000;
  for (const [index, name] of names.entries()) {
    const path = join(store, name);
    await mkdir(path, { mode: 0o700 });
    await writeFile(join(path, "manifest.json"), original);
    const mtime = now / 1000 - 3600 + index - 1;
    await utimes(path, mtime, mtime);
  }
  const linked = `${prefix}LINK00`;
  const artefact = `${saluti.digest}.mjs`;
  await symlink(join(store, "unrelated"), join(store, linked));
  await writeFile(join(store, artefact), "bundle");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    vi.stubEnv("WEFT_PLUGIN_ARTEFACT_STORE", store);
    await sweepOfficialPluginStages();
    expect((await readdir(store)).sort()).toEqual([...names.slice(1), linked, artefact].sort());
    expect(await readFile(join(store, linked, "manifest.json"))).toEqual(original);
  } finally {
    clock.mockRestore();
  }
});

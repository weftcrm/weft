// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import { checkManifestJson } from "./json.ts";
import { MAX_MANIFEST_BYTES } from "./names.ts";

const FILE = "fixtures/vendite.manifest.json";

function check(file: string, lang: "it" | "en" = "it", bin = "src/bin.ts") {
  return spawnSync("node", [bin, "plugin", "check", file, "--lang", lang], {
    encoding: "utf8",
    timeout: 5_000,
  });
}

describe("weft plugin check", () => {
  it("prints the Italian explanation of the Vendite manifest", () => {
    expect(runCli(["plugin", "check", FILE])).toBe(0);
    const result = checkManifestJson(readFileSync(FILE, "utf8"));
    if (!result.ok) throw new Error("Vendite fixture refused");
    for (const lang of ["it", "en"] as const) {
      const run = check(FILE, lang);
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(`${result.summary[lang]}\n`);
      expect(run.stderr).toBe("");
    }
  });

  it("prints stable localized issues and does not print a summary", () => {
    const run = check("src/cli.test.ts", "en");
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe("[json] manifest: The manifest is not JSON encoded as UTF-8.\n");
    expect(check("src/cli.test.ts").stderr).toBe(
      "[json] manifest: Il manifesto non è JSON in UTF-8.\n",
    );
    expect(runCli(["plugin", "check", FILE, "--lang", "fr"])).toBe(2);
    expect(runCli(["plugin", "check", FILE, FILE])).toBe(2);
  });

  it("bounds the file before reading and refuses symlink files and directories", () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "weft-cli-"));
    try {
      const file = join(dir, "vendite.json");
      const source = readFileSync(FILE, "utf8");
      // Spaces come first, so a file that is not read to its end is not a manifest.
      writeFileSync(file, source.padStart(MAX_MANIFEST_BYTES, " "));
      expect(check(file).status).toBe(0);
      truncateSync(file, MAX_MANIFEST_BYTES + 1);
      expect(check(file, "en").stderr).toBe("[size] manifest: The manifest exceeds 128 KiB.\n");
      expect(check(file, "it").stderr).toBe("[size] manifest: Il manifesto supera 128 KiB.\n");
      truncateSync(file, 100 * 1024 * 1024);
      expect(check(file, "en").status).toBe(1);

      const nested = join(dir, "nested");
      mkdirSync(nested);
      const directLink = join(nested, "outside.json");
      symlinkSync(file, directLink);
      expect(check(directLink, "en").stderr).toMatch(/^\[file_symlink\]/);
      const parentLink = join(nested, "outside");
      symlinkSync(dir, parentLink, "dir");
      expect(check(join(parentLink, "vendite.json"), "en").stderr).toMatch(/^\[file_symlink\]/);
      expect(check(dir, "en").stderr).toMatch(/^\[file_type\]/);

      writeFileSync(file, Buffer.from([0xff]));
      expect(check(file, "en").stderr).toMatch(/^\[json\]/);

      const bin = join(dir, "weft");
      symlinkSync(resolve("src/bin.ts"), bin);
      expect(check(FILE, "it", bin).status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("diagnoses missing paths and refuses parent traversal, a FIFO and a device", () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "weft-cli-"));
    try {
      const file = join(dir, "manifest.json");
      expect(check(file, "en").stderr).toBe(
        "[file_missing] manifest: The manifest or a parent directory does not exist.\n",
      );
      writeFileSync(file, readFileSync(FILE));
      expect(check(`${dir}/../${dir.split("/").at(-1)}/manifest.json`, "en").stderr).toMatch(
        /^\[file_path\]/,
      );

      chmodSync(file, 0);
      expect(check(file, "en").stderr).toMatch(/^\[file_access\]/);
      chmodSync(file, 0o600);

      const fifo = join(dir, "input.fifo");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const refused = check(fifo, "en");
      expect(refused.error).toBeUndefined();
      expect(refused.status).toBe(1);
      expect(refused.stderr).toBe("[file_type] manifest: Use a regular manifest file.\n");
      expect(check("/dev/zero", "en").stderr).toMatch(/^\[file_type\]/);
      writeFileSync(file, `\uFEFF${readFileSync(FILE, "utf8")}`);
      expect(check(file, "en").stderr).toMatch(/^\[json\]/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

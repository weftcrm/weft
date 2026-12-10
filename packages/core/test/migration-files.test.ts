// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  checksumOf,
  loadMigrations,
  loadShippedMigrations,
  manifestProblems,
  migrationsDirectory,
} from "../src/admin.ts";
import { MIGRATIONS, withCompany } from "../src/index.ts";

const folders: string[] = [];

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "weft-migrations-"));
  folders.push(dir);
  for (const [name, content] of Object.entries(files)) {
    if (name.endsWith("/")) mkdirSync(join(dir, name));
    else writeFileSync(join(dir, name), content);
  }
  return dir;
}

afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migration files", () => {
  it("match the compiled manifest", async () => {
    const shipped = await loadMigrations(migrationsDirectory());
    expect(manifestProblems(shipped)).toEqual([]);
    expect(shipped.map((migration) => migration.name)).toEqual(
      MIGRATIONS.map((entry) => entry.name),
    );
    expect((await loadShippedMigrations()).length).toBe(MIGRATIONS.length);
  });

  it("load in version order with the SHA-256 of their text", async () => {
    const dir = folder({ "0002_b.sql": "select 2;", "0001_a.sql": "select 1;" });
    const loaded = await loadMigrations(dir);
    expect(loaded).toEqual([
      { version: 1, name: "0001_a", sql: "select 1;" },
      { version: 2, name: "0002_b", sql: "select 2;" },
    ]);
    expect(checksumOf("select 1;")).toBe(createHash("sha256").update("select 1;").digest("hex"));
  });

  it("refuse a file that is not NNNN_name.sql", async () => {
    for (const name of [
      "0001_a.SQL",
      "1_a.sql",
      "0001-a.sql",
      "0001_A.sql",
      "notes.md",
      "0001_a/",
    ]) {
      const dir = folder({ [name]: "select 1;" });
      await expect(loadMigrations(dir), name).rejects.toThrow(/is not a migration file/);
    }
  });

  it("refuse a gap or a duplicate in the versions", async () => {
    await expect(loadMigrations(folder({ "0001_a.sql": "", "0003_c.sql": "" }))).rejects.toThrow(
      /0003_c has version 3, expected 2/,
    );
    await expect(loadMigrations(folder({ "0001_a.sql": "", "0001_b.sql": "" }))).rejects.toThrow(
      /version 1, expected 2/,
    );
  });

  it("report every difference from the manifest", async () => {
    const dir = folder({ "0001_a.sql": "select 1;", "0002_b.sql": "select 2;" });
    const loaded = await loadMigrations(dir);
    const problems = manifestProblems(loaded, [
      { version: 1, name: "0001_a", checksum: "0".repeat(64) },
    ]);
    expect(problems).toEqual([
      `0001_a.sql does not match manifest.ts: expected { version: 1, name: "0001_a", checksum: "${checksumOf("select 1;")}" }`,
      `0002_b.sql is not in manifest.ts: add { version: 2, name: "0002_b", checksum: "${checksumOf("select 2;")}" }`,
    ]);
    expect(manifestProblems([], MIGRATIONS.slice(0, 1))).toEqual([
      "manifest.ts lists 0001_foundation, which has no file",
    ]);
  });
});

describe("company context", () => {
  it("refuses a company id that is not a uuid before it touches the database", async () => {
    const pool = {
      connect: () => {
        throw new Error("must not connect");
      },
    } as unknown as pg.Pool;
    await expect(withCompany(pool, "1 or 1=1", async () => 0)).rejects.toThrow(
      "the company id must be a uuid",
    );
  });
});

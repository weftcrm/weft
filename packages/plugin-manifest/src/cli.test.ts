// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";

const ITALIAN = "Aggiunge preventivi e ordini. Legge nome e telefono dei contatti.\n";

describe("weft plugin check", () => {
  it("prints the Italian explanation of the Vendite manifest", () => {
    const file = "fixtures/vendite.manifest.json";
    expect(runCli(["plugin", "check", file])).toBe(0);
    const run = spawnSync("node", ["src/cli.ts", "plugin", "check", file], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(ITALIAN);
    expect(run.stderr).toBe("");

    const english = spawnSync("node", ["src/cli.ts", "plugin", "check", file, "--lang", "en"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(english.stdout).toBe("Adds quotes and orders. Reads the name and phone of contacts.\n");
  });

  it("prints field errors and does not print a summary", () => {
    const run = spawnSync("node", ["src/cli.ts", "plugin", "check", "src/cli.test.ts"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("not JSON");
  });
});

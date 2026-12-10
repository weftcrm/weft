// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { type CheckResult, checkRepository } from "../src/check.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../../..");
export const AGPL_TEXT = readFileSync(join(REPO, "LICENSE"), "utf8");
export const CC0_TEXT = readFileSync(join(REPO, "plugins/vendite/content/LICENSE"), "utf8");
export const MIT_TEXT = readFileSync(join(REPO, "packages/plugin-sdk/LICENSE"), "utf8");
export const MIT = "// SPDX-License-Identifier: MIT\n";
export const AGPL = "// SPDX-License-Identifier: AGPL-3.0-only\n";

export interface Lock {
  importers: Record<string, Record<string, Record<string, { specifier: string; version: string }>>>;
  packages: Record<string, unknown>;
  snapshots: Record<string, unknown>;
}

/** A throwaway git repository shaped like Weft, with a matching NOTICE and lockfile. */
export class Fixture {
  root = realpathSync(mkdtempSync(join(tmpdir(), "weft-license-check-")));
  lock: Lock = {
    importers: { ".": {}, "apps/web": {}, "packages/sdk": {}, "packages/ui": {} },
    packages: {},
    snapshots: {},
  };
  /** Registry answers: a licence (identity and integrity then match the lockfile) or a raw body. */
  registry = new Map<string, string | undefined | Record<string, unknown>>();
  notice = [
    "Weft",
    "",
    "Unless a folder says otherwise, everything is licensed under the GNU AGPL",
    "(SPDX: AGPL-3.0-only).",
    "",
    "These folders use a different licence, stated in a LICENSE file inside them:",
    "",
    "  packages/sdk/          MIT      (SDK)",
    "  packages/ui/           MIT      (UI kit)",
    "  plugins/*/content/     CC0-1.0  (templates and texts)",
    "",
  ];

  constructor() {
    execFileSync("git", ["init", "-q"], { cwd: this.root });
    this.write(".gitignore", "node_modules/\n");
    this.write("LICENSE", AGPL_TEXT);
    this.policy([
      { path: "packages/sdk", license: "MIT" },
      { path: "packages/ui", license: "MIT" },
      { path: "plugins/*/content", license: "CC0-1.0", code: false },
    ]);
    this.json("package.json", { name: "root", license: "AGPL-3.0-only" });
    this.json("apps/web/package.json", { name: "@weft/web", license: "AGPL-3.0-only" });
    this.write("apps/web/src/core.ts", `${AGPL}export const core = 1;\n`);
    this.write("apps/web/src/style.css", "/* SPDX-License-Identifier: AGPL-3.0-only */\nbody {}\n");
    for (const name of ["sdk", "ui"]) {
      this.manifest(name, {});
      this.write(`packages/${name}/LICENSE`, MIT_TEXT);
      this.write(`packages/${name}/src/index.ts`, `${MIT}export const ${name} = 1;\n`);
    }
    this.write("plugins/sales/content/LICENSE", CC0_TEXT);
    this.write("plugins/sales/content/quote.md", "# Quote template\n");
    // Workspace packages are linked into node_modules, as pnpm does.
    this.link("node_modules/@weft/web", "apps/web");
    this.link("node_modules/@weft/sdk", "packages/sdk");
    this.link("node_modules/@weft/ui", "packages/ui");
  }

  write(path: string, content: string | Buffer): void {
    const full = join(this.root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }

  json(path: string, value: unknown): void {
    this.write(path, JSON.stringify(value));
  }

  link(path: string, target: string): void {
    const full = join(this.root, path);
    mkdirSync(dirname(full), { recursive: true });
    symlinkSync(relative(dirname(full), join(this.root, target)), full);
  }

  policy(rules: unknown[]): void {
    this.json("license-policy.json", { default: "AGPL-3.0-only", rules });
  }

  /** packages/<name>/package.json, MIT, exporting src/index.ts, plus extra fields. */
  manifest(name: string, extra: Record<string, unknown>): void {
    this.json(`packages/${name}/package.json`, {
      name: `@weft/${name}`,
      license: "MIT",
      exports: { ".": "./src/index.ts" },
      ...extra,
    });
  }

  /** Installs a third-party package in pnpm's layout and links it from an importer. */
  install(
    importer: string,
    alias: string,
    manifest: Record<string, unknown>,
    storeKey = `${String(manifest.name)}@${String(manifest.version)}`,
  ): string {
    const dir = `node_modules/.pnpm/${storeKey.replace("/", "+")}/node_modules/${String(manifest.name)}`;
    this.json(`${dir}/package.json`, manifest);
    this.write(`${dir}/index.js`, "module.exports = 1;\n");
    this.link(`${importer}/node_modules/${alias}`, dir);
    return dir;
  }

  lockImporter(
    importer: string,
    field: string,
    name: string,
    specifier: string,
    version: string,
  ): void {
    const entry = this.lock.importers[importer] ?? {};
    entry[field] = { ...(entry[field] ?? {}), [name]: { specifier, version } };
    this.lock.importers[importer] = entry;
  }

  async errors(): Promise<string[]> {
    return (await this.check()).errors;
  }

  async check(): Promise<CheckResult> {
    this.write("NOTICE", this.notice.join("\n"));
    this.write(
      "pnpm-lock.yaml",
      `---\nlockfileVersion: '9.0'\n---\n${stringify({ lockfileVersion: "9.0", ...this.lock })}`,
    );
    const result = await checkRepository(this.root, {
      registry: async (name, version) => {
        const key = `${name}@${version}`;
        if (!this.registry.has(key)) throw new Error("not in the test registry");
        const answer = this.registry.get(key);
        if (answer !== null && typeof answer === "object") return answer;
        const locked = this.lock.packages[key] as { resolution?: { integrity?: string } };
        return {
          name,
          version,
          license: answer,
          dist: { integrity: locked?.resolution?.integrity },
        };
      },
    });
    return result;
  }

  async expectError(fragment: string): Promise<void> {
    const found = await this.errors();
    if (!found.some((error) => error.includes(fragment))) {
      throw new Error(
        `expected an error containing:\n  ${fragment}\ngot:\n  ${found.join("\n  ") || "(none)"}`,
      );
    }
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

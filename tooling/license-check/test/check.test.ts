// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIVE_DEPENDENCIES } from "../src/check.ts";
import { npmRegistryLookup } from "../src/deps.ts";
import { isCodeFree, loadPolicy, matchPolicy, type PolicyRule } from "../src/policy.ts";
import { AGPL, AGPL_TEXT, CC0_TEXT, Fixture, MIT } from "./fixture.ts";

const REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

let f: Fixture;

beforeEach(() => {
  f = new Fixture();
});

afterEach(() => {
  f.dispose();
});

describe("clean repository", () => {
  it("passes", async () => {
    expect(await f.errors()).toEqual([]);
  });

  it("allows MIT to MIT, AGPL to MIT, builtins and declared permissive packages", async () => {
    f.manifest("sdk", { dependencies: { "@weft/ui": "workspace:*", permissive: "^1.0.0" } });
    f.lockImporter("packages/sdk", "dependencies", "@weft/ui", "workspace:*", "link:../ui");
    f.lockImporter("packages/sdk", "dependencies", "permissive", "^1.0.0", "1.0.0");
    f.lock.packages["permissive@1.0.0"] = { resolution: { integrity: "sha512-x" } };
    f.install("packages/sdk", "permissive", {
      name: "permissive",
      version: "1.0.0",
      license: "(MIT OR Apache-2.0)",
    });
    f.write(
      "packages/sdk/src/a.ts",
      `${MIT}import { ui } from "@weft/ui";\nimport fs from "node:fs";\nimport p from "permissive";\nexport * from "../../ui/src/index";\nexport { ui, fs, p };\n`,
    );
    f.write("apps/web/src/uses.ts", `${AGPL}import { sdk } from "@weft/sdk";\nexport { sdk };\n`);
    expect(await f.errors()).toEqual([]);
  });
});

describe("module references from MIT code", () => {
  it("rejects a bare import of an AGPL workspace package", async () => {
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "@weft/web/src/core";\n`);
    await f.expectError("resolves to apps/web/src/core.ts (AGPL-3.0-only)");
  });

  it("rejects a re-export with a comment between from and the path", async () => {
    f.write(
      "packages/sdk/src/bad.ts",
      `${MIT}export * from /* hidden */ "../../../apps/web/src/core";\n`,
    );
    await f.expectError("resolves to apps/web/src/core.ts");
  });

  it("rejects a dynamic import with a template literal", async () => {
    f.write(
      "packages/sdk/src/bad.ts",
      `${MIT}export const m = import(\`../../../apps/web/src/core\`);\n`,
    );
    await f.expectError("resolves to apps/web/src/core.ts");
  });

  it("rejects dynamic imports and requires whose target is not static", async () => {
    f.write(
      "packages/sdk/src/bad.ts",
      `${MIT}const name = "web";\nexport const a = import(\`@weft/\${name}\`);\nexport const b = import(name);\nexport const c = require(name);\n`,
    );
    const found = (await f.errors()).filter((error) =>
      error.includes("cannot be verified statically"),
    );
    expect(found).toHaveLength(3);
  });

  it("rejects require, require.resolve, module.require and createRequire", async () => {
    f.write(
      "packages/sdk/src/bad.ts",
      `${MIT}import { createRequire as cr } from "node:module";\nexport const a = require("@weft/web/src/core");\nexport const b = require.resolve("@weft/web/src/core");\nexport const c = module.require("@weft/web/src/core");\nexport const d = cr(import.meta.url);\n`,
    );
    const found = await f.errors();
    expect(found.filter((error) => error.includes("(AGPL-3.0-only)"))).toHaveLength(2);
    expect(
      found.some((error) => error.includes("require.resolve(): not allowed in MIT paths")),
    ).toBe(true);
    expect(found.some((error) => error.includes("createRequire"))).toBe(true);
  });

  it("rejects a TypeScript path alias to AGPL code", async () => {
    f.json("packages/sdk/tsconfig.json", {
      compilerOptions: {
        module: "esnext",
        moduleResolution: "bundler",
        paths: { "@core/*": ["../../apps/web/src/*"] },
      },
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "@core/core";\n`);
    await f.expectError("resolves to apps/web/src/core.ts");
  });

  it("rejects package imports (#subpath) that point at AGPL code", async () => {
    f.manifest("sdk", { imports: { "#core": "@weft/web/src/core" } });
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "#core";\n`);
    await f.expectError('"#core", which resolves to apps/web/src/core.ts');
  });

  it("rejects a relative import through a symlink into the AGPL core", async () => {
    f.link("packages/sdk/src/linked", "apps/web/src");
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "./linked/core";\n`);
    await f.expectError("resolves to apps/web/src/core.ts");
    await f.expectError("packages/sdk/src/linked: symlink (MIT) points to apps/web/src");
  });

  it("rejects an unresolvable module (fail closed)", async () => {
    f.write("packages/sdk/src/bad.ts", `${MIT}import x from "not-installed";\n`);
    await f.expectError('cannot resolve "not-installed"');
  });

  it("rejects an import of an installed package not declared in package.json", async () => {
    f.install("packages/sdk", "agpl-lib", {
      name: "agpl-lib",
      version: "1.0.0",
      license: "AGPL-3.0-only",
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import x from "agpl-lib";\n`);
    await f.expectError(
      '"agpl-lib" is a third-party package not declared in packages/sdk/package.json',
    );
  });
});

describe("runtime targets and loader forms", () => {
  it("rejects an imports map whose types are harmless but whose runtime default is AGPL", async () => {
    f.write("packages/sdk/src/core.d.ts", `${MIT}export declare const core: number;\n`);
    f.manifest("sdk", {
      imports: { "#core": { types: "./src/core.d.ts", default: "@weft/web/src/core" } },
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "#core";\nexport { core };\n`);
    await f.expectError('"#core", which resolves to apps/web/src/core.ts');
  });

  it("rejects a permissive import branch with an AGPL require branch", async () => {
    f.manifest("sdk", {
      imports: { "#dual": { import: "./src/index.ts", require: "@weft/web/src/core" } },
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import { sdk } from "#dual";\nexport { sdk };\n`);
    await f.expectError('"#dual", which resolves to apps/web/src/core.ts');
  });

  it("rejects a workspace package whose require export is AGPL", async () => {
    f.json("apps/web/package.json", {
      name: "@weft/web",
      license: "AGPL-3.0-only",
      exports: { "./x": { import: "./src/core.ts", require: "./src/core.ts" } },
    });
    f.manifest("ui", {
      exports: {
        ".": { types: "./src/index.ts", import: "./src/index.ts", require: "./src/linked.ts" },
      },
    });
    f.link("packages/ui/src/linked.ts", "apps/web/src/core.ts");
    f.write("packages/sdk/src/bad.ts", `${MIT}import { ui } from "@weft/ui";\nexport { ui };\n`);
    await f.expectError('"@weft/ui", which resolves to apps/web/src/core.ts');
  });

  it("rejects bracket-form and value-form loaders", async () => {
    f.write(
      "packages/sdk/src/bad.ts",
      `${MIT}export const a = module["require"]("@weft/web");\nexport const r = require;\nexport const b = globalThis[String("req")];\nexport const c = process.dlopen;\nexport const d = import.meta.resolve;\n`,
    );
    const found = (await f.errors()).filter((error) =>
      error.includes("cannot be verified statically"),
    );
    expect(found.length).toBeGreaterThanOrEqual(5);
  });

  it("rejects a tsconfig alias that uses a builtin name", async () => {
    f.json("packages/sdk/tsconfig.json", {
      compilerOptions: {
        module: "esnext",
        moduleResolution: "bundler",
        paths: { fs: ["../../apps/web/src/core.ts"] },
      },
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import fs from "fs";\nexport { fs };\n`);
    await f.expectError('"fs", which resolves to apps/web/src/core.ts');
  });

  it("rejects MIT stylesheets that import AGPL styles or remote files", async () => {
    f.write(
      "packages/sdk/src/a.css",
      '/* SPDX-License-Identifier: MIT */\n@import "../../../apps/web/src/style.css";\n',
    );
    f.write(
      "packages/sdk/src/b.css",
      '/* SPDX-License-Identifier: MIT */\n@import url("@weft/web/src/style.css");\n.x { background: url(https://example.com/a.png) }\n',
    );
    await f.expectError(
      "packages/sdk/src/a.css: stylesheets are not allowed in MIT packages until S02",
    );
    await f.expectError(
      "packages/sdk/src/b.css: stylesheets are not allowed in MIT packages until S02",
    );
  });
});

describe("locked dependency graph", () => {
  function dep(name: string, version: string, field = "dependencies", spec = version): void {
    f.manifest("sdk", { [field]: { [name]: spec } });
    f.lockImporter("packages/sdk", field, name, spec, version);
  }

  it("rejects AGPL behind a permissive wrapper", async () => {
    dep("wrapper", "1.0.0");
    f.lock.packages["wrapper@1.0.0"] = { resolution: { integrity: "sha512-w" } };
    f.lock.packages["agpl-lib@1.0.0"] = { resolution: { integrity: "sha512-a" } };
    f.lock.snapshots["wrapper@1.0.0"] = { dependencies: { "agpl-lib": "1.0.0" } };
    const wrapper = f.install("packages/sdk", "wrapper", {
      name: "wrapper",
      version: "1.0.0",
      license: "MIT",
    });
    f.json(`${wrapper}/../agpl-lib/package.json`, {
      name: "agpl-lib",
      version: "1.0.0",
      license: "AGPL-3.0-only",
    });
    await f.expectError(
      'wrapper -> agpl-lib: dependency agpl-lib@1.0.0 is licensed "AGPL-3.0-only"',
    );
  });

  it("rejects an unresolved workspace: alias and a dependency missing from the lockfile", async () => {
    f.manifest("sdk", { dependencies: { "@weft/missing": "workspace:*" } });
    await f.expectError("@weft/missing: not in pnpm-lock.yaml");
  });

  it("rejects a workspace dependency on AGPL code", async () => {
    dep("@weft/web", "link:../../apps/web", "dependencies", "workspace:*");
    await f.expectError("depends on apps/web, which is AGPL-3.0-only");
  });

  it("rejects a manifest that points to a licence file", async () => {
    dep("see-file", "1.0.0");
    f.lock.packages["see-file@1.0.0"] = { resolution: { integrity: "sha512-s" } };
    const dir = f.install("packages/sdk", "see-file", {
      name: "see-file",
      version: "1.0.0",
      license: "SEE LICENSE IN COPYING",
    });
    f.write(`${dir}/COPYING`, "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3\n");
    await f.expectError(
      'see-file@1.0.0 has licence "SEE LICENSE IN COPYING", not a valid SPDX expression',
    );
  });

  it("rejects a permissive manifest that ships a GNU copyleft licence file", async () => {
    dep("mislabelled", "1.0.0");
    f.lock.packages["mislabelled@1.0.0"] = { resolution: { integrity: "sha512-m" } };
    const dir = f.install("packages/sdk", "mislabelled", {
      name: "mislabelled",
      version: "1.0.0",
      license: "MIT",
    });
    f.write(`${dir}/COPYING`, "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3\n");
    await f.expectError("mislabelled@1.0.0 ships a GNU copyleft licence in COPYING");
  });

  it("rejects an npm alias onto an AGPL package", async () => {
    dep("nice-name", "agpl-real@2.0.0", "dependencies", "npm:agpl-real@2.0.0");
    f.lock.packages["agpl-real@2.0.0"] = { resolution: { integrity: "sha512-r" } };
    f.install("packages/sdk", "nice-name", {
      name: "agpl-real",
      version: "2.0.0",
      license: "AGPL-3.0-only",
    });
    await f.expectError('agpl-real@2.0.0 is licensed "AGPL-3.0-only"');
  });

  it("rejects an installed file: archive (optional) that is AGPL", async () => {
    dep("archived", "file:../../archived.tgz", "optionalDependencies", "file:../../archived.tgz");
    f.lock.packages["archived@file:../../archived.tgz"] = {
      resolution: { tarball: "file:archived.tgz" },
    };
    f.install(
      "packages/sdk",
      "archived",
      { name: "archived", version: "1.0.0", license: "AGPL-3.0-only" },
      "archived@file+archived.tgz",
    );
    await f.expectError("archived is locked from a non-registry source (file:../../archived.tgz)");
  });

  it("rejects a locked optional archive that is absent on this machine", async () => {
    dep("archived", "file:../../archived.tgz", "optionalDependencies", "file:../../archived.tgz");
    f.lock.packages["archived@file:../../archived.tgz"] = {
      resolution: { tarball: "file:archived.tgz" },
      os: ["win32"],
    };
    await f.expectError(
      "is locked but not installed and not a registry package; its licence cannot be verified",
    );
  });

  it("checks absent locked registry variants through registry metadata", async () => {
    dep("native", "1.0.0");
    f.lock.packages["native@1.0.0"] = { resolution: { integrity: "sha512-n" } };
    f.lock.packages["native-win32@1.0.0"] = {
      resolution: { integrity: "sha512-w" },
      os: ["win32"],
    };
    f.lock.packages["native-other@1.0.0"] = { resolution: { integrity: "sha512-o" }, os: ["aix"] };
    f.lock.snapshots["native@1.0.0"] = {
      optionalDependencies: { "native-win32": "1.0.0", "native-other": "1.0.0" },
    };
    f.install("packages/sdk", "native", { name: "native", version: "1.0.0", license: "MIT" });
    f.registry.set("native-win32@1.0.0", "AGPL-3.0-only");
    const found = await f.errors();
    expect(found.some((e) => e.includes('native-win32@1.0.0 is licensed "AGPL-3.0-only"'))).toBe(
      true,
    );
    expect(
      found.some((e) =>
        e.includes(
          "native-other@1.0.0 is not installed and its registry metadata could not be read",
        ),
      ),
    ).toBe(true);
  });

  it("rejects a stale install whose version differs from the lockfile", async () => {
    dep("stale", "1.0.0");
    f.lock.packages["stale@1.0.0"] = { resolution: { integrity: "sha512-s" } };
    f.install("packages/sdk", "stale", { name: "stale", version: "1.1.0", license: "MIT" });
    await f.expectError("installed stale@1.1.0 differs from locked 1.0.0");
  });

  it("rejects a lockfile that disagrees with package.json", async () => {
    f.manifest("sdk", { dependencies: { drift: "^2.0.0" } });
    f.lockImporter("packages/sdk", "dependencies", "drift", "^1.0.0", "1.0.0");
    f.lock.packages["drift@1.0.0"] = { resolution: { integrity: "sha512-d" } };
    f.install("packages/sdk", "drift", { name: "drift", version: "1.0.0", license: "MIT" });
    await f.expectError('pnpm-lock.yaml locks "^1.0.0" but package.json says "^2.0.0"');
  });

  it("checks devDependencies one level deep and requires optional peers to be locked", async () => {
    f.manifest("sdk", {
      devDependencies: { "dev-agpl": "1.0.0" },
      peerDependencies: { "optional-peer": "1.0.0" },
      peerDependenciesMeta: { "optional-peer": { optional: true } },
    });
    f.lockImporter("packages/sdk", "devDependencies", "dev-agpl", "1.0.0", "1.0.0");
    f.lock.packages["dev-agpl@1.0.0"] = { resolution: { integrity: "sha512-d" } };
    f.install("packages/sdk", "dev-agpl", {
      name: "dev-agpl",
      version: "1.0.0",
      license: "AGPL-3.0-only",
    });
    const found = await f.errors();
    expect(found).toHaveLength(2);
    expect(found.some((e) => e.includes('dev-agpl@1.0.0 is licensed "AGPL-3.0-only"'))).toBe(true);
    expect(
      found.some((e) =>
        e.includes(
          "packages/sdk -> optional-peer: optional peer is not in pnpm-lock.yaml; add it as a devDependency",
        ),
      ),
    ).toBe(true);
  });
});

describe("path policy, SPDX expressions and licence texts", () => {
  it("rejects a manifest whose licence disagrees with the path policy", async () => {
    f.json("apps/web/package.json", { name: "@weft/web", license: "AGPL-3.0-or-later" });
    await f.expectError(
      'apps/web/package.json: "license" is "AGPL-3.0-or-later", the policy says "AGPL-3.0-only"',
    );
  });

  it("does not let a manifest turn AGPL code into MIT", async () => {
    f.json("apps/web/package.json", { name: "@weft/web", license: "MIT" });
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "@weft/web/src/core";\n`);
    await f.expectError("resolves to apps/web/src/core.ts (AGPL-3.0-only)");
  });

  it("rejects an SPDX header with an extra expression", async () => {
    f.write(
      "apps/web/src/dual.ts",
      "// SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only\nexport {};\n",
    );
    await f.expectError('SPDX header is "AGPL-3.0-only OR GPL-3.0-only", expected "AGPL-3.0-only"');
  });

  it("rejects an MIT licence file that is only the title", async () => {
    f.write("packages/ui/LICENSE", "MIT License\n");
    await f.expectError("packages/ui/LICENSE: MIT licence text needs exactly one copyright line");
  });

  it("rejects altered AGPL and CC0 texts and a missing licence file", async () => {
    f.write("LICENSE", AGPL_TEXT.replace("Affero", "Afero"));
    f.write("plugins/sales/content/LICENSE", `${CC0_TEXT}\nExtra terms apply.\n`);
    rmSync(join(f.root, "packages/ui/LICENSE"));
    await f.expectError("LICENSE: text is not the canonical AGPL-3.0-only licence");
    await f.expectError("packages/ui/LICENSE: missing");
  });

  it("scans root scripts, manifestless folders and Rust code", async () => {
    f.write("scripts/release.mjs", "export {};\n");
    f.write("plugins/sales/src/quote.ts", "export {};\n");
    f.write("apps/desktop/src-tauri/src/main.rs", "fn main() {}\n");
    const found = (await f.errors()).filter((error) => error.includes("SPDX header is missing"));
    expect(found).toHaveLength(3);
  });

  it("applies the MIT boundary to MIT paths without a manifest", async () => {
    rmSync(join(f.root, "packages/ui/package.json"));
    f.write("packages/ui/src/bad.ts", `${MIT}export * from "../../../apps/web/src/core";\n`);
    await f.expectError("packages/ui/src/bad.ts:2: MIT code references");
  });

  it("rejects a symlink that leaves the repository", async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "weft-outside-")));
    writeFileSync(join(outside, "x.ts"), "export {};\n");
    symlinkSync(join(outside, "x.ts"), join(f.root, "packages/sdk/src/out.ts"));
    await f.expectError("packages/sdk/src/out.ts: symlink points outside the repository");
    rmSync(outside, { recursive: true, force: true });
  });

  it("rejects a policy rule that matches nothing and an invalid expression", async () => {
    f.policy([
      { path: "packages/sdk", license: "MIT" },
      { path: "packages/ui", license: "MIT" },
      { path: "packages/renamed", license: "MIT" },
      { path: "plugins/*/content", license: "CC0-1.0 OR", code: false },
    ]);
    await f.expectError('rule "packages/renamed" matches no file');
    await f.expectError("license-policy.json: incomplete SPDX expression");
  });
});

describe("CC0 content holds only inert formats", () => {
  it("rejects code, scripts, markup and active content", async () => {
    f.write("plugins/sales/content/helper.js", "module.exports = 1;\n");
    f.write("plugins/sales/content/run", "#!/bin/sh\necho hi\n");
    f.write("plugins/sales/content/page.html", "<p>hi</p>\n");
    f.write("plugins/sales/content/page.htm", "<p>hi</p>\n");
    f.write("plugins/sales/content/logo.svg", "<svg><script>alert(1)</script></svg>\n");
    f.write("plugins/sales/content/note.md", '<a href="#" onclick="alert(1)">x</a>\n');
    f.write("plugins/sales/content/link.md", "[x](javascript:alert(1))\n");
    f.write("plugins/sales/content/fake.png", "not a png\n");
    f.write("plugins/sales/content/tool.txt", "plain text\n");
    chmodSync(join(f.root, "plugins/sales/content/tool.txt"), 0o755);
    const found = (await f.errors()).filter((error) =>
      error.includes("not allowed in code-free path"),
    );
    expect(found).toHaveLength(9);
  });

  it("accepts inert formats", async () => {
    f.write("plugins/sales/content/data.json", '{"title":"Quote"}\n');
    f.write("plugins/sales/content/texts/it.yaml", "title: Preventivo\n");
    f.write(
      "plugins/sales/content/logo.png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]),
    );
    expect(await f.errors()).toEqual([]);
  });

  it("keeps the code prohibition under a nested rule without code: false", async () => {
    f.policy([
      { path: "packages/sdk", license: "MIT" },
      { path: "packages/ui", license: "MIT" },
      { path: "plugins/*/content", license: "CC0-1.0", code: false },
      { path: "plugins/*/content/scripts", license: "CC0-1.0" },
    ]);
    f.notice.splice(10, 0, "  plugins/*/content/scripts/  CC0-1.0  (scripts)");
    f.write("plugins/sales/content/scripts/LICENSE", CC0_TEXT);
    f.write(
      "plugins/sales/content/scripts/run.js",
      "// SPDX-License-Identifier: CC0-1.0\nmodule.exports = 1;\n",
    );
    await f.expectError("plugins/sales/content/scripts/run.js: not allowed in code-free path");
  });
});

describe("policy bound to NOTICE, one leading SPDX tag", () => {
  const extract = "packages/ui/tools/ucd-17.0.0.txt";
  const unicodeLicenseFile = "packages/ui/UNICODE-LICENSE.txt";
  const unicodeText = readFileSync(
    new URL("../../../packages/plugin-ui/UNICODE-LICENSE.txt", import.meta.url),
    "utf8",
  );

  function addRule(rule: PolicyRule): void {
    f.policy([...loadPolicy(f.root).rules, rule]);
    f.notice.splice(10, 0, `  ${rule.path}  ${rule.license}  (test rule)`);
  }

  function track(path: string): void {
    execFileSync("git", ["add", "--", path], { cwd: f.root });
  }

  it("applies the Unicode data rule without changing the enclosing MIT package", async () => {
    addRule({
      path: extract,
      license: "Unicode-3.0",
      code: false,
      licenseFile: unicodeLicenseFile,
    });
    f.write(extract, "0020;Zs\n");
    f.write(unicodeLicenseFile, unicodeText);
    track(unicodeLicenseFile);
    const policy = loadPolicy(f.root);
    expect(matchPolicy(policy, extract).license).toBe("Unicode-3.0");
    expect(isCodeFree(policy, extract)).toBe(true);
    expect(matchPolicy(policy, "packages/ui/tools/other.txt").license).toBe("MIT");
    expect(isCodeFree(policy, "packages/ui/tools/other.txt")).toBe(false);
    const result = await f.check();
    expect(result.errors).toEqual([]);
    expect(result.mitRoots).toEqual(expect.arrayContaining(["packages/ui", "packages/sdk"]));
    expect(result.mitRoots).not.toContain(extract);

    const refreshed = unicodeText.replace(/\d{4}(?= Unicode, Inc\.)/, "2099");
    expect(refreshed).not.toBe(unicodeText);
    f.write(unicodeLicenseFile, refreshed);
    expect(await f.errors()).toEqual([]);
    f.write(unicodeLicenseFile, unicodeText.replace(/^Copyright ©.*\n/m, ""));
    await f.expectError(
      `${unicodeLicenseFile}: Unicode-3.0 licence text needs exactly one Unicode, Inc. copyright line`,
    );
  });

  it("checks the SPDX header, both texts and MIT imports for a compound file rule", async () => {
    const table = "packages/ui/src/characters.ts";
    const license = "MIT AND Unicode-3.0";
    const header = `// SPDX-License-Identifier: ${license}\n`;
    addRule({ path: table, license, licenseFile: unicodeLicenseFile });
    f.write("packages/ui/src/index.ts", `${MIT}export * from "./characters.ts";\n`);
    f.write(table, `${header}export const characters = "a";\n`);
    f.write(unicodeLicenseFile, unicodeText);
    track(unicodeLicenseFile);
    expect(await f.errors()).toEqual([]);

    f.write(table, `${MIT}export const characters = "a";\n`);
    await f.expectError(`${table}: SPDX header is "MIT", expected "${license}"`);
    f.write(table, `${header}export * from "../../../apps/web/src/core.ts";\n`);
    await f.expectError(`${table}:2: MIT code references`);

    f.write("packages/ui/LICENSE", "MIT License\n");
    f.write(unicodeLicenseFile, unicodeText.replace("NOTICE TO USER:", "Altered notice:"));
    const errors = await f.errors();
    expect(errors).toContain(
      "packages/ui/LICENSE: MIT licence text needs exactly one copyright line",
    );
    expect(errors).toContain(
      `${unicodeLicenseFile}: text is not the canonical Unicode-3.0 licence`,
    );
  });

  it.each(["AGPL-3.0-only", "MIT AND AGPL-3.0-only"])(
    "rejects a file rule with %s in an MIT package",
    async (license) => {
      const path = "packages/sdk/src/core-copy.ts";
      const licenseFile = "packages/sdk/AGPL.txt";
      addRule({ path, license, licenseFile });
      f.write(path, `// SPDX-License-Identifier: ${license}\nexport const example = 1;\n`);
      f.write(licenseFile, AGPL_TEXT);
      track(licenseFile);

      expect(await f.errors()).toEqual([
        `${path}: "${license}" is not allowed in a package licensed MIT`,
      ]);
    },
  );

  it("rejects licenseFile on a directory rule even when the alternate MIT text is valid", async () => {
    const policy = loadPolicy(f.root);
    const licenseFile = "packages/sdk/OTHER-LICENSE.txt";
    f.policy(
      policy.rules.map((rule) => (rule.path === "packages/sdk" ? { ...rule, licenseFile } : rule)),
    );
    f.write(licenseFile, readFileSync(join(f.root, "packages/sdk/LICENSE")));
    track(licenseFile);
    unlinkSync(join(f.root, "packages/sdk/LICENSE"));
    await f.expectError('packages/sdk: "licenseFile" is only allowed on a rule for a single file');
  });

  it("rejects licenseFile on a wildcard rule even when it matches one file", async () => {
    addRule({
      path: "packages/ui/tools/*",
      license: "Unicode-3.0",
      licenseFile: unicodeLicenseFile,
    });
    f.write(extract, "0020;Zs\n");
    f.write(unicodeLicenseFile, unicodeText);
    track(unicodeLicenseFile);
    await f.expectError(`${extract}: "licenseFile" is only allowed on a rule for a single file`);
  });

  it.each([
    ["untracked", unicodeLicenseFile],
    ["outside the repo", "../x"],
    ["directory", unicodeLicenseFile],
    ["symlink", unicodeLicenseFile],
    ["tracked but missing", unicodeLicenseFile],
    ["outside the nearest package", "packages/sdk/UNICODE-LICENSE.txt"],
  ])("rejects a licence text that is %s", async (kind, licenseFile) => {
    addRule({ path: extract, license: "Unicode-3.0", licenseFile });
    f.write(extract, "0020;Zs\n");
    if (kind === "directory") {
      f.write(licenseFile, unicodeText);
      track(licenseFile);
      unlinkSync(join(f.root, licenseFile));
      f.write(`${licenseFile}/text.txt`, unicodeText);
    } else if (kind === "symlink") {
      f.write("packages/ui/real-license.txt", unicodeText);
      f.link(licenseFile, "packages/ui/real-license.txt");
      track(licenseFile);
    } else if (kind !== "outside the repo") {
      f.write(licenseFile, unicodeText);
      if (kind !== "untracked") track(licenseFile);
      if (kind === "tracked but missing") unlinkSync(join(f.root, licenseFile));
    }
    await f.expectError(
      `${extract}: "licenseFile" must name a tracked regular file in the nearest package root (${licenseFile})`,
    );
  });

  it("rejects dropping an MIT rule that NOTICE documents", async () => {
    f.policy([
      { path: "packages/sdk", license: "MIT" },
      { path: "plugins/*/content", license: "CC0-1.0", code: false },
    ]);
    f.json("packages/ui/package.json", { name: "@weft/ui", license: "AGPL-3.0-only" });
    f.write("packages/ui/src/index.ts", `${AGPL}export const ui = 1;\n`);
    await f.expectError(
      "license-policy.json: NOTICE documents packages/ui as MIT, the policy has no rule",
    );
  });

  it("rejects a policy rule that NOTICE does not document, and a changed default", async () => {
    f.json("license-policy.json", {
      default: "AGPL-3.0-or-later",
      rules: [
        { path: "packages/sdk", license: "MIT" },
        { path: "packages/ui", license: "MIT" },
        { path: "apps/web", license: "MIT" },
        { path: "plugins/*/content", license: "CC0-1.0", code: false },
      ],
    });
    await f.expectError("NOTICE: does not document the policy rule apps/web (MIT)");
    await f.expectError('NOTICE: documents the default licence "AGPL-3.0-only"');
  });

  it("rejects a string literal that imitates an SPDX header", async () => {
    f.write("packages/sdk/src/fake.ts", '"SPDX-License-Identifier: MIT";\nexport {};\n');
    await f.expectError(
      "packages/sdk/src/fake.ts: the SPDX tag on the first line is not a comment",
    );
    await f.expectError('packages/sdk/src/fake.ts: SPDX header is missing, expected "MIT"');
  });

  it("rejects a second, conflicting SPDX tag", async () => {
    f.write(
      "packages/sdk/src/two.ts",
      `${MIT}// SPDX-License-Identifier: AGPL-3.0-only\nexport {};\n`,
    );
    f.write(
      "apps/web/src/two.rs",
      "// SPDX-License-Identifier: AGPL-3.0-only\n/* SPDX-License-Identifier: MIT */\n",
    );
    await f.expectError("packages/sdk/src/two.ts: a second or misplaced SPDX tag in a comment");
    await f.expectError("apps/web/src/two.rs: a second or misplaced SPDX tag");
  });

  it("rejects extra text in the header comment and a header that is not first", async () => {
    f.write(
      "apps/web/src/extra.ts",
      "// SPDX-License-Identifier: AGPL-3.0-only, see NOTICE\nexport {};\n",
    );
    f.write("apps/web/src/late.ts", `// Copyright\n${AGPL}export {};\n`);
    await f.expectError('apps/web/src/extra.ts: SPDX header is "AGPL-3.0-only, see NOTICE"');
    await f.expectError("apps/web/src/late.ts: a second or misplaced SPDX tag in a comment");
  });

  it("does not treat SPDX text inside string literals as tags", async () => {
    f.write(
      "apps/web/src/strings.ts",
      `${AGPL}export const s = "// SPDX-License-Identifier: MIT";\n`,
    );
    expect(await f.errors()).toEqual([]);
  });
});

describe("aliases, resolved package identity, loaders, CSS grammar", () => {
  it("checks the Node imports map even when a tsconfig alias matches the specifier", async () => {
    f.json("packages/sdk/tsconfig.json", {
      compilerOptions: {
        module: "esnext",
        moduleResolution: "bundler",
        paths: { "#bridge": ["./src/bridge.d.ts"] },
      },
    });
    f.write("packages/sdk/src/bridge.d.ts", `${MIT}export declare const core: number;\n`);
    f.manifest("sdk", { imports: { "#bridge": "@weft/web/src/core" } });
    f.write("packages/sdk/src/bad.ts", `${MIT}import { core } from "#bridge";\nexport { core };\n`);
    await f.expectError('"#bridge", which resolves to apps/web/src/core.ts (AGPL-3.0-only)');
  });

  it("checks the package a declared specifier really resolves to, not its name", async () => {
    f.manifest("sdk", { dependencies: { permissive: "1.0.0" } });
    f.lockImporter("packages/sdk", "dependencies", "permissive", "1.0.0", "1.0.0");
    f.lock.packages["permissive@1.0.0"] = { resolution: { integrity: "sha512-p" } };
    f.install("packages/sdk", "permissive", {
      name: "permissive",
      version: "1.0.0",
      license: "MIT",
    });
    const agpl = "node_modules/.pnpm/agpl-lib@1.0.0/node_modules/agpl-lib";
    f.json(`${agpl}/package.json`, {
      name: "agpl-lib",
      version: "1.0.0",
      license: "AGPL-3.0-only",
    });
    f.write(`${agpl}/index.js`, "module.exports = 'sentinel';\n");
    f.json("packages/sdk/tsconfig.json", {
      compilerOptions: {
        module: "esnext",
        moduleResolution: "bundler",
        paths: { permissive: [`../../${agpl}/index.js`] },
      },
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import p from "permissive";\nexport { p };\n`);
    await f.expectError(
      '"permissive" is a third-party package not declared in packages/sdk/package.json (it resolves to agpl-lib@1.0.0)',
    );
  });

  it("rejects a declared name that resolves to another copy of the package", async () => {
    f.manifest("sdk", { dependencies: { permissive: "1.0.0" } });
    f.lockImporter("packages/sdk", "dependencies", "permissive", "1.0.0", "1.0.0");
    f.lock.packages["permissive@1.0.0"] = { resolution: { integrity: "sha512-p" } };
    f.install("packages/sdk", "permissive", {
      name: "permissive",
      version: "1.0.0",
      license: "MIT",
    });
    const other = "node_modules/.pnpm/permissive@6.6.6/node_modules/permissive";
    f.json(`${other}/package.json`, { name: "permissive", version: "6.6.6", license: "MIT" });
    f.write(`${other}/index.js`, "module.exports = 2;\n");
    f.manifest("sdk", {
      dependencies: { permissive: "1.0.0" },
      imports: { "#p": `../../${other}/index.js` },
    });
    f.write("packages/sdk/src/bad.ts", `${MIT}import p from "#p";\nexport { p };\n`);
    await f.expectError(
      "resolves to permissive@6.6.6 at node_modules/.pnpm/permissive@6.6.6/node_modules/permissive, which is not the installed copy of a dependency declared in packages/sdk/package.json",
    );
  });

  it("rejects loaders reached through an alias of module, process or globals", async () => {
    f.write(
      "packages/sdk/src/bad.ts",
      `${MIT}const m = module;\nexport const a = m["req" + "uire"]("@weft/web/src/core");\nexport const b = process.getBuiltinModule("module");\nexport const c = globalThis.process;\nconst meta = import.meta;\nexport { meta };\nexport const d = module.constructor;\n`,
    );
    const found = (await f.errors()).filter((error) =>
      error.includes("cannot be verified statically"),
    );
    expect(found.some((e) => e.includes(":2: module used as a value"))).toBe(true);
    expect(found.some((e) => e.includes(":4: process.getBuiltinModule"))).toBe(true);
    expect(found.some((e) => e.includes(":5: globalThis.process"))).toBe(true);
    expect(found.some((e) => e.includes(":6: import.meta used as a value"))).toBe(true);
    expect(found.some((e) => e.includes(":8: module.constructor"))).toBe(true);
  });

  it("allows the static, harmless uses of module, process, globals and import.meta", async () => {
    f.write(
      "packages/sdk/src/ok.ts",
      `${MIT}const self = 1;\nexport const a = process.env.NODE_ENV;\nexport const b = typeof window === "undefined";\nexport const c = import.meta.env;\nexport const d = globalThis.setTimeout;\nexport { self };\n`,
    );
    f.write("packages/sdk/src/cjs.cjs", `${MIT}module.exports = { ok: true };\n`);
    expect(await f.errors()).toEqual([]);
  });

  it("rejects MIT stylesheets whatever their directives' case or escapes", async () => {
    f.write(
      "packages/sdk/src/a.css",
      '/* SPDX-License-Identifier: MIT */\n@IMPORT "../../../apps/web/src/style.css";\n',
    );
    f.write(
      "packages/sdk/src/b.css",
      '/* SPDX-License-Identifier: MIT */\n@\\69mport "x.css";\n.x { background: image-set("../../../apps/web/src/style.css" 1x) }\n',
    );
    await f.expectError(
      "packages/sdk/src/a.css: stylesheets are not allowed in MIT packages until S02",
    );
    await f.expectError(
      "packages/sdk/src/b.css: stylesheets are not allowed in MIT packages until S02",
    );
  });
});

describe("installed edges, optional peers, registry identity", () => {
  function dep(name: string, version: string): void {
    f.manifest("sdk", { dependencies: { [name]: version } });
    f.lockImporter("packages/sdk", "dependencies", name, version, version);
    f.lock.packages[`${name}@${version}`] = { resolution: { integrity: `sha512-${name}` } };
  }

  it("rejects an installed child that the lock snapshot omits", async () => {
    dep("wrapper", "1.0.0");
    f.lock.snapshots["wrapper@1.0.0"] = {};
    const wrapper = f.install("packages/sdk", "wrapper", {
      name: "wrapper",
      version: "1.0.0",
      license: "MIT",
      dependencies: { "agpl-lib": "1.0.0" },
    });
    f.json(`${wrapper}/../agpl-lib/package.json`, {
      name: "agpl-lib",
      version: "1.0.0",
      license: "AGPL-3.0-only",
    });
    await f.expectError(
      "wrapper -> agpl-lib: the installed wrapper@1.0.0 declares it (dependencies) and node_modules/.pnpm/wrapper@1.0.0/node_modules/agpl-lib is installed, but its pnpm-lock.yaml snapshot does not list it",
    );
  });

  it("rejects an unlocked optional peer that is installed", async () => {
    f.manifest("sdk", {
      peerDependencies: { "agpl-peer": "1.0.0" },
      peerDependenciesMeta: { "agpl-peer": { optional: true } },
    });
    f.install("packages/sdk", "agpl-peer", {
      name: "agpl-peer",
      version: "1.0.0",
      license: "AGPL-3.0-only",
    });
    f.write("packages/sdk/src/peer.ts", `${MIT}import p from "agpl-peer";\nexport { p };\n`);
    await f.expectError(
      "packages/sdk -> agpl-peer: optional peer is installed at node_modules/.pnpm/agpl-peer@1.0.0/node_modules/agpl-peer but not in pnpm-lock.yaml",
    );
    await f.expectError(
      'packages/sdk/src/peer.ts:2: "agpl-peer" resolves to a third-party package: dependency agpl-peer@1.0.0 is licensed "AGPL-3.0-only"',
    );
  });

  it.each([
    ["name", { name: "other", version: "1.0.0" }, 'the registry answered for "other"'],
    ["version", { name: "absent", version: "9.9.9" }, 'the registry answered for version "9.9.9"'],
    [
      "integrity",
      { name: "absent", version: "1.0.0", dist: { integrity: "sha512-other" } },
      "the registry integrity differs from pnpm-lock.yaml",
    ],
    [
      "missing integrity",
      { name: "absent", version: "1.0.0", dist: {} },
      "the registry metadata has no integrity",
    ],
  ])("rejects registry metadata with the wrong %s", async (_label, body, message) => {
    dep("absent", "1.0.0");
    f.registry.set("absent@1.0.0", {
      dist: { integrity: "sha512-absent" },
      ...body,
      license: "MIT",
    });
    await f.expectError(`dependency absent@1.0.0 cannot be verified: ${message}`);
  });

  it("accepts registry metadata that matches the locked artefact", async () => {
    dep("absent", "1.0.0");
    f.registry.set("absent@1.0.0", "MIT");
    expect(await f.errors()).toEqual([]);
  });
});

describe("registry availability: offline mode", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("fails at once without a request when npm_config_offline is set", async () => {
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("npm_config_offline", "true");
    await expect(npmRegistryLookup("left-pad", "1.3.0")).rejects.toThrow(/offline mode is set/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports the offline failure as unverifiable when metadata is needed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}")),
    );
    vi.stubEnv("npm_config_offline", "true");
    f.manifest("sdk", { dependencies: { absent: "1.0.0" } });
    f.lockImporter("packages/sdk", "dependencies", "absent", "1.0.0", "1.0.0");
    f.lock.packages["absent@1.0.0"] = { resolution: { integrity: "sha512-a" } };
    f.write("NOTICE", f.notice.join("\n"));
    const { stringify } = await import("yaml");
    f.write("pnpm-lock.yaml", `${stringify({ lockfileVersion: "9.0", ...f.lock })}`);
    const { checkRepository } = await import("../src/check.ts");
    const result = await checkRepository(f.root);
    expect(
      result.errors.some((e) =>
        e.includes("registry metadata could not be read (offline mode is set"),
      ),
    ).toBe(true);
  });
});

describe("official content stays inert", () => {
  it("keeps plugin content code-free when the policy drops code: false", async () => {
    f.policy([
      { path: "packages/sdk", license: "MIT" },
      { path: "packages/ui", license: "MIT" },
      { path: "plugins/*/content", license: "CC0-1.0" },
    ]);
    f.write(
      "plugins/sales/content/run.js",
      "// SPDX-License-Identifier: CC0-1.0\nmodule.exports = 1;\n",
    );
    await f.expectError('the rule for plugins/*/content must keep "code": false');
    await f.expectError("plugins/sales/content/run.js: not allowed in code-free path");
  });

  it("rejects package and build manifests, manifest-shaped data and invalid JSON or YAML", async () => {
    f.json("plugins/sales/content/package.json", { name: "x", scripts: { postinstall: "x" } });
    f.json("plugins/sales/content/tsconfig.base.json", {});
    f.json("plugins/sales/content/data.json", { title: "Quote", scripts: { build: "x" } });
    f.write("plugins/sales/content/list.yaml", "bin:\n  x: ./x.js\n");
    f.write("plugins/sales/content/broken.json", "{ nope\n");
    f.write("plugins/sales/content/broken.yaml", "a: [1\n");
    f.write("plugins/sales/content/.npmrc", "ignore-scripts=false\n");
    const found = await f.errors();
    const reasons = [
      "package.json: not allowed in code-free path plugins/sales/content (package or build manifest)",
      "tsconfig.base.json: not allowed in code-free path plugins/sales/content (package or build manifest)",
      'data.json: not allowed in code-free path plugins/sales/content (shaped like a package or build manifest (top-level "scripts"))',
      'list.yaml: not allowed in code-free path plugins/sales/content (shaped like a package or build manifest (top-level "bin"))',
      "broken.json: not allowed in code-free path plugins/sales/content (invalid JSON)",
      "broken.yaml: not allowed in code-free path plugins/sales/content (invalid YAML)",
      ".npmrc: not allowed in code-free path plugins/sales/content (hidden files",
    ];
    for (const reason of reasons) {
      expect(found.some((e) => e.includes(`plugins/sales/content/${reason}`))).toBe(true);
    }
  });
});

describe("SPDX comments use each format's syntax", () => {
  it("rejects shell and line comments as CSS headers, accepts line comments in SCSS", async () => {
    f.write("apps/web/src/hash.css", "# SPDX-License-Identifier: AGPL-3.0-only\nbody {}\n");
    f.write("apps/web/src/line.css", "// SPDX-License-Identifier: AGPL-3.0-only\nbody {}\n");
    f.write("apps/web/src/ok.scss", "// SPDX-License-Identifier: AGPL-3.0-only\nbody {}\n");
    f.write("apps/web/src/ok.sh", "#!/bin/sh\n# SPDX-License-Identifier: AGPL-3.0-only\n");
    f.write("apps/web/src/bad.sh", "// SPDX-License-Identifier: AGPL-3.0-only\n");
    const found = await f.errors();
    expect(found.filter((e) => e.includes("the first line must be a comment"))).toHaveLength(3);
    expect(found.some((e) => e.startsWith("apps/web/src/hash.css"))).toBe(true);
    expect(found.some((e) => e.startsWith("apps/web/src/line.css"))).toBe(true);
    expect(found.some((e) => e.startsWith("apps/web/src/bad.sh"))).toBe(true);
    expect(found.some((e) => e.startsWith("apps/web/src/ok."))).toBe(false);
  });
});

describe("SQL files carry an SPDX header in SQL comment syntax", () => {
  it("checks SQL migrations: accepts -- and block comments, rejects a missing, wrong or non-SQL header", async () => {
    f.write("apps/web/db/0001_ok.sql", "-- SPDX-License-Identifier: AGPL-3.0-only\nselect 1;\n");
    f.write("apps/web/db/0002_ok.sql", "/* SPDX-License-Identifier: AGPL-3.0-only */\nselect 1;\n");
    f.write("apps/web/db/0003_missing.sql", "create table t (id int);\n");
    f.write("apps/web/db/0004_wrong.sql", "-- SPDX-License-Identifier: MIT\nselect 1;\n");
    f.write("apps/web/db/0005_hash.sql", "# SPDX-License-Identifier: AGPL-3.0-only\nselect 1;\n");
    f.write(
      "apps/web/db/0006_second.sql",
      "-- SPDX-License-Identifier: AGPL-3.0-only\n-- SPDX-License-Identifier: MIT\n",
    );
    const found = await f.errors();
    expect(found).toContain(
      'apps/web/db/0003_missing.sql: SPDX header is missing, expected "AGPL-3.0-only"',
    );
    expect(found).toContain(
      'apps/web/db/0004_wrong.sql: SPDX header is "MIT", expected "AGPL-3.0-only"',
    );
    expect(found).toContain(
      "apps/web/db/0005_hash.sql: the first line must be a comment that contains only the SPDX tag",
    );
    expect(found).toContain("apps/web/db/0006_second.sql: a second or misplaced SPDX tag");
    expect(found.some((e) => e.startsWith("apps/web/db/000") && e.includes("_ok.sql"))).toBe(false);
  });
});

describe("CSS imports in any spacing", () => {
  it("rejects MIT stylesheets with @import in any spacing", async () => {
    f.write(
      "packages/sdk/src/a.css",
      '/* SPDX-License-Identifier: MIT */\n@import"../../../apps/web/src/style.css";\n',
    );
    f.write(
      "packages/sdk/src/b.css",
      "/* SPDX-License-Identifier: MIT */\n@import url(../../../apps/web/src/style.css);\n",
    );
    for (const file of ["a", "b"]) {
      await f.expectError(
        `packages/sdk/src/${file}.css: stylesheets are not allowed in MIT packages until S02`,
      );
    }
  });
});

describe("installed links and non-registry archives", () => {
  it("rejects an installed workspace link that differs from the locked link", async () => {
    f.manifest("sdk", { dependencies: { "@weft/ui": "workspace:*" } });
    f.lockImporter("packages/sdk", "dependencies", "@weft/ui", "workspace:*", "link:../ui");
    f.link("packages/sdk/node_modules/@weft/ui", "apps/web");
    await f.expectError(
      "packages/sdk -> @weft/ui: installed link points to apps/web, but pnpm-lock.yaml links packages/ui",
    );
  });

  it("rejects an installed package locked from a file archive", async () => {
    f.manifest("sdk", { dependencies: { arch: "file:arch.tgz" } });
    f.lockImporter("packages/sdk", "dependencies", "arch", "file:arch.tgz", "file:arch.tgz");
    f.lock.packages["arch@file:arch.tgz"] = {
      resolution: { tarball: "file:arch.tgz", integrity: "sha512-a" },
    };
    f.install("packages/sdk", "arch", { name: "arch", version: "1.0.0", license: "MIT" });
    await f.expectError(
      "packages/sdk -> arch: arch is locked from a non-registry source (file:arch.tgz); MIT packages may depend only on registry packages and workspace links",
    );
  });
});

describe("CC0 structured content has an approved shape", () => {
  it("rejects a Taskfile by name and tool configuration by shape", async () => {
    f.write("plugins/sales/content/Taskfile.yml", "version: '3'\ntasks:\n  build: echo hi\n");
    f.write(
      "plugins/sales/content/tool.yaml",
      "version: 3\ntasks:\n  build:\n    cmds:\n      - echo hi\n",
    );
    f.json("plugins/sales/content/flags.json", { enabled: true });
    const found = await f.errors();
    expect(
      found.some((e) =>
        e.includes(
          "plugins/sales/content/Taskfile.yml: not allowed in code-free path plugins/sales/content (package or build manifest)",
        ),
      ),
    ).toBe(true);
    for (const file of ["tool.yaml", "flags.json"]) {
      expect(
        found.some(
          (e) =>
            e.includes(`plugins/sales/content/${file}`) &&
            e.includes("not an approved content shape"),
        ),
      ).toBe(true);
    }
  });

  it("accepts texts and refuses a generic records list", async () => {
    f.write("plugins/sales/content/it.yaml", "quote:\n  title: Preventivo\n  total: Totale\n");
    f.json("plugins/sales/content/samples.json", [{ name: "Sedia in faggio", price: 12000 }]);
    const found = await f.errors();
    expect(found.some((error) => error.includes("it.yaml"))).toBe(false);
    expect(
      found.some(
        (error) =>
          error.includes("plugins/sales/content/samples.json") &&
          error.includes("not an approved content shape"),
      ),
    ).toBe(true);
  });

  it("accepts a tax regime document and refuses a document that fails its schema", async () => {
    f.write("plugins/tax-fy/content/LICENSE", CC0_TEXT);
    f.json("plugins/tax-fy/content/regime.json", regime({ path: "regime.json" }));
    f.json("plugins/tax-fy/content/texts/menu.json", { title: { en: "Tax", it: "Imposta" } });
    expect(await f.errors()).toEqual([]);
  });

  it("refuses a tax regime document whose path, schema, rate or code is wrong", async () => {
    f.json("plugins/tax-fy/content/regime.json", regime({ path: "other.json" }));
    f.json(
      "plugins/tax-fy/content/unknown.json",
      regime({ schema: "order.template@1", path: "unknown.json" }),
    );
    f.json("plugins/tax-fy/content/wide.json", regime({ path: "wide.json", rate_bps: 10001 }));
    f.json("plugins/tax-fy/content/limit.json", regime({ path: "limit.json", rate_bps: 10000 }));
    f.json("plugins/tax-fy/content/float.json", regime({ path: "float.json", rate_bps: 22.5 }));
    f.write("plugins/tax-fy/content/run.js", "console.log(1)\n");
    const found = await f.errors();
    expect(
      found.some(
        (error) => error.includes("regime.json") && error.includes("content path does not match"),
      ),
    ).toBe(true);
    expect(
      found.some(
        (error) => error.includes("unknown.json") && error.includes("unknown content schema"),
      ),
    ).toBe(true);
    expect(
      found.some(
        (error) => error.includes("wide.json") && error.includes("rate_bps is out of range"),
      ),
    ).toBe(true);
    expect(found.some((error) => error.includes("limit.json"))).toBe(false);
    expect(
      found.some(
        (error) => error.includes("float.json") && error.includes("rate_bps is not an integer"),
      ),
    ).toBe(true);
    expect(
      found.some(
        (error) => error.includes("run.js") && error.includes("not an allowed inert format"),
      ),
    ).toBe(true);
  });

  it("refuses a purpose document one byte past 16384 and does not refuse one at the limit for size", async () => {
    const prefix = '{"schema":"tax.regime@1","pad":"';
    const suffix = '"}';
    const room = 16384 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    const at = `${prefix}${"x".repeat(room)}${suffix}`;
    const past = `${at} `;
    expect(Buffer.byteLength(at)).toBe(16384);
    expect(Buffer.byteLength(past)).toBe(16385);
    f.write("plugins/tax-fy/content/at.json", at);
    f.write("plugins/tax-fy/content/past.json", past);
    const found = await f.errors();
    expect(
      found.some(
        (error) => error.includes("past.json") && error.includes("content exceeds 16384 bytes"),
      ),
    ).toBe(true);
    expect(
      found.some(
        (error) => error.includes("at.json") && error.includes("content exceeds 16384 bytes"),
      ),
    ).toBe(false);
  });
});

describe("print templates and sample records are admitted only by their own schemas", () => {
  it("accepts the shipped Vendite template and sample", async () => {
    for (const name of ["quote.json", "sample-quote.json"]) {
      f.write(
        `plugins/sales/content/print/${name}`,
        readFileSync(join(REPOSITORY, "plugins/vendite/content/print", name)),
      );
    }
    expect(await f.errors()).toEqual([]);
  });

  it("refuses a template with an unknown field, a missing label, a placeholder it does not know or another page", async () => {
    const shipped = JSON.parse(
      readFileSync(join(REPOSITORY, "plugins/vendite/content/print/quote.json"), "utf8"),
    ) as Record<string, unknown> & { labels: { en: Record<string, string> } };
    const at = (path: string) => ({ ...structuredClone(shipped), path });
    const extra = { ...at("print/extra.json"), legal_text: "Default terms" };
    const missing = at("print/missing.json");
    delete (missing.labels as { en: Record<string, string> }).en.terms;
    const token = at("print/token.json");
    (token.labels as { en: Record<string, string> }).en.title = "Quote {customer}";
    const letter = { ...at("print/letter.json"), page: "Letter" };
    const asRecords = {
      ...at("print/sample.json"),
      schema: "print.sample@1",
      purpose: "print-sample",
    };
    f.json("plugins/sales/content/print/extra.json", extra);
    f.json("plugins/sales/content/print/missing.json", missing);
    f.json("plugins/sales/content/print/token.json", token);
    f.json("plugins/sales/content/print/letter.json", letter);
    f.json("plugins/sales/content/print/sample.json", asRecords);
    const found = await f.errors();
    const has = (file: string, text: string) =>
      found.some((error) => error.includes(file) && error.includes(text));
    expect(has("extra.json", "print template has a missing or unexpected field")).toBe(true);
    expect(has("missing.json", "print template labels are invalid")).toBe(true);
    expect(has("token.json", "print template labels are invalid")).toBe(true);
    expect(has("letter.json", "print template page is not A4")).toBe(true);
    expect(has("sample.json", "print sample has a missing or unexpected field")).toBe(true);
  });

  it("refuses a sample whose line, language or purpose fails its schema", async () => {
    const shipped = JSON.parse(
      readFileSync(join(REPOSITORY, "plugins/vendite/content/print/sample-quote.json"), "utf8"),
    ) as Record<string, unknown> & { lines: Record<string, unknown>[] };
    const at = (path: string) => ({ ...structuredClone(shipped), path });
    const negative = at("print/negative.json");
    (negative.lines as Record<string, unknown>[])[0] = {
      ...(negative.lines as Record<string, unknown>[])[0],
      unit_minor: -1,
    };
    const french = { ...at("print/french.json"), language: "fr" };
    const purpose = { ...at("print/purpose.json"), purpose: "print-template" };
    f.json("plugins/sales/content/print/negative.json", negative);
    f.json("plugins/sales/content/print/french.json", french);
    f.json("plugins/sales/content/print/purpose.json", purpose);
    const found = await f.errors();
    const has = (file: string, text: string) =>
      found.some((error) => error.includes(file) && error.includes(text));
    expect(has("negative.json", "print sample lines are invalid")).toBe(true);
    expect(has("french.json", "print sample language is invalid")).toBe(true);
    expect(has("purpose.json", "content purpose does not match the schema")).toBe(true);
  });
});

describe("the print renderer of the core keeps a permissive graph", () => {
  function core(license: string, child?: string) {
    f.json("packages/core/package.json", {
      name: "@weft/core",
      license: "AGPL-3.0-only",
      dependencies: { pdfkit: "1.0.0" },
    });
    f.write("packages/core/src/index.ts", `${AGPL}export const core = 1;\n`);
    f.lock.importers["packages/core"] = {
      dependencies: { pdfkit: { specifier: "1.0.0", version: "1.0.0" } },
    };
    f.lock.packages["pdfkit@1.0.0"] = { resolution: { integrity: "sha512-p" } };
    const dir = f.install("packages/core", "pdfkit", { name: "pdfkit", version: "1.0.0", license });
    if (child === undefined) return;
    f.lock.packages[`${child}@1.0.0`] = { resolution: { integrity: "sha512-c" } };
    f.lock.snapshots["pdfkit@1.0.0"] = { dependencies: { [child]: "1.0.0" } };
    f.json(`${dir}/../${child}/package.json`, {
      name: child,
      version: "1.0.0",
      license: "GPL-3.0-only",
    });
    f.json(`${dir}/package.json`, {
      name: "pdfkit",
      version: "1.0.0",
      license,
      dependencies: { [child]: "1.0.0" },
    });
  }

  it("names pdfkit and fontkit of packages/core and apps/web as dependencies that must stay permissive", () => {
    expect(PERMISSIVE_DEPENDENCIES).toEqual([
      { packagePath: "packages/core", dependency: "pdfkit" },
      { packagePath: "packages/core", dependency: "fontkit" },
      { packagePath: "apps/web", dependency: "pdfkit" },
      { packagePath: "apps/web", dependency: "fontkit" },
    ]);
  });

  it("accepts an MIT renderer", async () => {
    core("MIT");
    expect(await f.errors()).toEqual([]);
  });

  it("refuses a copyleft renderer and a copyleft package below it", async () => {
    core("GPL-3.0-only");
    await f.expectError(
      'packages/core -> pdfkit: dependency pdfkit@1.0.0 is licensed "GPL-3.0-only"',
    );
  });

  it("refuses a copyleft package below an MIT renderer", async () => {
    core("MIT", "fontlib");
    await f.expectError(
      'packages/core -> pdfkit -> fontlib: dependency fontlib@1.0.0 is licensed "GPL-3.0-only"',
    );
  });
});

function regime(overrides: { path: string; schema?: string; rate_bps?: number }) {
  return {
    schema: overrides.schema ?? "tax.regime@1",
    purpose: "tax-regime",
    path: overrides.path,
    regime_id: "fy",
    mark: "none",
    currency: "EUR",
    rounding: "half_up",
    categories: [{ id: "ordinary", label: { en: "Ordinary", it: "Ordinaria" } }],
    rates: [
      {
        category: "ordinary",
        rate_bps: overrides.rate_bps ?? 1000,
        valid_from: "2020-01-01",
        valid_to: null,
      },
    ],
    line_fields: ["vat_category"],
    document_fields: ["legal_note"],
    legal_notes: [{ en: "Fixture only.", it: "Solo un esempio." }],
  };
}

describe("no stylesheet files in MIT paths until S02", () => {
  const BAN =
    "stylesheets are not allowed in MIT packages until S02 (the graphics slice), which may keep this ban";

  it("rejects SCSS imports whose first target carries layer() or supports()", async () => {
    f.write(
      "packages/sdk/src/layer.scss",
      '// SPDX-License-Identifier: MIT\n@import "./first.css" layer(theme), "../../../apps/web/src/style.css";\n',
    );
    f.write(
      "packages/sdk/src/supports.scss",
      '// SPDX-License-Identifier: MIT\n@import "./first.css" supports(display: grid), "../../../apps/web/src/style.css";\n',
    );
    await f.expectError(`packages/sdk/src/layer.scss: ${BAN}`);
    await f.expectError(`packages/sdk/src/supports.scss: ${BAN}`);
  });

  it("rejects CSS Modules composition from an AGPL module", async () => {
    f.write(
      "apps/web/app/core.module.css",
      "/* SPDX-License-Identifier: AGPL-3.0-only */\n.sentinel { --weft-agpl-compose-sentinel: 1 }\n",
    );
    f.write(
      "packages/sdk/src/button.module.css",
      '/* SPDX-License-Identifier: MIT */\n.button { composes: sentinel from "../../../apps/web/app/core.module.css"; }\n',
    );
    await f.expectError(`packages/sdk/src/button.module.css: ${BAN}`);
  });

  it("rejects an import hidden between quoted comment markers", async () => {
    f.write(
      "apps/web/app/core-mask.css",
      "/* SPDX-License-Identifier: AGPL-3.0-only */\n.mask { --weft-agpl-mask-sentinel: 1 }\n",
    );
    f.write(
      "packages/sdk/src/mask.css",
      '/* SPDX-License-Identifier: MIT */\n@charset "UTF-8/*";\n@import "../../../apps/web/app/core-mask.css";\n.a { content: "*/" }\n',
    );
    await f.expectError(`packages/sdk/src/mask.css: ${BAN}`);
  });

  it("rejects an uppercase .CSS file and a .less file", async () => {
    f.write(
      "packages/sdk/src/plain.CSS",
      "/* SPDX-License-Identifier: MIT */\n.a { color: red }\n",
    );
    f.write("packages/ui/src/theme.less", "// SPDX-License-Identifier: MIT\n.a { color: red; }\n");
    await f.expectError(`packages/sdk/src/plain.CSS: ${BAN}`);
    await f.expectError(`packages/ui/src/theme.less: ${BAN}`);
  });

  it("counts an indented .sass file and rejects it in MIT paths", async () => {
    const before = (await f.check()).checkedFiles;
    f.write(
      "packages/sdk/src/theme.sass",
      "// SPDX-License-Identifier: MIT\n@import ../../../apps/web/src/style\n.a\n  color: red\n",
    );
    const result = await f.check();
    expect(result.checkedFiles).toBe(before + 1);
    expect(result.errors).toContain(`packages/sdk/src/theme.sass: ${BAN}`);
  });

  it("still requires an SPDX header in a .sass file outside MIT paths", async () => {
    f.write("apps/web/src/theme.sass", ".a\n  color: red\n");
    await f.expectError("apps/web/src/theme.sass: SPDX header is missing");
  });

  it("accepts an MIT .ts file with no stylesheet import (positive control)", async () => {
    f.write(
      "packages/sdk/src/button.ts",
      `${MIT}import { ui } from "@weft/ui";\nexport const button = { ui, className: "button" };\n`,
    );
    expect(await f.errors()).toEqual([]);
  });
});

describe("MIT code names no file outside MIT paths", () => {
  const RULE = "not allowed in MIT paths until a slice needs it";
  const REPORT_FIXTURE = `${MIT}const sheet = new URL("../../../apps/web/app/x.css", import.meta.url);\nexport { sheet };\n`;

  beforeEach(() => {
    f.write(
      "apps/web/app/x.css",
      "/* SPDX-License-Identifier: AGPL-3.0-only */\n.x { color: red }\n",
    );
  });

  it("rejects the report's new URL to an AGPL stylesheet", async () => {
    f.write("packages/sdk/src/asset.ts", REPORT_FIXTURE);
    await f.expectError(
      'packages/sdk/src/asset.ts:2: MIT code names the path "../../../apps/web/app/x.css", which resolves to apps/web/app/x.css (AGPL-3.0-only)',
    );
    await f.expectError(`packages/sdk/src/asset.ts:2: import.meta.url: ${RULE}`);
  });

  it("rejects the same path written as a template literal", async () => {
    f.write(
      "packages/sdk/src/asset.ts",
      `${MIT}export const sheet = new URL(\`../../../apps/web/app/x.css\`, "file:///");\n`,
    );
    await f.expectError(
      'MIT code names the path "../../../apps/web/app/x.css", which resolves to apps/web/app/x.css (AGPL-3.0-only)',
    );
  });

  it("rejects a relative path to an AGPL file passed to any function", async () => {
    f.write(
      "packages/sdk/src/read.ts",
      `${MIT}declare function load(path: string): unknown;\nexport const core = load("../../../apps/web/src/core.ts");\n`,
    );
    await f.expectError(
      'packages/sdk/src/read.ts:3: MIT code names the path "../../../apps/web/src/core.ts", which resolves to apps/web/src/core.ts (AGPL-3.0-only)',
    );
  });

  it("rejects relative paths that leave the repository or are built at run time", async () => {
    f.write(
      "packages/sdk/src/far.ts",
      `${MIT}declare function load(path: string): unknown;\nconst name = "x";\nexport const a = load("../../../../outside.txt");\nexport const b = load(\`./\${name}.json\`);\n`,
    );
    await f.expectError(
      'MIT code names the path "../../../../outside.txt", which is outside the repository',
    );
    await f.expectError(
      "packages/sdk/src/far.ts:5: relative path built at run time: target cannot be verified statically",
    );
  });

  it("rejects import.meta.resolve, require.resolve and new URL with a non-literal first argument", async () => {
    f.write(
      "packages/sdk/src/apis.ts",
      `${MIT}const p = "./data.json";\nexport const a = import.meta.resolve("./data.json");\nexport const b = require.resolve("./data.json");\nexport const c = new URL(p, "file:///");\nexport const d = import.meta.dirname;\n`,
    );
    await f.expectError(`packages/sdk/src/apis.ts:3: import.meta.resolve(): ${RULE}`);
    await f.expectError(`packages/sdk/src/apis.ts:4: require.resolve(): ${RULE}`);
    await f.expectError(
      `packages/sdk/src/apis.ts:5: new URL() with a non-literal first argument: ${RULE}`,
    );
    await f.expectError(`packages/sdk/src/apis.ts:6: import.meta.dirname: ${RULE}`);
  });

  it("accepts a relative path inside the same MIT package (positive control)", async () => {
    f.write("packages/sdk/src/data.json", "{}\n");
    f.write(
      "packages/sdk/src/data.ts",
      `${MIT}declare function load(path: string): unknown;\nexport const data = load("./data.json");\nexport const url = new URL("../src/data.json", "file:///");\n`,
    );
    expect(await f.errors()).toEqual([]);
  });

  it("accepts an import of another MIT package (positive control)", async () => {
    f.write(
      "packages/sdk/src/uses-ui.ts",
      `${MIT}import { ui } from "@weft/ui";\nexport { ui };\n`,
    );
    expect(await f.errors()).toEqual([]);
  });

  it("makes the CLI exit non-zero on the report's fixture", async () => {
    f.write("packages/sdk/src/asset.ts", REPORT_FIXTURE);
    await f.check();
    const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
    const run = spawnSync(process.execPath, [cli, f.root], { encoding: "utf8" });
    expect(run.status).toBe(1);
    expect(run.stderr + run.stdout).toContain("resolves to apps/web/app/x.css (AGPL-3.0-only)");
  });
});

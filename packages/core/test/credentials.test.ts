// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
it("keeps credential proofs in the adapter across production packages and apps", () => {
  const callers: string[] = [];
  for (const [parent, folders] of [
    ["packages", ["src"]],
    ["apps", ["app", "lib"]],
  ] as const) {
    for (const child of readdirSync(join(root, parent)))
      for (const folder of folders) {
        const dir = join(root, parent, child, folder);
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
          if (
            !entry.isFile() ||
            !/[.][cm]?[jt]sx?$/.test(entry.name) ||
            /\.(test|spec)\./.test(entry.name)
          )
            continue;
          const path = join(entry.parentPath, entry.name);
          const name = relative(root, path);
          if (
            name === "packages/core/src/grants.ts" ||
            /(^|\/)(__tests__|tests?|migrations)\//.test(name)
          )
            continue;
          const code = readFileSync(path, "utf8")
            .replace(/^\s*\/\/.*$/gm, "")
            .replace(/\/\*[\s\S]*?\*\//g, "");
          if (
            /\b(?:prove_session|prove_assistant|bind_assistant|prove_confirmed_call)\b/i.test(code)
          )
            callers.push(name);
        }
      }
  }
  expect(callers).toEqual(["packages/core/src/credentials.ts"]);
});

it("reserves the assistant routes before the application proxy", () => {
  const config = readFileSync(join(root, "deploy/test-server/Caddyfile"), "utf8");
  const rules = config.split("reverse_proxy app:3000")[0] ?? "";
  expect(rules).toContain("@assistant path /mcp /.well-known/oauth-protected-resource/mcp");
  expect(rules).toContain("reverse_proxy @assistant mcp:3000");
  expect(rules).toContain("@limited path /mcp /oauth/* /confirm/*");
  expect(rules).toContain("max_size 256KB");
});

it("keeps the write lock order visible in the migration", () => {
  const sql = readFileSync(join(root, "packages/core/migrations/0053_credentials.sql"), "utf8");
  const writer = sql.slice(sql.indexOf("FUNCTION weft.team_effect(")).split("$$;")[0];
  expect(writer).toMatch(
    /for update;[\s\S]+lock_team\(company\)[\s\S]+for share;[\s\S]+require_open_session\(\)/,
  );
});

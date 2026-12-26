// SPDX-License-Identifier: AGPL-3.0-only
// Admission of an official plugin's content/ directory. The same checker the
// licence gate uses. A tax regime pack stores one tax.regime@1 document.
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { admitContentValue, contentProblem, TAX_REGIME_SCHEMA } from "@weft/license-check";
import { checkManifestJson, type PluginManifest } from "@weft/plugin-manifest";
import { listedOfficialPlugins, officialPluginPath } from "./plugin-integrity/index.ts";

export interface AdmittedContent {
  readonly document: unknown | undefined;
}

/**
 * Reads `contentDir` and admits every file. A pack that provides tax.regime@1
 * must contain exactly one document of that schema. A missing directory is
 * allowed only when the pack does not provide the capability. Never throws for
 * a bad file: the problem string is the refusal.
 */
export async function admitPluginContentDir(
  contentDir: string,
  providesTax: boolean,
): Promise<{ readonly problem: string } | AdmittedContent> {
  const root = await lstat(contentDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (root === undefined) {
    return providesTax ? { problem: "tax regime content is missing" } : { document: undefined };
  }
  if (root.isSymbolicLink() || !root.isDirectory()) {
    return { problem: "content must be a regular file" };
  }
  const pending = [contentDir];
  let document: unknown;
  let documents = 0;
  while (pending.length > 0) {
    const dir = pending.pop();
    if (dir === undefined) break;
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
        return { problem: "content must be a regular file" };
      }
      if (stat.isDirectory()) {
        pending.push(path);
        continue;
      }
      const relativePath = relative(contentDir, path).split(sep).join("/");
      const problem = contentProblem(path, stat.mode, relativePath);
      if (problem) return { problem };
      if (!name.endsWith(".json")) continue;
      const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as { schema?: unknown }).schema === TAX_REGIME_SCHEMA
      ) {
        const admitted = admitContentValue(parsed, relativePath);
        if (admitted) return { problem: admitted };
        documents += 1;
        document = parsed;
      }
    }
  }
  if (providesTax && documents !== 1)
    return { problem: "a tax regime pack needs one regime document" };
  if (!providesTax) return { document: undefined };
  return { document };
}

export function providesTaxRegime(manifest: PluginManifest): boolean {
  return manifest.providesCapabilities["tax.regime"] === "1";
}

/** A tax pack is data. Actions, jobs or connectors are executable code. */
export function taxPackDeclaresCode(manifest: PluginManifest): boolean {
  return (
    providesTaxRegime(manifest) &&
    (manifest.actions.length > 0 || manifest.jobs.length > 0 || manifest.connectors.length > 0)
  );
}

/** Official packs whose manifest provides tax.regime@1. Names come from the release, not a country list. */
export async function officialTaxProviders(): Promise<
  readonly { readonly id: string; readonly mode?: "included_only" }[]
> {
  const found: { id: string; mode?: "included_only" }[] = [];
  for (const plugin of listedOfficialPlugins()) {
    const file = await officialPluginPath(plugin.folder, "release", "manifest.json");
    const raw = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (raw === undefined) continue;
    const checked = checkManifestJson(raw);
    if (!checked.ok || !providesTaxRegime(checked.manifest)) continue;
    const content = await admitPluginContentDir(
      await officialPluginPath(plugin.folder, "content"),
      true,
    );
    const pack = "document" in content ? (content.document as { mode?: string }) : undefined;
    found.push({ id: plugin.id, ...(pack?.mode === "included_only" ? { mode: pack.mode } : {}) });
  }
  return found;
}

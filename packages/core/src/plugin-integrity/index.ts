// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkManifestJson } from "@weft/plugin-manifest";
import { ArtefactMismatch, artefactPath, sha256 } from "../plugin-runner/artefact-store.ts";
import { readPackage } from "./package.ts";
import { OFFICIAL_RELEASE } from "./release.ts";

type OfficialPlugin = {
  readonly id: string;
  readonly publisher: string;
  readonly version: string;
  readonly folder: string;
  readonly digest: string;
  readonly files: Readonly<Record<string, string>>;
};

const release: readonly OfficialPlugin[] = OFFICIAL_RELEASE;
export const INTEGRITY_REFUSAL = "integrity_mismatch";
export const INTEGRITY_UNAVAILABLE = "integrity_unavailable";
const ENTRY = "plugin.mjs";

export function officialCodePlugins() {
  return release.flatMap(({ id, publisher, version, files }) => {
    const digest = files[ENTRY];
    return digest === undefined ? [] : [{ id, publisher, version, digest }];
  });
}

export function officialPlugin(id: string, publisher?: string): OfficialPlugin | undefined {
  return release.find(
    (plugin) => plugin.id === id && (publisher === undefined || plugin.publisher === publisher),
  );
}

async function pluginsRoot(): Promise<string> {
  const configured = process.env.WEFT_OFFICIAL_PLUGIN_ROOT;
  if (configured !== undefined) {
    if (!isAbsolute(configured)) throw new Error("Official plugin root must be absolute");
    return configured;
  }
  for (
    let directory = process.cwd();
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    const root = join(directory, "plugins");
    if (
      await lstat(root).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      )
    )
      return root;
  }
  throw new Error("Official plugin root missing");
}

export function integrityUnavailable() {
  console.error("weft plugin integrity: verification unavailable");
  return { answer: INTEGRITY_UNAVAILABLE } as const;
}

async function assertPackageDirectory(path: string) {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new ArtefactMismatch("Missing official plugin directory");
    throw error;
  });
  if (!stat.isDirectory()) throw new ArtefactMismatch("Invalid official plugin directory");
}

/**
 * Copy the complete package before checking its bytes. Only the verified
 * manifest and, for the runner, the verified bundle leave the private stage.
 */
export async function copyOfficialPlugin(plugin: OfficialPlugin, store?: string) {
  let temporaryStore: string | undefined;
  let stage: string | undefined;
  try {
    const root = await pluginsRoot();
    if (!(await lstat(root)).isDirectory()) return integrityUnavailable();
    const source = join(root, plugin.folder, "release");
    await assertPackageDirectory(dirname(source));
    await assertPackageDirectory(source);
    const paths = Object.keys(plugin.files);
    store ??= process.env.WEFT_PLUGIN_ARTEFACT_STORE;
    if (store === undefined) {
      temporaryStore = await mkdtemp(join(tmpdir(), "weft-plugin-"));
      store = temporaryStore;
    }
    if (!isAbsolute(store) || !(await lstat(store)).isDirectory()) return integrityUnavailable();
    stage = await mkdtemp(join(store, `.${plugin.digest}-`));
    const snapshot = stage;
    await readPackage(source, paths, async (path, bytes) => {
      const target = join(snapshot, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { flag: "wx", mode: 0o444 });
    });
    let text = "";
    let code: Buffer | undefined;
    let mismatch = false;
    try {
      await readPackage(snapshot, paths, async (path, bytes) => {
        if (sha256(bytes) !== plugin.files[path]) {
          mismatch = true;
          return;
        }
        if (path === "manifest.json")
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (path === ENTRY) code = bytes;
      });
    } catch {
      return integrityUnavailable();
    }
    if (mismatch) return { answer: INTEGRITY_REFUSAL } as const;
    const checked = checkManifestJson(text);
    if (!checked.ok) return integrityUnavailable();
    const { id, publisher, version } = checked.manifest;
    if (id !== plugin.id || publisher !== plugin.publisher || version !== plugin.version)
      return integrityUnavailable();

    if (code !== undefined && code.length === 0) return integrityUnavailable();
    const digest = code === undefined ? undefined : sha256(code);
    if (digest !== undefined && code !== undefined && temporaryStore === undefined) {
      // The launcher already rechecks this same content address on every load.
      // Publish bytes held since verification, never reopen the package source.
      const bundle = artefactPath(store, digest);
      const publish = await mkdtemp(join(snapshot, ".verified-"));
      const pending = artefactPath(publish, digest);
      await writeFile(pending, code, { flag: "wx", mode: 0o444 });
      await rename(pending, bundle);
    }
    return { answer: "verified", manifest: checked.manifest, digest } as const;
  } catch (error) {
    if (error instanceof ArtefactMismatch) return { answer: INTEGRITY_REFUSAL } as const;
    return integrityUnavailable();
  } finally {
    const cleanup = temporaryStore ?? stage;
    if (cleanup !== undefined)
      await rm(cleanup, { recursive: true, force: true }).catch(() => undefined);
  }
}

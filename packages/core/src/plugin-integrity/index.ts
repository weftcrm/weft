// SPDX-License-Identifier: AGPL-3.0-only
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  checkManifestJson,
  type ManifestTouches,
  type PluginManifest,
  type PluginWork,
} from "@weft/plugin-manifest";
import {
  ArtefactMismatch,
  artefactPath,
  readArtefactFile,
  sha256,
} from "../plugin-runner/artefact-store.ts";
import { fileErrorCode, fileIdentity, PackageReadError, readPackage } from "./package.ts";
import { OFFICIAL_RELEASE } from "./release.ts";

type OfficialPlugin = {
  readonly id: string;
  readonly publisher: string;
  readonly version: string;
  readonly folder: string;
  /** The work of a shop it helps with: Settings groups the plugins by it. */
  readonly work?: PluginWork;
  /** False when Settings has no button to install it. */
  readonly offered?: false;
  /** What its card says that it reads, writes and talks to. */
  readonly touches?: ManifestTouches;
  /** Its card without that part (`releaseCard`), to know whether an installed card is this one. */
  readonly card: string;
  /** The capabilities that another plugin must provide first. */
  readonly needs?: readonly string[];
  readonly digest: string;
  readonly files: Readonly<Record<string, string>>;
};

const release: readonly OfficialPlugin[] = OFFICIAL_RELEASE;
export const INTEGRITY_REFUSAL = "integrity_mismatch";
export const INTEGRITY_UNAVAILABLE = "integrity_unavailable";
const ENTRY = "plugin.mjs";
const MAX_ACTIVE_VERIFICATIONS = 4;
const MAX_WAITING_VERIFICATIONS = 8;
const VERIFICATION_WAIT_MS = 500;
const MAX_CACHED_PACKAGES = 16;

interface VerifiedPackage {
  readonly answer: "verified";
  readonly manifest: PluginManifest;
  readonly digest: string | undefined;
}

const verifiedPackages = new Map<
  string,
  {
    source: string;
    bundle: string | undefined;
    result: VerifiedPackage;
  }
>();
let activeVerifications = 0;
const waitingVerifications: (() => void)[] = [];

async function takeVerificationSlot() {
  if (activeVerifications < MAX_ACTIVE_VERIFICATIONS) {
    activeVerifications++;
    return "acquired";
  }
  if (waitingVerifications.length >= MAX_WAITING_VERIFICATIONS) return "verification_queue_full";
  return new Promise<"acquired" | "verification_queue_timeout">((resolve) => {
    const grant = () => {
      clearTimeout(timer);
      resolve("acquired");
    };
    const timer = setTimeout(() => {
      waitingVerifications.splice(waitingVerifications.indexOf(grant), 1);
      resolve("verification_queue_timeout");
    }, VERIFICATION_WAIT_MS);
    waitingVerifications.push(grant);
  });
}

function releaseVerificationSlot() {
  const next = waitingVerifications.shift();
  if (next) next();
  else activeVerifications--;
}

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

export type OfficialPluginEntry = Omit<OfficialPlugin, "digest" | "files" | "version">;

export function listedOfficialPlugins(): readonly OfficialPluginEntry[] {
  return release.map(({ digest: _digest, files: _files, version: _version, ...entry }) => entry);
}

/** A path inside an official plugin folder. Content lives beside `release/`. */
export async function officialPluginPath(folder: string, ...parts: string[]): Promise<string> {
  return join(await pluginsRoot(), folder, ...parts);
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

export function integrityUnavailable(reason: string, errno?: string, path?: string) {
  console.error(
    "weft plugin integrity: verification unavailable",
    reason,
    ...[errno, path].filter((part) => part !== undefined),
  );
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
 * Hash each file from its private copy. Return the manifest and runner bundle
 * only after every release entry passes.
 */
export async function copyOfficialPlugin(plugin: OfficialPlugin, store?: string) {
  let acquired = false;
  let temporaryStore: string | undefined;
  let stage: string | undefined;
  let fault: PackageReadError | undefined;
  let phase = "plugins_root";
  try {
    const root = await pluginsRoot();
    if (!(await lstat(root)).isDirectory()) return integrityUnavailable("plugins_root");
    phase = "source_package";
    const source = join(root, plugin.folder, "release");
    await assertPackageDirectory(dirname(source));
    await assertPackageDirectory(source);
    const paths = Object.keys(plugin.files);
    store ??= process.env.WEFT_PLUGIN_ARTEFACT_STORE;
    phase = "store_io";
    if (store !== undefined && (!isAbsolute(store) || !(await lstat(store)).isDirectory())) {
      return integrityUnavailable("store_invalid");
    }
    const key = JSON.stringify([source, plugin.digest, store]);
    const cached = verifiedPackages.get(key);
    if (cached) {
      const current = await readPackage(source, paths).catch((error: unknown) => {
        if (!(error instanceof PackageReadError)) throw error;
        // A fresh pass can still verify other files and prove a mismatch.
        return undefined;
      });
      if (
        cached.source === current &&
        cached.bundle === (await storedBundleIdentity(store, cached.result.digest))
      ) {
        return cached.result;
      }
      verifiedPackages.delete(key);
    }
    const slot = await takeVerificationSlot();
    if (slot !== "acquired") return integrityUnavailable(slot);
    acquired = true;
    if (store === undefined) {
      temporaryStore = await mkdtemp(join(tmpdir(), "weft-plugin-"));
      store = temporaryStore;
    }
    stage = await mkdtemp(join(store, `.${plugin.digest}-`));
    const snapshot = stage;
    let text = "";
    let code: Buffer | undefined;
    const identity = await readPackage(
      source,
      paths,
      async (path, bytes) => {
        const target = join(snapshot, path);
        let copy: Buffer;
        try {
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, bytes, { flag: "wx", mode: 0o444 });
          copy = await readArtefactFile(target, bytes.length);
        } catch (error) {
          throw new PackageReadError("stage_io", path, fileErrorCode(error));
        }
        if (sha256(copy) !== plugin.files[path]) throw new ArtefactMismatch(INTEGRITY_REFUSAL);
        if (path === "manifest.json") text = new TextDecoder("utf-8", { fatal: true }).decode(copy);
        if (path === ENTRY) code = copy;
      },
      (error) => {
        fault ??= error;
      },
    );
    if (fault) return integrityUnavailable(fault.reason, fault.errno, fault.path);
    const checked = checkManifestJson(text);
    if (!checked.ok) return integrityUnavailable("release_manifest");
    const { id, publisher, version } = checked.manifest;
    if (id !== plugin.id || publisher !== plugin.publisher || version !== plugin.version)
      return integrityUnavailable("release_identity");

    if (code !== undefined && code.length === 0) return integrityUnavailable("empty_entry");
    const digest = code === undefined ? undefined : sha256(code);
    let bundle: string | undefined;
    if (digest !== undefined && code !== undefined && temporaryStore === undefined) {
      // The launcher already rechecks this same content address on every load.
      // Publish bytes held since verification, never reopen the package source.
      const publish = await mkdtemp(join(snapshot, ".verified-"));
      const pending = artefactPath(publish, digest);
      await writeFile(pending, code, { flag: "wx", mode: 0o444 });
      const target = artefactPath(store, digest);
      await rename(pending, target);
      bundle = fileIdentity(await lstat(target, { bigint: true }));
    }
    const result = Object.freeze({
      answer: "verified",
      manifest: checked.manifest,
      digest,
    } as const);
    if (verifiedPackages.size >= MAX_CACHED_PACKAGES) {
      const first = verifiedPackages.keys().next();
      if (!first.done) verifiedPackages.delete(first.value);
    }
    verifiedPackages.set(key, { source: identity, bundle, result });
    return result;
  } catch (error) {
    if (fault) integrityUnavailable(fault.reason, fault.errno, fault.path);
    if (error instanceof ArtefactMismatch) return { answer: INTEGRITY_REFUSAL } as const;
    return integrityUnavailable(phase, fileErrorCode(error));
  } finally {
    const cleanup = temporaryStore ?? stage;
    if (cleanup !== undefined)
      await rm(cleanup, { recursive: true, force: true }).catch(() => undefined);
    if (acquired) releaseVerificationSlot();
  }
}

async function storedBundleIdentity(store: string | undefined, digest: string | undefined) {
  if (store === undefined || digest === undefined) return undefined;
  const stat = await lstat(artefactPath(store, digest), { bigint: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  return stat && fileIdentity(stat);
}

// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  checkStoredManifest,
  isPluginId,
  MAX_IMPORT_BYTES,
  type ManifestImport,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer, ViewerMismatchError } from "../contacts.ts";
import { integrityUnavailable } from "../plugin-integrity/index.ts";
import { interactiveSettings, interactiveTrustConfig } from "../plugin-integrity/private.ts";
import { loadPrivatePlugin, type PrivatePluginOptions } from "../plugins.ts";
import { repositoryRoot } from "../repository-root.ts";
import {
  type ImportFindings,
  importVersion,
  readImportFile,
  readImportFindings,
} from "./import-check.ts";
import { queueTicket, startTargetPluginRunner } from "./index.ts";
import { openReason } from "./interactive.ts";
import { MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import { RunnerError } from "./protocol.ts";

export type ImportRefusal =
  | "file_invalid"
  | "file_too_large"
  | "version_conflict"
  | "version_older"
  /** The keys of a kind that keeps its versions have no room for this number. */
  | "version_too_high"
  /** The file, the plugin or the current version changed after the exam. */
  | "exam_again"
  | "plugin_unavailable"
  | "check_failed"
  | "busy"
  | "unavailable";
export type ImportAnswer =
  | {
      readonly status: "examined";
      readonly digest: string;
      readonly version: number;
      readonly findings: ImportFindings;
    }
  | { readonly status: "refused"; readonly version: number; readonly findings: ImportFindings }
  | { readonly status: "imported" | "already_imported"; readonly version: number }
  /** The number on this line would be saved as another number. */
  | { readonly status: "number_inexact"; readonly line: number }
  | { readonly status: ImportRefusal };

export interface ImportRequest {
  readonly pluginId: string;
  readonly kind: string;
  readonly file: Uint8Array;
  /** The digest of the exam that the person read. Without it, this is the exam. */
  readonly digest?: string;
}
export interface PluginImport {
  readonly kind: string;
  readonly version: number;
  readonly importedAt: Date;
  readonly person: string | null;
}

/** Ends the import with this answer, and rolls back the transaction it is in. */
class ImportEnded extends Error {
  readonly answer: ImportAnswer;
  constructor(answer: ImportAnswer | ImportRefusal) {
    super("settings import ended");
    this.answer = typeof answer === "string" ? { status: answer } : answer;
  }
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/** Null when the person is not an owner whose session passed the second factor. */
async function asOwner<T>(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await asViewer(business, companyId, actor, async (client) => {
        const { rows } = await client.query<{ owner: boolean }>(
          "select weft.require_erasure_owner() as owner",
        );
        return rows[0]?.owner === true ? await work(client) : null;
      });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      // The database refuses the session, or a right that was lost meanwhile.
      if (error instanceof ViewerMismatchError || code === "42501") return null;
      // Only `whileProved` sets a time limit.
      if (code === "57014") throw new ImportEnded("busy");
      // A person has one plugin context at a time, and another tab holds it for a moment.
      if (code !== "55P03") throw error;
      if (attempt === 20) throw new ImportEnded("busy");
      await delay(50);
    }
  }
}

/** Ask this before reading a request: everybody else gets one answer in every state. */
export async function mayImportSettings(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  return (await asOwner(business, companyId, actor, async () => true)) === true;
}

/**
 * The last 50 imports of a plugin that is on, newest first. Null for anybody but the owner. The
 * statement that reads them also proves the session, the owner and the plugin.
 */
export async function listPluginImports(
  business: pg.Pool,
  companyId: string,
  actor: PersonActor,
  pluginId: string,
): Promise<readonly PluginImport[] | null> {
  return asOwner(business, companyId, actor, async (client) => {
    const { rows } = await client.query<PluginImport>(
      `select kind, version, imported_at as "importedAt", person from weft.plugin_imports($1)`,
      [pluginId],
    );
    return rows;
  });
}

interface Current {
  readonly value: unknown;
  readonly version: number;
  /** The highest version of a kind that keeps them, also when its value does not say it. */
  readonly last?: number;
}

/**
 * Open one plugin context in this transaction, read the current record and go on with `work`. It
 * writes a new record for a kind that keeps its versions, and the current one for any other.
 */
async function withRecord<T>(
  client: pg.PoolClient,
  target: { companyId: string; pluginId: string; publisher: string },
  kind: ManifestImport,
  version: number,
  work: (current: Current | undefined, write: (json: string) => Promise<boolean>) => Promise<T>,
): Promise<T> {
  const { companyId, pluginId, publisher } = target;
  // The database keeps only the hash of a token. This token never leaves this function.
  const token = randomBytes(32);
  const issued = await client.query<{ issued: boolean }>(
    "select weft.plugin_context_issue($1,$2,'core.plugin.records@1',$3,null,null,$4) as issued",
    [token, pluginId, companyId, publisher],
  );
  if (issued.rows[0]?.issued !== true) throw new ImportEnded("plugin_unavailable");
  const read = await client.query<{
    answer: { key?: string | null; record?: Current | null } | null;
  }>(
    kind.versions
      ? {
          text: "select weft.plugin_import_version($1,$2,$3) as answer",
          values: [pluginId, kind.id, version],
        }
      : {
          text: "select weft.plugin_record_read($1,$2,$3,$4,$5,'{value,version}') as answer",
          values: [token, pluginId, companyId, kind.resource, kind.key],
        },
  );
  const answer = read.rows[0]?.answer;
  if (!answer) throw new ImportEnded("plugin_unavailable");
  if (answer.key === null) throw new ImportEnded("version_too_high");
  // The database says "denied" for a missing company record too. A create that finds one refuses.
  const current = answer.record ?? undefined;
  const replaced = kind.versions ? undefined : current;
  const result = await work(current, async (json) => {
    const fields = replaced
      ? `{"value":${json}}`
      : `{"label":${JSON.stringify(kind.title.en)},"value":${json}}`;
    const { rows } = await client.query<{ status: string }>(
      "select weft.plugin_record_write($1,$2,$3,$4,$5,$6,$7,$8,null)->>'status' as status",
      [
        token,
        pluginId,
        companyId,
        replaced ? "update" : "create",
        kind.resource,
        answer.key ?? kind.key,
        fields,
        replaced?.version ?? null,
      ],
    );
    return rows[0]?.status === "saved";
  });
  await client.query("select weft.plugin_context_release($1)", [token]);
  return result;
}

type Db = {
  readonly business: pg.Pool;
  readonly jobs: pg.Pool;
  readonly companyId: string;
  readonly actor: PersonActor;
};

/** Ends the import unless the file is newer than the current version. */
function requireNewer(current: Current | undefined, file: { value: unknown; version: number }) {
  const { version } = file;
  if (current && isDeepStrictEqual(current.value, file.value))
    throw new ImportEnded({ status: "already_imported", version });
  const last = current?.last ?? importVersion(current?.value) ?? 0;
  if (version === last) throw new ImportEnded("version_conflict");
  if (version < last) throw new ImportEnded("version_older");
}

/**
 * Ends the import unless one statement proves the session, the owner, the second factor and the
 * examined installation. All four stay as they are until the transaction ends.
 */
async function requireExamined(client: pg.PoolClient, pluginId: string, revision: string) {
  const { rows } = await client.query<{ live: boolean }>(
    "select weft.plugin_import_lock($1,$2) as live",
    [pluginId, revision],
  );
  if (rows[0]?.live !== true) throw new ImportEnded("exam_again");
}

/** Do `work` while the person and the plugin are proved. Null when the person is not the owner. */
function whileProved<T>(
  { business, companyId, actor }: Db,
  { target, revision }: Prepared,
  work: () => T,
): Promise<T | null> {
  return asOwner(business, companyId, actor, async (client) => {
    await client.query("set local statement_timeout = '2s'");
    await requireExamined(client, target.pluginId, revision);
    return work();
  });
}

/**
 * Run the check of the plugin: it gets the file and the present record of its own kind, because it
 * says what changes, and nothing else.
 */
async function runCheck(db: Db, prepared: Prepared): Promise<unknown> {
  const { business, jobs, companyId, actor } = db;
  const { target, kind, file, current, packageDigest, options } = prepared;
  const { pluginId } = target;
  const { store, socketPath } = options;
  const runner = await startTargetPluginRunner(
    {
      releaseRoot: options.checkoutRoot ?? repositoryRoot(),
      artefactStore: store,
      artefacts: {},
      privateOptions: options,
      queue: queueTicket("person", companyId, actor.id, pluginId),
      ...(socketPath !== undefined && { socketPath }),
    },
    { business, jobs },
  );
  try {
    let produced: unknown;
    const result = (value: unknown) => {
      produced = value;
    };
    // This entry of the runner refuses every call of the plugin to the host.
    const outcome = await runner.runDeclaredAction(companyId, pluginId, kind.check, actor, {
      packageDigest,
      values: {},
      interaction: {
        context: { file: file.text, current: current?.value ?? null },
        result,
        // The wait for the runner can be long: the file leaves only if nothing changed meanwhile.
        handOver: async (give) => {
          const given = await whileProved(db, prepared, () => {
            give();
            return true;
          });
          if (!given) throw new RunnerError("context_denied");
        },
      },
    });
    // The server was full or too slow, and nothing of the plugin ran.
    if (outcome === "runner_busy" || outcome === "busy" || outcome === "not_started")
      throw new ImportEnded("busy");
    return outcome === "complete" ? produced : undefined;
  } finally {
    await runner.close();
  }
}

/** Everything before the check. Null when the person is not the owner. */
async function prepare(db: Db, request: ImportRequest, options: PrivatePluginOptions) {
  const { business, jobs, companyId, actor } = db;
  const { pluginId } = request;
  if (!isPluginId(pluginId)) throw new ImportEnded("plugin_unavailable");
  const settings = interactiveSettings();
  const store = options.store ?? settings.store;
  if (!store) {
    integrityUnavailable("private_artefact_store", undefined, "WEFT_INTERACTIVE_PLUGIN_STORE");
    throw new ImportEnded("unavailable");
  }
  const trust = options.trust !== undefined ? options.trust : await interactiveTrustConfig();
  const trusted = { ...options, store, trust };
  const pkg = await loadPrivatePlugin(jobs, companyId, pluginId, null, trusted);
  if (pkg?.answer !== "verified" || !pkg.digest) throw new ImportEnded("plugin_unavailable");
  const checked = checkStoredManifest(pkg.manifest);
  const kind = checked.ok && checked.manifest.imports?.find(({ id }) => id === request.kind);
  if (!checked.ok || !kind) throw new ImportEnded("plugin_unavailable");
  if (request.file.byteLength > kind.maxBytes) throw new ImportEnded("file_too_large");
  const file = readImportFile(request.file);
  if (!file) throw new ImportEnded("file_invalid");
  if ("inexact" in file) throw new ImportEnded({ status: "number_inexact", line: file.inexact });

  const target = { companyId, pluginId, publisher: checked.manifest.publisher };
  const look = await asOwner(business, companyId, actor, async (client) => {
    // The database measures a record in its own form, which can be larger than the file.
    const { rows } = await client.query<{ size: number }>(
      "select pg_column_size($1::jsonb) as size",
      [file.json],
    );
    if ((rows[0]?.size ?? 0) > MAX_IMPORT_BYTES) throw new ImportEnded("file_too_large");
    return {
      current: await withRecord(client, target, kind, file.version, async (current) => current),
    };
  });
  if (!look) return null;
  const { current } = look;
  requireNewer(current, file);

  return {
    target,
    kind,
    file,
    current,
    packageDigest: pkg.packageDigest,
    revision: pkg.revision,
    options: {
      ...trusted,
      // The published store belongs to the persistent launcher, which has its own socket.
      ...(options.store === undefined && settings.published && { socketPath: MCP_LAUNCHER_SOCKET }),
    },
  };
}
type Prepared = NonNullable<Awaited<ReturnType<typeof prepare>>>;

/** The answer of the exam. It saves nothing, and the confirmation repeats it. */
async function examine(db: Db, prepared: Prepared, request: ImportRequest): Promise<ImportAnswer> {
  const { target, kind, file, current, packageDigest, revision } = prepared;
  const findings = readImportFindings(await runCheck(db, prepared), kind, file.lines);
  if (!findings) return { status: "check_failed" };
  const { version } = file;
  if (findings.refused.length) return { status: "refused", version, findings };
  const digest = sha256(
    JSON.stringify([
      target.companyId,
      target.pluginId,
      kind.id,
      packageDigest,
      revision,
      sha256(request.file),
      current ? [current.version, sha256(JSON.stringify(current.value))] : null,
      findings,
    ]),
  );
  return { status: "examined", digest, version, findings };
}

/** Write an examined file and its history in one transaction. */
function confirm(
  { business, companyId, actor }: Db,
  { target, kind, file, current, revision }: Prepared,
): Promise<ImportAnswer | null> {
  return asOwner(business, companyId, actor, async (client) => {
    // A second confirmation waits here for the first, then finds its record.
    await requireExamined(client, target.pluginId, revision);
    return withRecord(client, target, kind, file.version, async (now, write) => {
      if (!isDeepStrictEqual(now, current)) {
        if (!isDeepStrictEqual(now?.value, file.value)) throw new ImportEnded("exam_again");
        throw new ImportEnded({ status: "already_imported", version: file.version });
      }
      if (!(await write(file.json))) throw new ImportEnded("exam_again");
      await client.query("select weft.plugin_import_record($1,$2,$3)", [
        target.pluginId,
        kind.id,
        file.version,
      ]);
      return { status: "imported", version: file.version };
    });
  });
}

/** The closed answer for an error of an import. Any other error goes on. */
function ended(error: unknown): ImportAnswer {
  if (error instanceof ImportEnded) return error.answer;
  if (!(error instanceof RunnerError)) throw error;
  if (error.code === "runner_busy" || error.code === "not_started") return { status: "busy" };
  console.error("weft plugin runner: settings import unavailable", openReason(error));
  return { status: "unavailable" };
}

/**
 * Examine a settings file, or import it when the request has the digest of an exam. Null for
 * anybody but the owner. No answer, error or log of this function carries text of the file.
 */
export async function importPluginSettings(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  actor: PersonActor,
  request: ImportRequest,
  options: PrivatePluginOptions = {},
): Promise<ImportAnswer | null> {
  if (!(await mayImportSettings(business, companyId, actor))) return null;
  const db = { business, jobs, companyId, actor };
  try {
    const prepared = await prepare(db, request, options);
    if (!prepared) return null;
    let answer = await examine(db, prepared, request).catch(ended);
    if (answer.status === "examined" && request.digest !== undefined) {
      if (request.digest === answer.digest) return await confirm(db, prepared);
      answer = { status: "exam_again" };
    }
    // The check can take seconds. Its answer, or its failure, leaves only to the same owner.
    return await whileProved(db, prepared, () => answer);
  } catch (error) {
    return ended(error);
  }
}

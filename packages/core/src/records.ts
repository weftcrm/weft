// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { type RecordPolicy, recordPolicy } from "./authorize.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import {
  cleanRecordName,
  RecordInputError,
  type RecordSchemaLimits,
  recordProblemFromDatabase,
} from "./record-json.ts";

export { RecordInputError, type RecordProblem } from "./record-json.ts";

export interface RecordTypeSummary {
  readonly id: string;
  readonly name: string;
}

export interface RecordVersion {
  readonly id: string;
  readonly number: number;
  readonly schema: string;
}

export interface RecordTypesView {
  readonly types: readonly RecordTypeSummary[];
  readonly selected:
    | (RecordTypeSummary & {
        readonly active: boolean;
        readonly versions: readonly RecordVersion[];
        readonly sites: readonly RecordTypeSummary[];
      })
    | null;
  readonly manage: boolean;
  readonly limits: RecordSchemaLimits &
    Readonly<Record<"types" | "versions" | "links" | "name", number>>;
}

/** What the form of a type needs beside the types: see `readRecordTypeDraft`. */
export interface RecordTypeDraft {
  /** How many more types fit, or how many more versions of the chosen type. */
  readonly room: number;
  /** Whether the ready roles read record types and the data of records. */
  readonly preview: Readonly<Partial<Record<"owner" | "sales", boolean>>>;
}

export interface RecordsPage {
  readonly ids: readonly string[];
  readonly next: string | null;
}

export interface ContractRecord {
  readonly id: string;
  readonly typeId: string;
  readonly version: number;
  readonly versionId: string;
  readonly data: string | null;
  /** At most 32 of the records it is linked to, of those that the person may read. */
  readonly links: readonly string[];
  /** Where the next links start. Null when the person may read no other one. */
  readonly linksNext: string | null;
  readonly edit: boolean;
  readonly delete: boolean;
  readonly link: boolean;
}

/** One record in a list. The label is null when it has no text to show. */
export interface RecordRow {
  readonly id: string;
  readonly version: number;
  readonly label: string | null;
}

export interface RecordSearch {
  readonly rows: readonly RecordRow[];
  readonly next: string | null;
  /** The request stopped before the end of the type. It says nothing about what comes after. */
  readonly partial: boolean;
}

/** What the page of a record needs: see `readRecordForm`. */
export interface RecordForm extends ContractRecord {
  /** What a save compares with the record of that moment. */
  readonly revision: string;
  /** As in a list. */
  readonly label: string | null;
  /** Null when the person may not see the name of the site. */
  readonly site: string | null;
  /** The same records as `links`, with the name of their type. */
  readonly linked: readonly {
    readonly id: string;
    readonly type: string;
    readonly label: string | null;
  }[];
}

const ACTIONS = {
  define: ["record_type", "defined"],
  publish: ["record_type", "versioned"],
  create: ["record", "created"],
  change: ["record", "changed"],
  delete: ["record", "deleted"],
  link: ["record", "link_added"],
  unlink: ["record", "link_removed"],
} as const;

export type RecordCommand =
  | { operation: "define"; name: string; schema: string }
  /** With `expectedVersion`, refused with `conflict` when another version is now the latest one. */
  | { operation: "publish"; target: string; schema: string; expectedVersion?: string }
  | { operation: "create"; policy?: RecordPolicy; versionId: string; siteId: string; data: string }
  /** With `expectedRevision`, refused with `conflict` when the record is no longer that one. */
  | { operation: "change"; target: string; data: string; expectedRevision?: string }
  | { operation: "delete"; target: string }
  | { operation: "link" | "unlink"; target: string; otherId: string };

function identifier(value: unknown): string {
  const id = contactRelationCursor(value);
  if (id === null) throw new ActionDeniedError("record contract", "database");
  return id;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new RecordInputError("json");
  return value;
}

/** Preserve the exact input JSON text for PostgreSQL, including numeric precision. */
export function recordCommand(read: (field: string) => unknown): RecordCommand {
  switch (read("operation")) {
    case "define": {
      const name = read("name");
      if (typeof name !== "string") throw new RecordInputError("name");
      return { operation: "define", name: cleanRecordName(name), schema: text(read("schema")) };
    }
    case "publish": {
      const expected = read("expectedVersion");
      return {
        operation: "publish",
        target: identifier(read("target")),
        schema: text(read("schema")),
        ...(expected == null ? {} : { expectedVersion: identifier(expected) }),
      };
    }
    case "create": {
      const policy = read("policy");
      return {
        ...(policy == null ? {} : { policy: recordPolicy(policy as RecordPolicy) }),
        operation: "create",
        versionId: identifier(read("versionId")),
        siteId: identifier(read("siteId")),
        data: text(read("data")),
      };
    }
    case "change": {
      const expected = read("expectedRevision");
      if (expected != null && typeof expected !== "string") throw new RecordInputError("conflict");
      return {
        operation: "change",
        target: identifier(read("target")),
        data: text(read("data")),
        ...(expected == null ? {} : { expectedRevision: expected }),
      };
    }
    case "delete":
      return { operation: "delete", target: identifier(read("target")) };
    case "link":
      return {
        operation: "link",
        target: identifier(read("target")),
        otherId: identifier(read("otherId")),
      };
    case "unlink":
      return {
        operation: "unlink",
        target: identifier(read("target")),
        otherId: identifier(read("otherId")),
      };
    default:
      throw new ActionDeniedError("record contract", "database");
  }
}

export async function writeRecordContract(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  request: RecordCommand,
): Promise<string> {
  const command = recordCommand((key) => Object.getOwnPropertyDescriptor(request, key)?.value);
  const { operation, ...input } = command;
  const [kind, verb] = ACTIONS[operation];
  const action = `core.${kind}.${verb}@1`;
  const target = "target" in command ? command.target : randomUUID();
  try {
    await performAction(pool, {
      companyId,
      actor: person,
      via: "web",
      action,
      target: { kind, id: target },
      input,
    });
    return target;
  } catch (error) {
    recordWriteRefusal(error, action);
  }
}

export function recordWriteRefusal(error: unknown, action: string): never {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if ((cause as { code?: string } | null)?.code === "42501") {
    throw new ActionDeniedError(action, "database");
  }
  if (cause instanceof RecordInputError) throw cause;
  const problem = recordProblemFromDatabase(cause);
  if (problem !== undefined) throw new RecordInputError(problem);
  throw error;
}

async function readView<T>(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  sql: string,
  params: readonly (string | null)[],
): Promise<T | null> {
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ view: T | null }>(sql, [...params]);
    return result.rows[0]?.view ?? null;
  });
}

export function readRecordTypes(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  type?: string | null,
) {
  const id = contactRelationCursor(type);
  if (type != null && id === null) return Promise.resolve(null);
  return readView<RecordTypesView>(
    pool,
    company,
    person,
    "select weft.record_types_for($1) as view",
    [id],
  );
}

/** Null for who cannot compose this type, also when it does not exist. */
export function readRecordTypeDraft(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  type: string | null,
) {
  return readView<RecordTypeDraft>(
    pool,
    company,
    person,
    "select weft.record_type_draft($1) as view",
    [type],
  );
}

export function listContractRecords(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  version: string,
  after?: string | null,
) {
  const id = contactRelationCursor(version);
  if (id === null) return Promise.resolve(null);
  return readView<RecordsPage>(pool, company, person, "select weft.records_for($1,$2) as view", [
    id,
    contactRelationCursor(after),
  ]);
}

export function readContractRecord(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  record: string,
  links: string | null = null,
) {
  const id = contactRelationCursor(record);
  if (id === null) return Promise.resolve(null);
  // Without a position the function of earlier versions does, also during an update.
  return links === null
    ? readView<ContractRecord>(pool, company, person, "select weft.record_for($1) as view", [id])
    : readView<ContractRecord>(pool, company, person, "select weft.record_for($1,$2) as view", [
        id,
        contactRelationCursor(links),
      ]);
}

/**
 * A record with what its form needs, and its links from `links` on. Null for who cannot read it,
 * also when it does not exist.
 */
export function readRecordForm(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  record: string,
  links: string | null = null,
) {
  const id = contactRelationCursor(record);
  if (id === null) return Promise.resolve(null);
  return readView<RecordForm>(pool, company, person, "select weft.record_form($1,$2) as view", [
    id,
    contactRelationCursor(links),
  ]);
}

/**
 * The records of a type, of every version, whose values have `text`. With `link` only those that
 * the person may link to that record. What a record that the person may not read says changes
 * neither the answer nor the work. One call looks at 1,000 records at most, then it is `partial`.
 */
export function searchContractRecords(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  type: string,
  {
    text = "",
    after,
    link,
  }: { text?: string; after?: string | null; link?: string | null | undefined } = {},
) {
  const id = contactRelationCursor(type);
  const other = contactRelationCursor(link);
  if (id === null || (link != null && other === null)) return Promise.resolve(null);
  return readView<RecordSearch>(
    pool,
    company,
    person,
    "select weft.record_search($1,$2,$3,$4) as view",
    [id, recordSearchText(text), contactRelationCursor(after), other],
  );
}

/** The text that a search looks for, as the page shows it again. */
export function recordSearchText(value: unknown): string {
  if (typeof value !== "string") return "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the search strips controls.
  const plain = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return Array.from(plain)
    .slice(0, 200)
    .join("")
    .replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
}

export type SubjectRecordKind = "note" | "activity" | "plugin" | "record";

/** Release an assignment restriction once, keeping the field checks and private review log. */
export async function reviewRecord(
  pool: pg.Pool,
  company: string,
  viewer: PersonActor,
  kind: SubjectRecordKind,
  id: string,
  reason: string,
): Promise<void> {
  if (typeof reason !== "string" || !reason.trim() || Array.from(reason).length > 1000)
    throw new TypeError("A review reason is required");
  await asViewer(pool, company, viewer, async (client) => {
    await client.query("select weft.review_record($1,$2,$3)", [
      kind,
      identifier(id),
      reason.trim(),
    ]);
  });
}

// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import {
  CHANGE_CONTACT_FIELD,
  PUBLISH_CONTACT_FIELDS,
  REQUEST_CONTACT_INDEX,
} from "./contact-custom-actions.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import {
  RecordInputError,
  type RecordJsonLimits,
  type RecordSchemaLimits,
  recordJsonBytes,
} from "./record-json.ts";
import { recordWriteRefusal } from "./records.ts";

export type CustomFieldAccess = keyof typeof CHANGE_CONTACT_FIELD;

export interface CustomField {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly value: string | null;
  readonly access: CustomFieldAccess;
  readonly edit: boolean;
}

export interface CustomFieldForm extends CustomField {
  /** The definition this contact's value follows, as JSON text. */
  readonly schema: string;
  /** Changes with the value and with the definition. A save may name the one it saw. */
  readonly revision: string;
}

export interface ContactCustomView {
  readonly limits: RecordJsonLimits;
  readonly fields: readonly CustomField[];
}

export interface ContactCustomForm {
  readonly limits: RecordSchemaLimits;
  readonly fields: readonly CustomFieldForm[];
}

export type ContactIndexMode = "search" | "unique";

export interface ContactIndexField {
  readonly id: string;
  readonly label: string;
  readonly active: ContactIndexMode | null;
  readonly pending: ContactIndexMode | null;
  readonly state: "queued" | "building" | "ready" | "failed" | "superseded" | null;
  readonly reason: "duplicates" | "worker" | "values_changed" | "version_changed" | null;
}

export interface ContactIndexMatch {
  readonly id: string;
  readonly name: string;
}

export interface ContactCustomSettings {
  readonly limits: RecordSchemaLimits & { readonly versions: number };
  readonly version: number;
  readonly typeAvailable: boolean;
  readonly preview: Readonly<
    Record<"owner" | "sales", Readonly<Record<CustomFieldAccess, boolean>>>
  >;
  readonly schema: string;
  readonly privateKeys: readonly string[];
  readonly indexes: readonly ContactIndexField[];
  readonly indexLimits: {
    readonly fields: number;
    readonly inFlight: number;
    readonly results: number;
  };
}

export function customFieldAccess(value: unknown): CustomFieldAccess {
  if (value !== "team" && value !== "owner")
    throw new ActionDeniedError("contact custom fields", "database");
  return value;
}

export async function publishContactFields(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  schema: unknown,
  access: unknown,
  expectedVersion?: number,
): Promise<void> {
  const action = `${PUBLISH_CONTACT_FIELDS}@1`;
  if (typeof schema !== "string") throw new RecordInputError("json");
  try {
    await performAction(pool, {
      companyId,
      actor: person,
      via: "web",
      action,
      target: { kind: "contact_custom_type", id: companyId },
      input: { schema, access: customFieldAccess(access), expectedVersion },
    });
  } catch (error) {
    recordWriteRefusal(error, action);
  }
}

export async function setContactCustomValue(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  contact: string,
  field: unknown,
  access: unknown,
  value: unknown,
  /** Refuse the save with `conflict` when the field is no longer the one read at this revision. */
  revision?: string,
): Promise<void> {
  const id = contactRelationCursor(contact);
  const fieldId = contactRelationCursor(field);
  const action = `${CHANGE_CONTACT_FIELD[customFieldAccess(access)]}@1`;
  if (id === null || fieldId === null) throw new ActionDeniedError(action, "database");
  if (value !== null && typeof value !== "string") throw new RecordInputError("json");
  const input = {
    fieldId,
    ...(value === null ? { clear: true } : { value }),
    ...(revision === undefined ? {} : { revision }),
  };
  try {
    await performAction(pool, {
      companyId,
      actor: person,
      via: "web",
      action,
      target: { kind: "contact", id },
      input,
    });
  } catch (error) {
    recordWriteRefusal(error, action);
  }
}

export async function readContactCustomSettings(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
): Promise<ContactCustomSettings | null> {
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ view: ContactCustomSettings | null }>(
      "select weft.contact_custom_settings() as view",
    );
    return result.rows[0]?.view ?? null;
  });
}

export async function readContactCustomFields(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
): Promise<ContactCustomView | null> {
  const id = contactRelationCursor(contact);
  if (id === null) return null;
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ view: ContactCustomView | null }>(
      "select weft.contact_custom_for($1) as view",
      [id],
    );
    return result.rows[0]?.view ?? null;
  });
}

/** The same fields with what a form needs to fill them in. Only the web role can call it. */
export async function readContactCustomForm(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  contact: string,
): Promise<ContactCustomForm | null> {
  const id = contactRelationCursor(contact);
  if (id === null) return null;
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ view: ContactCustomForm | null }>(
      "select weft.contact_custom_form($1) as view",
      [id],
    );
    return result.rows[0]?.view ?? null;
  });
}

export async function requestContactIndex(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  field: unknown,
  mode: unknown,
): Promise<void> {
  const action = `${REQUEST_CONTACT_INDEX}@1`;
  const fieldId = contactRelationCursor(field);
  if (fieldId === null || (mode !== "search" && mode !== "unique")) {
    throw new ActionDeniedError(action, "database");
  }
  try {
    await performAction(pool, {
      companyId,
      actor: person,
      via: "web",
      action,
      target: { kind: "contact_custom_type", id: companyId },
      input: { fieldId, indexMode: mode },
    });
  } catch (error) {
    recordWriteRefusal(error, action);
  }
}

export async function searchContactIndex(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  field: unknown,
  raw: unknown,
): Promise<readonly ContactIndexMatch[]> {
  const fieldId = contactRelationCursor(field);
  if (fieldId === null) return [];
  try {
    return await asViewer(pool, company, person, async (client) => {
      const result = await client.query<{ limits: RecordJsonLimits }>(
        "select weft.record_contract_limits() as limits",
      );
      const limits = result.rows[0]?.limits;
      if (limits === undefined) throw new Error("Missing record contract limits");
      if (typeof raw !== "string") throw new RecordInputError("json");
      if (recordJsonBytes(raw, limits, "dataBytes") > limits.dataBytes) {
        throw new RecordInputError("limit");
      }
      const matches = await client.query<ContactIndexMatch>(
        "select id,name from weft.contacts_for($1,null,'custom_index',null,$2,null,null,null,null)",
        [raw, fieldId],
      );
      return matches.rows;
    });
  } catch (error) {
    recordWriteRefusal(error, REQUEST_CONTACT_INDEX);
  }
}

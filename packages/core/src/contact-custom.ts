// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import { CHANGE_CONTACT_FIELD, PUBLISH_CONTACT_FIELDS } from "./contact-custom-actions.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { RecordInputError, type RecordJsonLimits } from "./record-json.ts";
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

export interface ContactCustomView {
  readonly limits: RecordJsonLimits;
  readonly fields: readonly CustomField[];
}

export interface ContactCustomSettings {
  readonly limits: RecordJsonLimits;
  readonly schema: string;
  readonly privateKeys: readonly string[];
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
      input: { schema, access: customFieldAccess(access) },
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
): Promise<void> {
  const id = contactRelationCursor(contact);
  const fieldId = contactRelationCursor(field);
  const action = `${CHANGE_CONTACT_FIELD[customFieldAccess(access)]}@1`;
  if (id === null || fieldId === null) throw new ActionDeniedError(action, "database");
  if (value !== null && typeof value !== "string") throw new RecordInputError("json");
  const input = value === null ? { fieldId, clear: true } : { fieldId, value };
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

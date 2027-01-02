// SPDX-License-Identifier: AGPL-3.0-only
import type { ActionDef } from "./actions.ts";
import { checkNewFields, recordLimitsStatement, validateActionJson } from "./record-actions.ts";

export const REQUEST_CONTACT_INDEX = "core.contact_custom_type.index_requested";
export const PUBLISH_CONTACT_FIELDS = "core.contact_custom_type.fields_published";
export const CHANGE_CONTACT_FIELD = {
  team: "core.contact.custom_value_changed",
  owner: "core.contact.private_custom_value_changed",
} as const;

const publish: ActionDef<{ schema: string; access: string }> = {
  id: PUBLISH_CONTACT_FIELDS,
  target: "contact_custom_type",
  version: 1,
  allow: {
    system: [],
    grant: { resource: "contact_custom_type", operation: "update", fields: ["schema"] },
  },
  undo: {
    kind: "none",
    reason: "Published contact fields keep their definitions and schema history.",
  },
  statements: {
    limits: recordLimitsStatement,
    publish: "select weft.contact_custom_publish($1, $2, $3)",
    settings: "select weft.contact_custom_settings() as view",
  },
  async run(data, call) {
    await validateActionJson(data, call.input?.schema, "schemaBytes");
    const schema = async () =>
      (await data.run<{ view: { schema: string } | null }>("settings")).rows[0]?.view?.schema;
    const published = await schema();
    await data.run("publish", [call.callId, call.target.id, call.input]);
    checkNewFields(published, await schema());
    return {};
  },
};

const requestIndex: ActionDef = {
  id: REQUEST_CONTACT_INDEX,
  target: "contact_custom_type",
  version: 1,
  allow: {
    system: [],
    grant: { resource: "contact_custom_type", operation: "update", fields: ["schema"] },
  },
  undo: {
    kind: "none",
    reason: "An index request runs as a job. Request a different mode to replace its result.",
  },
  statements: { request: "select weft.contact_custom_publish($1, $2, $3)" },
  async run(data, call) {
    await data.run("request", [call.callId, call.target.id, call.input]);
    return {};
  },
};

function changeValue(
  id: string,
  field: "custom_fields" | "private_custom_fields",
): ActionDef<{ value?: string }> {
  return {
    id,
    target: "contact",
    version: 1,
    allow: {
      system: field === "custom_fields" ? ["automation"] : [],
      grant: { resource: "contact", operation: "update", fields: [field] },
    },
    content: { keepDays: 365 },
    undo: { kind: "inverse", action: `${id}@1` },
    statements: {
      limits: recordLimitsStatement,
      write: "select weft.contact_custom_write($1, $2, $3, $4) as previous",
    },
    async run(data, call) {
      if (call.input?.value !== undefined)
        await validateActionJson(data, call.input.value, "dataBytes");
      const row = await data.run<{ previous: (string | null)[] | null }>("write", [
        call.callId,
        id,
        call.target.id,
        call.input,
      ]);
      const previous = row.rows[0]?.previous;
      return previous == null ? {} : { content: { previous } };
    },
  };
}

export const CONTACT_CUSTOM_ACTIONS = [
  publish,
  requestIndex,
  changeValue(CHANGE_CONTACT_FIELD.team, "custom_fields"),
  changeValue(CHANGE_CONTACT_FIELD.owner, "private_custom_fields"),
];

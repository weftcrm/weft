// SPDX-License-Identifier: AGPL-3.0-only
import type { ActionData, ActionDef, GrantOperation } from "./actions.ts";
import { RecordInputError, type RecordJsonLimits, recordJsonBytes } from "./record-json.ts";

type RecordTarget = "record_type" | "record";
type RecordField = "schema" | "data" | "links";
type Input = Readonly<Record<string, string>>;

export const recordLimitsStatement = "select weft.record_contract_limits() as limits";

export async function validateActionJson(
  data: ActionData,
  input: unknown,
  kind: "schemaBytes" | "dataBytes",
) {
  if (typeof input !== "string") throw new RecordInputError("json");
  const result = await data.run<{ limits: RecordJsonLimits }>("limits");
  const limits = result.rows[0]?.limits;
  if (limits === undefined) throw new Error("Missing record contract limits");
  if (recordJsonBytes(input, limits, kind) > limits[kind]) throw new RecordInputError("limit");
}

function recordAction(
  target: RecordTarget,
  verb: string,
  operation: GrantOperation,
  field: RecordField,
  inverse: string,
): ActionDef<Input> {
  const id = `core.${target}.${verb}`;
  return {
    id,
    target,
    version: 1,
    allow: { system: [], grant: { resource: target, operation, fields: [field] } },
    content: { keepDays: 365 },
    undo: { kind: "inverse", action: `core.${target}.${inverse}@1` },
    statements: {
      limits: recordLimitsStatement,
      write: "select weft.record_contract_write($1, $2, $3, $4) as previous",
    },
    async run(data, call) {
      if ((field === "schema" || field === "data") && call.input?.[field] !== undefined) {
        await validateActionJson(
          data,
          call.input[field],
          field === "schema" ? "schemaBytes" : "dataBytes",
        );
      }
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

export const RECORD_ACTIONS = [
  recordAction("record_type", "defined", "update", "schema", "defined"),
  recordAction("record_type", "versioned", "update", "schema", "versioned"),
  recordAction("record", "created", "create", "data", "deleted"),
  recordAction("record", "changed", "update", "data", "changed"),
  recordAction("record", "deleted", "delete", "data", "created"),
  recordAction("record", "link_added", "update", "links", "link_removed"),
  recordAction("record", "link_removed", "update", "links", "link_added"),
];

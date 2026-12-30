// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { ActionFailedError } from "../audit.ts";
import { asViewer } from "../contacts.ts";
import { performAction } from "../core-actions.ts";
import type { CustomRole } from "../team.ts";
import {
  readImportReceipt,
  serializeImport,
  validateSourceTable,
  writtenSourceKey,
} from "./map.ts";
import {
  hashImportToken,
  ImportInputError,
  type ImportSessionCredentials,
  ImportSessionError,
  validateImportUuid,
  validateImportVersion,
} from "./session.ts";

export type TeamRecord = {
  sourceTable: string;
  sourceKey: string;
  transformVersion?: number;
  createdAt?: string;
} & (
  | { kind: "site"; name: string }
  | ({ kind: "role" } & CustomRole)
  | {
      kind: "person";
      name: string;
      email: string;
      active: boolean;
      roleIds: readonly string[];
      siteIds: readonly string[];
    }
);
export interface TeamReceipt {
  outcome: "applied" | "updated" | "skipped" | "conflict";
  targetId: string;
  receiptId: string;
}
export type TeamParameters = [string, Buffer, string, string, string, number, string];

/** Credentials travel separately through the credentials adapter. */
export async function importTeamRecord(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  session: ImportSessionCredentials,
  record: TeamRecord,
): Promise<TeamReceipt> {
  const table = validateSourceTable(record.sourceTable);
  const key = writtenSourceKey(record.sourceKey, record.kind === "person" ? record : {});
  const { kind, name, createdAt } = record;
  if (record.kind === "role") {
    if (typeof record.required !== "boolean")
      throw new ImportInputError("required", "expected a boolean");
    if (
      !Array.isArray(record.bundles) ||
      !record.bundles.length ||
      record.bundles.some((b) => !Array.isArray(b.fields) || !b.fields.length)
    )
      throw new ImportInputError("bundles", "select at least one permission per bundle");
  }
  const base = { kind, name: name.trim(), createdAt };
  const row =
    record.kind === "person"
      ? {
          ...base,
          email: record.email.trim().toLowerCase(),
          active: record.active,
          roleIds: [...new Set(record.roleIds)].sort(),
          siteIds: [...new Set(record.siteIds)].sort(),
        }
      : record.kind === "role"
        ? { ...base, required: record.required, bundles: record.bundles }
        : base;
  const input: TeamParameters = [
    validateImportUuid(session.sessionId, "sessionId"),
    hashImportToken(session.token),
    session.batchKey,
    table,
    key,
    validateImportVersion(record.transformVersion ?? 1),
    JSON.stringify(row),
  ];
  return serializeImport(
    pool,
    `weft.import:${companyId.toLowerCase()}:${table}:${key}`,
    async () => {
      const prior = await readImportReceipt(pool, companyId, actor, session, table, key);
      const id = prior?.targetId ?? randomUUID();
      try {
        if (prior || kind === "person" || kind === "role") {
          const replay = await asViewer(
            pool,
            companyId,
            actor,
            async (client) =>
              (
                await client.query<{ result: TeamReceipt | null }>(
                  "select weft.import_team(null,$1,$2,$3,$4,$5,$6,$7,$8) as result",
                  [id, ...input],
                )
              ).rows[0]?.result,
          );
          if (replay) return replay;
        }
        return await performAction<TeamReceipt>(pool, {
          companyId,
          actor,
          via: "cli",
          action: `core.${kind}.imported@1`,
          target: { kind: kind === "person" ? "user" : kind, id },
          input,
        });
      } catch (error) {
        const cause = (error instanceof ActionFailedError ? error.cause : error) as {
          message?: string;
          code?: string;
        };
        if (
          cause.message === "team_address_taken" ||
          (cause.code === "23505" &&
            (cause as { constraint?: string }).constraint === "users_email_key")
        )
          throw new ImportInputError("email", "address already in use");
        if (cause.code === "42501")
          throw new ImportSessionError(
            cause.message === "import_session_closed" ? "closed" : "refused",
          );
        if (cause.message === "role_permission_not_delegable")
          throw new ImportInputError(
            "bundles",
            "permission is not covered by a single non-owner ready grant",
          );
        throw error;
      }
    },
  );
}

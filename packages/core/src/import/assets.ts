// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { cleanFileName, FileInputError, originalMediaType } from "../file-limits.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
import { hashImportToken, type ImportSessionCredentials, validateImportUuid } from "./session.ts";

export interface AssetImport {
  sourceTable: string;
  sourceKey: string;
  authorId: string;
  createdAt: string;
  subjects: readonly string[];
  purpose: "operational" | "consent";
  displayName: string;
  sha256: string;
  bytes: Uint8Array;
}

type Receipt =
  { outcome: "applied" | "skipped"; targetId: string; receiptId: string } | { outcome: "conflict" };

export async function importAsset(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: AssetImport,
): Promise<Receipt> {
  const mediaType = originalMediaType(input.bytes);
  const bytes = Buffer.from(input.bytes);
  if (createHash("sha256").update(bytes).digest("hex") !== input.sha256)
    throw new FileInputError("malformed");
  const row = {
    authorId: validateImportUuid(input.authorId, "authorId"),
    createdAt: input.createdAt,
    subjects: input.subjects.map((id) => validateImportUuid(id, "subject")).sort(),
    purpose: input.purpose,
    displayName: cleanFileName(input.displayName),
    sha256: input.sha256,
    mediaType,
  };
  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ answer: Receipt }>(
      "select weft.import_asset($1,$2,$3,$4,$5,$6,$7) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(input.sourceTable),
        validateSourceKey(input.sourceKey),
        JSON.stringify(row),
        bytes,
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing asset receipt");
    return answer;
  });
}

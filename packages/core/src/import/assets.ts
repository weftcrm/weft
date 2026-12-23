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
  ownerUncertain?: boolean;
  consent?:
    | { purpose: string; historyPlugin: string }
    | {
        purpose: string;
        state: string;
        version: number;
        proof: string;
        proofVersion: number;
      };
}

export async function setAssetImportLimit(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  bytes: number,
): Promise<void> {
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > 1073741820)
    throw new FileInputError("malformed");
  await asViewer(pool, company, person, async (client) => {
    await client.query("select weft.set_asset_import_limit($1)", [bytes]);
  });
}

type Receipt =
  | {
      outcome: "applied" | "skipped";
      targetId: string;
      receiptId: string;
      ownerUncertain?: boolean;
    }
  | { outcome: "conflict" };

function prepareOriginal(input: AssetImport) {
  if (!(input.bytes instanceof Uint8Array)) throw new FileInputError("empty");
  const mediaType = originalMediaType(input.bytes);
  const bytes = Buffer.from(input.bytes);
  if (createHash("sha256").update(bytes).digest("hex") !== input.sha256)
    throw new FileInputError("malformed");
  if (input.ownerUncertain !== undefined && typeof input.ownerUncertain !== "boolean")
    throw new FileInputError("malformed");
  const row = {
    ownerUncertain: input.ownerUncertain,
    authorId: validateImportUuid(input.authorId, "authorId"),
    createdAt: input.createdAt,
    subjects: input.subjects.map((id) => validateImportUuid(id, "subject")).sort(),
    purpose: input.purpose,
    displayName: cleanFileName(input.displayName),
    sha256: input.sha256,
    mediaType,
    consent:
      input.consent && "historyPlugin" in input.consent
        ? {
            purpose: input.consent.purpose,
            historyPlugin: validateImportUuid(input.consent.historyPlugin, "historyPlugin"),
          }
        : input.consent && {
            purpose: input.consent.purpose,
            state: validateImportUuid(input.consent.state, "state"),
            version: input.consent.version,
            proof: validateImportUuid(input.consent.proof, "proof"),
            proofVersion: input.consent.proofVersion,
          },
  };
  return {
    sourceTable: validateSourceTable(input.sourceTable),
    sourceKey: validateSourceKey(input.sourceKey),
    row,
    bytes,
  };
}

export async function importAsset(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: AssetImport,
): Promise<Receipt> {
  return asViewer(
    pool,
    company,
    person,
    async (client) => (await writeOriginal(client, session, input, "private_assets")).answer,
  ).catch(handleOriginalError);
}

export async function writeOriginal(
  client: pg.PoolClient,
  session: ImportSessionCredentials,
  input: AssetImport,
  adapter: "private_assets" | "conversations",
) {
  const { sourceTable, sourceKey, row, bytes } = prepareOriginal(input);
  const result = await client.query<{ answer: Receipt }>(
    adapter === "conversations"
      ? "select weft.import_conversation_attachment($1,$2,$3,$4,$5,$6,$7) as answer"
      : "select weft.import_asset($1,$2,$3,$4,$5,$6,$7) as answer",
    [
      validateImportUuid(session.sessionId, "sessionId"),
      hashImportToken(session.token),
      session.batchKey,
      sourceTable,
      sourceKey,
      JSON.stringify(row),
      bytes,
    ],
  );
  const answer = result.rows[0]?.answer;
  if (!answer) throw new Error("Missing asset receipt");
  return { answer, metadata: { sourceTable, sourceKey, row } };
}

export function handleOriginalError(error: unknown): never {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "22023") throw error;
  if (error.message === "file_too_big") throw new FileInputError("too_big");
  if (["invalid asset consent", "invalid asset import"].includes(error.message))
    throw new FileInputError("malformed");
  throw error;
}

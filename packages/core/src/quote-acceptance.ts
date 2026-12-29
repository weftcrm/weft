// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { performAction } from "./core-actions.ts";
import { assertDiskAdmits } from "./disk.ts";
import type { FileMediaType } from "./file-limits.ts";
import {
  FileStoreError,
  fileRoot,
  openStoredObject,
  publishStoredFile,
  receiveContactUpload,
  unlinkQuiet,
} from "./files.ts";
import { QUOTE_ACCEPTED, QUOTE_ACCEPTED_REF } from "./quote-actions.ts";
import { QuoteSalesOffError, requireSalesBarrier } from "./quote-gate.ts";
import { storedObjectIs, UUID } from "./quote-print.ts";
import { QuoteDeniedError, QuotePrintChoiceError, refusal } from "./quotes.ts";

/** Stream one multipart sheet. No client-supplied path, hash or receipt. */
export async function acceptQuote(
  runtime: pg.Pool,
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  root = fileRoot(),
  contentLength: number | null = null,
): Promise<void> {
  await requireSalesBarrier();
  try {
    await asViewer(pool, companyId, actor, async (client) => {
      await client.query("select weft.admit_person_action($1, 1, 'quote', $2)", [
        QUOTE_ACCEPTED,
        quote,
      ]);
      const allowed = await client.query("select 1 where weft.quote_can_accept($1)", [quote]);
      if (!allowed.rowCount) throw new QuoteDeniedError();
      const sales = await client.query<{ open: boolean }>(
        "select weft.quote_writes_open() as open",
      );
      if (!sales.rows[0]?.open) throw new QuoteSalesOffError();
      await assertDiskAdmits(client, "upload");
    });
  } catch (error) {
    refusal(error);
  }
  const sheet = await receiveContactUpload(body, contentType, {
    root,
    contentLength,
    signedSheet: true,
  });
  const upload = randomUUID();
  try {
    // Reserve before linking, so S23 can recover even if the server stops.
    await withCompany(runtime, companyId, async (client) => {
      if (
        sheet.confirmedPrintId !== sheet.printId ||
        (sheet.printId !== undefined && !UUID.test(sheet.printId))
      )
        throw new QuotePrintChoiceError();
      await client.query(
        sheet.printId
          ? "select weft.quote_sheet_store_for_print($1,$2,$3,$4,$5,$6,$7)"
          : "select weft.quote_sheet_store($1,$2,$3,$4,$5,$6)",
        [
          upload,
          quote,
          actor.id,
          sheet.sha256,
          sheet.byteSize,
          sheet.mediaType,
          ...(sheet.printId ? [sheet.printId] : []),
        ],
      );
    });
    try {
      await withCompany(runtime, companyId, async (client) => {
        await client.query("select weft.quote_sheet_hold($1)", [upload]);
        await publishStoredFile(root, companyId, sheet.sha256, sheet.tempPath);
        if (
          !(await storedObjectIs(root, companyId, sheet.sha256.toString("hex"), sheet.byteSize))
        ) {
          throw new FileStoreError();
        }
      });
      await performAction(pool, {
        companyId,
        actor,
        via: "web",
        action: QUOTE_ACCEPTED_REF,
        target: { kind: "quote", id: quote },
        input: { upload },
      });
    } catch (error) {
      // S23 also expires unused receipts if the process stops here.
      await withCompany(runtime, companyId, (client) =>
        client.query("select weft.file_upload_drop($1)", [upload]),
      ).catch(() => undefined);
      refusal(error);
    }
  } finally {
    await unlinkQuiet(sheet.tempPath);
  }
}

export async function signedSheet(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
) {
  if (!UUID.test(quote)) return undefined;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      sha256: Buffer;
      byte_size: string;
      media_type: FileMediaType;
    }>("select * from weft.quote_sheet_for($1)", [quote]);
    const row = result.rows[0];
    if (!row) return undefined;
    return {
      sha256: row.sha256.toString("hex"),
      byteSize: Number(row.byte_size),
      mediaType: row.media_type,
    };
  });
}

export async function openSignedSheet(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  root = fileRoot(),
) {
  const sheet = await signedSheet(pool, companyId, actor, quote);
  if (!sheet || !(await storedObjectIs(root, companyId, sheet.sha256, sheet.byteSize)))
    return undefined;
  const body = await openStoredObject(
    root,
    companyId,
    Buffer.from(sheet.sha256, "hex"),
    sheet.byteSize,
  );
  if (!body) return undefined;
  const extension =
    sheet.mediaType === "application/pdf" ? "pdf" : sheet.mediaType === "image/png" ? "png" : "jpg";
  return { ...sheet, fileName: `signed-${quote}.${extension}`, body };
}

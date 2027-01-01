// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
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
  type StoredUpload,
  unlinkQuiet,
} from "./files.ts";
import { QUOTE_ACCEPTED, QUOTE_ACCEPTED_REF } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import { storedObjectIs, UUID } from "./quote-print.ts";
import { reviewPage, reviewPageCount } from "./quote-review-pages.ts";
import { QuotePrintChoiceError, refusal } from "./quotes.ts";

type Context = {
  pool: pg.Pool;
  companyId: string;
  actor: PersonActor;
  quote: string;
  root?: string;
};
interface Turn {
  turn: string;
  original: string;
  originalSize: number;
  confirmed: number;
  pages: number;
  scan: string;
  size: number;
  type: FileMediaType;
}

export async function paperCommand(
  ctx: Context,
  op: "start" | "reset" | "back" | "next",
  id?: string,
) {
  await requireSalesBarrier();
  if (op !== "reset" && (!id || !UUID.test(id))) throw new QuotePrintChoiceError();
  try {
    return await asViewer(ctx.pool, ctx.companyId, ctx.actor, async (client) => {
      await client.query("select weft.admit_person_action($1, 1, 'quote', $2)", [
        QUOTE_ACCEPTED,
        ctx.quote,
      ]);
      if (op === "start") await assertDiskAdmits(client, "upload");
      const { rows } = await client.query<{ state: Turn }>(
        "select weft.quote_review($1,$2,$3,$4) as state",
        [ctx.quote, op, op === "start" ? null : id, op === "start" ? id : null],
      );
      return rows[0]!.state;
    });
  } catch (error) {
    refusal(error);
  }
}

async function bytes({ root = fileRoot(), companyId }: Context, hex: string, length: number) {
  const stream = await openStoredObject(root, companyId, Buffer.from(hex, "hex"), length);
  if (!stream) throw new FileStoreError();
  const body = await buffer(stream);
  if (body.length !== length || createHash("sha256").update(body).digest("hex") !== hex)
    throw new FileStoreError();
  return body;
}

async function showPair(state: Turn, print: Buffer, scan: Buffer) {
  const page = state.confirmed + 1;
  const [left, right] = await Promise.all([
    reviewPage(print, "application/pdf", page),
    reviewPage(scan, state.type, page),
  ]);
  return { left, right };
}

export async function recordPair(
  ctx: Context,
  turn: string,
  images: { left: string; right: string },
) {
  const pair = [images.left, images.right].map((image) =>
    createHash("sha256").update(image).digest("hex"),
  );
  return asViewer(ctx.pool, ctx.companyId, ctx.actor, async (client) => {
    const { rows } = await client.query<{ result: { repeated: number | null } }>(
      "select weft.quote_review($1,'render',$2,null,$3) as result",
      [ctx.quote, turn, JSON.stringify(pair)],
    );
    return { ...images, ...rows[0]!.result };
  });
}

// Reserve before linking. A failed or interrupted comparison leaves at most
// an ordinary S23 receipt, subject to the existing one-hour cleanup.
export async function storePaper(
  ctx: Context,
  runtime: pg.Pool,
  print: string,
  sheet: StoredUpload,
) {
  const upload = randomUUID();
  const { companyId, actor, quote, root = fileRoot() } = ctx;
  await withCompany(runtime, companyId, (client) =>
    client.query("select weft.quote_sheet_store_for_print($1,$2,$3,$4,$5,$6,$7)", [
      upload,
      quote,
      actor.id,
      sheet.sha256,
      sheet.byteSize,
      sheet.mediaType,
      print,
    ]),
  );
  await withCompany(runtime, companyId, async (client) => {
    await client.query("select weft.quote_sheet_hold($1)", [upload]);
    await publishStoredFile(root, companyId, sheet.sha256, sheet.tempPath);
    if (!(await storedObjectIs(root, companyId, sheet.sha256.toString("hex"), sheet.byteSize)))
      throw new FileStoreError();
  });
  return upload;
}

export async function startPaperReview(
  ctx: Context,
  runtime: pg.Pool,
  print: string,
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  contentLength: number | null = null,
) {
  // Commit revocation before streaming, even for an invalid replacement.
  await paperCommand(ctx, "reset");
  const started = await paperCommand(ctx, "start", print);
  const sheet = await receiveContactUpload(body, contentType, {
    root: ctx.root ?? fileRoot(),
    contentLength,
  });
  let upload: string | undefined;
  try {
    upload = await storePaper(ctx, runtime, print, sheet);
    const state = {
      ...started,
      scan: sheet.sha256.toString("hex"),
      size: sheet.byteSize,
      type: sheet.mediaType,
    };
    const original = await bytes(ctx, state.original, state.originalSize);
    const scan = await bytes(ctx, state.scan, state.size);
    const pages = await reviewPageCount(original, "application/pdf");
    const scans = await reviewPageCount(scan, state.type);
    if (pages !== scans) return { pages, scans };
    const images = await showPair(state, original, scan);
    const turn = await withCompany(
      runtime,
      ctx.companyId,
      async (client) =>
        (
          await client.query("select weft.quote_review_bind($1,$2,$3,$4) as turn", [
            started.turn,
            upload,
            pages,
            scans,
          ])
        ).rows[0].turn as string,
    );
    const preview = await recordPair(ctx, turn, images);
    upload = undefined;
    return { turn, pages, confirmed: 0, ...preview, scan: state.scan, size: state.size };
  } catch (error) {
    refusal(error);
  } finally {
    await unlinkQuiet(sheet.tempPath);
    if (upload)
      await withCompany(runtime, ctx.companyId, (client) =>
        client.query("select weft.file_upload_drop($1)", [upload]),
      ).catch(() => undefined);
  }
}

export async function movePaperReview(ctx: Context, op: "back" | "next", id: string) {
  const state = await paperCommand(ctx, op, id);
  const { turn, pages, confirmed, scan, size } = state;
  const result = { turn, pages, confirmed, scan, size };
  if (confirmed === pages) return result;
  // Never send the new turn when either page cannot be rendered.
  const images = await showPair(
    state,
    await bytes(ctx, state.original, state.originalSize),
    await bytes(ctx, scan, size),
  );
  return { ...result, ...(await recordPair(ctx, turn, images)) };
}

export async function finishPaperReview(
  ctx: Context,
  turn: string,
  print: string,
  attested: boolean,
) {
  if (attested !== true || !UUID.test(turn) || !UUID.test(print)) throw new QuotePrintChoiceError();
  const { pool, companyId, actor, quote, root = fileRoot() } = ctx;
  await requireSalesBarrier();
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_ACCEPTED_REF,
      target: { kind: "quote", id: quote },
      input: { turn, print, attested, root },
    });
  } catch (error) {
    // A retry after a lost response must refer to this person's very same turn.
    const replay = await asViewer(
      pool,
      companyId,
      actor,
      async (client) =>
        (
          await client.query("select weft.quote_review($1,'receipt',$2,$3)->>'replay' as replay", [
            quote,
            turn,
            print,
          ])
        ).rows[0]?.replay,
    );
    if (replay !== "true") refusal(error);
  }
}

export async function resetPaperReview(ctx: Context) {
  await paperCommand(ctx, "reset");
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
    const installed = await client.query(
      "select to_regprocedure('weft.quote_review(uuid,text,uuid,uuid,jsonb)') as ready",
    );
    const proof = installed.rows[0].ready
      ? (await client.query("select weft.quote_review($1,'receipt',null,null) as proof", [quote]))
          .rows[0]?.proof
      : null;
    return {
      ...(proof ? { print: proof.print as string, pages: proof.pages as number } : {}),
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

// SPDX-License-Identifier: AGPL-3.0-only
// Existing downstream fixtures use short PDF markers to exercise storage,
// orders and retention. Simulate one rendered pair only in those tests.
// The review tests exercise the real decoder and route with complete PDFs.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "../src/actions.ts";
import { createActionRegistry } from "../src/audit.ts";
import { withCompany } from "../src/context.ts";
import { fileRoot, publishStoredFile, receiveContactUpload, unlinkQuiet } from "../src/files.ts";
import {
  finishPaperReview,
  paperCommand,
  recordPair,
  storePaper,
} from "../src/quote-acceptance.ts";
import { QUOTE_ACCEPTED, QUOTE_ACCEPTED_REF, QUOTE_ACTIONS } from "../src/quote-actions.ts";
import { printQuote, signedPrintChoices } from "../src/quote-print.ts";
import { QuotePrintChoiceError, refusal } from "../src/quotes.ts";

export async function preparePaperFixture(
  runtime: pg.Pool,
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
  body: AsyncIterable<Uint8Array>,
  contentType: string,
  root = fileRoot(),
  contentLength: number | null = null,
) {
  const ctx = { pool, companyId, actor, quote, root };
  const legacy = !(
    await pool.query(
      "select to_regprocedure('weft.quote_review(uuid,text,uuid,uuid,jsonb)') as ready",
    )
  ).rows[0].ready;
  if (!legacy) await paperCommand(ctx, "reset");
  const sheet = await receiveContactUpload(body, contentType, {
    root,
    contentLength,
    signedSheet: true,
  });
  try {
    if (legacy) {
      // Upgrade fixtures must write with the old action before the migration.
      const id = randomUUID();
      await withCompany(runtime, companyId, async (client) => {
        await client.query("select weft.quote_sheet_store($1,$2,$3,$4,$5,$6)", [
          id,
          quote,
          actor.id,
          sheet.sha256,
          sheet.byteSize,
          sheet.mediaType,
        ]);
        await client.query("select weft.quote_sheet_hold($1)", [id]);
        await publishStoredFile(root, companyId, sheet.sha256, sheet.tempPath);
      });
      const definition = QUOTE_ACTIONS.find((action) => action.id === QUOTE_ACCEPTED);
      if (!definition) throw new Error("Missing paper action");
      const legacyActions = createActionRegistry([
        {
          ...definition,
          statements: { accept_quote: "select weft.quote_accept($1,$2,$3) as previous" },
          async run(data, call) {
            const result = await data.run("accept_quote", [call.callId, quote, id]);
            return { content: { previous: result.rows[0]?.previous } };
          },
        },
      ]);
      return async () => {
        await legacyActions.perform(pool, {
          companyId,
          actor,
          via: "web",
          action: QUOTE_ACCEPTED_REF,
          target: { kind: "quote", id: quote },
          input: {},
        });
      };
    }
    const choices = await signedPrintChoices(pool, companyId, actor, quote);
    if (sheet.printId !== sheet.confirmedPrintId || (!sheet.printId && choices.length > 1))
      throw new QuotePrintChoiceError();
    const print =
      sheet.printId ??
      choices[0]?.id ??
      (await printQuote(pool, companyId, actor, quote, "it", root)).id;
    const start = await paperCommand(ctx, "start", print);
    const upload = await storePaper(ctx, runtime, print, sheet);
    const turn = await withCompany(
      runtime,
      companyId,
      async (client) =>
        (
          await client.query("select weft.quote_review_bind($1,$2,1,1) as turn", [
            start.turn,
            upload,
          ])
        ).rows[0].turn as string,
    );
    await recordPair(ctx, turn, { left: print, right: sheet.sha256.toString("hex") });
    const summary = await paperCommand(ctx, "next", turn);
    return async () => {
      try {
        await finishPaperReview(ctx, summary.turn, print, true);
      } catch (error) {
        await withCompany(runtime, companyId, (client) =>
          client.query("select weft.file_upload_drop($1)", [upload]),
        );
        throw error;
      }
    };
  } catch (error) {
    refusal(error);
  } finally {
    await unlinkQuiet(sheet.tempPath);
  }
}

export async function acceptQuoteFixture(...args: Parameters<typeof preparePaperFixture>) {
  const finish = await preparePaperFixture(...args);
  await finish();
}

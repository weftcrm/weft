// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import {
  checkOrder,
  confirmPluginDocument,
  documentList,
  documentSettings,
  originalDocument,
  previewPluginDocument,
  previewProductionSheet,
  previewSupplierSheet,
  requireSeenTrimmed,
  revokeQuoteShare,
  saveDocumentSettings,
  shareSupplierSheet,
  UnseenTextError,
  verifyDocumentCase,
  withdrawOrderCheck,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { requestLocale } from "../../i18n/request";
import { instanceCompanyId } from "../../lib/company";
import { businessPool, pluginHostPool } from "../../lib/database";
import { refuseRestricted, requirePerson } from "../../lib/visitor";

export type DocumentState = {
  id?: string;
  pdf?: string;
  excluded?: string[];
  reference?: string;
  supplier?: string;
  url?: string;
  message?: string;
  pendingIssue?: boolean;
};
export async function documentAction(_: DocumentState, data: FormData): Promise<DocumentState> {
  const h = await headers();
  await refuseRestricted(h);
  const actor = await requirePerson(h);
  const pool = businessPool(),
    companyId = instanceCompanyId(),
    lang = await requestLocale();
  const it = lang === "it";
  const quote = String(data.get("quote")),
    id = String(data.get("id")),
    mode = data.get("mode");
  let noted = "";
  try {
    if (!pool || !companyId) throw Error();
    const client = { pool, companyId, actor };
    if (mode === "settings") {
      const generation = String(data.get("generation"));
      const selected = (await documentSettings(client)).available.find(
        (p) => p.generation === generation,
      );
      if (
        generation &&
        (!selected || ((selected.rows?.length || selected.numbers) && !data.has("approve")))
      )
        throw Error();
      const suppliers = [
        ...new Set(
          String(data.get("suppliers") ?? "")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
      await saveDocumentSettings(
        client,
        selected
          ? {
              plugin: selected.plugin,
              generation,
              suppliers,
              company: Object.fromEntries(
                ["company", "address", "privacyEmail", "bank"].map((k) => [
                  k,
                  String(data.get(k) ?? "").trim(),
                ]),
              ),
            }
          : {},
      );
      revalidatePath("/vendite/share");
      return { message: it ? "Impostazioni salvate." : "Settings saved." };
    }
    if (mode === "verify") {
      const { fiscal } = await documentList(client, quote);
      if (!data.has("approve") || !fiscal || fiscal.revision !== data.get("order")) throw Error();
      await verifyDocumentCase(
        client,
        quote,
        fiscal.revision,
        Object.fromEntries(
          fiscal.labels.map((label, i) => [label, String(data.get("identifier" + i) ?? "").trim()]),
        ),
      );
      revalidatePath("/vendite/quotes/" + quote);
      return { message: it ? "Verifica registrata." : "Review saved." };
    }
    if (mode === "check") {
      const { production } = await documentList(client, quote);
      if (!production || !data.has("approve")) throw Error();
      await checkOrder(client, quote, {
        order: String(data.get("order")),
        after: String(data.get("after") ?? "") || null,
        notes: production.parts.flatMap(({ line, part, position, name }, i) => {
          // The words of the label of its field.
          noted =
            part === null ? `${position}` : `${position} · ${name?.[it ? "it" : "en"] ?? part}`;
          const typed = String(data.get("note" + i) ?? "");
          const text = requireSeenTrimmed(typed, "note").replace(/ +/g, " ");
          return text ? [{ line, part, text }] : [];
        }),
      });
      revalidatePath("/vendite/quotes/" + quote);
      return { message: it ? "Verifica del negozio registrata." : "Check of the shop saved." };
    }
    if (mode === "uncheck") {
      await withdrawOrderCheck(client, quote, id);
      revalidatePath("/vendite/quotes/" + quote);
      return { message: it ? "Verifica ritirata." : "Check withdrawn." };
    }
    if (mode === "original")
      return originalDocument(client, quote, id).then(
        (original) => ({ ...original, id }),
        () => ({ message: it ? "Documento non disponibile." : "Document unavailable." }),
      );
    const supplier = data.has("line");
    if (mode === "confirm") {
      const result = await confirmPluginDocument(client, quote, id, supplier);
      revalidatePath("/vendite/quotes/" + quote);
      return { ...result, message: it ? "Documento emesso." : "Document issued." };
    }
    if (mode === "revoke") {
      await revokeQuoteShare(pool, companyId, actor, quote);
      revalidatePath("/vendite/quotes/" + quote);
      return { message: it ? "Link revocati." : "Links revoked." };
    }
    if (mode === "link") {
      const result = await shareSupplierSheet(client, quote, id);
      revalidatePath("/vendite/quotes/" + quote);
      return { ...result, message: it ? "Link creato." : "Link created." };
    }
    const jobs = pluginHostPool();
    if (jobs && mode === "supplier") {
      const code = String(data.get("supplier"));
      return {
        ...(await previewSupplierSheet(client, jobs, quote, lang, {
          orderId: String(data.get("order")),
          shopCheck: id,
          shopLine: String(data.get("shopLine")),
          supplier: code,
        })),
        supplier: code,
        pendingIssue: true,
      };
    }
    if (jobs && mode === "production")
      return {
        ...(await previewProductionSheet(client, jobs, quote, lang, {
          orderId: String(data.get("order")),
          check: id,
        })),
        pendingIssue: true,
      };
    if (!jobs || mode !== "preview") throw Error();
    return {
      ...(await previewPluginDocument(
        client,
        jobs,
        quote,
        lang,
        supplier
          ? { line: String(data.get("line")), supplier: String(data.get("supplier")) }
          : { orderId: String(data.get("order")) },
      )),
      ...(supplier ? { supplier: String(data.get("supplier")) } : {}),
      pendingIssue: true,
    };
  } catch (error) {
    if (error instanceof UnseenTextError)
      return {
        message: it
          ? `La nota per la riga ${noted} ha un carattere che non si vede. La verifica non è registrata. Riscrivi la nota a mano, senza incollarla.`
          : `The note for line ${noted} has a character that nobody can see. The check is not saved. Type the note again by hand, without pasting it.`,
      };
    const reason = error instanceof Error ? error.message : "";
    if (reason === "document limit")
      return {
        message: it
          ? "Documento troppo grande. Nessuna riga è stata tagliata."
          : "Document too large. No rows were cut.",
      };
    if (reason === "unverified case")
      return {
        message: it
          ? "Verifica il caso fiscale prima di emettere il documento."
          : "Verify the tax case before issue.",
      };
    const code = (error as { code?: string } | null)?.code;
    if (code === "P3941" && ["check", "production", "confirm"].includes(String(mode)))
      return {
        message: it
          ? "Completa prima le parti aperte per la produzione."
          : "Complete the parts that are open for production first.",
      };
    if (reason === "the check changed" || (code === "23505" && mode === "confirm"))
      return {
        message: it
          ? "L’ordine o la verifica è cambiato nel frattempo. Ricarica la pagina."
          : "The order or the check changed in the meantime. Load the page again.",
      };
    if (reason === "invalid note" || reason === "unprintable note")
      return {
        message: it
          ? "Una nota è troppo lunga o ha un carattere che non si può stampare. La verifica non è registrata."
          : "A note is too long or has a character that cannot be printed. The check is not saved.",
      };
    // The page of the order names the parts. This message says only why nothing was made.
    if (code === "P3941")
      return {
        message: it
          ? "Il documento per il fornitore aspetta: una parte della riga è ancora da completare sull’ordine."
          : "The supplier document waits: a part of the line is still to complete on the order.",
      };
    if (reason === "stale document")
      return { message: it ? "Apri la revisione più recente." : "Open the latest revision." };
    if (
      reason === "incomplete document" ||
      reason === "missing sheet" ||
      reason === "missing identifiers"
    )
      return { message: it ? "Dati del documento incompleti." : "Document data incomplete." };
    return { message: it ? "Documento non disponibile." : "Document unavailable." };
  }
}

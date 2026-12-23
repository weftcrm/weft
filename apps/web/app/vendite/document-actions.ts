// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import {
  confirmPluginDocument,
  originalDocument,
  previewPluginDocument,
  revokeQuoteShare,
  saveDocumentSettings,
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
  try {
    if (!pool || !companyId) throw Error();
    const client = { pool, companyId, actor };
    if (mode === "settings") {
      await saveDocumentSettings(client, JSON.parse(String(data.get("settings"))));
      revalidatePath("/vendite/share");
      return { message: it ? "Impostazioni salvate." : "Settings saved." };
    }
    if (mode === "original")
      return originalDocument(client, quote, id).catch(() => ({
        message: it ? "Documento non disponibile." : "Document unavailable.",
      }));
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
    const jobs = pluginHostPool();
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
      pendingIssue: true,
    };
  } catch (error) {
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
    if (reason === "stale document")
      return { message: it ? "Apri la revisione più recente." : "Open the latest revision." };
    if (reason === "incomplete document")
      return { message: it ? "Dati del documento incompleti." : "Document data incomplete." };
    return { message: it ? "Documento non disponibile." : "Document unavailable." };
  }
}

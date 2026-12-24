// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import {
  confirmPluginDocument,
  documentList,
  documentSettings,
  documentStillReadable,
  originalDocument,
  previewPluginDocument,
  revokeQuoteShare,
  saveDocumentSettings,
  verifyDocumentCase,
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
  try {
    if (!pool || !companyId) throw Error();
    const client = { pool, companyId, actor };
    if (mode === "settings") {
      const generation = String(data.get("generation"));
      const selected = (await documentSettings(client)).available.find(
        (p) => p.generation === generation,
      );
      if (generation && (!selected || (selected.rows?.length && !data.has("approve"))))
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
      ...(supplier ? { supplier: String(data.get("supplier")) } : {}),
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
    if (
      reason === "incomplete document" ||
      reason === "missing sheet" ||
      reason === "missing identifiers"
    )
      return { message: it ? "Dati del documento incompleti." : "Document data incomplete." };
    return { message: it ? "Documento non disponibile." : "Document unavailable." };
  }
}

/** Whether an open page may keep the document it shows. A failure is not a refusal. */
export async function documentStillOpen(quote: string, id: string): Promise<boolean> {
  const h = await headers();
  await refuseRestricted(h);
  const actor = await requirePerson(h);
  const pool = businessPool(),
    companyId = instanceCompanyId();
  if (!pool || !companyId) throw Error("unavailable");
  const open = await documentStillReadable({ pool, companyId, actor }, quote, id);
  if (!open) revalidatePath("/vendite/quotes/" + quote);
  return open;
}

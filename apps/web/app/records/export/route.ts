// SPDX-License-Identifier: AGPL-3.0-only
import {
  contactRelationCursor,
  documentName,
  type ExportedHolder,
  type ExportedPluginType,
  personRights,
  recordedSale,
} from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import { type MessageKey, type Translate, translator } from "../../../i18n/translate";
import { historyContext } from "../../../lib/history";
import { type HeldDocument, readableText, readableTypes } from "../../../lib/person-export";
import { localeOf } from "../../../lib/refusal";
import { viewer } from "../../contacts/read";

interface HeldSale {
  authorNotRecorded?: true;
  document: { number?: string; label?: string; money?: { taxesNotRecorded?: true } | null };
}

/** What an imported document leaves open is said in words, so nobody reads it as a zero. */
function readableSale(held: HeldSale, locale: Locale, t: Translate) {
  const sale = recordedSale(held);
  const { label, money } = sale.document;
  return {
    ...sale,
    ...(label ? { name: documentName({ label }, locale) } : {}),
    ...(sale.authorNotRecorded ? { author: t("record.author.notRecorded") } : {}),
    ...(money?.taxesNotRecorded ? { taxes: t("record.taxes.notRecorded") } : {}),
  };
}

interface HeldPayment {
  kind: string;
  means?: string | null;
  dateNotRecorded?: true;
  authorNotRecorded?: true;
}
const BALANCE_WORDS: Record<string, MessageKey> = {
  unverified: "payment.unverified",
  confirmation: "payment.confirmation",
  withdrawal: "payment.withdrawal",
};

/** What nobody knows of an imported payment, and the words on a balance, as the page says them. */
function readablePayment(held: HeldPayment, t: Translate) {
  const words = BALANCE_WORDS[held.kind];
  return {
    ...held,
    ...(words ? { balance: t(words) } : {}),
    ...(held.dateNotRecorded ? { day: t("payment.date.notKnown") } : {}),
    ...(held.means === null && (held.kind === "receipt" || held.kind === "reversal")
      ? { how: t("payment.means.none") }
      : {}),
    ...(held.authorNotRecorded ? { author: t("record.author.notRecorded") } : {}),
  };
}

export async function GET(request: Request) {
  const person = await viewer();
  const context = historyContext();
  const query = new URL(request.url).searchParams;
  const subject = contactRelationCursor(query.get("subject"));
  const result =
    person && context && subject
      ? await personRights(context.pool, context.companyId, person, subject, "export")
      : null;
  const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
  if (!result) return new Response(null, { status: 404, headers });
  const { omitted, checking, timeZone, ...data } = {
    omitted: false,
    checking: false,
    // A database one version older does not say the zone, and each time in the file names its own.
    timeZone: "UTC",
    ...result,
  };
  const locale = localeOf(request.headers);
  const t = translator(locale);
  const held = "data" in data ? (data.data as Record<string, unknown>) : {};
  const given = held.plugins as ExportedPluginType[] | null | undefined;
  const notices = [omitted && t("rights.omitted"), checking && t("rights.checking")];
  const plugins = given ? readableTypes(given, locale, timeZone, t) : null;
  if (query.get("format") === "txt") {
    const { name } = held.contact as { name: string };
    const notice = [result.review && t("rights.copy.review"), ...notices].filter(Boolean);
    const text = readableText(
      name,
      {
        types: plugins,
        documents: (held.personalDocuments ?? []) as HeldDocument[],
        holders: (held.holders ?? null) as ExportedHolder[] | null,
      },
      notice.join("\n"),
      locale,
      timeZone,
      t,
    );
    return new Response(text, {
      headers: {
        ...headers,
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": 'attachment; filename="personal-data.txt"',
      },
    });
  }
  if (given) held.plugins = plugins;
  for (const key of ["quotes", "orders"] as const) {
    const rows = held[key] as
      | { mode?: string; document?: { tax?: { mode?: string } } }[]
      | undefined;
    if (rows)
      held[key] = rows.map((row) =>
        (key === "quotes" ? row.mode : row.document?.tax?.mode) === "included_only"
          ? { ...row, taxes: t("catalog.tax.included") }
          : row,
      );
  }
  const sales = held.salesRevisions as HeldSale[] | null | undefined;
  if (sales) held.salesRevisions = sales.map((sale) => readableSale(sale, locale, t));
  const originals = held.originals as { authorNotRecorded?: true }[] | null | undefined;
  if (originals)
    held.originals = originals.map((file) =>
      file.authorNotRecorded ? { ...file, author: t("record.author.notRecorded") } : file,
    );
  const payments = held.payments as HeldPayment[] | null | undefined;
  if (payments) held.payments = payments.map((payment) => readablePayment(payment, t));
  const notice = [...notices, given === null && t("rights.copy.older")].filter(Boolean).join(" ");
  return Response.json(notice ? { notice, ...data } : data, {
    headers: { ...headers, "Content-Disposition": 'attachment; filename="personal-data.json"' },
  });
}

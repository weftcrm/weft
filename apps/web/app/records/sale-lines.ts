// SPDX-License-Identifier: AGPL-3.0-only
import { quoteDocumentOf } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { type MessageKey, translator } from "../../i18n/translate";
import { formatMinor } from "../../lib/money";

type Row = Record<string, unknown>;
function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}
const rows = (value: unknown) => (Array.isArray(value) ? value.map(row) : []);
const text = (value: unknown) => (typeof value === "string" ? value : "");
const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");

// Return only display text. In particular, keep the snapshots, signer and raw payment input on the server.
export function saleLines(sale: Row, locale: Locale) {
  const t = translator(locale);
  const day = (value: unknown) => {
    const at = text(value);
    // Instants use the time zone of the server, as elsewhere on the page. Plain dates stay as written.
    const date = /^\d{4}-\d\d-\d\dT/.test(at)
      ? new Intl.DateTimeFormat("sv-SE", { dateStyle: "short" }).format(new Date(at))
      : at.slice(0, 10);
    return locale === "it" ? date.split("-").reverse().join("/") : date;
  };
  const amount = (value: unknown, currency: string) =>
    /^-?\d+$/.test(text(value))
      ? `${formatMinor(BigInt(text(value)), locale)} ${currency}`.trim()
      : t("rights.noAmount");
  const lines: string[] = [];
  if (sale.kind === "sale")
    lines.push(
      join(
        text(sale.number),
        text(sale.title),
        sale.acceptedAt ? join(t("rights.accepted"), day(sale.acceptedAt)) : "",
      ),
    );
  const currencies = new Set<string>();
  for (const revision of [...rows(sale.orders), ...rows(sale.revisions)]) {
    const doc = row(revision.document ?? row(revision.payload).document);
    const money = row(doc.money);
    const total =
      sale.kind === "sale"
        ? quoteDocumentOf(doc).totals?.payableMinor.toString()
        : money.payableMinor;
    const currency = text(
      money.currency ?? row(doc.tax).currency ?? row(revision.taxSnapshot).currency,
    );
    if (currency) currencies.add(currency);
    lines.push(
      join(
        text(revision.number ?? revision.label ?? doc.number),
        t("quotes.revision.short", { n: Number(revision.revision) }),
        day(doc.date ?? revision.createdAt),
        text(doc.title),
        total == null ? t("rights.noAmount") : `${t("quotes.total")} ${amount(total, currency)}`,
      ),
    );
    for (const line of rows(doc.lines)) {
      const price = row(line.money).grossMinor;
      lines.push(join(text(line.printable ?? line.text), price ? amount(price, currency) : ""));
    }
  }
  // Imported revisions may disagree on currency. Never attach the last one to every payment.
  const currency = currencies.size === 1 ? ([...currencies][0] ?? "") : "";
  for (const payment of rows(sale.payments)) {
    const input = row(payment.input);
    const kind = text(payment.kind);
    const movement = kind === "receipt" || kind === "reversal";
    // A confirmation records both the amount already paid and the increment in the ledger.
    const value =
      kind === "confirmation" ? input.paid : kind === "withdrawal" ? null : payment.amount;
    lines.push(
      join(
        t(`payment.${kind}` as MessageKey) || t("payment.operation"),
        movement ? day(input.paidOn) || t("payment.date.notKnown") : day(payment.at),
        value != null ? amount(value, currency) : "",
        kind === "confirmation" && input.paidOn
          ? t("payment.confirmation.paidOn", { date: day(input.paidOn) })
          : "",
        movement
          ? t(`payment.means.${text(input.means)}` as MessageKey) || t("payment.means.none")
          : "",
      ),
    );
  }
  const cancellation = row(sale.cancellation);
  if (cancellation.at)
    lines.push(join(t("rights.cancelled"), day(cancellation.at), text(cancellation.reason)));
  const cases = rows(sale.afterSales);
  if (!cases.some((entry) => entry.kind === "delivery")) lines.push(t("rights.noDelivery"));
  for (const entry of cases) {
    lines.push(
      join(
        t(entry.kind === "delivery" ? "rights.delivery" : "rights.ticket"),
        text(entry.detail),
        t(`rights.${text(entry.state)}` as MessageKey),
        day(rows(entry.history).at(-1)?.at),
      ),
    );
  }
  return lines.filter(Boolean);
}

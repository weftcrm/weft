// SPDX-License-Identifier: AGPL-3.0-only

import {
  documentName,
  lineFlows,
  listSalesRevisions,
  readOrderCancellation,
  readPayments,
  readSalesRevision,
  type SalesSummary,
  salesPrintInput,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool, pluginHostPool } from "../../../lib/database";
import { formatMinor } from "../../../lib/money";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { viewer } from "../../contacts/read";
import { FlowDialog } from "../../plugins/flow-dialog";
import { createQuoteAction } from "./actions";
import { quotesWhenReady } from "./available";
import { CancelOrder, OrderCancelled } from "./cancel-order";
import { Payments } from "./payments";
import { DocumentDiscount } from "./section";
import { QuoteTable } from "./view";

export const dynamic = "force-dynamic";

const CODES = [
  "created",
  "cancelled_order",
  "order_cancel_cancelled",
  "order_cancel_none",
  "order_cancel_delivered",
  "added",
  "removed",
  "invalid",
  "invisible_title",
  "invisible_discount",
  "denied",
  "sales_off",
  "tax_required",
  "number_taken",
  "unavailable",
] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function notice(value: string | undefined): (typeof CODES)[number] | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("quotes.title")} · Weft` };
}

export default async function QuotesPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const locale = await requestLocale();
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const query = await searchParams;
  const code = notice(one(query?.code));
  const view = one(query?.view) === "contact" ? "contact" : "all";
  const askedContact = one(query?.contact);
  const filter = askedContact !== undefined && UUID.test(askedContact) ? askedContact : "";
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const loaded = ready
    ? await quotesWhenReady(
        pool,
        companyId,
        person,
        view === "contact" && filter !== "" ? filter : null,
      )
    : {
        quotes: [],
        deals: [],
        canCreate: false,
        rule: null,
        includedOnly: false,
        canRead: false,
        writable: false,
      };
  const back = (
    <a className="back" href="/vendite">
      <Icon name="arrow-left" size={15} />
      {t("catalog.back")}
    </a>
  );
  if (loaded === null) {
    return (
      <Room variant="editor" title={t("quotes.title")} intro={t("quotes.intro")} before={back}>
        <p className="form__error" role="status">
          {t("quotes.notice.unavailable")}
        </p>
      </Room>
    );
  }
  if (ready && !loaded.canRead) {
    return (
      <Room variant="editor" title={t("quotes.title")} intro={t("quotes.intro")} before={back}>
        <p className="form__error" role="status">
          {t("quotes.unread")}
        </p>
      </Room>
    );
  }
  const number = one(query?.number)?.trim().slice(0, 120) || undefined;
  const afterNumber = one(query?.after);
  const afterRevision = Number(one(query?.revision));
  const after =
    afterNumber && Number.isInteger(afterRevision) && afterRevision > 0 && afterRevision <= 9999
      ? {
          ...(one(query?.label) === "1"
            ? { number: null, label: afterNumber }
            : { number: afterNumber }),
          revision: afterRevision,
        }
      : undefined;
  const rows =
    ready && (view === "all" || filter)
      ? await listSalesRevisions(pool, companyId, person, view === "all" ? null : filter, {
          ...(number ? { number } : {}),
          ...(after ? { after } : {}),
        })
      : [];
  const history = rows.slice(0, 50);
  const last = history.at(-1);
  function historyLink(
    id?: string,
    cursor: Pick<SalesSummary, "number" | "label" | "revision"> | undefined = after,
  ) {
    const params = new URLSearchParams();
    if (id) params.set("history", id);
    if (view === "contact") {
      params.set("view", view);
      params.set("contact", filter);
    }
    if (number) params.set("number", number);
    if (cursor) {
      params.set("after", cursor.label ?? cursor.number ?? "");
      if (cursor.label) params.set("label", "1");
      params.set("revision", String(cursor.revision));
    }
    return `/vendite/quotes?${params.toString()}`;
  }
  const selected = history.find((item) => item.id === one(query?.history));
  const revision =
    ready && selected
      ? await readSalesRevision(pool, companyId, person, selected.id, { originals: true })
      : null;
  const payments =
    ready && selected && revision ? await readPayments(pool, companyId, person, selected.id) : null;
  const cancellation =
    ready && loaded.writable && selected?.kind === "order" && payments && !payments.cancelled
      ? await readOrderCancellation(pool, companyId, person, selected.id)
      : null;
  const host = pluginHostPool();
  const flows =
    ready && host && revision?.kind === "quote"
      ? await lineFlows(pool, host, companyId, person).catch(() => [])
      : [];
  const preview = revision ? salesPrintInput(revision, locale) : null;
  const key: MessageKey | undefined = code ? `quotes.notice.${code}` : undefined;
  const bad =
    code?.startsWith("order_cancel_") ||
    code === "tax_required" ||
    code === "number_taken" ||
    code === "invalid" ||
    code?.startsWith("invisible_") ||
    code === "denied" ||
    code === "sales_off" ||
    code === "unavailable";
  const allHref = "/vendite/quotes";
  const contactHref =
    filter === ""
      ? "/vendite/quotes?view=contact"
      : `/vendite/quotes?view=contact&contact=${filter}`;
  return (
    <Room variant="editor" title={t("quotes.title")} intro={t("quotes.intro")} before={back}>
      {key ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(key)}
        </p>
      ) : null}
      <nav aria-label={t("quotes.title")}>
        <ul className="contacts__views">
          <li>
            <a href={allHref} aria-current={view === "all" ? "page" : undefined}>
              {t("quotes.all")}
            </a>
          </li>
          <li>
            <a href={contactHref} aria-current={view === "contact" ? "page" : undefined}>
              {t("quotes.contactView")}
            </a>
          </li>
        </ul>
      </nav>
      {loaded.writable ? null : (
        <p className="form__notice" data-quotes="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      {loaded.quotes.length === 0 ? <p className="room__text">{t("quotes.empty")}</p> : null}
      <QuoteTable t={t} locale={locale} quotes={loaded.quotes} />
      {history.length > 0 || number || after ? (
        <section aria-label={t("quotes.history")}>
          <h2>{t("quotes.history")}</h2>
          <form method="get" action={allHref} className="form">
            {view === "contact" ? (
              <>
                <input type="hidden" name="view" value="contact" />
                <input type="hidden" name="contact" value={filter} />
              </>
            ) : null}
            <Input
              autoComplete="off"
              name="number"
              label={t("quotes.history.number")}
              defaultValue={number ?? ""}
              maxLength={120}
              required={false}
            />
            <button type="submit" className="button">
              {t("quotes.history.filter")}
            </button>
          </form>
          {history.length === 0 ? <p>{t("quotes.history.empty")}</p> : null}
          <ul className="list">
            {history.map((item) => (
              <li key={item.id} className="list__item">
                <a
                  className="list__title"
                  href={historyLink(item.id)}
                  aria-current={item.id === selected?.id ? "page" : undefined}
                >
                  {t(item.kind === "order" ? "quotes.history.order" : "quotes.history.quote")}{" "}
                  {documentName(item, locale)} ·{" "}
                  {t("quotes.revision.label", { n: String(item.revision) })}
                  {item.taxesNotRecorded ? ` · ${t("record.taxes.notRecorded")}` : null}
                </a>
              </li>
            ))}
          </ul>
          {rows.length > 50 && last ? (
            <a href={historyLink(undefined, last)}>{t("quotes.history.next")}</a>
          ) : null}
          {preview && selected ? (
            <article data-sales-preview="">
              <h3>
                {preview.title} · {preview.number} ·{" "}
                {t("quotes.revision.label", { n: String(preview.revision) })}
              </h3>
              <p>
                {preview.date} · {preview.contact}
                {revision?.authorNotRecorded ? ` · ${t("record.author.notRecorded")}` : null}
              </p>
              <ol>
                {preview.lines.map((line, i) => (
                  <li key={revision?.document.lines[i]?.id}>
                    {flows
                      .filter((f) =>
                        revision?.document.lines[i]?.extensions.some(
                          (x) => x.schema === f.content.flow?.extension,
                        ),
                      )
                      .map((f) => (
                        <FlowDialog
                          key={f.pluginId + f.lineKind}
                          pluginId={f.pluginId}
                          generation={f.generation}
                          content={f.content}
                          locale={locale}
                          target={{
                            slot: "sales.quote.line",
                            historical: true,
                            quote: selected.id,
                            line: revision?.document.lines[i]?.id,
                            revision: preview.revision,
                            lineKind: f.lineKind,
                          }}
                        />
                      ))}
                    {line.quantity} ×{" "}
                    <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                      {line.text}
                    </span>
                    {line.money ? (
                      <>
                        {" "}
                        · {formatMinor(line.money.grossMinor, locale)} {preview.money?.currency}
                      </>
                    ) : null}
                  </li>
                ))}
              </ol>
              {preview.money ? (
                <p>
                  <strong>
                    {t("quotes.history.total")} {formatMinor(preview.money.payableMinor, locale)}{" "}
                    {preview.money.currency}
                  </strong>
                </p>
              ) : null}
              {preview.untaxed ? (
                <p>
                  <strong>
                    {t("quotes.history.total")} {formatMinor(preview.untaxed.payableMinor, locale)}{" "}
                    {preview.untaxed.currency}
                  </strong>{" "}
                  · {t("record.taxes.notRecorded")}
                </p>
              ) : null}
              {revision?.originals?.length ? (
                <section>
                  <h4>{t("quotes.history.originals")}</h4>
                  <ul className="list">
                    {revision.originals.map((file) => (
                      <li key={file.id} className="list__item">
                        <form action="/files/c/download" method="post">
                          <input type="hidden" name="contact" value="sale" />
                          <input type="hidden" name="revision" value={selected.id} />
                          <input type="hidden" name="file" value={file.id} />
                          <button type="submit" className="button">
                            {t("contacts.files.download.submit")} · {file.name}
                          </button>{" "}
                          {t("quotes.revision.label", { n: String(file.revision) })} ·{" "}
                          {new Date(file.date).toLocaleDateString(locale, { timeZone: "UTC" })} ·{" "}
                          {file.authorNotRecorded ? t("record.author.notRecorded") : file.author}
                        </form>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
              {payments?.cancellation ? (
                <OrderCancelled
                  t={t}
                  locale={locale}
                  cancelled={payments.cancellation}
                  net={payments.net}
                  currency={payments.currency}
                />
              ) : cancellation ? (
                <CancelOrder
                  t={t}
                  locale={locale}
                  quote={selected.id}
                  asked={cancellation}
                  number={selected.number ?? selected.label ?? ""}
                />
              ) : null}
              <Payments
                view={payments}
                item={selected.id}
                t={t}
                locale={locale}
                writable={loaded.writable}
              />
              {selected.kind === "order" ? <p>{t("quotes.history.orderPdf")}</p> : null}
              <form action="/vendite/quotes/print" method="post">
                <input type="hidden" name="history" value={selected.id} />
                <button type="submit" className="button">
                  {t("quotes.history.copy")}
                </button>
              </form>
            </article>
          ) : null}
        </section>
      ) : null}
      {loaded.writable && (view === "all" || filter === "") ? (
        <p className="deal-footnote">{t("quotes.addFromContact")}</p>
      ) : null}
      {view === "contact" && filter !== "" && loaded.canCreate ? (
        <form className="form" action={createQuoteAction} data-quick-submit="">
          <input type="hidden" name="from" value="list" />
          <input type="hidden" name="view" value="contact" />
          <input type="hidden" name="contact" value={filter} />
          <Input
            name="title"
            label={t("quotes.titleField")}
            error={code === "invisible_title" ? t("field.unseen") : undefined}
            autoComplete="off"
            maxLength={80}
          />
          <DocumentDiscount
            t={t}
            rule={loaded.rule}
            includedOnly={loaded.includedOnly}
            error={code === "invisible_discount" ? t("field.unseen") : undefined}
          />
          {loaded.deals.length > 0 ? (
            <Select
              name="deal"
              label={t("quotes.deal.field")}
              options={[
                { value: "", label: t("quotes.deal.none") },
                ...loaded.deals.map((deal) => ({ value: deal.id, label: deal.title })),
              ]}
              required={false}
            />
          ) : null}
          <Submit label={t("quotes.create")} primary />
        </form>
      ) : null}
    </Room>
  );
}

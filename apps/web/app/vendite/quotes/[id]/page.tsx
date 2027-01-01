// SPDX-License-Identifier: AGPL-3.0-only
import "./quote.css";
import {
  CatalogDeniedError,
  documentList,
  lineFlows,
  listLetterMailTargets,
  listPriceLists,
  listPrices,
  listProducts,
  listQuotePrints,
  listShareFreeTexts,
  listSurcharges,
  listVariants,
  type QuotePrint,
  quotePrintGlyphs,
  quotePrintRow,
  quotePrintTexts,
  readOrder,
  readOrderCancellation,
  readOrderProduction,
  readPayments,
  readQuoteEmailView,
  readQuoteLetter,
  readQuoteShare,
  type SignatureCandidate,
  signatureEvidence,
  signatureOptions,
  signedPrintChoices,
  signedSheet,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../../i18n/request";
import type { MessageKey } from "../../../../i18n/translate";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { historyFor } from "../../../../lib/history";
import { parseFill } from "../../../../lib/production-fill";
import { Icon } from "../../../../ui/icon";
import { Room } from "../../../../ui/room";
import { Submit } from "../../../../ui/submit";
import { viewer } from "../../../contacts/read";
import { HistorySection } from "../../../history/section";
import { Documents } from "../../documents";
import { PrintView } from "../../print-view";
import {
  cancelQuoteAction,
  createOrderAction,
  printQuoteAction,
  reviseQuoteAction,
} from "../actions";
import { linePricesWhenReady, quoteDraftWhenReady } from "../available";
import { CancelOrder, OrderCancelled } from "../cancel-order";
import { Payments } from "../payments";
import { ProductionNotice, ProductionParts } from "../production";
import { QuoteLines, quoteLabel } from "../view";
import { QuoteLetterShare } from "./letter-share";
import { PrintChoices, PrintConfirmation } from "./print-choices";
import { QuoteEmailSection } from "./quote-email";
import { SignForm, type SignText } from "./sign";

export const dynamic = "force-dynamic";

const CODES = [
  "created",
  "revised",
  "cancelled",
  "accepted",
  "ordered",
  "amended",
  "order_invalid",
  "order_denied",
  "order_tax_required",
  "order_unavailable",
  "order_number_taken",
  "order_sales_off",
  "cancelled_order",
  "order_cancel_cancelled",
  "order_cancel_delivered",
  "order_cancel_none",
  "sheet",
  "choose_print",
  "reprint_required",
  "missing_texts",
  "empty",
  "no_totals",
  "added",
  "priced",
  "price_zero",
  "price_text",
  "price_held",
  "discounted",
  "discount_over",
  "discount_whole",
  "discount_line_over",
  "discount_mixed",
  "discount_rule",
  "discount_rounding",
  "discount_zero",
  "proposed",
  "removed",
  "printed",
  "unprintable",
  "invalid",
  "invisible_line",
  "invisible_price",
  "invisible_discount",
  "invisible_pay",
  "invisible_confirmed",
  "denied",
  "sales_off",
  "tax_required",
  "number_taken",
  "unavailable",
  "letter_saved",
  "letter_changed",
  "letter_sent",
  "letter_uncertain",
  "letter_thread",
  "letter_prepare",
  "letter_recipient",
  "letter_refused",
  "letter_closed",
  "email_sent",
  "email_uncertain",
  "email_queued",
  "email_not_sent",
  "email_handed_over",
  "email_bounced",
  "email_already_sent",
  "email_superseded",
  "email_cancelled",
  "email_erased",
  "email_not_published",
  "email_no_mailbox",
  "email_recipient",
  "email_refused",
  "email_too_large",
  "email_mail_off",
  "share_text",
  "share_revoked",
  "share_field",
  "line_open",
  "line_withdrawn",
  "line_size_required",
  "line_size_outside",
  "line_standard_missing",
  "line_surcharge_missing",
  "line_price_overflow",
  "line_price_missing",
  "line_price_withdrawn",
  "line_summary_changed",
  "line_proposal",
  "line_plugin_off",
  "line_plugin_damaged",
  "line_plugin_changed",
  "line_article",
  "line_refused",
  "line_tax_mode",
  "line_tax_included",
  "line_altered",
  "line_list_price",
  "line_production",
  "line_order_changed",
  "line_quote_changed",
  "line_held",
  "line_confirmation_date",
  "part_completed",
  "part_filled",
  "part_refused",
] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function notice(value: string | undefined): (typeof CODES)[number] | undefined {
  return CODES.find((code) => code === value);
}

type Translate = Awaited<ReturnType<typeof requestTranslator>>;

const SIGN_REASONS = [
  "denied",
  "sales_off",
  "contact",
  "state",
  "totals",
  "lines",
  "rights",
  "signer",
  "minor",
  "phone",
  "adult",
  "sms_off",
  "sms_template",
  "sms_country",
  "changed",
  "code",
  "expired",
  "print",
  "missing_texts",
  "none",
] as const;

function signText(t: Translate, candidates: SignatureCandidate[]): SignText {
  return {
    signer: t("quotes.sign.signer"),
    phone: t("quotes.sign.phone"),
    phoneHint: t("quotes.sign.phone.hint"),
    language: t("quotes.sign.language"),
    italian: t("quotes.sign.language.it"),
    english: t("quotes.sign.language.en"),
    adult: t("quotes.sign.adult"),
    adultHint: t("quotes.sign.adult.hint"),
    start: t("quotes.sign.start"),
    failed: t("quotes.sign.failed", { reason: "{reason}" }),
    names: Object.fromEntries(
      candidates.map((c) => [
        c.id,
        c.problem !== null || c.phones.length === 0
          ? t("quotes.sign.signer.refused", { name: c.name })
          : c.quoteContact
            ? t("quotes.sign.signer.contact", { name: c.name })
            : c.name,
      ]),
    ),
    phones: Object.fromEntries(
      candidates.flatMap((c) =>
        c.phones.map((p) => [
          p.id,
          t("quotes.sign.phone.ending", { name: c.name, last4: p.last4 }),
        ]),
      ),
    ),
    reasons: Object.fromEntries(
      SIGN_REASONS.map((reason) => [reason, t(`quotes.sign.reason.${reason}`)]),
    ),
  };
}

function instant(value: string, locale: string): string {
  return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-GB", {
    dateStyle: "long",
    timeStyle: "medium",
  }).format(new Date(value));
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("quotes.title")} · Weft` };
}

export default async function QuoteEditorPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const locale = await requestLocale();
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const query = await searchParams;
  const code = notice(one(query?.code));
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const draft = ready ? await quoteDraftWhenReady(pool, companyId, person, id) : null;
  const back = (
    <a className="back" href="/vendite/quotes">
      <Icon name="arrow-left" size={15} />
      {t("quotes.title")}
    </a>
  );
  if (!ready || draft === null) {
    return (
      <Room
        variant="editor"
        title={t("quotes.title")}
        intro={t("quotes.editor.intro")}
        before={back}
      >
        <p className="form__error" role="status">
          {t("quotes.notice.unavailable")}
        </p>
      </Room>
    );
  }
  if (draft.status === "denied") {
    return (
      <Room
        variant="editor"
        title={t("quotes.title")}
        intro={t("quotes.editor.intro")}
        before={back}
      >
        <p className="form__error" role="status">
          {t("quotes.unread")}
        </p>
      </Room>
    );
  }
  const { quote, document, kinds, writable, revisions } = draft;
  const payments = await readPayments(pool, companyId, person, id);
  const incomplete = !document.totals ? "no_totals" : document.lines.length === 0 ? "empty" : null;
  const latest = revisions[revisions.length - 1];
  const requestedOrder = one(query?.order);
  const order =
    quote.status === "accepted"
      ? await readOrder(pool, companyId, person, id, requestedOrder)
      : null;
  if (requestedOrder !== undefined && !order?.id) notFound();
  const prices =
    (quote.canEdit || (requestedOrder && order?.canEdit && order.categories != null)) &&
    document.tax
      ? (await priced(pool, companyId, person)).filter(
          (price) => document.tax?.mode !== "included_only" || price.vatIncluded,
        )
      : [];
  const linePrices = await linePricesWhenReady(pool, companyId, person, quote.id);
  const production = await readOrderProduction(pool, companyId, person, quote.id);
  const history = await historyFor(person, "quote", quote.id, one(query?.historyAfter));
  const sheet =
    quote.status === "accepted" ? await signedSheet(pool, companyId, person, quote.id) : undefined;
  const evidence =
    quote.status === "accepted" ? await signatureEvidence(pool, companyId, person, quote.id) : null;
  const signing =
    quote.canEdit && writable && !incomplete
      ? await signatureOptions(pool, companyId, person, quote.id)
      : null;
  const printTexts = await quotePrintTexts(pool, companyId, person, quote.id);
  function versionLabel(language: "en" | "it", purpose: "print" | "sign") {
    const pair = printTexts[language];
    return [
      pair.termsVersion && t("quotes.print.termsVersion", { version: pair.termsVersion }),
      pair.privacyVersion && t("quotes.print.privacyVersion", { version: pair.privacyVersion }),
      pair.missing &&
        t(purpose === "sign" ? "quotes.sign.reason.missing_texts" : "quotes.notice.missing_texts"),
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const pair = printTexts[locale];
  const printSections =
    (pair.privacy || pair.termsVersion) && !pair.missing ? (
      <div className="quote-print-texts">
        {pair.terms ? (
          <PrintedSection
            heading={t("printSettings.terms")}
            version={pair.termsVersion}
            body={pair.terms}
          />
        ) : null}
        {pair.privacy ? (
          <PrintedSection
            heading={t("printSettings.privacy")}
            version={pair.privacyVersion}
            body={pair.privacy}
          />
        ) : null}
      </div>
    ) : null;
  const choices =
    quote.canEdit && writable && !incomplete
      ? await signedPrintChoices(pool, companyId, person, quote.id)
      : [];
  const listed = choices.length
    ? choices
    : await listQuotePrints(pool, companyId, person, quote.id);
  const documents = await documentList({ pool, companyId, actor: person }, quote.id).catch(
    () => null,
  );
  const letter = await readQuoteLetter(pool, companyId, person, quote.id);
  const quoteEmail = await readQuoteEmailView(pool, companyId, person, quote.id);
  const share = await readQuoteShare(pool, companyId, person, quote.id);
  const free = await listShareFreeTexts(pool, companyId, person, quote.id);
  const mail = await listLetterMailTargets(pool, companyId, person, quote.id);
  // The print a call just returned leads the list, marked, wherever it was:
  // an earlier print of the same bytes may sit lower, or past the newest.
  const asked = one(query?.print);
  const named = asked
    ? (listed.find((print) => print.id === asked) ??
      (await quotePrintRow(pool, companyId, person, quote.id, asked)))
    : undefined;
  const prints = named ? [named, ...listed.filter((print) => print.id !== named.id)] : listed;
  // After the order is cancelled a letter that did not leave cannot be sent again.
  const ended = (code === "letter_refused" || code === "letter_closed") && order?.cancelled;
  const key: MessageKey | undefined = ended
    ? "quotes.notice.letter_order_cancelled"
    : code
      ? `quotes.notice.${code}`
      : undefined;
  // Which characters and fields, read from the quote, never from the address.
  const glyphs =
    code === "unprintable" && quote.status !== "accepted"
      ? await quotePrintGlyphs(pool, companyId, person, quote.id, locale)
      : undefined;
  const noticeValues = {
    line: one(query?.line)?.match(/^\d{1,4}$/)?.[0] ?? "",
    characters: glyphs ? glyphs.characters.slice(0, 20).join(" ") : "",
    fields: glyphs ? glyphs.fields.map((field) => t(`quotes.print.field.${field}`)).join(", ") : "",
  };
  const unseen =
    code?.match(/^invisible_(.+)$/)?.[1] ?? (code === "price_text" ? "line" : undefined);
  const wrong = unseen
    ? {
        field: unseen,
        at: one(query?.at),
        text: t(code === "price_text" ? "quotes.line.emoji" : "field.unseen"),
      }
    : undefined;
  const bad =
    code?.startsWith("order_") ||
    code?.startsWith("line_") ||
    code?.startsWith("price_") ||
    code?.startsWith("discount_") ||
    code?.startsWith("invisible_") ||
    code === "part_refused" ||
    code === "tax_required" ||
    code === "number_taken" ||
    code === "sheet" ||
    code === "choose_print" ||
    code === "reprint_required" ||
    code === "missing_texts" ||
    code === "empty" ||
    code === "no_totals" ||
    code === "invalid" ||
    code === "unprintable" ||
    code === "denied" ||
    code === "sales_off" ||
    code === "unavailable" ||
    code === "letter_uncertain" ||
    code === "letter_thread" ||
    code === "letter_recipient" ||
    code === "letter_refused" ||
    code === "letter_changed" ||
    code === "email_uncertain" ||
    code === "email_handed_over" ||
    code === "email_bounced" ||
    code === "email_superseded" ||
    code === "email_cancelled" ||
    code === "email_erased" ||
    code === "email_not_published" ||
    code === "email_no_mailbox" ||
    code === "email_recipient" ||
    code === "email_refused" ||
    code === "email_too_large" ||
    code === "email_mail_off" ||
    code === "share_field" ||
    code === "letter_prepare";
  if (requestedOrder && order?.id && order.document && order.number && order.revision) {
    const href = `/vendite/quotes/${id}`;
    const editable = writable && order.canEdit;
    const newest = Math.max(...order.revisions.map((item) => item.revision));
    // The latest revision stands for the order. An earlier one shows only what it was.
    const asked =
      writable && order.revision === newest
        ? await readOrderCancellation(pool, companyId, person, id)
        : null;
    return (
      <Room
        variant="editor"
        title={t("orders.title", { number: order.number })}
        intro={quote.title}
        before={
          <a className="back" href={href}>
            <Icon name="arrow-left" size={15} />
            {quoteLabel(t, quote)}
          </a>
        }
      >
        {key ? (
          <p className={bad ? "form__error" : "form__notice"} role="status">
            {t(key, noticeValues)}
          </p>
        ) : null}
        <p className="quote-heading" data-order-number={order.number}>
          <a href={`/contacts/${quote.contactId}`}>{quote.contactName}</a>
          <span>{t("quotes.revision.label", { n: String(order.revision) })}</span>
          {order.cancelled ? (
            <span className="quote-status quote-status--cancelled">
              {t("quotes.status.orderCancelled")}
            </span>
          ) : null}
        </p>
        {order.cancelled ? (
          <OrderCancelled
            t={t}
            locale={locale}
            cancelled={order.cancelled}
            net={payments?.net ?? null}
            currency={payments?.currency ?? null}
          />
        ) : null}
        {order.delivery ? (
          <p className="room__text" data-delivery="">
            {order.delivery.dueOn ? (
              <>
                {t("orders.delivery.due")}{" "}
                <time dateTime={order.delivery.dueOn}>
                  {new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(
                    new Date(order.delivery.dueOn),
                  )}
                </time>
              </>
            ) : (
              t("orders.delivery.waiting", { n: String(order.delivery.days) })
            )}
          </p>
        ) : null}
        {production ? (
          <ProductionParts
            t={t}
            locale={locale}
            quote={id}
            order={order.id}
            production={production}
            writable={writable}
            fill={parseFill(one(query?.fill))}
          />
        ) : null}
        {documents ? (
          <Documents
            list={documents}
            person={person.id}
            it={locale === "it"}
            order={order.id}
            quote={id}
          />
        ) : null}
        <Payments
          view={payments}
          item={id}
          order={order.id}
          t={t}
          locale={locale}
          writable={writable}
        />
        <PrintView label={t("sales.printView")} />
        {order.revisions.length > 1 ? (
          <nav className="quote-revisions" aria-label={t("quotes.revision.list")}>
            <span>{t("quotes.revision.list")}</span>
            <ul>
              {order.revisions.map((item) => (
                <li key={item.id}>
                  <a
                    href={`${href}?order=${item.id}`}
                    aria-current={item.id === order.id ? "page" : undefined}
                  >
                    {t("quotes.revision.label", { n: String(item.revision) })}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
        {!writable ? <p className="form__notice">{t("orders.off")}</p> : null}
        {editable ? (
          <p className="field__hint">
            {t(
              order.document.tax?.mode === "included_only" ? "orders.includedHint" : "orders.hint",
            )}
          </p>
        ) : null}
        <QuoteLines
          {...(wrong ? { wrong } : {})}
          t={t}
          locale={locale}
          quote={{ ...quote, canEdit: editable }}
          orderId={order.id}
          categories={order.categories}
          // The first revision is what was signed: nothing changed after it.
          document={
            order.revision > 1 ? order.document : { ...order.document, roundingRemoved: false }
          }
          linePrices={linePrices}
          kinds={kinds.filter((kind) => kind.itemRef === "text" || prices.length > 0)}
          prices={prices}
        />
        {printSections}
        {asked ? <CancelOrder t={t} locale={locale} quote={id} asked={asked} /> : null}
      </Room>
    );
  }
  const listHref = `/vendite/quotes?view=contact&contact=${quote.contactId}`;
  return (
    <Room variant="editor" title={quote.title} intro={t("quotes.editor.intro")} before={back}>
      {key && !(quote.canEdit && writable && code === incomplete) ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(key, noticeValues)}
        </p>
      ) : null}
      {quote.number ? (
        <p className="quote-heading" data-quote-number={quote.number}>
          <strong className="quote-number">{quote.number}</strong>
          <span>{t("quotes.revision.label", { n: String(quote.revision) })}</span>
          <span className={`quote-status quote-status--${quote.status}`}>
            {t(`quotes.status.${quote.status}`)}
          </span>
          {order?.cancelled ? (
            <span className="quote-status quote-status--cancelled">
              {t("quotes.status.orderCancelled")}
            </span>
          ) : null}
        </p>
      ) : null}
      <p className="room__text">
        <a href={`/contacts/${quote.contactId}`}>{quote.contactName}</a>
        {" · "}
        <a href={listHref}>{t("quotes.contactView")}</a>
      </p>
      {!writable && quote.status !== "accepted" && prints.length === 0 && !pair.missing ? (
        <PrintView label={t("sales.printView")} />
      ) : null}
      {order?.id && order.number ? (
        <p className="quote-actions">
          <a className="button button--primary" href={`/vendite/quotes/${id}?order=${order.id}`}>
            {t("orders.title", { number: order.number })}
          </a>
        </p>
      ) : order?.canEdit && writable ? (
        <form className="quote-actions" action={createOrderAction}>
          <input type="hidden" name="quote" value={id} />
          <Submit primary label={t("orders.create")} />
        </form>
      ) : null}
      {quote.status === "superseded" && latest && latest.id !== quote.id ? (
        <p className="form__notice" data-quote-superseded="">
          {t("quotes.revision.superseded")}{" "}
          <a href={`/vendite/quotes/${latest.id}`}>{quoteLabel(t, latest)}</a>
        </p>
      ) : null}
      {revisions.length > 1 ? (
        <nav aria-label={t("quotes.revision.list")} className="quote-revisions">
          <span>{t("quotes.revision.list")}</span>
          <ul>
            {revisions.map((item) => (
              <li key={item.id}>
                <a
                  href={`/vendite/quotes/${item.id}`}
                  aria-current={item.id === quote.id ? "page" : undefined}
                >
                  {t("quotes.revision.label", { n: String(item.revision) })}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
      {writable ? null : (
        <p className="form__notice" data-quotes="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      <QuoteLines
        flows={
          await (async () => {
            const host = pluginHostPool();
            return host ? lineFlows(pool, host, companyId, person).catch(() => []) : [];
          })()
        }
        t={t}
        quote={quote}
        locale={locale}
        document={document}
        askZero={code === "discount_zero"}
        {...(wrong ? { wrong } : {})}
        linePrices={linePrices}
        kinds={kinds.filter((kind) => kind.itemRef === "text" || prices.length > 0)}
        prices={prices}
      />
      <Payments view={payments} item={id} t={t} locale={locale} writable={writable} />
      {sheet ? (
        <section className="room__section" data-signed-sheet={sheet.sha256}>
          <h2 className="room__heading">{t("quotes.sheet")}</h2>
          <p className="field__hint">
            SHA-256 <code className="quote-number">{sheet.sha256}</code>
          </p>
          <form method="post" action="/vendite/quotes/print">
            <input type="hidden" name="quote" value={quote.id} />
            <input type="hidden" name="signed" value="1" />
            <button type="submit" className="button button--primary">
              <Icon name="file" size={15} />
              {t("quotes.sheet.download")}
            </button>
          </form>
        </section>
      ) : null}
      {evidence ? (
        <section className="room__section" data-signature={evidence.id}>
          <h2 className="room__heading">{t("quotes.signature.heading")}</h2>
          <p className="room__text">{t("quotes.signature.method")}</p>
          <dl className="quote-evidence">
            <dt>{t("quotes.signature.signer")}</dt>
            <dd>{evidence.signer}</dd>
            <dt>{t("quotes.signature.adult")}</dt>
            <dd>{evidence.adultConfirmedBy ?? "-"}</dd>
            <dt>{t("quotes.signature.phone")}</dt>
            <dd>{evidence.phone}</dd>
            <dt>{t("quotes.signature.sent")}</dt>
            <dd>{evidence.codeSentAt ? instant(evidence.codeSentAt, locale) : "-"}</dd>
            <dt>{t("quotes.signature.reference")}</dt>
            <dd>{evidence.deliveryReference ?? "-"}</dd>
            <dt>{t("quotes.signature.salesperson")}</dt>
            <dd>{evidence.salesperson}</dd>
            <dt>{t("quotes.signature.signedAt")}</dt>
            <dd>{instant(evidence.signedAt, locale)}</dd>
            <dt>{t("quotes.signature.revision")}</dt>
            <dd>{evidence.revision}</dd>
            <dt>{t("quotes.signature.digest")}</dt>
            <dd>
              <code className="quote-number">{evidence.documentDigest}</code>
            </dd>
            <dt>{t("quotes.signature.text")}</dt>
            <dd lang={evidence.locale}>{evidence.text}</dd>
          </dl>
          <form method="post" action="/vendite/quotes/print">
            <input type="hidden" name="quote" value={quote.id} />
            <input type="hidden" name="signed" value="sms" />
            <button type="submit" className="button button--primary">
              <Icon name="file" size={15} />
              {t("quotes.signature.download")}
            </button>
          </form>
        </section>
      ) : null}
      <QuotePrints
        t={t}
        locale={locale}
        quoteId={quote.id}
        prints={prints}
        version={versionLabel(locale, "print")}
        choices={choices}
        current={named?.id}
        printable={writable && quote.status !== "cancelled" && quote.status !== "accepted"}
      />
      <QuoteEmailSection t={t} locale={locale} quoteId={quote.id} view={quoteEmail} />
      {production ? (
        <ProductionNotice
          t={t}
          locale={locale}
          production={production}
          accepted={quote.status === "accepted"}
          quote={id}
          fill={quote.status === "draft" && writable ? parseFill(one(query?.fill)) : []}
        />
      ) : null}
      {documents &&
      letter?.canWrite &&
      (documents.bound || (documents.active && quote.status === "accepted")) ? (
        <Documents
          list={documents}
          person={person.id}
          quote={id}
          lines={document.lines.map((l) => l.id)}
          accepted={quote.status === "accepted"}
          it={locale === "it"}
        />
      ) : null}
      <QuoteLetterShare
        bound={documents?.bound ?? false}
        waiting={(production?.waiting.length ?? 0) > 0}
        t={t}
        locale={locale}
        quoteId={quote.id}
        letter={letter}
        share={share}
        texts={free?.texts ?? []}
        mail={mail}
        writable={letter?.canWrite === true}
        // A cancelled order takes no new letter, but one that may have left is still closed.
        closable={letter?.canWrite === true || (writable && order?.cancelled != null)}
      />
      {quote.canEdit && writable ? (
        <>
          <section className="room__section">
            <h2 className="room__heading">{t("quotes.accept")}</h2>
            {incomplete ? (
              <p className="form__error" role="status">
                {t(`quotes.notice.${incomplete}`)}
              </p>
            ) : (
              <form
                method="post"
                id="accept-sheet"
                encType="multipart/form-data"
                action={`/vendite/quotes/${quote.id}/accept`}
                className="form"
              >
                <div className="field">
                  <label className="field__label" htmlFor="signed-sheet">
                    {t("quotes.sheet")}
                  </label>
                  <input
                    id="signed-sheet"
                    className="field__input"
                    type="file"
                    name="file"
                    required
                    accept="application/pdf,image/jpeg,image/png"
                    aria-describedby="sheet-hint"
                  />
                  {choices.length > 0 ? <a href="#prints">{t("quotes.sheet.choose")}</a> : null}
                  <p className="field__hint" id="sheet-hint">
                    {t("quotes.sheet.hint")}
                  </p>
                </div>
                <button className="button" type="submit">
                  {t("quotes.accept")}
                </button>
              </form>
            )}
          </section>
          {signing ? (
            <section className="room__section" data-quote-sign="">
              <h2 className="room__heading">{t("quotes.sign.heading")}</h2>
              <p className="room__text">{t("quotes.sign.intro")}</p>
              {signing.last?.state === "closed" && signing.last.reason ? (
                <p
                  className="form__notice"
                  role="status"
                  data-quote-sign-closed={signing.last.reason}
                >
                  {t(`quotes.sign.closed.${signing.last.reason}`)}
                </p>
              ) : null}
              {signing.problem ||
              !signing.candidates.some((c) => c.problem === null && c.phones.length > 0) ? (
                <p className="form__notice" role="status" data-quote-sign-unavailable="">
                  {t("quotes.sign.paperOnly", {
                    reason: t(`quotes.sign.reason.${signing.problem ?? "none"}`),
                  })}
                </p>
              ) : (
                <SignForm
                  quote={quote.id}
                  locale={locale === "it" ? "it" : "en"}
                  candidates={signing.candidates}
                  versions={{ it: versionLabel("it", "sign"), en: versionLabel("en", "sign") }}
                  text={signText(t, signing.candidates)}
                />
              )}
            </section>
          ) : null}
          <div className="quote-actions">
            <form action={reviseQuoteAction}>
              <input type="hidden" name="quote" value={quote.id} />
              <Submit label={t("quotes.revise")} />
            </form>
            <form action={cancelQuoteAction}>
              <input type="hidden" name="quote" value={quote.id} />
              <Submit label={t("quotes.cancel")} />
            </form>
          </div>
        </>
      ) : null}
      {!writable && quote.status !== "accepted" && prints.length === 0 ? printSections : null}
      {history ? (
        <HistorySection
          t={t}
          locale={locale}
          kind="quote"
          id={quote.id}
          history={history}
          answer={one(query?.historyAnswer)}
        />
      ) : null}
    </Room>
  );
}

/** For Print this view, browsers repeat a table header across page breaks. */
function PrintedSection({
  heading,
  version,
  body,
}: {
  heading: string;
  version: string | undefined;
  body: string;
}) {
  return (
    <table>
      <thead>
        <tr>
          <th>
            {heading}
            {version ? " · " + version : ""}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>{body}</td>
        </tr>
      </tbody>
    </table>
  );
}

/** The stored PDFs of this revision, each downloaded by a POST form. */
function QuotePrints({
  t,
  locale,
  quoteId,
  prints,
  version,
  choices,
  current,
  printable,
}: {
  t: Awaited<ReturnType<typeof requestTranslator>>;
  locale: string;
  quoteId: string;
  prints: readonly QuotePrint[];
  version: string;
  choices: Awaited<ReturnType<typeof signedPrintChoices>>;
  /** The print the last call returned: first in the list, and marked. */
  current: string | undefined;
  printable: boolean;
}) {
  const byId = new Map(choices.map((choice) => [choice.id, choice]));
  const zone = choices[0]?.timeZone;
  const when = new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-GB", {
    dateStyle: "medium",
    timeStyle: zone ? "long" : "short",
    timeZone: zone,
  });
  const size = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
  return (
    <section className="room__section" id="prints" data-quote-prints="">
      <h2 className="room__heading">{t("quotes.print.heading")}</h2>
      {version ? <p className="room__text">{version}</p> : null}
      {printable ? (
        <form action={printQuoteAction} className="quote-actions">
          <input type="hidden" name="quote" value={quoteId} />
          <Submit label={t("quotes.print.button")} />
        </form>
      ) : null}
      {printable ? <p className="field__hint">{t("quotes.print.hint")}</p> : null}
      {zone ? <p className="room__text">{t("quotes.sheet.choose")}</p> : null}
      {prints.length === 0 ? (
        <p className="room__text">{t("quotes.print.empty")}</p>
      ) : (
        <PrintChoices>
          {prints.map((print) => {
            const choice = byId.get(print.id);
            const date = when.format(print.printedAt);
            const language = t(`quotes.print.language.${print.language}`);
            const weight = `${size.format(Math.max(1, Math.round(print.byteSize / 1024)))} KB`;
            return (
              <li
                key={print.id}
                data-quote-print={print.sha256}
                data-quote-print-current={print.id === current ? "" : undefined}
                aria-current={print.id === current ? "true" : undefined}
              >
                <div className="field">
                  {print.id === current ? (
                    <strong className="quote-prints__current">{t("quotes.print.current")}</strong>
                  ) : null}
                  {choice ? (
                    <>
                      <label className="field__label">
                        <input
                          type="radio"
                          name="print"
                          form="accept-sheet"
                          value={print.id}
                          disabled={choice.stale}
                          required
                          aria-describedby={`terms-${print.id}`}
                        />{" "}
                        {t("quotes.sheet.print", { date, language, size: weight })}
                      </label>
                      <p className="room__text" id={`terms-${print.id}`}>
                        {choice.excerpt === null
                          ? t("quotes.sheet.unknown")
                          : choice.excerpt === ""
                            ? t("quotes.sheet.empty")
                            : t("quotes.sheet.excerpt", { text: choice.excerpt })}
                      </p>
                      {choice.reference ? (
                        <p className="field__hint" style={{ overflowWrap: "anywhere" }}>
                          {choice.reference}
                        </p>
                      ) : null}
                      {choice.stale ? (
                        <p className="field__hint">{t("quotes.sheet.stale")}</p>
                      ) : null}
                      {choice.termsVersion ? (
                        <p className="field__hint">
                          {t("quotes.print.termsVersion", { version: choice.termsVersion })}
                        </p>
                      ) : null}
                      {choice.privacyVersion ? (
                        <p className="field__hint">
                          {t("quotes.print.privacyVersion", { version: choice.privacyVersion })}
                        </p>
                      ) : null}
                      {choice.privacy !== undefined ? (
                        <p className="room__text">
                          {choice.privacy
                            ? t("quotes.sheet.privacy", { text: choice.privacy.excerpt })
                            : t("quotes.sheet.noPrivacy")}
                        </p>
                      ) : null}
                      {choice.privacy?.more ? (
                        <details>
                          <summary>{t("quotes.sheet.more")}</summary>
                          <p className="room__text">{choice.privacy.more}</p>
                        </details>
                      ) : null}
                      {choice.more ? (
                        <details>
                          <summary>{t("quotes.sheet.more")}</summary>
                          <p className="room__text">{choice.more}</p>
                        </details>
                      ) : null}
                      <PrintConfirmation id={print.id} label={t("quotes.sheet.confirm")} />
                    </>
                  ) : (
                    <span>{t("quotes.print.item", { date, language, size: weight })}</span>
                  )}
                </div>
                <form
                  method="post"
                  action="/vendite/quotes/print"
                  className={choice ? "quote-actions" : undefined}
                >
                  <input type="hidden" name="quote" value={quoteId} />
                  <input type="hidden" name="print" value={print.id} />
                  {choice ? (
                    <button
                      className="button"
                      type="submit"
                      name="open"
                      value="1"
                      formTarget="_blank"
                    >
                      {t("quotes.sheet.open")}
                    </button>
                  ) : null}
                  <button
                    className={print.id === current ? "button button--primary" : "button"}
                    type="submit"
                  >
                    <Icon name="file" size={15} />
                    {t(
                      print.id === current
                        ? "quotes.print.downloadCurrent"
                        : "quotes.print.download",
                    )}
                  </button>
                </form>
              </li>
            );
          })}
        </PrintChoices>
      )}
    </section>
  );
}

async function priced(
  pool: NonNullable<ReturnType<typeof businessPool>>,
  companyId: string,
  person: NonNullable<Awaited<ReturnType<typeof viewer>>>,
): Promise<
  readonly {
    value: string;
    label: string;
    vatIncluded: boolean;
    surcharges: readonly { group: string; name: string; bps: number }[];
  }[]
> {
  try {
    const [products, variants, lists, prices, surcharges] = await Promise.all([
      listProducts(pool, companyId, person),
      listVariants(pool, companyId, person),
      listPriceLists(pool, companyId, person),
      listPrices(pool, companyId, person),
      listSurcharges(pool, companyId, person),
    ]);
    return prices.flatMap((price) => {
      // A price of one article comes only with its line, and a withdrawn one with none.
      if (price.line || price.withdrawn) return [];
      const variant = variants.find((item) => item.id === price.variantId);
      const product = variant ? products.find((item) => item.id === variant.productId) : undefined;
      const list = lists.find((item) => item.id === price.priceListId);
      if (!variant || !product || !list) return [];
      return [
        {
          value: price.id,
          label: `${product.name} · ${variant.name} · ${list.name}`,
          vatIncluded: list.vatIncluded,
          surcharges: surcharges.filter((s) => s.priceListId === list.id),
        },
      ];
    });
  } catch (error) {
    if (error instanceof CatalogDeniedError) return [];
    throw error;
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
import "./quote.css";
import {
  CatalogDeniedError,
  listPriceLists,
  listPrices,
  listProducts,
  listVariants,
} from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../../i18n/request";
import type { MessageKey } from "../../../../i18n/translate";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { historyFor } from "../../../../lib/history";
import { Icon } from "../../../../ui/icon";
import { Room } from "../../../../ui/room";
import { Submit } from "../../../../ui/submit";
import { viewer } from "../../../contacts/read";
import { HistorySection } from "../../../history/section";
import { cancelQuoteAction, reviseQuoteAction } from "../actions";
import { quoteDraftWhenReady } from "../available";
import { QuoteLines, quoteLabel } from "../view";

export const dynamic = "force-dynamic";

const CODES = [
  "created",
  "revised",
  "cancelled",
  "added",
  "removed",
  "invalid",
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
  const latest = revisions[revisions.length - 1];
  const prices = quote.canEdit && document.tax ? await priced(pool, companyId, person) : [];
  const history = await historyFor(person, "quote", quote.id, one(query?.historyAfter));
  const key: MessageKey | undefined = code ? `quotes.notice.${code}` : undefined;
  const bad =
    code === "tax_required" ||
    code === "number_taken" ||
    code === "invalid" ||
    code === "denied" ||
    code === "sales_off" ||
    code === "unavailable";
  const listHref = `/vendite/quotes?view=contact&contact=${quote.contactId}`;
  return (
    <Room variant="editor" title={quote.title} intro={t("quotes.editor.intro")} before={back}>
      {key ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(key)}
        </p>
      ) : null}
      {quote.number ? (
        <p className="quote-heading" data-quote-number={quote.number}>
          <strong className="quote-number">{quote.number}</strong>
          <span>{t("quotes.revision.label", { n: String(quote.revision) })}</span>
          <span className={`quote-status quote-status--${quote.status}`}>
            {t(`quotes.status.${quote.status}`)}
          </span>
        </p>
      ) : null}
      <p className="room__text">
        <a href={`/contacts/${quote.contactId}`}>{quote.contactName}</a>
        {" · "}
        <a href={listHref}>{t("quotes.contactView")}</a>
      </p>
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
        t={t}
        quote={quote}
        locale={locale}
        document={document}
        kinds={kinds.filter((kind) => kind.itemRef === "text" || prices.length > 0)}
        prices={prices}
      />
      {quote.canEdit && writable ? (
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
      ) : null}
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

async function priced(
  pool: NonNullable<ReturnType<typeof businessPool>>,
  companyId: string,
  person: NonNullable<Awaited<ReturnType<typeof viewer>>>,
): Promise<readonly { value: string; label: string }[]> {
  try {
    const [products, variants, lists, prices] = await Promise.all([
      listProducts(pool, companyId, person),
      listVariants(pool, companyId, person),
      listPriceLists(pool, companyId, person),
      listPrices(pool, companyId, person),
    ]);
    return prices.flatMap((price) => {
      const variant = variants.find((item) => item.id === price.variantId);
      const product = variant ? products.find((item) => item.id === variant.productId) : undefined;
      const list = lists.find((item) => item.id === price.priceListId);
      if (!variant || !product || !list) return [];
      return [
        {
          value: price.id,
          label: `${product.name} · ${variant.name} · ${list.name}`,
        },
      ];
    });
  } catch (error) {
    if (error instanceof CatalogDeniedError) return [];
    throw error;
  }
}

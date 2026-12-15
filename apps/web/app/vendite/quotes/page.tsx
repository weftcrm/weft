// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { viewer } from "../../contacts/read";
import { createQuoteAction } from "./actions";
import { quotesWhenReady } from "./available";
import { DocumentDiscount } from "./section";
import { QuoteTable } from "./view";

export const dynamic = "force-dynamic";

const CODES = [
  "created",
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
    : { quotes: [], deals: [], canCreate: false, rule: null, canRead: false, writable: false };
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
  const key: MessageKey | undefined = code ? `quotes.notice.${code}` : undefined;
  const bad =
    code === "tax_required" ||
    code === "number_taken" ||
    code === "invalid" ||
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
      {loaded.writable && (view === "all" || filter === "") ? (
        <p className="deal-footnote">{t("quotes.addFromContact")}</p>
      ) : null}
      {view === "contact" && filter !== "" && loaded.canCreate ? (
        <form className="form" action={createQuoteAction} data-quick-submit="">
          <input type="hidden" name="from" value="list" />
          <input type="hidden" name="view" value="contact" />
          <input type="hidden" name="contact" value={filter} />
          <Input name="title" label={t("quotes.titleField")} autoComplete="off" maxLength={80} />
          <DocumentDiscount t={t} rule={loaded.rule} />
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

// SPDX-License-Identifier: AGPL-3.0-only
import {
  catalogWritesOpen,
  listPriceLists,
  listPrices,
  listVariants,
  readBundles,
  readTaxLine,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { formatMinor } from "../../../lib/money";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { catalogTaxReadiness } from "../access";
import { catalogControls } from "../controls";
import { createPriceListAction, setPriceAction } from "./actions";

export const dynamic = "force-dynamic";

const CODES = [
  "catalog_off",
  "created",
  "invalid",
  "denied",
  "price_taken",
  "unavailable",
] as const;
const READINESS = ["missing", "disabled", "unverified", "ready"] as const;

function readinessKey(code: string): MessageKey {
  const known = READINESS.find((item) => item === code) ?? "missing";
  return `catalog.tax.${known}`;
}
const CATEGORY = /^[a-z][a-z0-9_]{0,31}$/;

function notice(value: string | undefined): (typeof CODES)[number] | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("catalog.priceLists.title")} · Weft` };
}

export default async function PriceListsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await requestTranslator();
  const locale = await requestLocale();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const query = await searchParams;
  const raw = query?.code;
  const asked = query?.category;
  const categoryRaw = Array.isArray(asked) ? asked[0] : asked;
  const category =
    categoryRaw !== undefined && CATEGORY.test(categoryRaw) ? categoryRaw : undefined;
  const code = notice(Array.isArray(raw) ? raw[0] : raw);
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const writable = ready && (await catalogWritesOpen(pool, companyId, person));
  const controls = catalogControls(ready ? await readBundles(pool, companyId, person) : []);
  const readiness = ready ? await catalogTaxReadiness(person) : "missing";
  const denied = readiness === "denied";
  const lists = ready && !denied ? await listPriceLists(pool, companyId, person) : [];
  const prices = (ready && !denied ? await listPrices(pool, companyId, person) : []).filter(
    (price) => !price.withdrawn,
  );
  const variants = ready && !denied ? await listVariants(pool, companyId, person) : [];
  const lines =
    ready && category !== undefined && readiness === "ready"
      ? await Promise.all(
          prices.map(async (price) => {
            const list = lists.find((item) => item.id === price.priceListId);
            const line = await readTaxLine(
              pool,
              companyId,
              person,
              price.amountMinor,
              list?.vatIncluded ?? true,
              category,
            );
            return { id: price.id, line };
          }),
        )
      : [];
  const key: MessageKey | undefined = code ? `catalog.notice.${code}` : undefined;
  return (
    <Room
      variant="sales"
      title={t("catalog.priceLists.title")}
      intro={t("catalog.priceLists.intro")}
      before={
        <a className="back" href="/vendite">
          <Icon name="arrow-left" size={15} />
          {t("catalog.back")}
        </a>
      }
    >
      {controls.read && !writable && !key ? (
        <p className="form__notice">{t("catalog.notice.catalog_off")}</p>
      ) : null}
      {key ? (
        <p className={code === "created" ? "form__notice" : "form__error"} role="status">
          {t(key)}
        </p>
      ) : null}
      {denied ? (
        <p className="form__error" role="status">
          {t("catalog.notice.denied")}
        </p>
      ) : (
        <p className="catalog-state" data-ready={readiness === "ready"}>
          <Icon name={readiness === "ready" ? "check-circle" : "info"} />
          {t(readinessKey(readiness))}
        </p>
      )}
      {denied ? null : (
        <div className="catalog">
          <section className="catalog__body">
            <h2 className="room__heading">
              <Icon name="tag" />
              {t("catalog.prices")}
              <span>{lists.length}</span>
            </h2>
            {lists.length === 0 ? (
              <p className="room__text">{t("catalog.priceLists.empty")}</p>
            ) : null}
            <ul className="catalog-list">
              {lists.map((list) => (
                <li key={list.id}>
                  <h3>
                    {list.name}
                    <span>
                      {list.currency} ·{" "}
                      {list.vatIncluded
                        ? t("catalog.priceLists.vatIncluded")
                        : t("catalog.priceLists.vatExcluded")}
                    </span>
                  </h3>
                  <ul className="catalog-prices">
                    {prices
                      .filter((price) => price.priceListId === list.id)
                      .map((price) => {
                        const variant = variants.find((item) => item.id === price.variantId);
                        const line = lines.find((item) => item.id === price.id)?.line;
                        return (
                          <li key={price.id}>
                            <span>{variant?.name ?? price.variantId}</span>
                            <strong>
                              {formatMinor(price.amountMinor, locale)} {list.currency}
                            </strong>
                            {line?.code === "ready" &&
                            line.netMinor !== null &&
                            line.vatMinor !== null ? (
                              <span className="catalog-prices__tax">
                                <span>
                                  {t("catalog.net")}{" "}
                                  <span>{formatMinor(line.netMinor, locale)}</span>
                                </span>
                                <span>
                                  {t("catalog.vat")}{" "}
                                  <span>{formatMinor(line.vatMinor, locale)}</span>
                                </span>
                              </span>
                            ) : null}
                          </li>
                        );
                      })}
                  </ul>
                </li>
              ))}
            </ul>
            <form className="form form--inline catalog-preview" method="get">
              <h3 className="room__heading">{t("catalog.preview")}</h3>
              <Input
                name="category"
                label={t("catalog.priceLists.category")}
                autoComplete="off"
                required={false}
                {...(category !== undefined ? { defaultValue: category } : {})}
                placeholder={t("catalog.priceLists.categoryPlaceholder")}
              />
              <button className="button" type="submit">
                {t("catalog.priceLists.preview")}
              </button>
            </form>
          </section>
          {writable &&
          (controls.addList || (controls.setPrice && lists.length > 0 && variants.length > 0)) ? (
            <div className="catalog__forms">
              {controls.addList ? (
                <form className="form" action={createPriceListAction}>
                  <h2 className="room__heading">
                    <Icon name="plus" />
                    {t("catalog.priceLists.create")}
                  </h2>
                  <Input
                    name="name"
                    label={t("catalog.priceLists.name")}
                    autoComplete="off"
                    maxLength={80}
                  />
                  <Input
                    name="currency"
                    label={t("catalog.priceLists.currency")}
                    autoComplete="off"
                    defaultValue="EUR"
                    maxLength={3}
                  />
                  <label className="field__label">
                    <input type="checkbox" name="vatIncluded" value="yes" defaultChecked />{" "}
                    {t("catalog.priceLists.vatIncluded")}
                  </label>
                  <button className="button button--primary" type="submit">
                    {t("catalog.priceLists.create")}
                  </button>
                </form>
              ) : null}
              {controls.setPrice && lists.length > 0 && variants.length > 0 ? (
                <form className="form" action={setPriceAction}>
                  <h2 className="room__heading">
                    <Icon name="tag" />
                    {t("catalog.priceLists.set")}
                  </h2>
                  <div className="field">
                    <label className="field__label" htmlFor="list">
                      {t("catalog.priceLists.title")}
                    </label>
                    <select className="field__input" id="list" name="list" required>
                      {lists.map((list) => (
                        <option key={list.id} value={list.id}>
                          {list.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label className="field__label" htmlFor="variant">
                      {t("catalog.variant.name")}
                    </label>
                    <select className="field__input" id="variant" name="variant" required>
                      {variants.map((variant) => (
                        <option key={variant.id} value={variant.id}>
                          {variant.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Input
                    name="amount"
                    label={t("catalog.priceLists.amount")}
                    autoComplete="off"
                    inputMode="decimal"
                    placeholder="120"
                  />
                  <button className="button" type="submit">
                    {t("catalog.priceLists.set")}
                  </button>
                </form>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </Room>
  );
}

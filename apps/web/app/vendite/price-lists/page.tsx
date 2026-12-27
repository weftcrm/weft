// SPDX-License-Identifier: AGPL-3.0-only
import "./price-lists.css";
import {
  type CatalogPrice,
  catalogWritesOpen,
  listPricedKinds,
  listPriceLists,
  listPrices,
  listProducts,
  listSurcharges,
  listTaxRegimes,
  listVariants,
  MAX_PRICE_FILE_BYTES,
  MAX_PRICE_FILE_ROWS,
  readBundles,
  readTaxLines,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { formatMinor } from "../../../lib/money";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { catalogTaxReadiness } from "../access";
import { catalogControls } from "../controls";
import { createPriceListAction, setPriceAction, setSurchargeAction } from "./actions";
import { PriceImportForm } from "./import-form";
import { PriceTable } from "./table";

export const dynamic = "force-dynamic";

const CODES = [
  "catalog_off",
  "tax_included",
  "created",
  "invalid",
  "invisible_list",
  "denied",
  "price_taken",
  "price_exists",
  "price_same",
  "plugin_off",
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
  const read = ready && !denied;
  const lists = read ? await listPriceLists(pool, companyId, person) : [];
  const included =
    read &&
    (await listTaxRegimes(pool, companyId, person)).some(
      (r) => r.selected && r.mode === "included_only",
    );
  const usable = lists.filter((list) => !included || list.vatIncluded);
  const prices = read ? await listPrices(pool, companyId, person) : [];
  const surcharges = read ? await listSurcharges(pool, companyId, person) : [];
  const kinds = read ? await listPricedKinds(pool, companyId, person) : [];
  const products = new Map(
    (read ? await listProducts(pool, companyId, person) : []).map(({ id, name }) => [id, name]),
  );
  const order = new Intl.Collator(locale, { numeric: true });
  const variants = (read ? await listVariants(pool, companyId, person) : [])
    .map(({ id, name, productId }) => ({ id, name, product: products.get(productId) ?? "" }))
    .sort((a, b) => order.compare(a.product, b.product) || order.compare(a.name, b.name));
  const sold = prices.filter((price) => !price.withdrawn);
  const taxes =
    read && !included && category !== undefined && readiness === "ready"
      ? await readTaxLines(
          pool,
          companyId,
          person,
          sold.map(({ amountMinor, priceListId }) => ({
            amountMinor,
            vatIncluded: lists.find((list) => list.id === priceListId)?.vatIncluded ?? true,
          })),
          category,
        )
      : [];
  const taxOf = (price: CatalogPrice) => {
    const line = taxes[sold.indexOf(price)];
    if (line?.code !== "ready" || line.netMinor === null || line.vatMinor === null) return {};
    const amount = (minor: bigint) => formatMinor(minor, locale);
    return {
      tax: `${t("catalog.net")} ${amount(line.netMinor)} · ${t("catalog.vat")} ${amount(line.vatMinor)}`,
    };
  };
  /** What a price is for, in the words of the signed card when its plugin is on. */
  const articleOf = ({ line }: CatalogPrice) => {
    if (!line) return { linked: false, use: t("catalog.table.anyQuote") };
    const kind = kinds.find((item) => item.key === line.kind);
    if (!kind?.name) return { linked: true, use: t("catalog.table.pluginOff") };
    const article = kind.item?.flatMap(({ key, name, values }) => {
      const value = line.item[key];
      const shown = values ? values[String(value)]?.[locale] : value;
      return shown === undefined ? [] : [`${name[locale]} ${shown}`];
    });
    return { linked: true, use: kind.name[locale], article: article?.join(" · ") ?? "" };
  };
  const tables = lists.map((list) => ({
    id: list.id,
    name: list.name,
    detail: `${list.currency} · ${t(included ? (list.vatIncluded ? "catalog.tax.included" : "catalog.priceLists.unavailable") : list.vatIncluded ? "catalog.priceLists.vatIncluded" : "catalog.priceLists.vatExcluded")}`,
    rows: variants.flatMap((variant) =>
      prices
        .filter((price) => price.priceListId === list.id && price.variantId === variant.id)
        .map((price) => ({
          id: price.id,
          product: variant.product,
          variant: variant.name,
          withdrawn: price.withdrawn,
          amount: formatMinor(price.amountMinor, locale),
          list: list.id,
          variantId: variant.id,
          seen: { amountMinor: price.amountMinor, withdrawn: price.withdrawn, line: price.line },
          ...articleOf(price),
          ...taxOf(price),
        })),
    ),
  }));
  const key: MessageKey | undefined = code ? `catalog.notice.${code}` : undefined;
  return (
    <Room
      variant="sales"
      title={t("catalog.priceLists.title")}
      intro={t(included ? "catalog.notice.tax_included" : "catalog.priceLists.intro")}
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
        <p
          className={code === "created" || code === "price_same" ? "form__notice" : "form__error"}
          role="status"
        >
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
        <>
          <div className="price-forms">
            {writable && controls.setPrice && usable.length > 0 && variants.length > 0 ? (
              <details open={prices.length === 0}>
                <summary className="button button--primary">{t("catalog.priceLists.set")}</summary>
                <form className="form" action={setPriceAction}>
                  <div className="field">
                    <label className="field__label" htmlFor="list">
                      {t("catalog.priceLists.title")}
                    </label>
                    <select className="field__input" id="list" name="list" required>
                      {usable.map((list) => (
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
                          {variant.product} · {variant.name}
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
                  <button className="button button--primary" type="submit">
                    {t("catalog.priceLists.set")}
                  </button>
                </form>
              </details>
            ) : null}
            {writable && controls.addList ? (
              <details open={lists.length === 0 || code === "invisible_list"}>
                <summary className="button">{t("catalog.priceLists.create")}</summary>
                <form className="form" action={createPriceListAction}>
                  <Input
                    name="name"
                    label={t("catalog.priceLists.name")}
                    error={code === "invisible_list" ? t("field.unseen") : undefined}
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
                  {included ? (
                    <input type="hidden" name="vatIncluded" value="yes" />
                  ) : (
                    <label className="field__label">
                      <input type="checkbox" name="vatIncluded" value="yes" defaultChecked />{" "}
                      {t("catalog.priceLists.vatIncluded")}
                    </label>
                  )}
                  <button className="button button--primary" type="submit">
                    {t("catalog.priceLists.create")}
                  </button>
                </form>
              </details>
            ) : null}
            {lists.length > 0 && (surcharges.length > 0 || (writable && controls.setRegime)) ? (
              <details>
                <summary className="button">{t("catalog.custom.title")}</summary>
                {surcharges.length > 0 && (
                  <ul>
                    {surcharges.map((s) => (
                      <li key={`${s.priceListId}/${s.group}`}>
                        {lists.find((l) => l.id === s.priceListId)?.name} · {s.name} ({s.group}) · +
                        {formatMinor(BigInt(s.bps), locale)}%
                      </li>
                    ))}
                  </ul>
                )}
                {writable && controls.setRegime && (
                  <form className="form" action={setSurchargeAction}>
                    <p className="field__hint">{t("catalog.custom.hint")}</p>
                    <Select
                      name="surchargeList"
                      label={t("catalog.priceLists.title")}
                      options={lists.map((l) => ({ value: l.id, label: l.name }))}
                    />
                    <Input
                      name="group"
                      label={t("catalog.custom.group")}
                      hint={t("catalog.custom.codeHint")}
                      autoComplete="off"
                      maxLength={32}
                      pattern="[a-z][a-z0-9_]{0,31}"
                    />
                    <Input
                      name="name"
                      label={t("catalog.custom.name")}
                      autoComplete="off"
                      maxLength={80}
                    />
                    <Input
                      name="percent"
                      label={t("catalog.custom.bps")}
                      autoComplete="off"
                      inputMode="decimal"
                      placeholder="20"
                    />
                    <button className="button button--primary" type="submit">
                      {t("catalog.custom.save")}
                    </button>
                  </form>
                )}
              </details>
            ) : null}
            {writable && controls.importPrices ? (
              <details>
                <summary className="button">{t("catalog.import.heading")}</summary>
                <PriceImportForm
                  locale={locale}
                  limits={{ kilobytes: MAX_PRICE_FILE_BYTES / 1024, rows: MAX_PRICE_FILE_ROWS }}
                  regime={
                    readiness === "ready"
                      ? undefined
                      : readiness === "unverified" || readiness === "disabled"
                        ? `regime_${readiness}`
                        : "regime_missing"
                  }
                />
              </details>
            ) : null}
            {!included && prices.length > 0 ? (
              <details open={category !== undefined}>
                <summary className="button">{t("catalog.preview")}</summary>
                <form className="form" method="get">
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
              </details>
            ) : null}
          </div>
          {lists.length === 0 ? (
            <p className="room__text">{t("catalog.priceLists.empty")}</p>
          ) : (
            <PriceTable
              locale={locale}
              lists={tables}
              kinds={kinds.filter((kind) => kind.name && kind.item)}
              change={writable && controls.setPrice}
              withdraw={writable && controls.withdrawPrice}
            />
          )}
        </>
      )}
    </Room>
  );
}

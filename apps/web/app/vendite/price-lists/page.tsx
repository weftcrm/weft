// SPDX-License-Identifier: AGPL-3.0-only
import { listPriceLists, listPrices, listVariants, readTaxLine } from "@weft/core";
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
import { createPriceListAction, setPriceAction } from "./actions";

export const dynamic = "force-dynamic";

const CODES = ["created", "invalid", "denied", "unavailable"] as const;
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
  const readiness = ready ? await catalogTaxReadiness(person) : "missing";
  const denied = readiness === "denied";
  const lists = ready && !denied ? await listPriceLists(pool, companyId, person) : [];
  const prices = ready && !denied ? await listPrices(pool, companyId, person) : [];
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
      variant="editor"
      title={t("catalog.priceLists.title")}
      intro={t("catalog.priceLists.intro")}
      before={
        <a className="back" href="/vendite">
          <Icon name="arrow-left" size={15} />
          {t("catalog.back")}
        </a>
      }
    >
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
        <p className="room__text">{t(readinessKey(readiness))}</p>
      )}
      {!denied && lists.length === 0 ? (
        <p className="room__text">{t("catalog.priceLists.empty")}</p>
      ) : null}
      {denied ? null : (
        <>
          <ul className="room__text">
            {lists.map((list) => (
              <li key={list.id}>
                {list.name} · {list.currency} ·{" "}
                {list.vatIncluded
                  ? t("catalog.priceLists.vatIncluded")
                  : t("catalog.priceLists.vatExcluded")}
                <ul>
                  {prices
                    .filter((price) => price.priceListId === list.id)
                    .map((price) => {
                      const variant = variants.find((item) => item.id === price.variantId);
                      const line = lines.find((item) => item.id === price.id)?.line;
                      return (
                        <li key={price.id}>
                          {variant?.name ?? price.variantId}:{" "}
                          {formatMinor(price.amountMinor, locale)} {list.currency}
                          {line?.code === "ready" &&
                          line.netMinor !== null &&
                          line.vatMinor !== null ? (
                            <>
                              {" "}
                              · {t("catalog.net")} {formatMinor(line.netMinor, locale)} ·{" "}
                              {t("catalog.vat")} {formatMinor(line.vatMinor, locale)}
                            </>
                          ) : null}
                        </li>
                      );
                    })}
                </ul>
              </li>
            ))}
          </ul>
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
          <form className="form" action={createPriceListAction}>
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
          {lists.length > 0 && variants.length > 0 ? (
            <form className="form" action={setPriceAction}>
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
        </>
      )}
    </Room>
  );
}

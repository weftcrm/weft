// SPDX-License-Identifier: AGPL-3.0-only
import { catalogWritesOpen, listProducts, listVariants, readBundles } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { catalogControls } from "../controls";
import { createProductAction, createVariantAction } from "./actions";

export const dynamic = "force-dynamic";

const CODES = [
  "catalog_off",
  "created",
  "invalid",
  "invisible_product",
  "invisible_variant",
  "denied",
  "unavailable",
] as const;

function notice(value: string | undefined): (typeof CODES)[number] | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("catalog.products.title")} · Weft` };
}

export default async function ProductsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const query = await searchParams;
  const raw = query?.code;
  const code = notice(Array.isArray(raw) ? raw[0] : raw);
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const writable = ready && (await catalogWritesOpen(pool, companyId, person));
  const controls = catalogControls(ready ? await readBundles(pool, companyId, person) : []);
  const products = ready ? await listProducts(pool, companyId, person) : [];
  const variants = ready ? await listVariants(pool, companyId, person) : [];
  const key: MessageKey | undefined = code ? `catalog.notice.${code}` : undefined;
  return (
    <Room
      variant="sales"
      title={t("catalog.products.title")}
      intro={t("catalog.products.intro")}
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
      {!controls.read ? (
        <p className="form__error" role="status">
          {t("catalog.notice.denied")}
        </p>
      ) : (
        <div className="catalog">
          <section className="catalog__body">
            <h2 className="room__heading">
              <Icon name="package" />
              {t("catalog.variants")}
              <span>{products.length}</span>
            </h2>
            {products.length === 0 ? (
              <p className="room__text">{t("catalog.products.empty")}</p>
            ) : null}
            <ul className="catalog-list">
              {products.map((product) => (
                <li key={product.id}>
                  <h3>{product.name}</h3>
                  <ul className="catalog-variants">
                    {variants
                      .filter((variant) => variant.productId === product.id)
                      .map((variant) => (
                        <li key={variant.id}>{variant.name}</li>
                      ))}
                  </ul>
                </li>
              ))}
            </ul>
          </section>
          {writable && controls.addProduct ? (
            <div className="catalog__forms">
              <form className="form" action={createProductAction}>
                <h2 className="room__heading">
                  <Icon name="plus" />
                  {t("catalog.products.create")}
                </h2>
                <Input
                  name="name"
                  label={t("catalog.products.name")}
                  error={code === "invisible_product" ? t("field.unseen") : undefined}
                  autoComplete="off"
                  maxLength={80}
                />
                <button className="button button--primary" type="submit">
                  {t("catalog.products.create")}
                </button>
              </form>
              {products.length > 0 ? (
                <form className="form" action={createVariantAction}>
                  <h2 className="room__heading">
                    <Icon name="tag" />
                    {t("catalog.variant.create")}
                  </h2>
                  <div className="field">
                    <label className="field__label" htmlFor="product">
                      {t("catalog.variant.product")}
                    </label>
                    <select className="field__input" id="product" name="product" required>
                      {products.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Input
                    name="name"
                    label={t("catalog.variant.name")}
                    error={code === "invisible_variant" ? t("field.unseen") : undefined}
                    autoComplete="off"
                    maxLength={80}
                  />
                  <button className="button" type="submit">
                    {t("catalog.variant.create")}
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

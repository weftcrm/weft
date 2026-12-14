// SPDX-License-Identifier: AGPL-3.0-only
import { listProducts, listVariants } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { createProductAction, createVariantAction } from "./actions";

export const dynamic = "force-dynamic";

const CODES = ["created", "invalid", "denied", "unavailable"] as const;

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
  const products = ready ? await listProducts(pool, companyId, person) : [];
  const variants = ready ? await listVariants(pool, companyId, person) : [];
  const key: MessageKey | undefined = code ? `catalog.notice.${code}` : undefined;
  return (
    <Room
      variant="editor"
      title={t("catalog.products.title")}
      intro={t("catalog.products.intro")}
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
      {products.length === 0 ? <p className="room__text">{t("catalog.products.empty")}</p> : null}
      <ul className="room__text">
        {products.map((product) => (
          <li key={product.id}>
            {product.name}
            <ul>
              {variants
                .filter((variant) => variant.productId === product.id)
                .map((variant) => (
                  <li key={variant.id}>{variant.name}</li>
                ))}
            </ul>
          </li>
        ))}
      </ul>
      <form className="form" action={createProductAction}>
        <Input name="name" label={t("catalog.products.name")} autoComplete="off" maxLength={80} />
        <button className="button button--primary" type="submit">
          {t("catalog.products.create")}
        </button>
      </form>
      {products.length > 0 ? (
        <form className="form" action={createVariantAction}>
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
          <Input name="name" label={t("catalog.variant.name")} autoComplete="off" maxLength={80} />
          <button className="button" type="submit">
            {t("catalog.variant.create")}
          </button>
        </form>
      ) : null}
    </Room>
  );
}

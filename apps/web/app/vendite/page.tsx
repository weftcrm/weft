// SPDX-License-Identifier: AGPL-3.0-only

import { bundlesOffer, readBundles, type VenditeAccess, venditeAccess } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import type { MessageKey } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { Icon } from "../../ui/icon";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { viewer } from "../contacts/read";
import { barrierMessageKey } from "../settings/plugin-words";
import { editionProfile, numberingReadable } from "./access";
import { tryVendite } from "./actions";
import { SalesCloth } from "./cloth";
import { catalogControls } from "./controls";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("vendite.title")} · Weft` };
}

function messageKey(code: string): MessageKey | null {
  if (code === "plugin_disabled") return "vendite.plugin_disabled";
  if (code === "vendite_not_ready") return "vendite.vendite_not_ready";
  if (code === "invalid" || code === "unsupported_platform" || code === "invalid_artefact") {
    return "vendite.invalid";
  }
  if (code === "denied") return "vendite.denied";
  if (
    code === "barrier_report_missing" ||
    code === "barrier_report_failed" ||
    code === "barrier_report_time" ||
    code === "barrier_report_stale" ||
    code === "barrier_report_tampered" ||
    code === "barrier_report_mismatch"
  )
    return barrierMessageKey(code);
  return null;
}

const LIVE_DENIAL = new Set([
  "plugin_disabled",
  "denied",
  "barrier_report_missing",
  "barrier_report_failed",
  "barrier_report_time",
  "barrier_report_stale",
  "barrier_report_tampered",
  "barrier_report_mismatch",
]);

function shownCode(access: VenditeAccess, query: string | undefined): string | null {
  if (access !== "ready") return access;
  if (query === undefined || LIVE_DENIAL.has(query) || messageKey(query) === null) return null;
  return query;
}

export default async function VenditePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await requestTranslator();
  const actor = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const access: VenditeAccess =
    actor && pool && companyId !== undefined
      ? await venditeAccess(pool, companyId, actor)
      : "denied";
  const bundles =
    actor && pool && companyId !== undefined ? await readBundles(pool, companyId, actor) : [];
  const catalog = catalogControls(bundles);
  const deals =
    bundlesOffer(bundles, "deal", "read", []) || bundlesOffer(bundles, "deal_stage", "read", []);
  const query = await searchParams;
  const raw = query?.code;
  const asked = Array.isArray(raw) ? raw[0] : raw;
  const code = shownCode(access, asked);
  const key = code ? messageKey(code) : null;
  return (
    <Room
      variant="plugin"
      title={t("vendite.title")}
      intro={t("vendite.plugin")}
      before={
        <a href="/" className="back">
          <Icon name="arrow-left" size={15} />
          {t("nav.home")}
        </a>
      }
      leading={
        <span className="plugin__mark">
          <Icon name="package" size={24} />
        </span>
      }
    >
      <section className="plugin">
        <div>
          <h2 className="room__heading">
            <Icon name={access === "ready" || access === "replacement" ? "check-circle" : "info"} />
            {t(
              access === "replacement"
                ? "vendite.replacement"
                : access === "ready"
                  ? "vendite.installed"
                  : "vendite.unavailable",
            )}
          </h2>
          {code && key ? (
            <p className="room__note" data-code={code}>
              {t(key)}
            </p>
          ) : null}
          <p className="room__text">{t("vendite.intro")}</p>
          <ul className="sales-links">
            {catalog.read ? (
              <>
                <li>
                  <a href="/vendite/products">
                    <Icon name="package" />
                    {t("catalog.nav.products")}
                    <Icon name="arrow-right" />
                  </a>
                </li>
                <li>
                  <a href="/vendite/price-lists">
                    <Icon name="tag" />
                    {t("catalog.nav.priceLists")}
                    <Icon name="arrow-right" />
                  </a>
                </li>
                <li>
                  <a href="/vendite/tax">
                    <Icon name="sliders" />
                    {t("catalog.nav.tax")}
                    <Icon name="arrow-right" />
                  </a>
                </li>
              </>
            ) : null}
            {actor && (await numberingReadable(actor)) ? (
              <>
                <li>
                  <a href="/vendite/numbering">
                    <Icon name="list" />
                    {t("numbering.nav")}
                    <Icon name="arrow-right" />
                  </a>
                </li>
                <li>
                  <a href="/vendite/print">
                    <Icon name="file" />
                    {t("printSettings.nav")}
                    <Icon name="arrow-right" />
                  </a>
                </li>
                <li>
                  <a href="/vendite/share">
                    <Icon name="file" />
                    {t("shareSettings.nav")}
                    <Icon name="arrow-right" />
                  </a>
                </li>
              </>
            ) : null}
            {actor && (await editionProfile(actor)) !== undefined ? (
              <li>
                <a href="/vendite/editions">
                  <Icon name="check-circle" />
                  {t("editions.title")}
                  <Icon name="arrow-right" />
                </a>
              </li>
            ) : null}
            {deals ? (
              <li>
                <a href="/vendite/deals">
                  <Icon name="deal" />
                  {t("deals.nav")}
                  <Icon name="arrow-right" />
                </a>
              </li>
            ) : null}
            {bundlesOffer(bundles, "quote", "read", []) ? (
              <li>
                <a href="/vendite/quotes">
                  <Icon name="quote" />
                  {t("quotes.nav")}
                  <Icon name="arrow-right" />
                </a>
              </li>
            ) : null}
            {bundlesOffer(bundles, "quote", "read", []) ? (
              <li>
                <a href="/vendite/receivables">
                  <Icon name="quote" />
                  {t("receivables.title")}
                  <Icon name="arrow-right" />
                </a>
              </li>
            ) : null}
          </ul>
          {access === "ready" ? (
            <form className="form" action={tryVendite}>
              <button
                className="button button--primary"
                type="submit"
                {...command("plugin", t("vendite.try"))}
              >
                {t("vendite.try")}
              </button>
            </form>
          ) : null}
        </div>
        <SalesCloth ready={access === "ready"} />
      </section>
    </Room>
  );
}

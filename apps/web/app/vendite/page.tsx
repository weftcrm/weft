// SPDX-License-Identifier: AGPL-3.0-only

import { type VenditeAccess, venditeAccess } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import type { MessageKey } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { Icon } from "../../ui/icon";
import { command } from "../../ui/page-commands";
import { Room } from "../../ui/room";
import { Weave } from "../../ui/weave";
import { viewer } from "../contacts/read";
import { tryVendite } from "./actions";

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
  if (code === "barrier_report_missing") return "settings.plugins.barrier_report_missing";
  if (code === "barrier_report_failed") return "settings.plugins.barrier_report_failed";
  if (code === "barrier_report_stale") return "settings.plugins.barrier_report_stale";
  if (code === "barrier_report_tampered") return "settings.plugins.barrier_report_tampered";
  if (code === "barrier_report_mismatch") return "settings.plugins.barrier_report_mismatch";
  return null;
}

const LIVE_DENIAL = new Set([
  "plugin_disabled",
  "denied",
  "barrier_report_missing",
  "barrier_report_failed",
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
            <Icon name={access === "ready" ? "check-circle" : "info"} />
            {t(access === "ready" ? "vendite.installed" : "vendite.unavailable")}
          </h2>
          {code && key ? (
            <p className="room__note" data-code={code}>
              {t(key)}
            </p>
          ) : null}
          <p className="room__text">{t("vendite.intro")}</p>
          <ul className="room__text">
            <li>
              <a href="/vendite/products">{t("catalog.nav.products")}</a>
            </li>
            <li>
              <a href="/vendite/price-lists">{t("catalog.nav.priceLists")}</a>
            </li>
            <li>
              <a href="/vendite/tax">{t("catalog.nav.tax")}</a>
            </li>
            <li>
              <a href="/vendite/numbering">{t("numbering.nav")}</a>
            </li>
            <li>
              <a href="/vendite/print">{t("printSettings.nav")}</a>
            </li>
            <li>
              <a href="/vendite/deals">{t("deals.nav")}</a>
            </li>
            <li>
              <a href="/vendite/quotes">{t("quotes.nav")}</a>
            </li>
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
        <Weave />
      </section>
    </Room>
  );
}

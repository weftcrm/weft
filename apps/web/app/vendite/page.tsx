// SPDX-License-Identifier: AGPL-3.0-only

import { type VenditeAccess, venditeAccess } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import type { MessageKey } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { Room } from "../../ui/room";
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
    <Room title={t("vendite.title")} intro={t("vendite.intro")}>
      {access === "ready" ? (
        <form className="form" action={tryVendite}>
          <button className="button" type="submit">
            {t("vendite.try")}
          </button>
        </form>
      ) : null}
      {code && key ? (
        <p className="room__note" data-code={code}>
          {t(key)}
        </p>
      ) : null}
    </Room>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import type { MessageKey } from "../../i18n/translate";
import { Room } from "../../ui/room";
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

export default async function VenditePage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await requestTranslator();
  const query = await searchParams;
  const raw = query?.code;
  const code = Array.isArray(raw) ? raw[0] : raw;
  const key = code ? messageKey(code) : null;
  return (
    <Room title={t("vendite.title")} intro={t("vendite.intro")}>
      <form className="form" action={tryVendite}>
        <button className="button" type="submit">
          {t("vendite.try")}
        </button>
      </form>
      {code && key ? (
        <p className="room__note" data-code={code}>
          {t(key)}
        </p>
      ) : null}
    </Room>
  );
}

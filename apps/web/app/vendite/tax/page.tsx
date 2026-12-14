// SPDX-License-Identifier: AGPL-3.0-only
import { listTaxRegimes, officialTaxProviders } from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { catalogTaxReadiness } from "../access";
import { checkRegimeAction, installRegimeAction, selectRegimeAction } from "./actions";

export const dynamic = "force-dynamic";

const CODES = [
  "installed",
  "selected",
  "checked",
  "invalid",
  "denied",
  "unavailable",
  "content_refused",
  "capability_missing",
  "regime_conflict",
  "missing",
] as const;
const READINESS = ["missing", "disabled", "unverified", "ready"] as const;

function readinessKey(code: string): MessageKey {
  const known = READINESS.find((item) => item === code) ?? "missing";
  return `catalog.tax.${known}`;
}

function notice(value: string | undefined): (typeof CODES)[number] | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("catalog.tax.title")} · Weft` };
}

export default async function TaxPage({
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
  const readiness = ready ? await catalogTaxReadiness(person) : "missing";
  const denied = readiness === "denied";
  const regimes = ready && !denied ? await listTaxRegimes(pool, companyId, person) : [];
  const packs = denied ? [] : await officialTaxProviders();
  const installed = new Set(regimes.map((regime) => regime.pluginId));
  const key: MessageKey | undefined = code ? `catalog.notice.${code}` : undefined;
  return (
    <Room
      variant="editor"
      title={t("catalog.tax.title")}
      intro={t("catalog.tax.intro")}
      before={
        <a className="back" href="/vendite">
          <Icon name="arrow-left" size={15} />
          {t("catalog.back")}
        </a>
      }
    >
      {key ? (
        <p
          className={
            code === "invalid" ||
            code === "denied" ||
            code === "unavailable" ||
            code === "content_refused" ||
            code === "capability_missing" ||
            code === "regime_conflict" ||
            code === "missing"
              ? "form__error"
              : "form__notice"
          }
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
        <p className="room__text">{t(readinessKey(readiness))}</p>
      )}
      {denied ? null : (
        <>
          <ul className="room__text">
            {packs.map((pack) => (
              <li key={pack.id}>
                {pack.id}
                {installed.has(pack.id) ? null : (
                  <form className="form" action={installRegimeAction}>
                    <input type="hidden" name="plugin" value={pack.id} />
                    <button className="button" type="submit">
                      {t("catalog.tax.install")}
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
          <form className="form" action={selectRegimeAction}>
            <fieldset className="field">
              <legend className="field__label">{t("catalog.tax.select")}</legend>
              {regimes.map((regime) => (
                <label className="field__label" key={regime.regimeId}>
                  <input
                    type="radio"
                    name="regime"
                    value={regime.regimeId}
                    defaultChecked={regime.selected}
                    required
                  />{" "}
                  {regime.regimeId}
                  {regime.verified ? null : ` · ${t("catalog.tax.unverified")}`}
                </label>
              ))}
            </fieldset>
            <button className="button button--primary" type="submit">
              {t("catalog.tax.select")}
            </button>
          </form>
          {regimes
            .filter((regime) => !regime.verified)
            .map((regime) => (
              <form className="form" action={checkRegimeAction} key={regime.pluginId}>
                <input type="hidden" name="plugin" value={regime.pluginId} />
                <button className="button" type="submit">
                  {t("catalog.tax.check")} {regime.regimeId}
                </button>
              </form>
            ))}
        </>
      )}
    </Room>
  );
}

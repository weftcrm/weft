// SPDX-License-Identifier: AGPL-3.0-only
import {
  deliveryDays,
  listTaxRegimes,
  officialTaxProviders,
  quoteRule,
  quoteWritesOpen,
  readBundles,
  signerRule,
} from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { catalogTaxReadiness } from "../access";
import { catalogControls } from "../controls";
import {
  changeDeliveryDaysAction,
  changeQuoteRuleAction,
  changeSignerRuleAction,
  checkRegimeAction,
  installRegimeAction,
  selectRegimeAction,
} from "./actions";

export const dynamic = "force-dynamic";

const CODES = [
  "delivery_saved",
  "delivery_invalid",
  "rule_saved",
  "signer_saved",
  "sales_off",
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
  const controls = catalogControls(ready ? await readBundles(pool, companyId, person) : []);
  const readiness = ready ? await catalogTaxReadiness(person) : "missing";
  const denied = readiness === "denied";
  const regimes = ready && !denied ? await listTaxRegimes(pool, companyId, person) : [];
  const rule =
    ready && !denied && (await quoteWritesOpen(pool, companyId, person))
      ? await quoteRule(pool, companyId, person, null)
      : null;
  const delivery = ready && rule ? await deliveryDays(pool, companyId, person) : null;
  const named = ready && rule ? await signerRule(pool, companyId, person) : null;
  const included = regimes.some((r) => r.selected && r.mode === "included_only");
  const canSelect = controls.setRegime && regimes.length > 0;
  const packs = denied ? [] : await officialTaxProviders();
  const installed = new Set(regimes.map((regime) => regime.pluginId));
  const key: MessageKey | undefined = code ? `catalog.notice.${code}` : undefined;
  return (
    <Room
      variant="sales"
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
            code === "sales_off" ||
            code === "delivery_invalid" ||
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
        <p className="catalog-state" data-ready={readiness === "ready"}>
          <Icon name={readiness === "ready" ? "check-circle" : "info"} />
          {t(
            included && readiness === "ready"
              ? "catalog.tax.includedReady"
              : included && readiness === "unverified"
                ? "catalog.tax.includedCheck"
                : readinessKey(readiness),
          )}
        </p>
      )}
      {denied ? null : (
        <div className="catalog">
          <section className="catalog__body">
            <h2 className="room__heading">
              <Icon name="package" />
              {t("catalog.packs")}
            </h2>
            <ul className="catalog-list catalog-packs">
              {packs.map((pack) => (
                <li key={pack.id}>
                  {pack.mode === "included_only" ? (
                    <div>
                      <strong>{t("catalog.tax.includedName")}</strong>
                      <p className="field__hint">{t("catalog.tax.includedIntro")}</p>
                    </div>
                  ) : (
                    <code>{pack.id}</code>
                  )}
                  {installed.has(pack.id) ? (
                    <span className="badge badge--gray">{t("catalog.installed")}</span>
                  ) : controls.install ? (
                    <form className="form" action={installRegimeAction}>
                      <input type="hidden" name="plugin" value={pack.id} />
                      <button className="button" type="submit">
                        {t("catalog.tax.install")}
                      </button>
                    </form>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
          {canSelect || rule ? (
            <div className="catalog__forms">
              {canSelect ? (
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
                        {regime.mode === "included_only"
                          ? t("catalog.tax.includedName")
                          : regime.regimeId}
                        {regime.verified ? null : ` · ${t("catalog.tax.unverified")}`}
                      </label>
                    ))}
                  </fieldset>
                  <button className="button button--primary" type="submit">
                    {t("catalog.tax.select")}
                  </button>
                </form>
              ) : null}
              {delivery ? (
                <form className="form" action={changeDeliveryDaysAction}>
                  <Input
                    name="days"
                    label={t("orders.delivery.label")}
                    hint={t("orders.delivery.hint")}
                    autoComplete="off"
                    inputMode="numeric"
                    pattern="[0-9]{1,3}"
                    required={false}
                    defaultValue={String(delivery.days ?? "")}
                  />
                  <button type="submit" className="button">
                    {t("orders.delivery.save")}
                  </button>
                </form>
              ) : null}
              {named !== null ? (
                <form className="form" action={changeSignerRuleAction}>
                  <label>
                    <input type="checkbox" name="only" value="yes" defaultChecked={named} />{" "}
                    {t("quotes.sign.named")}
                  </label>
                  <button type="submit" className="button">
                    {t("quotes.sign.save")}
                  </button>
                </form>
              ) : null}
              {rule ? (
                <form className="form" action={changeQuoteRuleAction}>
                  <Select
                    name="rule"
                    label={t("quotes.rule.label")}
                    defaultValue={rule}
                    options={(["none", "before_tax", "after_tax"] as const).map((value) => ({
                      value,
                      label: t(
                        included && value !== "none"
                          ? value === "before_tax"
                            ? "catalog.tax.includedRule"
                            : "catalog.tax.totalRule"
                          : `quotes.rule.${value}`,
                      ),
                    }))}
                  />
                  <button type="submit" className="button">
                    {t("quotes.rule.save")}
                  </button>
                </form>
              ) : null}
              {canSelect
                ? regimes
                    .filter((regime) => !regime.verified)
                    .map((regime) => (
                      <form className="form" action={checkRegimeAction} key={regime.pluginId}>
                        <input type="hidden" name="plugin" value={regime.pluginId} />
                        <button className="button" type="submit">
                          {t("catalog.tax.check")}{" "}
                          {regime.mode === "included_only"
                            ? t("catalog.tax.includedName")
                            : regime.regimeId}
                        </button>
                      </form>
                    ))
                : null}
            </div>
          ) : null}
          {regimes.length > 0 && !controls.setRegime ? (
            <section className="catalog__body">
              <h2 className="room__heading">{t("catalog.tax.title")}</h2>
              <ul className="catalog-list catalog-packs">
                {regimes.map((regime) => (
                  <li key={regime.regimeId}>
                    {regime.mode === "included_only"
                      ? t("catalog.tax.includedName")
                      : regime.regimeId}
                    {regime.verified ? null : (
                      <span className="badge badge--amber">{t("catalog.tax.unverified")}</span>
                    )}
                    {regime.selected ? (
                      <span className="badge badge--gray">{t("catalog.selected")}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      )}
    </Room>
  );
}

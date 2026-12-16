// SPDX-License-Identifier: AGPL-3.0-only
import { acceptanceState } from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { isOwner } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { salesAcceptanceEnabled } from "../../../lib/sales-acceptance";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";

const steps = [1, 2, 3, 4, 5, 6, 7, 8] as const;

export async function generateMetadata() {
  if (!salesAcceptanceEnabled()) notFound();
  const t = await requestTranslator();
  return { title: `${t("acceptance.title")} · Weft` };
}

async function checklist(value?: string, expectedVersion?: string) {
  if (!salesAcceptanceEnabled()) notFound();
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const company = instanceCompanyId();
  const pool = businessPool();
  if (!company || !pool || !(await isOwner(person))) notFound();
  const state = await acceptanceState(pool, company, person, value, expectedVersion);
  if (state === null) notFound();
  return state;
}

async function save(version: string, form: FormData) {
  "use server";
  await checklist(steps.map((step) => (form.has(String(step)) ? "1" : "0")).join(""), version);
  redirect("/settings/acceptance?saved=1");
}

export default async function AcceptancePage({
  searchParams,
}: {
  searchParams: Promise<{ saved?: string }>;
}) {
  const t = await requestTranslator();
  const state = await checklist();
  const complete = state.steps === "11111111";
  const { approval, version } = state;
  const redo = approval && approval.version !== version;
  const locale = await requestLocale();
  return (
    <Room
      variant="editor"
      title={t("acceptance.title")}
      intro={t("acceptance.intro")}
      before={
        <a className="back" href="/settings">
          <Icon name="arrow-left" size={15} />
          {t("settings.title")}
        </a>
      }
    >
      <section className="room__section">
        <form className="form" action={version ? save.bind(null, version) : undefined}>
          <p>
            {version
              ? t("acceptance.version", { version: version.slice(0, 10) })
              : t("acceptance.unavailable")}
          </p>
          {redo && (
            <p className="form__notice" role="status">
              {t("acceptance.redo", {
                version:
                  approval.version === "unknown"
                    ? t("acceptance.unknown")
                    : approval.version.slice(0, 10),
              })}
              {approval.actor && approval.at && (
                <>
                  {" "}
                  {t("acceptance.by", {
                    person: approval.name ?? approval.actor,
                    date: new Date(approval.at).toLocaleString(locale, { timeZone: "UTC" }),
                  })}
                </>
              )}
            </p>
          )}
          <fieldset className="choices acceptance" disabled={!version} key={version + state.steps}>
            <legend className="field__label">{t("acceptance.company")}</legend>
            {steps.map((step) => (
              <label className="choices__option" key={step}>
                <input
                  type="checkbox"
                  name={String(step)}
                  defaultChecked={state.steps[step - 1] === "1"}
                />
                {t(`acceptance.step.${step}`)}
              </label>
            ))}
          </fieldset>
          {complete || (await searchParams).saved === "1" ? (
            <p className="form__notice" role="status">
              {t(complete ? "acceptance.approved" : "acceptance.saved")}
            </p>
          ) : null}
          {version && <Submit label={t("acceptance.save")} primary />}
        </form>
      </section>
    </Room>
  );
}

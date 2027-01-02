// SPDX-License-Identifier: AGPL-3.0-only
import { changeAutomation, listAutomations } from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { isOwner } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { triggerLabel } from "./trigger-label";

export async function generateMetadata() {
  const t = await requestTranslator();
  return { title: `${t("automation.title")} · Weft` };
}

async function access() {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const company = instanceCompanyId();
  const pool = businessPool();
  if (!company || !pool || !(await isOwner(person))) notFound();
  return { pool, company, person };
}

async function change(id: string, revision: string, op: "pause" | "assign", data: FormData) {
  "use server";
  const { pool, company, person } = await access();
  const saved = await changeAutomation(
    pool,
    company,
    person,
    op === "pause"
      ? { op, id, revision }
      : { op, id, revision, author: String(data.get("author") ?? "") },
  );
  if (!saved) {
    const current = (await listAutomations(pool, company, person)).find((rule) => rule.id === id);
    if (current && current.revision !== revision) redirect("/settings/automation?refused=stale");
  }
  redirect(saved ? "/settings/automation" : "/settings/automation?refused=1");
}

export default async function AutomationPage({
  searchParams,
}: {
  searchParams: Promise<{ refused?: string }>;
}) {
  const { pool, company, person } = await access();
  const t = await requestTranslator();
  const locale = await requestLocale();
  const { refused } = await searchParams;
  const rules = await listAutomations(pool, company, person);
  return (
    <Room
      variant="editor"
      title={t("automation.title")}
      intro={t("automation.intro")}
      before={
        <a className="back" href="/settings">
          <Icon name="arrow-left" size={15} />
          {t("settings.title")}
        </a>
      }
    >
      {refused && (
        <p role="alert" className="form__notice">
          {t(refused === "stale" ? "automation.stale" : "automation.refused")}
        </p>
      )}
      {!rules.length && <p className="room__text">{t("automation.empty")}</p>}
      {rules.map((rule) => {
        const available = rule.enabled && rule.choices.length > 0;
        return (
          <section className="room__section" key={rule.id} aria-labelledby={rule.id}>
            <h2 className="room__heading" id={rule.id}>
              {rule.name}
            </h2>
            <p className="room__text">
              {t("automation.version", { version: String(rule.version) })}
              {rule.resultVersion && (
                <> · {t("automation.resultVersion", { version: String(rule.resultVersion) })}</>
              )}
            </p>
            <p className="room__text">
              <strong>{t(rule.paused ? "automation.paused" : "automation.active")}</strong> ·{" "}
              {rule.author}
            </p>
            <p className="room__text">
              {triggerLabel(rule.trigger, t)} · <code>{rule.action}</code>
            </p>
            <p className="room__text">
              {rule.result && rule.at ? (
                <>
                  {t(`automation.result.${rule.result}`)} ·{" "}
                  <time dateTime={rule.at}>
                    {new Date(rule.at).toLocaleString(locale, { timeZone: "UTC" })} UTC
                  </time>
                </>
              ) : (
                t("automation.waiting")
              )}
            </p>
            {!rule.paused && (
              <form action={change.bind(null, rule.id, rule.revision, "pause")}>
                <Submit label={t("automation.pause")} />
              </form>
            )}
            {available ? (
              <form className="form" action={change.bind(null, rule.id, rule.revision, "assign")}>
                <label className="field">
                  <span className="field__label">{t("automation.author")}</span>
                  <select
                    name="author"
                    className="field__input"
                    required
                    defaultValue={
                      rule.choices.some((c) => c.id === rule.authorId) ? rule.authorId : ""
                    }
                  >
                    <option disabled value="">
                      {t("automation.choose")}
                    </option>
                    {rule.choices.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
                <Submit
                  primary
                  label={t(rule.paused ? "automation.resume" : "automation.assign")}
                />
              </form>
            ) : (
              <p className="room__text">
                {t(
                  rule.trigger === "core.record.saved@1"
                    ? "automation.recordUnavailable"
                    : rule.enabled
                      ? "automation.ineligible"
                      : "automation.disabled",
                )}
              </p>
            )}
          </section>
        );
      })}
    </Room>
  );
}

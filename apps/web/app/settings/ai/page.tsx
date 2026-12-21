// SPDX-License-Identifier: AGPL-3.0-only
import { aiSettings, configureAi } from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestTranslator } from "../../../i18n/request";
import { isOwner } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";

export async function generateMetadata() {
  const t = await requestTranslator();
  return { title: `${t("ai.title")} · Weft` };
}

async function access() {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const pool = businessPool(),
    company = instanceCompanyId();
  if (!pool || !company || !(await isOwner(person))) notFound();
  return { pool, company, person };
}

async function save(revision: string | null, data: FormData) {
  "use server";
  const { pool, company, person } = await access();
  const region = data.get("region"),
    amount = String(data.get("ceiling"));
  const saved =
    (region === "EU" || region === "US") &&
    /^\d+$/.test(amount) &&
    (await configureAi(pool, company, person, {
      revision,
      enabled: data.has("enabled"),
      region,
      provider: region === "US" ? String(data.get("provider") ?? "").trim() : null,
      ceiling: Number(amount),
      acknowledged: data.has("acknowledge"),
    }));
  redirect(saved ? "/settings/ai?saved=1" : "/settings/ai?refused=1");
}

export default async function AiPage({
  searchParams,
}: {
  searchParams: Promise<{ refused?: string; saved?: string }>;
}) {
  const { pool, company, person } = await access();
  const t = await requestTranslator();
  const query = await searchParams;
  const info = await aiSettings(pool, company, person);
  return (
    <Room
      variant="editor"
      title={t("ai.title")}
      intro={t("ai.intro")}
      before={
        <a className="back" href="/settings">
          {t("settings.title")}
        </a>
      }
    >
      <section className="room__section">
        <h2 className="room__heading">
          {t(info.enabled ? "ai.on" : "ai.off")} · {info.month}
        </h2>
        <p className="room__text">
          {t("ai.spent")} {info.spent} · {t("ai.held")} {info.held} · {t("ai.limit")} {info.ceiling}
        </p>
        {info.warning && (
          <p role="alert" className="form__notice">
            {t("ai.warning")}
          </p>
        )}
        {query.refused && (
          <p role="alert" className="form__notice">
            {t("ai.refused")}
          </p>
        )}
        {query.saved && <p role="status">{t("ai.saved")}</p>}
        <form className="form" key={info.revision} action={save.bind(null, info.revision)}>
          <label>
            <input type="checkbox" name="enabled" defaultChecked={info.enabled} /> {t("ai.enable")}
          </label>
          <label className="field">
            <span className="field__label">{t("ai.limit")}</span>
            <input
              className="field__input"
              type="number"
              min="0"
              max="2147483647"
              required
              name="ceiling"
              defaultValue={info.ceiling}
            />
          </label>
          <label className="field">
            <span className="field__label">{t("ai.region")}</span>
            <select className="field__input" name="region" defaultValue={info.region}>
              <option value="EU">{t("ai.eu")}</option>
              <option value="US">{t("ai.us")}</option>
            </select>
          </label>
          <label className="field">
            <span className="field__label">{t("ai.provider")}</span>
            <input
              className="field__input"
              name="provider"
              maxLength={63}
              autoCapitalize="none"
              defaultValue={info.provider ?? ""}
            />
          </label>
          <p className="room__text">{t("ai.transfer")}</p>
          <label>
            <input type="checkbox" name="acknowledge" /> {t("ai.ack")}
          </label>
          <Submit primary label={t("ai.save")} />
        </form>
      </section>
    </Room>
  );
}

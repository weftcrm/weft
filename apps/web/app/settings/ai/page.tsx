// SPDX-License-Identifier: AGPL-3.0-only
import { aiSettings, configureAi, configureOrbio, orbioOptions, orbioSettings } from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../i18n/request";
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

async function decide(ref: string, revision: string | null, terms: string, data: FormData) {
  "use server";
  const { pool, company, person } = await access();
  const [provider, id] = String(data.get("pair") ?? "").split(" ");
  const selection = data.has("withdraw")
    ? null
    : { provider: provider ?? "", id: id ?? "", accepted: data.has("accept") };
  const ok = await configureOrbio(
    { business: pool, companyId: company, actor: person },
    ref,
    revision,
    terms,
    selection,
  ).catch(() => false);
  redirect(ok ? "/settings/ai?saved=1" : "/settings/ai?refused=1");
}

async function renderOrbio(
  { pool, company, person }: Awaited<ReturnType<typeof access>>,
  load: boolean,
) {
  const options = await orbioOptions(
    { business: pool, companyId: company, actor: person },
    load,
  ).catch(() => null);
  if (!options) return null;
  const { ref, decision, pairs } = options;
  const labels = orbioSettings[await requestLocale()];
  const terms = orbioSettings.terms;
  return (
    <section id="orbio" className="room__section">
      <h2 className="room__heading">Orbio · Incognito</h2>
      <p className="room__text">
        {labels.notice} ({terms})
      </p>
      {!ref || !decision ? (
        <p>{labels.missing}</p>
      ) : (
        <>
          {decision.provider && decision.terms === terms ? (
            <form action={decide.bind(null, ref, decision.revision, terms)}>
              <p>
                {decision.provider} · {decision.id}
              </p>
              {decision.usage?.input != null && (
                <p>
                  {labels.input} {decision.usage.input}
                </p>
              )}
              {decision.usage?.output != null && (
                <p>
                  {labels.output} {decision.usage.output}
                </p>
              )}
              <button className="button" type="submit" name="withdraw">
                {labels.remove}
              </button>
            </form>
          ) : (
            <p>{labels.off}</p>
          )}
          <form method="get" action="/settings/ai">
            <button className="button" type="submit" name="catalog" value="1">
              {labels.load}
            </button>
          </form>
          {pairs &&
            (pairs.length === 0 ? (
              <p role="alert">{labels.unavailable}</p>
            ) : (
              <form className="form" action={decide.bind(null, ref, decision.revision, terms)}>
                <label className="field">
                  {labels.choose}
                  <select className="field__input" name="pair" required defaultValue="">
                    <option value="" disabled>
                      —
                    </option>
                    {pairs.map((p) => (
                      <option key={p.provider + " " + p.id} value={p.provider + " " + p.id}>
                        {p.provider} · {p.id}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <input type="checkbox" required name="accept" /> {labels.accept}
                </label>
                <Submit primary label={labels.save} />
              </form>
            ))}
        </>
      )}
    </section>
  );
}

export default async function AiPage({
  searchParams,
}: {
  searchParams: Promise<{ refused?: string; saved?: string; catalog?: string }>;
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
      {await renderOrbio({ pool, company, person }, query.catalog === "1")}
    </Room>
  );
}

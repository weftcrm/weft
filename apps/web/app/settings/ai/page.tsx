// SPDX-License-Identifier: AGPL-3.0-only

import {
  activateDirect,
  aiSettings,
  assistantSettings,
  configureAi,
  configureOrbio,
  configureSurplus,
  connectDirect,
  type DirectId,
  directDestinations,
  directModels,
  directSettings,
  directTotals,
  orbioOptions,
  orbioSettings,
  readRoles,
  removeDirect,
  surplusBudgets,
  surplusOptions,
  surplusPrices,
  surplusSettings,
  surplusTerms,
} from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { isOwner } from "../../../lib/auth";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { SurplusForm } from "./surplus-form";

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

async function saveAssistant(revision: string | null, data: FormData) {
  "use server";
  const { pool, company, person } = await access();
  const saved = await assistantSettings(
    { business: pool, companyId: company, actor: person },
    { revision, roles: data.getAll("role").map(String), hours: Number(data.get("hours")) },
  ).catch(() => null);
  redirect(saved ? "/settings/ai?saved=1" : "/settings/ai?refused=1");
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
    : {
        provider: provider ?? "",
        id: id ?? "",
        accepted: data.has("accept"),
        health: data.has("health"),
      };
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
          {decision.pending && (
            <form action={decide.bind(null, ref, decision.revision, terms)}>
              <p>{labels.pending}</p>
              <button className="button" type="submit" name="withdraw">
                {labels.remove}
              </button>
            </form>
          )}
          {decision.provider && decision.terms === terms ? (
            <form action={decide.bind(null, ref, decision.revision, terms)}>
              <p>
                {decision.provider} · {decision.id} ·{" "}
                {decision.health ? labels.healthOn : labels.healthOff}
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
                <label>
                  <input type="checkbox" name="health" /> {labels.health}
                </label>
                <Submit primary label={labels.save} />
              </form>
            ))}
        </>
      )}
    </section>
  );
}

async function loadPrices() {
  "use server";
  const { pool, company, person } = await access();
  return surplusPrices({ business: pool, companyId: company, actor: person }).catch(() => null);
}

async function decideSurplus(
  ref: string,
  revision: string | null,
  version: string,
  withdraw: boolean,
  data: FormData,
) {
  "use server";
  const { pool, company, person } = await access();
  let ok = false;
  try {
    const amount = String(data.get("limit"));
    const limit = /^\d{1,9}(?:\.\d{1,6})?$/.test(amount) ? Math.round(Number(amount) * 1000000) : 0;
    const selection = withdraw
      ? null
      : {
          ...JSON.parse(String(data.get("pair"))),
          limit,
          health: data.has("health"),
          budget: data.has("budget"),
          pin: data.has("pin"),
          fallback: data.has("fallback"),
          accept: data.has("accept"),
        };
    ok = await configureSurplus(
      { business: pool, companyId: company, actor: person },
      ref,
      revision,
      version,
      selection,
    );
  } catch {
    ok = false;
  }
  redirect(ok ? "/settings/ai?saved=1#surplus" : "/settings/ai?refused=1#surplus");
}

async function renderSurplus({ pool, company, person }: Awaited<ReturnType<typeof access>>) {
  const options = await surplusOptions({ business: pool, companyId: company, actor: person }).catch(
    () => null,
  );
  if (!options) return null;
  const { ref, revision, state } = options;
  const labels = surplusSettings[await requestLocale()];
  const a = state?.approval;
  return (
    <section className="room__section" id="surplus">
      <h2 className="room__heading">Surplus Intelligence</h2>
      <p className="room__text">
        {labels.notice}{" "}
        <a href={surplusBudgets} rel="noreferrer">
          {labels.link}
        </a>
      </p>
      {!ref ? (
        <p>{labels.missing}</p>
      ) : (
        <>
          {state?.status === "suspended" ? (
            <p role="alert">
              {labels.suspended} · {a?.provider} / {state.received ?? labels.unknown}
            </p>
          ) : state?.status === "active" && a ? (
            <p>
              {labels.active} · {a.provider} · {a.id} · {labels.limit} {a.limit / 1000000} ·{" "}
              {a.health ? labels.healthOn : labels.healthOff}
            </p>
          ) : (
            <p>{a ? labels.unavailable : labels.off}</p>
          )}
          {a && (
            <form action={decideSurplus.bind(null, ref, revision, surplusTerms, true)}>
              <Submit label={labels.remove} />
            </form>
          )}
          <SurplusForm
            labels={labels}
            loadAction={loadPrices}
            saveAction={decideSurplus.bind(null, ref, revision, surplusTerms, false)}
          />
        </>
      )}
    </section>
  );
}

async function directAction(
  op: "connect" | "activate" | "remove",
  revision: string | null,
  data: FormData,
) {
  "use server";
  const { pool: business, company: companyId, person: actor } = await access();
  const scope = { business, companyId, actor };
  const ok = await (async () => {
    if (op === "connect")
      return connectDirect(
        scope,
        revision,
        String(data.get("destination")) as DirectId,
        String(data.get("secret") ?? ""),
        data.has("acceptUS"),
      );
    if (!revision) return false;
    if (op === "remove") return removeDirect(scope, revision);
    return activateDirect(scope, revision, {
      model: String(data.get("model")),
      roles: data.getAll("roles").map(String),
      health: data.has("medical"),
      limit: Number(data.get("tokens")),
    });
  })().catch((e) => {
    if (e instanceof Error && e.message === "ai_unexpected")
      redirect("/settings/ai?directError=unexpected#direct");
    if (e instanceof Error && e.message === "ai_busy")
      redirect("/settings/ai?directError=busy#direct");
    return false;
  });
  redirect(ok ? "/settings/ai?saved=1#direct" : "/settings/ai?directError=1#direct");
}
async function renderDirect(
  { pool, company, person }: Awaited<ReturnType<typeof access>>,
  load: boolean,
  failed: string | undefined,
) {
  const scope = { business: pool, companyId: company, actor: person };
  const state = await directSettings(scope);
  const history = await directTotals(scope);
  const t = await requestTranslator();
  const models = state && load ? await directModels(scope, state.revision).catch(() => []) : null;
  const roles = models ? await readRoles(pool, company, person) : [];
  const names = {
    openai: "OpenAI · EU",
    openaiUS: "OpenAI · US",
    mistral: "Mistral · EU",
    mistralUS: "Mistral · US",
    anthropic: "Anthropic · US",
    google: "Google · Global",
    xai: "xAI · US",
  };
  return (
    <section className="room__section" id="direct">
      <h2 className="room__heading">{t("personal.key")}</h2>
      <p className="room__text">{t("direct.info")}</p>
      {failed && (
        <p role="alert">
          {t(
            failed === "unexpected"
              ? "direct.unexpected"
              : failed === "busy"
                ? "direct.busy"
                : "direct.error",
          )}
        </p>
      )}
      {history?.some((item) => item.revision !== state?.revision) && (
        <details>
          <summary>{t("direct.previous")}</summary>
          {history
            .filter((item) => item.revision !== state?.revision)
            .map((item) => (
              <p key={item.revision}>
                {names[item.supplier]} · {item.revision.slice(0, 8)} · {item.input} / {item.output}{" "}
                {item.ticks !== null && " · USD " + item.ticks / 1e10}
              </p>
            ))}
        </details>
      )}
      {state ? (
        <>
          <p>
            {names[state.id]} · {state.active ? state.model : t("direct.pending")}
          </p>
          {state.usage && (
            <p>
              {t("direct.usage")} {state.usage.input} / {state.usage.output}{" "}
              {state.usage.ticks !== null && " · USD " + state.usage.ticks / 1e10}
            </p>
          )}
          {models?.length ? (
            <form className="form" action={directAction.bind(null, "activate", state.revision)}>
              <label className="field">
                {t("direct.model")}
                <select className="field__input" name="model" defaultValue={state.model} required>
                  <option value="">—</option>
                  {models.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                {t("direct.limit")}
                <input
                  className="field__input"
                  type="number"
                  required
                  min={1}
                  max={8192}
                  defaultValue={state.limit}
                  name="tokens"
                />
              </label>
              <fieldset>
                <legend>{t("direct.roles")}</legend>
                {roles.map((r) => (
                  <label key={r.id}>
                    <input
                      type="checkbox"
                      name="roles"
                      value={r.id}
                      defaultChecked={state.roles.includes(r.id)}
                    />
                    {r.name ?? t(("settings.team.role." + r.readyKey) as MessageKey)}
                  </label>
                ))}
              </fieldset>
              {(state.id === "openai" || state.id === "mistral") && (
                <label>
                  <input type="checkbox" name="medical" defaultChecked={state.health} />
                  {t("direct.health")}
                </label>
              )}
              <Submit label={t("direct.test")} />
            </form>
          ) : (
            <>
              {models && <p role="alert">{t("direct.error")}</p>}
              <a href="/settings/ai?models=1#direct">{t("direct.load")}</a>
            </>
          )}
          <form action={directAction.bind(null, "remove", state.revision)}>
            <Submit label={t("direct.remove")} />
          </form>
        </>
      ) : (
        <form className="form" action={directAction.bind(null, "connect", null)}>
          <label className="field">
            {t("direct.destination")}
            <select className="field__input" name="destination">
              {directDestinations.map((id) => (
                <option key={id} value={id}>
                  {names[id]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {t("direct.key")}
            <input
              className="field__input"
              type="password"
              autoComplete="new-password"
              name="secret"
              required
              minLength={8}
              maxLength={4096}
            />
          </label>
          <label>
            <input name="acceptUS" type="checkbox" />
            {t("direct.transfer")}
          </label>
          <Submit label={t("direct.save")} />
        </form>
      )}
    </section>
  );
}
export default async function AiPage({
  searchParams,
}: {
  searchParams: Promise<{
    refused?: string;
    saved?: string;
    directError?: string;
    models?: string;
    catalog?: string;
  }>;
}) {
  const { pool, company, person } = await access();
  const t = await requestTranslator();
  const query = await searchParams;
  const it = (await requestLocale()) === "it";
  const accessPolicy = await assistantSettings({
    business: pool,
    companyId: company,
    actor: person,
  }).catch(() => null);
  const roles = accessPolicy ? await readRoles(pool, company, person) : [];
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
      {await renderDirect({ pool, company, person }, query.models === "1", query.directError)}
      {await renderSurplus({ pool, company, person })}
      {accessPolicy && (
        <section className="room__section">
          <h2 className="room__heading">{it ? "Assistente scheda" : "Record assistant"}</h2>
          <form className="form" action={saveAssistant.bind(null, accessPolicy.revision)}>
            <fieldset>
              <legend>
                {it
                  ? "Ruoli che possono usare i fornitori autorizzati"
                  : "Roles allowed to use approved providers"}
              </legend>
              {roles
                .filter((role) => role.readyKey !== "owner")
                .map((role) => (
                  <label key={role.id}>
                    <input
                      name="role"
                      type="checkbox"
                      value={role.id}
                      defaultChecked={accessPolicy.roles.includes(role.id)}
                    />
                    {role.readyKey
                      ? t(("settings.team.role." + role.readyKey) as MessageKey)
                      : role.name}
                  </label>
                ))}
            </fieldset>
            <label>
              {it ? "Durata delle conversazioni in ore" : "Conversation lifetime in hours"}
              <input
                name="hours"
                type="number"
                min="1"
                max="720"
                defaultValue={accessPolicy.hours}
                required
              />
            </label>
            <p>
              {it
                ? "Salvare elimina conversazioni e proposte in corso."
                : "Saving clears current conversations and suggestions."}
            </p>
            <Submit label={it ? "Salva accesso assistente" : "Save assistant access"} />
          </form>
        </section>
      )}
      {await renderOrbio({ pool, company, person }, query.catalog === "1")}
    </Room>
  );
}

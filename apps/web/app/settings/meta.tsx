// SPDX-License-Identifier: AGPL-3.0-only
import { metaAction, metaView, type PersonActor } from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { Locale } from "../../i18n/locale";
import { requestLocale } from "../../i18n/request";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { requirePerson } from "../../lib/visitor";
import { DraftForm } from "../../ui/kept-forms";

function scope(actor: PersonActor) {
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) throw Error("Unavailable");
  return { business, companyId, actor };
}
async function save(_previous: string | null, form: FormData) {
  "use server";
  const ctx = scope(await requirePerson(await headers()));
  let ok = false;
  try {
    const data = Object.fromEntries([...form].map(([key, v]) => [key, String(v)]));
    ok = await metaAction(ctx, String(form.get("op")), data);
  } catch {}
  if (ok) redirect("/settings?meta=done#meta");
  return errorText(await requestLocale());
}
async function submit(form: FormData) {
  "use server";
  await save(null, form);
  redirect("/settings?meta=error#meta");
}
function errorText(locale: Locale) {
  return locale === "it" ? "Controlla i dati del modulo." : "Check the form settings.";
}
export async function Meta(actor: PersonActor, locale: Locale, error: boolean) {
  const view = await metaView(scope(actor)).catch(() => null);
  if (!view || (!view.owner && !view.requests)) return null;
  const it = locale === "it";
  const button = (op: string, label: string) => (
    <button type="submit" className="button" name="op" value={op}>
      {label}
    </button>
  );
  const choices = (rows: { id: string; name: string }[] | null) =>
    rows?.map((row) => (
      <option key={row.id} value={row.id}>
        {row.name}
      </option>
    ));
  return (
    <section id="meta" aria-label="Meta Lead Ads">
      <h2>Meta Lead Ads</h2>
      {error && <p role="alert">{errorText(locale)}</p>}
      {view.owner && (
        <>
          <details>
            <summary>{it ? "Collega app" : "Connect app"}</summary>
            <form action={submit}>
              <p>/api/connectors/meta</p>
              <label>
                App secret
                <input name="secret" type="password" autoComplete="new-password" required />
              </label>
              <label>
                Verify token
                <input name="verify" type="password" autoComplete="new-password" required />
              </label>
              {button("app", it ? "Salva credenziali" : "Save credentials")}
            </form>
          </details>
          {view.blocked > 0 && (
            <p role="alert">
              {it ? "Eventi in attesa di verifica" : "Events awaiting review"} · {view.blocked}
            </p>
          )}
          {view.alerts?.map((row) => (
            <p key={row.id} role="alert">
              {row.label} · {row.site}{" "}
              {row.queued && (it ? "In coda per assegnazione" : "Awaiting assignment")}{" "}
              {row.health &&
                (it
                  ? "Rimuovi la domanda sanitaria. Risposta esclusa."
                  : "Remove the health question. Answer discarded.")}{" "}
              {row.review?.length > 0 && (it ? "Campi da verificare" : "Review fields")}{" "}
              {row.review?.join(", ")}
            </p>
          ))}
          <p>
            {it
              ? "Meta consente il download entro 90 giorni dall’invio. Rinnova l’accesso prima della scadenza."
              : "Meta allows downloads for 90 days after submission. Renew access before expiry."}
          </p>
          {view.forms?.map((f) => (
            <form action={submit} key={f.page + ":" + f.form}>
              <input type="hidden" name="page" value={f.page} />
              <input type="hidden" name="form" value={f.form} />
              <p>
                {f.label} · {f.account} / {f.page} / {f.form} {f.expires}{" "}
                {(f.failed || (f.expires && Date.parse(f.expires) <= Date.now())) &&
                  (it ? "Verifica il token e i permessi" : "Check token and permissions")}
              </p>
              <code>
                {JSON.stringify(f.mapping)} {JSON.stringify(f.routes)}
              </code>
              {button("recover", it ? "Recupera ora" : "Recover now")}
              {button("remove", it ? "Scollega modulo" : "Disconnect form")}
            </form>
          ))}
          <details>
            <summary>{it ? "Aggiungi o aggiorna modulo" : "Add or update form"}</summary>
            <DraftForm save={save}>
              <label>
                Account ID
                <input required name="account" inputMode="numeric" />
              </label>
              <label>
                {it ? "ID pagina" : "Page ID"}
                <input required name="page" inputMode="numeric" />
              </label>
              <label>
                {it ? "ID modulo" : "Form ID"}
                <input required name="form" inputMode="numeric" />
              </label>
              <label>
                {it ? "Nome modulo" : "Form name"}
                <input required name="label" />
              </label>
              <label>
                Access token
                <input required name="token" autoComplete="new-password" type="password" />
              </label>
              <label>
                {it ? "Scadenza UTC" : "Expiry UTC"}
                <input type="datetime-local" name="expires" />
              </label>
              <label>
                {it ? "Sede" : "Site"}
                <select required name="site">
                  {choices(view.sites)}
                </select>
              </label>
              <label>
                {it ? "Incaricato" : "Assignee"}
                <select name="agent">
                  <option value="">{it ? "Coda della sede" : "Site queue"}</option>
                  {choices(view.agents)}
                </select>
              </label>
              <p>
                {it ? "Destinazioni ammesse" : "Allowed destinations"} · name, first, last, phone,
                email, city, site, callback, interest, health, ignore
              </p>
              <label>
                {it ? "Mappa campi JSON" : "Field map JSON"}
                <textarea
                  required
                  name="mapping"
                  defaultValue='{"full_name":"name","phone_number":"phone","email":"email"}'
                />
              </label>
              <label>
                {it ? "Valori del campo site e ID sede (JSON)" : "Site values to site IDs (JSON)"}
                <textarea name="routes" defaultValue="{}" />
              </label>
              {view.sites?.map((s) => (
                <p key={s.id}>
                  {s.name} · {s.id}
                </p>
              ))}
              {button("save", it ? "Salva modulo" : "Save form")}
            </DraftForm>
          </details>
        </>
      )}
      {view.requests?.some((r) => r.queued) && (
        <section>
          <h3>{it ? "Da assegnare" : "Awaiting assignment"}</h3>
          {[
            ...new Map(view.requests.filter((r) => r.queued).map((r) => [r.contact, r])).values(),
          ].map((r) => (
            <div key={r.contact} id={"queue-" + r.contact}>
              <a href={"/contacts/" + r.contact}>{r.name}</a> · {r.details.label}
              {r.choices && (
                <form action={submit}>
                  <input type="hidden" name="op" value="assign" />
                  <input type="hidden" name="contact" value={r.contact} />
                  {r.choices.map((agent) => (
                    <button
                      type="submit"
                      className="button"
                      key={agent.id}
                      name="agent"
                      value={agent.id}
                    >
                      {it ? "Assegna a" : "Assign to"} {agent.name}
                    </button>
                  ))}
                </form>
              )}
            </div>
          ))}
        </section>
      )}
      <ul>
        {view.requests?.map((r) => (
          <li key={r.id}>
            <a href={"/contacts/" + r.contact}>{r.name}</a> · {r.details.at} · {r.details.platform}{" "}
            · {r.details.label} ({r.form})
            <p>
              {it ? "Campagna" : "Campaign"} {r.details.campaign} · {it ? "Inserzione" : "Ad"}{" "}
              {r.details.ad}
            </p>
            {r.warning && (
              <strong>
                {r.warning === "family"
                  ? it
                    ? "Possibile familiare o doppione"
                    : "Possible relative or duplicate"
                  : it
                    ? "Possibile doppione"
                    : "Possible duplicate"}
              </strong>
            )}
            {Object.entries(r.details.invalid ?? {}).map(([field, value]) => (
              <p role="alert" key={field}>
                {it ? "Da correggere" : "Needs correction"} · {field} · {value}
              </p>
            ))}
            <dl>
              {Object.entries(r.details.values)
                .filter(([, v]) => v)
                .map(([field, value]) => (
                  <div key={field}>
                    <dt>{field}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}

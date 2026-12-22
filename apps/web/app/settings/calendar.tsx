// SPDX-License-Identifier: AGPL-3.0-only
import { calendarAction, calendarConsent, calendarView, type PersonActor } from "@weft/core";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import labels from "../../../../plugins/google-calendar/views/link.json";
import type { Locale } from "../../i18n/locale";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { requirePerson } from "../../lib/visitor";

function scope(actor: PersonActor) {
  const business = businessPool(),
    companyId = instanceCompanyId();
  if (!business || !companyId) throw new Error("Missing instance");
  return { business, companyId, actor };
}
const kinds = ["call", "meeting", "ticket", "delivery"] as const;
const fields = ["contact", "place", "type"] as const;
async function save(form: FormData) {
  "use server";
  const context = scope(await requirePerson(await headers()));
  const op = String(form.get("op"));
  let target = "/settings?calendar=done#calendar";
  try {
    if (op === "connect" && form.has("consent")) {
      const { url, ticket } = await calendarConsent(context);
      (await cookies()).set("calendar-consent", ticket, {
        httpOnly: true,
        secure: process.env.WEFT_BASE_URL?.startsWith("https:") ?? true,
        sameSite: "lax",
        path: "/api/calendar/callback",
        maxAge: 600,
      });
      target = url;
    } else {
      const data =
        op === "settings"
          ? {
              minutes: Object.fromEntries(kinds.map((k) => [k, Number(form.get(k))])),
              ...Object.fromEntries(fields.map((k) => [k, form.has(k)])),
            }
          : Object.fromEntries(
              ["version", "event", "contact", "local", "minutes"].map((k) => [k, form.get(k)]),
            );
      if (!(await calendarAction(context, op, data))) throw new Error("Unavailable");
      revalidatePath("/settings");
    }
  } catch {
    target = "/settings?calendar=error#calendar";
  }
  redirect(target);
}
export async function Calendar({
  actor,
  locale,
  owner,
  error,
}: {
  actor: PersonActor;
  locale: Locale;
  owner: boolean;
  error: boolean;
}) {
  const view = await calendarView(scope(actor)).catch(() => null);
  if (!view) return null;
  const t = labels[locale];
  const date = (n: number) => `${new Date(n).toLocaleString(locale, { timeZone: "UTC" })} UTC`;
  const form = (event: string) => (
    <>
      <input type="hidden" name="version" value={view.version ?? ""} />
      <input type="hidden" name="event" value={event} />
    </>
  );
  const button = (op: string, label: string) => (
    <button type="submit" className="button" name="op" value={op}>
      {label}
    </button>
  );
  return (
    <section id="calendar" aria-label="Google Calendar">
      <h2>Google Calendar</h2>
      {view.errorSince && (
        <p role="alert">
          {t.failed} {date(Date.parse(view.errorSince))}
        </p>
      )}
      {view.revoked && <p role="alert">{t.revoked}</p>}
      {!view.connected && (
        <p>
          <a href="https://myaccount.google.com/connections">{t.revoke}</a>
        </p>
      )}
      {error && <p role="alert">{t.error}</p>}
      {view.configured ? (
        <form action={save}>
          <label>
            <input type="checkbox" required name="consent" />
            {t.notice}
          </label>
          {button("connect", view.connected ? t.again : t.connect)}
        </form>
      ) : (
        <p>{t.missing}</p>
      )}
      {view.connected && (
        <>
          <p>{t.connected}</p>
          <form action={save}>
            {form("")}
            {button("sync", t.sync)}
            {button("disconnect", t.disconnect)}
          </form>
          <h3>{t.private}</h3>
          {Object.entries(view.privateEvents).map(([id, e]) => (
            <form action={save} key={id}>
              {form(id)}
              <p>
                {e.summary} · {e.date ?? (e.start && date(e.start))}
              </p>
              <label>
                {t.contact}
                <select name="contact" required>
                  <option value="">—</option>
                  {view.contacts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              {e.date && (
                <>
                  <label>
                    {t.local}
                    <input type="datetime-local" name="local" required />
                  </label>
                  <label>
                    {t.minutes}
                    <input type="number" min="1" name="minutes" required />
                  </label>
                </>
              )}
              {button("link", t.link)}
            </form>
          ))}
          <h3>{t.scheduled}</h3>
          {Object.entries(view.links).map(([id, b]) => {
            const item = view.items[b.item];
            if (!item || (b.state === "retired" && !item.cancelled)) return null;
            return (
              <form action={save} key={id}>
                {form(id)}
                <p>
                  {t[item.kind]} · {date(item.start)} · {b.actual ? t.minutes : t.default}{" "}
                  {(b.end - b.start) / 60000}
                </p>
                {item.editable &&
                  (item.cancelled ? (
                    button("undo", t.undo)
                  ) : b.state === "confirm" ? (
                    <>
                      <p>{t.deleted}</p>
                      {button("cancel", t.cancel)}
                      {button("keep", t.keep)}
                    </>
                  ) : b.state === "conflict" ? (
                    <>
                      <p>
                        {t.conflict} · {b.remote ? date(b.remote.start) : t.deleted}
                      </p>
                      {button("local", t.ours)}
                      {button("remote", t.remote)}
                    </>
                  ) : null)}
              </form>
            );
          })}
        </>
      )}
      {owner && (
        <details>
          <summary>{t.settings}</summary>
          <form action={save}>
            {fields.map((k) => (
              <label key={k}>
                <input type="checkbox" name={k} defaultChecked={view.settings[k]} />
                {t[k]}
              </label>
            ))}
            {kinds.map((k) => (
              <label key={k}>
                {t[k]} · {t.minutes}
                <input
                  type="number"
                  min="1"
                  max="9999"
                  required
                  name={k}
                  defaultValue={view.settings.minutes[k]}
                />
              </label>
            ))}
            {button("settings", t.save)}
          </form>
        </details>
      )}
    </section>
  );
}

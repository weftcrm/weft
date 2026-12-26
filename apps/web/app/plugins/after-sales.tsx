// SPDX-License-Identifier: AGPL-3.0-only
import {
  AFTER_SALES,
  changeAfterSales,
  documentName,
  type ReminderState,
  readAfterSales,
  webReminderStatuses,
} from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import type { Locale } from "../../i18n/locale";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { refuseRestricted, requirePerson } from "../../lib/visitor";

async function context() {
  const request = await headers();
  await refuseRestricted(request);
  const actor = await requirePerson(request);
  const pool = businessPool(),
    company = instanceCompanyId();
  if (!pool || !company) notFound();
  return [pool, company, actor] as const;
}

async function submit(form: FormData) {
  "use server";
  const args = await context();
  const [contact, order] = String(form.get("target")).split("/");
  let id: string;
  try {
    id = await changeAfterSales(...args, {
      op: form.get("op"),
      contact,
      order,
      kind: form.get("kind"),
      detail: form.get("detail"),
      id: form.get("id"),
      version: form.get("version"),
      assignee: form.get("assignee"),
      local: form.get("local"),
      reason: form.get("reason"),
      confirmed: form.get("confirmed") === "on",
    });
  } catch {
    redirect(`/plugins/${AFTER_SALES}?failed=1`);
  }
  const closed = ["cancel", "deliver", "resolve"].includes(String(form.get("op")));
  redirect(`/plugins/${AFTER_SALES}?focus=${id}&closed=${closed ? "1" : "0"}`);
}

export async function Queue({
  messages: m,
  locale,
  page,
  query,
  reminder,
}: {
  messages: Readonly<Record<string, string>>;
  locale: Locale;
  page: number;
  /** Plain words for the WhatsApp reminder of a scheduled visit. */
  reminder?: (state: ReminderState) => string;
  query: { failed?: string; closed?: string; q?: string; pick?: string; focus?: string };
}) {
  const closed = query.closed === "1";
  const search = typeof query.q === "string" ? query.q.trim().slice(0, 200) : "";
  const choicePage =
    typeof query.pick === "string" && /^[1-9]\d{0,6}$/.test(query.pick) ? Number(query.pick) : 1;
  const focus =
    typeof query.focus === "string" &&
    /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(query.focus)
      ? query.focus
      : undefined;
  const [pool, company, actor] = await context();
  const queue = await readAfterSales(pool, company, actor, {
    closed,
    page,
    search,
    choicePage,
    ...(focus ? { focus } : {}),
  });
  const reminders = new Map<string, ReminderState>(
    reminder
      ? Object.entries(
          await webReminderStatuses(
            { business: pool, companyId: company, actor },
            "after_sales",
            queue.cases.filter((row) => row.appointment).map((row) => row.id),
          ).catch(() => ({})),
        )
      : [],
  );
  const base = `/plugins/${AFTER_SALES}`;
  function link(number: number, pick: number) {
    return `${base}?${new URLSearchParams({ closed: closed ? "1" : "0", page: String(number), pick: String(pick), q: search })}`;
  }
  const format = (at: string, zone: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: zone,
    }).format(new Date(at));
  return (
    <>
      <nav className="pager">
        <a href={base}>{m.active}</a>
        <a href={base + "?closed=1"}>{m.closed}</a>
      </nav>
      <form className="form form--inline" action={base} method="get">
        <input type="hidden" name="closed" value={closed ? "1" : "0"} />
        <label>
          {m.query}
          <input type="search" name="q" maxLength={200} required defaultValue={search} />
        </label>
        <button type="submit" className="button">
          {m.search}
        </button>
      </form>
      {search && !queue.choices.length ? <p>{m.missing}</p> : null}
      {choicePage > 1 ? <a href={link(page, choicePage - 1)}>{m.previous}</a> : null}
      {queue.moreChoices ? <a href={link(page, choicePage + 1)}>{m.next}</a> : null}
      {query.failed === "1" ? <p role="alert">{m.failed}</p> : null}
      {(["ticket", "delivery"] as const).map((kind) => {
        const choices = queue.choices.filter((row) => kind === "ticket" || row.order);
        return choices.length ? (
          <details key={kind}>
            <summary>{m[kind]}</summary>
            <form className="form form--inline" action={submit} aria-label={m[kind]}>
              <input type="hidden" name="kind" value={kind} />
              <label>
                {m.contact}
                <select name="target" required>
                  {choices.map((row) => {
                    const key = row.contact + (row.order ? "/" + row.order : "");
                    return (
                      <option key={key} value={key}>
                        {row.name} · {row.site} {documentName(row, locale)}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label>
                {kind === "delivery" ? m.deliveryDetail : m.ticketDetail}
                <input required maxLength={2000} name="detail" />
              </label>
              <button className="button" type="submit" name="op" value="create">
                {m.create}
              </button>
            </form>
          </details>
        ) : null;
      })}
      {queue.cases.length === 0 ? <p>{m.empty}</p> : null}
      <ol className="room__list">
        {queue.cases.map((row) => (
          <li key={row.id} id={`case-${row.id}`}>
            <h2>
              {m[row.kind]} · <bdi>{row.name}</bdi> · {row.site} {documentName(row, locale)}
            </h2>
            <p>
              <strong>{m[row.state]}</strong> {row.person}{" "}
              {row.appointment ? format(row.appointment, row.zone) : null} {row.zone}
            </p>
            {reminder && reminders.has(row.id) ? (
              <p data-testid="reminder-state">{reminder(reminders.get(row.id)!)}</p>
            ) : null}
            <p>
              <bdi style={{ whiteSpace: "pre-wrap" }}>{row.detail}</bdi>
            </p>
            <details>
              <summary>{m.history}</summary>
              <ol>
                {row.history.map((event, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: The timeline only appends and imported timestamps can repeat.
                  <li key={`${event.at}-${index}`}>
                    {format(event.at, row.zone)} · {m[event.state]} · {event.author ?? m.unknown}{" "}
                    {event.assignee ? ` · ${m.person} ${event.assignee}` : null}{" "}
                    {event.appointment ? format(event.appointment, row.zone) : null}{" "}
                    {event.corrected ? m.corrected : null}
                    <bdi>{event.reason}</bdi>
                  </li>
                ))}
              </ol>
            </details>
            {row.actions.map((op) => (
              <form
                className="form form--inline"
                key={op}
                action={submit}
                aria-label={op === "assign" && row.state !== "open" ? m.reassign : m[op]}
              >
                <input type="hidden" name="id" value={row.id} />
                <input type="hidden" name="version" value={row.history.length} />
                {op === "correct" ? (
                  <label>
                    {row.kind === "delivery" ? m.deliveryDetail : m.ticketDetail}
                    <textarea required maxLength={2000} name="detail" defaultValue={row.detail} />
                  </label>
                ) : null}
                {op === "assign" ? (
                  <label>
                    {m.person}
                    <select name="assignee" required>
                      {row.people.map((person) => (
                        <option key={person.id} value={person.id}>
                          {person.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {op === "schedule" ? (
                  <label>
                    {m.when} ({row.zone})<input type="datetime-local" name="local" required />
                  </label>
                ) : null}
                {["resolve", "cancel", "reopen"].includes(op) ? (
                  <label>
                    {m.reason}
                    <input required name="reason" maxLength={2000} />
                  </label>
                ) : null}
                {op === "cancel" ? (
                  <label>
                    <input type="checkbox" name="confirmed" required />
                    {m.confirm}
                  </label>
                ) : null}
                <button className="button" type="submit" name="op" value={op}>
                  {op === "assign" && row.state !== "open" ? m.reassign : m[op]}
                </button>
              </form>
            ))}
          </li>
        ))}
      </ol>
      {page > 1 ? <a href={link(page - 1, choicePage)}>{m.previous}</a> : null}
      {queue.hasNext ? <a href={link(page + 1, choicePage)}>{m.next}</a> : null}
    </>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
import { AFTER_SALES, changeAfterSales, readAfterSales } from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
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
  let failed = false;
  try {
    await changeAfterSales(...args, {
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
    failed = true;
  }
  redirect(`/plugins/${AFTER_SALES}${failed ? "?failed=1" : ""}`);
}

export async function Queue({
  messages: m,
  locale,
  failed,
}: {
  messages: Readonly<Record<string, string>>;
  locale: string;
  failed: boolean;
}) {
  const queue = await readAfterSales(...(await context()));
  const format = (at: string, zone: string) =>
    new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: zone,
    }).format(new Date(at));
  return (
    <>
      {failed ? <p role="alert">{m.failed}</p> : null}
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
                        {row.name} · {row.site} {row.number}
                      </option>
                    );
                  })}
                </select>
              </label>
              <label>
                {m.address}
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
              {m[row.kind]} · <bdi>{row.name}</bdi> · {row.site} {row.number}
            </h2>
            <p>
              <strong>{m[row.state]}</strong> {row.person}{" "}
              {row.appointment ? format(row.appointment, row.zone) : null} {row.zone}
            </p>
            <p>
              <bdi>{row.detail}</bdi>
            </p>
            <details>
              <summary>{m.history}</summary>
              <ol>
                {row.history.map((event, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: The timeline only appends and imported timestamps can repeat.
                  <li key={`${event.at}-${index}`}>
                    {format(event.at, row.zone)} · {m[event.state]} · {event.author}{" "}
                    {event.appointment ? format(event.appointment, row.zone) : null}{" "}
                    <bdi>{event.reason}</bdi>
                  </li>
                ))}
              </ol>
            </details>
            {row.actions.map((op) => (
              <form className="form form--inline" key={op} action={submit} aria-label={m[op]}>
                <input type="hidden" name="id" value={row.id} />
                <input type="hidden" name="version" value={row.history.length} />
                {op === "assign" ? (
                  <label>
                    {m.person}
                    <select name="assignee" required>
                      {queue.people.map((person) => (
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
                  {m[op]}
                </button>
              </form>
            ))}
          </li>
        ))}
      </ol>
    </>
  );
}

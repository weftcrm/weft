// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import type { Activity, ContactRow } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { translator } from "../i18n/translate";
import { ActivityList } from "../ui/activity-list";
import { adjacentMonth, DayField, DayPlan, DayScale, Month, Week, weekOf } from "../ui/day";
import { AddContact, Directory } from "../ui/directory";

const t = translator("en");

describe("the selected agenda day", () => {
  it("shows the native date value in the page language", () => {
    const html = renderToStaticMarkup(<DayField day="2026-12-13" locale="it" label="Giorno" />);
    expect(html).toContain('type="date"');
    expect(html).toContain('name="day"');
    expect(html).toContain('class="field__input"');
    expect(html).toContain('value="2026-12-13"');
    expect(html).toContain('lang="it"');
    expect(html).toContain(">Giorno<");
    expect(html).not.toContain("agenda__day-face");
    expect(html).not.toContain("12/13/2026");
    const css = readFileSync(new URL("../app/workspace.css", import.meta.url), "utf8");
    expect(css).not.toContain("agenda__day-face");
    expect(css).not.toContain("agenda__day-control");
    expect(css).not.toContain("caret-color: transparent");
  });
});

describe("a civil week", () => {
  it("runs Monday through Sunday across leap days, date changes and the year boundary", () => {
    expect(weekOf("2024-02-29").map(({ value }) => value)).toEqual([
      "2024-02-26",
      "2024-02-27",
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
      "2024-03-02",
      "2024-03-03",
    ]);
    expect(weekOf("2027-01-03")[0]?.value).toBe("2026-12-28");
    expect(weekOf("2027-01-04")[0]?.value).toBe("2027-01-04");
    expect(weekOf("2026-03-29")[6]?.value).toBe("2026-03-29");
  });
  it("never links outside the agenda range and names the selected date", () => {
    const html = renderToStaticMarkup(<Week day="9998-12-31" locale="en" t={t} />);
    expect(html).not.toContain("9999");
    expect(html).toContain('href="/agenda?day=9998-12-31"');
    expect(html).toContain('December 31, 9998" aria-current="date"');
    expect(weekOf("1900-01-01")[0]?.value).toBe("1900-01-01");
  });
});

describe("the agenda month", () => {
  it("keeps the selected day where possible, including leap years, without leaking out of range", () => {
    expect(adjacentMonth("2024-01-31", 1)).toBe("2024-02-29");
    expect(adjacentMonth("2025-03-31", -1)).toBe("2025-02-28");
    expect(adjacentMonth("2026-12-15", 1)).toBe("2027-01-15");
    expect(adjacentMonth("1900-01-01", -1)).toBeNull();
    expect(adjacentMonth("9998-12-31", 1)).toBeNull();
  });
  it("links every day without JavaScript and marks exactly one date", () => {
    const html = renderToStaticMarkup(<Month day="2024-02-29" locale="en" t={t} />);
    expect(html.match(/href="\/agenda\?day=2024-02-/g)).toHaveLength(29);
    expect(html.match(/aria-current="date"/g)).toHaveLength(1);
    expect(html).toContain('February 29, 2024" aria-current="date"');
    expect(html).not.toContain('tabindex="-1"');
  });
});

it("keeps local time, instant and zone distinct on the time scale and both timelines", () => {
  const entry: Activity = {
    id: "activity",
    contactId: "contact",
    contactName: null,
    assigneeName: null,
    kind: "task",
    title: "Check the draft",
    completed: true,
    localTime: "2030-07-07T12:00",
    startsAt: "2030-07-07T10:00:00Z",
    timeZone: "Europe/Rome",
  };
  const rows = [entry];
  const plan = (items: Activity[]) =>
    renderToStaticMarkup(<DayPlan rows={items} t={t} locale="en" />);
  expect(plan(rows)).toContain('class="day-zone"');
  const shared = plan([entry, { ...entry, id: "second" }]);
  expect(shared.match(/Central European Time/g)).toHaveLength(1);
  const zoneId = /class="day-zone" id="([^"]+)"/.exec(shared)?.[1];
  expect(zoneId).toBeDefined();
  expect(shared).toContain(`aria-describedby="${zoneId}"`);
  expect(shared.slice(shared.indexOf("<ul"))).not.toContain("Central European Time");
  expect(shared).not.toContain("Europe/");
  const other = { ...entry, id: "another", timeZone: "Europe/London" };
  const mixed = plan([...rows, other]);
  expect(mixed).not.toContain('class="day-zone"');
  expect(mixed).not.toContain("aria-describedby");
  expect(mixed).toContain("Central European Time");
  expect(mixed).toContain("United Kingdom Time");
  expect(mixed).not.toContain("Europe/");
  expect(renderToStaticMarkup(<DayScale rows={rows} />)).toContain("left:50%");
  for (const agenda of [true, false]) {
    const html = renderToStaticMarkup(
      <ActivityList rows={rows} t={t} locale="en" agenda={agenda} />,
    );
    expect(html).toContain('dateTime="2030-07-07T10:00:00Z"');
    expect(html).toContain(">12:00<");
    expect(html).toContain("Central European Time");
    expect(html).toContain(t("contacts.hidden"));
    expect(html).toContain(t("activities.completed"));
    expect(html).toContain(
      agenda ? 'href="/contacts/contact#activities"' : 'data-testid="task-assignee"',
    );
  }
});

it("tells who is not recorded apart from who is hidden from the reader", () => {
  const entry: Activity = {
    id: "activity",
    contactId: "contact",
    contactName: "Anna",
    assigneeName: null,
    originalAuthorName: null,
    imported: true,
    kind: "task",
    title: "Archived",
    completed: true,
    localTime: "2019-10-10T10:00",
    startsAt: "2019-10-10T08:00:00Z",
    timeZone: "Europe/Rome",
  };
  const list = (values: Partial<Activity>, locale: "en" | "it" = "en", shop = false) =>
    renderToStaticMarkup(
      <ActivityList
        rows={[{ ...entry, ...values }]}
        t={translator(locale)}
        locale={locale}
        agenda={shop}
        shop={shop}
      />,
    );
  const hidden = list({});
  expect(hidden.match(/Not visible to you/g)).toHaveLength(2);
  expect(hidden).not.toContain("not recorded");

  const missing = { assigneeNotRecorded: true, originalAuthorNotRecorded: true };
  const [en, it] = [list(missing), list(missing, "it")];
  expect(en).toContain("Author not recorded");
  expect(en).toContain("Assignee not recorded");
  expect(en).not.toContain("Not visible to you");
  expect(it).toContain("Autore non registrato");
  expect(it).toContain("Assegnatario non registrato");
  expect(it).not.toContain("Non visibile per te");
  // Only one of the two may be missing.
  const one = list({ originalAuthorName: "Giulia", assigneeNotRecorded: true });
  expect(one).toContain("Giulia");
  expect(one).not.toContain("Author not recorded");
  // A closed call says it too, and so does the Agenda of a shop.
  const call = { ...missing, kind: "call", completed: false } as const;
  expect(list(call)).toContain("Assignee not recorded");
  expect(list(call, "en", true)).toContain("Assignee not recorded");
});

it("derives directory labels and actions only from the fields and controls on screen", () => {
  const row: ContactRow = {
    id: "contact",
    kind: "person",
    name: null,
    siteId: "site",
    siteName: null,
    assigneeId: "assignee",
    assigneeName: null,
    email: null,
    phone: null,
    source: null,
    statusId: "unreadable-status",
    createdAt: new Date(0),
    hidden: ["name"],
  };
  for (const compact of [false, true]) {
    const html = renderToStaticMarkup(
      <Directory rows={[row]} statuses={[]} t={t} compact={compact} />,
    );
    expect(html).not.toContain("unreadable-status");
    expect(html).not.toContain("data-command");
    expect(html).toContain('data-status="false"');
    expect(html).toContain('href="/contacts/contact"');
    expect(html).toContain(t("contacts.hidden"));
    expect(html).toContain(`aria-label="Preview · ${t("contacts.hidden")}"`);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain("mailto:");
    expect(html).not.toContain("tel:");
  }
  const call = renderToStaticMarkup(
    <Directory
      rows={[{ ...row, phone: "+39 02 0000 1000", hidden: ["email"] }]}
      statuses={[]}
      t={t}
    />,
  );
  expect(call).toContain('href="tel:');
  expect(call).not.toContain("mailto:");
  const email = renderToStaticMarkup(
    <Directory
      rows={[{ ...row, email: "anna@example.test", hidden: ["phone"] }]}
      statuses={[]}
      t={t}
    />,
  );
  expect(email).toContain('href="mailto:anna@example.test"');
  expect(email).not.toContain("tel:");
  const add = renderToStaticMarkup(<AddContact t={t} />);
  expect(add).toContain('data-key="N"');
  expect(add).toContain(">New contact<");
  expect(renderToStaticMarkup(<AddContact t={t} shortcut={false} />)).not.toContain("data-command");
});

it("leaves the bulk status controls off the contact list until a row is selected", () => {
  const row: ContactRow = {
    id: "contact",
    kind: "person",
    name: "Anna",
    siteId: "site",
    siteName: "Milano",
    assigneeId: "assignee",
    assigneeName: "Giulia",
    email: null,
    phone: null,
    source: null,
    statusId: null,
    createdAt: new Date(0),
    hidden: [],
  };
  const html = renderToStaticMarkup(
    <Directory
      rows={[row]}
      statuses={[]}
      t={t}
      bulk={{
        action: async () => {},
        returnTo: "/contacts",
        options: [{ value: "in_contact", label: "In contact" }],
        selected: "{count} selected",
        confirm: "Confirm the status change",
        choose: "New status",
        submit: "Change the status",
      }}
    />,
  );
  expect(html).toContain(t("contacts.bulk.selectAll"));
  expect(html).toContain('role="status"');
  expect(html).toContain('name="contact"');
  expect(html).not.toContain("contacts__bulk");
  expect(html).not.toContain("Confirm the status change");
  expect(html).not.toContain('name="confirm"');
  expect(html).not.toContain("New status");
});

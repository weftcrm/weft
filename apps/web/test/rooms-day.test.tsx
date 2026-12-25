// SPDX-License-Identifier: AGPL-3.0-only
// The late tasks, the marks of the calendar, the visits among the activities, the icons and the
// person in charge, without a database.
import { readFileSync } from "node:fs";
import type { Activity, ContactRow, OverdueTask } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { withVisits } from "../app/agenda/read";
import { translator } from "../i18n/translate";
import { deskReturn } from "../lib/desk";
import { zoneName } from "../lib/zone";
import type { Visit } from "../ui/activity-list";
import { calendarRange, DayPlan, Month, Week } from "../ui/day";
import { Directory } from "../ui/directory";
import { ACTIVITY_ICON, routeIcon } from "../ui/icon";
import { LateTasks } from "../ui/late-tasks";

vi.mock("next/headers", () => import("./fake-request"));

const t = translator("en");
const CONTACT = "11111111-1111-4111-8111-111111111111";
const REVISION = "22222222-2222-4222-8222-222222222222";

const task = (id: string, localTime: string, more: Partial<OverdueTask> = {}): OverdueTask => ({
  id,
  contactId: CONTACT,
  contactName: "Anna",
  assigneeName: "Giulia",
  kind: "task",
  title: `Task ${id}`,
  completed: false,
  revision: REVISION,
  localTime,
  startsAt: `${localTime}:00Z`,
  timeZone: "Europe/Rome",
  editable: true,
  ...more,
});
const visit = (id: string, clock: string): Visit => ({
  kind: "visit",
  id,
  localTime: `2026-12-25T${clock}`,
  title: "After-sales",
  contactName: "Bruno",
  href: `/plugins/com.weft.after-sales?focus=${id}#case-${id}`,
});

describe("one order of time", () => {
  const rows: Activity[] = [task("a", "2026-12-25T09:30"), task("b", "2026-12-25T15:00")];
  const ids = (entries: readonly { id: string }[]) => entries.map(({ id }) => id);

  it("puts each visit among the activities of its hour", () => {
    const visits = [visit("v1", "08:00"), visit("v2", "14:30"), visit("v3", "18:00")];
    expect(ids(withVisits({ rows, next: null }, visits, null))).toEqual([
      "v1",
      "a",
      "v2",
      "b",
      "v3",
    ]);
    expect(ids(withVisits({ rows: [], next: null }, visits, null))).toEqual(["v1", "v2", "v3"]);
  });

  it("shows each visit of a long day on one page only", () => {
    const visits = [visit("v1", "08:00"), visit("v2", "15:00"), visit("v3", "18:00")];
    expect(ids(withVisits({ rows, next: "b" }, visits, null))).toEqual(["v1", "a", "b"]);
    const rest = [task("c", "2026-12-25T16:00")];
    expect(ids(withVisits({ rows: rest, next: null }, visits, "15:00"))).toEqual(["v2", "c", "v3"]);
  });

  it("links a visit to its case and names what it is", () => {
    const html = renderToStaticMarkup(<DayPlan rows={[visit("v", "14:30")]} t={t} locale="en" />);
    expect(html).toContain(">14:30<");
    expect(html).toContain('href="/plugins/com.weft.after-sales?focus=v#case-v"');
    expect(html).toContain(">Visit<");
  });
});

describe("the days with something", () => {
  it("have a mark and say it in the name of their link, in the week and in the month", () => {
    const busy = new Set(["2026-12-22"]);
    for (const Calendar of [Week, Month]) {
      const html = renderToStaticMarkup(
        <Calendar day="2026-12-25" locale="en" t={t} busy={busy} />,
      );
      expect(html).toContain('aria-label="Tuesday, December 22, 2026, with activities"');
      expect(html).toContain('aria-label="Wednesday, December 23, 2026"');
      expect(html.match(/data-busy/g)).toHaveLength(1);
      const plain = renderToStaticMarkup(
        <Calendar day="2026-12-25" locale="en" t={t} busy={null} />,
      );
      expect(plain).not.toMatch(/data-busy|with activities/);
    }
  });

  it("are asked for the whole month and the whole week, across a year", () => {
    expect(calendarRange("2026-12-31")).toEqual({ from: "2026-12-01", to: "2027-01-03" });
    expect(calendarRange("2026-03-01")).toEqual({ from: "2026-02-23", to: "2026-03-31" });
    expect(calendarRange("2026-12-15")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });
});

describe("late tasks", () => {
  const render = (
    rows: OverdueTask[],
    query: Record<string, string> = {},
    more = false,
    limit?: number,
  ) =>
    renderToStaticMarkup(
      <LateTasks
        late={{ rows, more }}
        query={query}
        desk="/"
        t={t}
        locale="en"
        {...(limit === undefined ? {} : { limit })}
      />,
    );

  it("have their own title, their date, their contact and a way to complete them", () => {
    const html = render([task("a", "2026-12-17T17:30")]);
    expect(html).toContain(">Late</h2>");
    expect(html).toContain("Dec 17, 2026");
    expect(html).toContain(`href="/contacts/${CONTACT}#activities"`);
    expect(html).toContain('aria-label="Complete task · Task a"');
    expect(html).toContain('name="desk" value="/"');
  });

  it("offer no completion where the person may not change the task", () => {
    expect(render([task("a", "2026-12-17T17:30", { editable: false })])).not.toContain("<form");
  });

  it("take no room when nothing is late, and answer the change that was just made", () => {
    expect(render([])).toBe("");
    const done = render([], { done: "task", task: CONTACT, taskUndo: REVISION });
    expect(done).toContain("No late tasks.");
    expect(done).toContain('name="operation" value="undo"');
    expect(render([], { activity: "denied" })).toContain('role="alert"');
    expect(render([], { activity: "invented" })).toBe("");
  });

  it("say when there are others", () => {
    const rows = [task("a", "2026-12-17T17:30"), task("b", "2026-12-18T17:30")];
    expect(render(rows, {}, false, 1)).toContain('href="/agenda"');
    expect(render(rows, {}, true)).toContain("These are the 2 oldest.");
  });

  it("go back only to Home or to one day of Agenda", () => {
    expect(deskReturn("/")).toBe("/");
    expect(deskReturn("/agenda?day=2026-12-25")).toBe("/agenda?day=2026-12-25");
    for (const bad of [
      null,
      "",
      "//example.test",
      "/agenda",
      "/agenda?day=2026-02-30",
      "/settings",
    ])
      expect(deskReturn(bad)).toBeNull();
  });
});

it("gives each meaning one icon and each icon one meaning", () => {
  const menu = [
    "/",
    "/contacts",
    "/agenda",
    "/vendite",
    "/plugins/com.weft.after-sales",
    "/plugins/com.weft.conversations",
    "/plugins/com.example.other",
    "/settings",
    "/notifications",
  ].map(routeIcon);
  expect(new Set(menu).size).toBe(menu.length);
  const kinds = Object.values(ACTIVITY_ICON);
  expect(new Set(kinds).size).toBe(kinds.length);
  expect(ACTIVITY_ICON.visit).toBe(routeIcon("/plugins/com.weft.after-sales"));
});

it("names a time zone in words", () => {
  expect(zoneName("Europe/Rome", "it")).toBe("Ora dell’Europa centrale");
  expect(zoneName("Europe/Rome", "en")).toBe("Central European Time");
});

it("says who is in charge in the short list only when it is not the reader", () => {
  const row: ContactRow = {
    id: CONTACT,
    kind: "person",
    name: "Anna",
    siteId: "site",
    siteName: "Milano",
    assigneeId: "giulia",
    assigneeName: "Giulia",
    email: null,
    phone: null,
    source: null,
    statusId: null,
    createdAt: new Date(0),
    hidden: [],
  };
  const short = (reader: string) =>
    renderToStaticMarkup(<Directory rows={[row]} statuses={[]} t={t} compact reader={reader} />);
  expect(short("marco")).toContain("In charge: Giulia");
  expect(short("giulia")).not.toContain("In charge");
  // The list on the phone has no column for the assignee, so it always says the name.
  expect(renderToStaticMarkup(<Directory rows={[row]} statuses={[]} t={t} />)).toContain(
    '<span class="contacts-table__summary">In charge: Giulia</span>',
  );
});

it("keeps Home in the bar of the phone and the open price box below its buttons", () => {
  const css = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  expect(css("../app/globals.css")).not.toContain("li:nth-child(6)");
  // A name cut by the edge of the bar fades out, so the bar looks like one that scrolls.
  expect(css("../app/globals.css")).toContain(
    "linear-gradient(to left, var(--nav-ink) 20%, transparent)",
  );
  expect(css("../app/vendite/price-lists/price-lists.css")).toContain(
    ".price-forms details[open]::details-content",
  );
});

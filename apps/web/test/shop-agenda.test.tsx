// SPDX-License-Identifier: AGPL-3.0-only
// The Agenda of a shop and who follows an appointment, without a database.
import type { Activity, AppointmentState, NotificationEntry } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Whose } from "../app/agenda/whose";
import { NotificationItem } from "../app/notifications/entry";
import { translator } from "../i18n/translate";
import { agendaPath, deskReturn, deskShop } from "../lib/desk";
import { ActivityList } from "../ui/activity-list";
import { Appointment, AppointmentNotice } from "../ui/appointment";
import { DayPlan, Month, Week } from "../ui/day";

vi.mock("next/headers", () => import("./fake-request"));

const t = translator("en");
const DAY = "2026-12-25";
const CONTACT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const [MILANO, TORINO] = [
  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
];
const [GIULIA, SARA] = [
  "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
];
const shops = [
  { id: MILANO, name: "Milano" },
  { id: TORINO, name: "Torino" },
];
const visit = (more: Partial<Activity> = {}): Activity => ({
  id: ID,
  contactId: CONTACT,
  contactName: "Anna",
  assigneeName: "Sara",
  kind: "meeting",
  title: "Consultation",
  revision: CONTACT,
  localTime: `${DAY}T17:00`,
  startsAt: `${DAY}T16:00:00Z`,
  timeZone: "Europe/Rome",
  ...more,
});

it("asks for a shop only when there are more, and not before the person looks at one", () => {
  const whose = (shop: string | null, list = shops) =>
    renderToStaticMarkup(<Whose day={DAY} shop={shop} shops={list} t={t} />);
  const mine = whose(null);
  expect(mine).toContain(`href="/agenda?day=${DAY}" aria-current="true">Mine<`);
  // The first shop by name opens at once.
  expect(mine).toContain(`href="/agenda?day=${DAY}&amp;shop=${MILANO}">Whole shop<`);
  expect(mine).not.toContain("<select");
  const torino = whose(TORINO);
  expect(torino).toContain('aria-current="true">Whole shop<');
  expect(torino).toMatch(new RegExp(`<option value="${TORINO}" selected="">Torino<`));
  expect(torino).toContain(`name="day" value="${DAY}"`);
  expect(whose(MILANO, shops.slice(0, 1)), "one shop").not.toContain("<select");
  expect(whose(null, []), "no shop").toBe("");
});

it("keeps the shop in every link of the calendar and in the way back from a change", () => {
  const busy = new Set([DAY]);
  for (const Calendar of [Week, Month]) {
    const links = (shop: string | null) =>
      [
        ...renderToStaticMarkup(
          <Calendar day={DAY} locale="en" t={t} busy={busy} shop={shop} />,
        ).matchAll(/href="(.*?)"/g),
      ].map((match) => match[1]);
    expect(links(MILANO).length).toBeGreaterThan(6);
    expect(links(MILANO).filter((href) => !href?.endsWith(`&amp;shop=${MILANO}`))).toEqual([]);
    expect(links(null).filter((href) => href?.includes("shop"))).toEqual([]);
  }
  const path = agendaPath(DAY, MILANO);
  expect(path).toBe(`/agenda?day=${DAY}&shop=${MILANO}`);
  expect(deskReturn(path)).toBe(path);
  expect(deskShop(path)).toBe(MILANO);
  expect(deskShop(agendaPath(DAY))).toBeNull();
  for (const bad of [`${path}&x=1`, `/agenda?day=${DAY}&shop=milano`, `/agenda?shop=${MILANO}`])
    expect(deskReturn(bad), bad).toBeNull();
  expect(
    renderToStaticMarkup(
      <AppointmentNotice
        query={{ done: "appointment", change: "move", to: "2026-12-28" }}
        desk={path}
        t={t}
        locale="en"
      />,
    ),
  ).toContain(`href="/agenda?day=2026-12-28&amp;shop=${MILANO}"`);
});

it("names the colleague on each row of the shop, and on the page of the contact", () => {
  const rows = [
    visit(),
    {
      kind: "visit" as const,
      id: "v",
      localTime: `${DAY}T18:00`,
      title: "After-sales",
      contactName: "Bruno",
      colleague: "Luca",
      href: "/plugins/x",
    },
  ];
  const day = (shop: boolean) =>
    renderToStaticMarkup(<DayPlan rows={rows} t={t} locale="en" shop={shop} />);
  expect([...day(true).matchAll(/data-testid="colleague">(.*?)</g)].map((m) => m[1])).toEqual([
    "Sara",
    "Luca",
  ]);
  expect(day(false)).not.toMatch(/Sara|Luca/);
  const contact = (entry: Activity) =>
    renderToStaticMarkup(<ActivityList rows={[entry]} t={t} locale="en" />);
  expect(contact(visit())).toContain('data-testid="follower">Sara<');
  expect(contact(visit({ kind: "task" }))).toContain('data-testid="task-assignee">Sara<');
  expect(contact(visit({ assigneeName: null }))).not.toContain("Sara");
});

it("offers who can follow it and keeps who follows it now", () => {
  const render = (state: AppointmentState, more: Partial<Activity> = {}) =>
    renderToStaticMarkup(
      <Appointment
        entry={visit(more)}
        state={state}
        outcomes={[]}
        now={new Date(`${DAY}T08:00:00Z`)}
        t={t}
        locale="en"
      />,
    );
  const people = [
    { id: GIULIA, name: "Giulia" },
    { id: SARA, name: "Sara" },
  ];
  const html = render({ people, follower: SARA });
  expect(html).toContain("Who follows it");
  expect(html).toContain(`<option value="${SARA}" selected="">Sara<`);
  expect(html.match(/<option/g)).toHaveLength(2);
  expect(html).not.toContain("Some colleagues are not in the list");
  expect(render({ people, follower: SARA, left: true })).toContain(
    "Some colleagues are not in the list because they cannot see this contact.",
  );
  // Somebody who lost the right still follows it: moving the hour alone names nobody.
  const lost = render({ people }, { assigneeName: "Zoe" });
  expect(lost).toContain('<option value="" selected="">Zoe<');
  expect(lost.match(/<option/g)).toHaveLength(3);
  expect(render({}), "a database without the colleagues").not.toContain("<select");
  expect(render({ people, google: true })).toContain("the colleague gets a new one");
  expect(render({ people: people.slice(0, 1), google: true })).not.toContain("the colleague gets");
  expect(render({ people, kept: true })).toContain(
    "stays in the calendar of who followed it before",
  );
});

it("says in the bell what passed to the person", () => {
  const text = (activity?: "call" | "meeting" | "task") =>
    renderToStaticMarkup(
      NotificationItem({
        entry: {
          id: ID,
          kind: "task_assigned",
          createdAt: `${DAY}T09:00:00.000Z`,
          read: false,
          actorName: "Marco",
          ...(activity ? { activity } : {}),
        } as NotificationEntry,
        t,
        when: new Intl.DateTimeFormat("en"),
      } as Parameters<typeof NotificationItem>[0]),
    );
  expect(text("call")).toContain("Marco gave you a call to follow.");
  expect(text("meeting")).toContain("Marco gave you an appointment to follow.");
  for (const kind of ["task", undefined] as const)
    expect(text(kind)).toContain("Marco assigned you a task.");
});

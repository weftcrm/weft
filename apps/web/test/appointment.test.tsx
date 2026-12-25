// SPDX-License-Identifier: AGPL-3.0-only
// What the row of a call or an appointment offers, without a database.
import type { Activity, ActivityOutcome, AppointmentState } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { translator } from "../i18n/translate";
import { ActivityList } from "../ui/activity-list";
import { Appointment, AppointmentNotice } from "../ui/appointment";

vi.mock("next/headers", () => import("./fake-request"));

const t = translator("en");
const CONTACT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const REVISION = "33333333-3333-4333-8333-333333333333";
const UNDO = "44444444-4444-4444-8444-444444444444";
const now = new Date("2026-12-25T10:00:00Z");

const visit = (more: Partial<Activity> = {}): Activity => ({
  id: ID,
  contactId: CONTACT,
  contactName: "Anna",
  assigneeName: "Giulia",
  kind: "meeting",
  title: "Consultation",
  revision: REVISION,
  localTime: "2026-12-25T10:30",
  startsAt: "2026-12-25T09:30:00Z",
  timeZone: "Europe/Rome",
  ...more,
});
const later = { localTime: "2026-12-25T17:00", startsAt: "2026-12-25T16:00:00Z" };
const outcomes: ActivityOutcome[] = ["came", "missed", "moved", "refused"].map((code) => ({
  code,
  it: `${code} it`,
  en: `${code} en`,
}));
const render = (
  entry: Activity,
  state: AppointmentState | undefined = {},
  list: readonly ActivityOutcome[] = outcomes,
) =>
  renderToStaticMarkup(
    <Appointment
      entry={entry}
      state={state}
      outcomes={list}
      now={now}
      desk="/agenda?day=2026-12-25"
      t={t}
      locale="en"
    />,
  );
/** The part of the row before "Manage", and the part that "Manage" opens. */
const parts = (html: string) => {
  const at = html.indexOf("<details>");
  return [html.slice(0, at), html.slice(at)] as const;
};
const buttons = (html: string) =>
  [...html.matchAll(/<button.*?>(.*?)<\/button>/g)].map((m) => m[1]?.replace(/<.*?>/g, ""));

it("closes in one tap from the start time, with three outcomes at most in the row", () => {
  const [row, panel] = parts(render(visit()));
  expect(buttons(row)).toEqual(["came en", "missed en", "moved en"]);
  expect(buttons(panel)).toEqual(["Move", "refused en", "Cancel appointment"]);
  expect(row).toContain('aria-label="Outcome came en · Consultation"');
  expect(row).toContain('name="outcome" value="came"');
  expect(row).toContain(`name="revision" value="${REVISION}"`);
  expect(row).toContain('name="desk" value="/agenda?day=2026-12-25"');
  // The exact minute of the start counts as started.
  expect(buttons(parts(render(visit({ startsAt: now.toISOString() })))[0])).toHaveLength(3);
});

it("keeps every outcome behind Manage before the start time", () => {
  const [row, panel] = parts(render(visit(later)));
  expect(buttons(row)).toEqual([]);
  expect(buttons(panel)).toEqual([
    "Move",
    "came en",
    "missed en",
    "moved en",
    "refused en",
    "Cancel appointment",
  ]);
  expect(panel).toContain('type="datetime-local"');
  expect(panel).toContain('value="2026-12-25T17:00"');
  expect(panel).toContain("Central European Time");
});

it("says where to add outcomes when there are none", () => {
  const [row, panel] = parts(render(visit(), {}, []));
  expect(buttons(row)).toEqual([]);
  expect(buttons(panel)).toEqual(["Move", "Cancel appointment"]);
  expect(panel).toContain("Activity outcomes and status deadlines");
});

it("offers only the undo once it is over, and nothing without the right", () => {
  const outcome = outcomes[0]!;
  const { revision: _, ...closed } = visit({ outcome });
  expect(buttons(render(closed, { undo: UNDO }))).toEqual(["Undo last change"]);
  expect(buttons(render(closed, {}))).toEqual([]);
  const { revision: __, ...cancelled } = visit({ cancelled: true });
  expect(buttons(render(cancelled, { undo: UNDO }))).toEqual(["Undo last change"]);
  expect(
    renderToStaticMarkup(
      <Appointment entry={visit()} state={undefined} now={now} t={t} locale="en" />,
    ),
  ).toBe("");
  expect(render(visit({ kind: "task" }))).toBe("");
});

it("says what Weft cannot take back from Google and from the customer", () => {
  expect(render(visit(), { google: true })).toContain("the event stays in Google");
  expect(render(visit())).not.toContain("Google");
  expect(render(visit({ cancelled: true }), { google: true })).toContain(
    "The event stays in Google",
  );
  for (const entry of [visit(later), visit({ cancelled: true })])
    expect(render(entry, { reminded: true })).toContain("Nobody can call it back");
});

it("answers the change with its undo, and only with words it knows", () => {
  const notice = (query: Record<string, string>) =>
    renderToStaticMarkup(
      <AppointmentNotice query={query} desk="/agenda?day=2026-12-25" t={t} locale="en" />,
    );
  const done = { done: "appointment", of: CONTACT, appointmentUndo: UNDO };
  const moved = notice({ ...done, change: "move", to: "2026-12-28", reminded: "1" });
  expect(moved).toContain("Change saved.");
  expect(moved).toContain('href="/agenda?day=2026-12-28"');
  expect(moved).toContain("Nobody can call it back");
  expect(moved).toContain(`name="revision" value="${UNDO}"`);
  expect(notice({ ...done, change: "close" })).not.toContain("call it back");
  expect(notice({ ...done, change: "invented" })).toBe("");
  expect(notice({ ...done, change: "move", to: '"><script>', of: "x" })).not.toMatch(
    /script|<form/,
  );
});

it("leaves what is still to do, and stays in the history of the contact with its end", () => {
  const outcome = outcomes[0]!;
  const html = (entry: Activity, locale: "en" | "it") =>
    renderToStaticMarkup(
      <ActivityList
        rows={[entry]}
        t={translator(locale)}
        locale={locale}
        controls={() => "CONTROLS"}
      />,
    );
  expect(html(visit({ cancelled: true }), "en")).toContain("Cancelled");
  expect(html(visit({ cancelled: true }), "it")).toContain("Annullato");
  expect(html(visit({ outcome }), "it")).toContain("came it");
  expect(html(visit({ cancelled: true }), "en")).toContain("CONTROLS");
});

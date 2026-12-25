// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The forms of an appointment after a refusal, with the real component and the real action.
import { setImmediate } from "node:timers";
import type { Activity, AppointmentState } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ change: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  changeContactAppointment: core.change,
}));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// A redirect would put the answer in the address, and lose what was typed.
const redirect = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => ({ kind: "user", id: "person" }),
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));

import { ActivityInputError } from "@weft/core";
import { translator } from "../i18n/translate";
import { Appointment, Appointments } from "../ui/appointment";
import "./default-selected";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const t = translator("en");
const visit = (n: number, more: Partial<Activity> = {}): Activity => ({
  id: id(n),
  contactId: id(9),
  contactName: "Anna",
  assigneeName: "Giulia",
  kind: "meeting",
  title: `Consultation ${n}`,
  revision: id(5),
  localTime: "2026-12-25T10:30",
  startsAt: "2026-12-25T09:30:00Z",
  timeZone: "Europe/Rome",
  ...more,
});
const { revision: _, ...closed } = visit(1, { cancelled: true });
let root: Root;
let place: HTMLElement;

const settle = (go: () => void) =>
  act(async () => {
    go();
    for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
  });
const show = (rows: Activity[], query: Record<string, string> = {}, state: AppointmentState = {}) =>
  settle(() =>
    root.render(
      <Appointments
        states={Object.fromEntries(rows.map((row) => [row.id, state]))}
        query={query}
        desk="/agenda?day=2026-12-25"
        t={t}
        locale="en"
      >
        {rows.map((entry) => (
          <section key={entry.id} data-row={entry.id}>
            <Appointment
              entry={entry}
              state={state}
              outcomes={[]}
              now={new Date("2026-12-25T08:00:00Z")}
              desk="/agenda?day=2026-12-25"
              t={t}
              locale="en"
            />
          </section>
        ))}
      </Appointments>,
    ),
  );
const row = (n: number) => place.querySelector(`[data-row="${id(n)}"]`) as HTMLElement;
const field = (n: number) => row(n).querySelector("input[name=localTime]") as HTMLInputElement;
const submit = (form: HTMLFormElement | null | undefined) =>
  settle(() => {
    form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
const move = async (n: number, time: string) => {
  field(n).value = time;
  await submit(field(n).form);
};
/** The only answer on the page; it has the focus. */
const answer = () => {
  const alerts = [...place.querySelectorAll("[role=alert]")];
  expect(alerts).toHaveLength(1);
  expect(document.activeElement).toBe(alerts[0]);
  return alerts[0] as HTMLElement;
};

beforeEach(() => {
  core.change.mockReset().mockRejectedValue(new ActivityInputError("time"));
  redirect.mockReset();
  revalidatePath.mockReset();
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("keeps the typed time and the open row after a refusal, with the answer in that row", async () => {
  await show([visit(1), visit(2)]);
  expect(row(1).querySelector("details")?.open).toBe(false);
  await move(1, "2027-03-28T02:30");
  expect(core.change.mock.lastCall?.[4]).toMatchObject({ localTime: "2027-03-28T02:30" });
  expect(field(1).value).toBe("2027-03-28T02:30");
  expect(row(1).querySelector("details")?.open).toBe(true);
  expect(answer().textContent).toMatch(/^Enter a date and time that exist/);
  expect(row(1).contains(answer())).toBe(true);
  // The other row does not change, and nothing goes into the address.
  expect(field(2).value).toBe("2026-12-25T10:30");
  expect(row(2).querySelector("details")?.open).toBe(false);
  expect(redirect).not.toHaveBeenCalled();
  // A second refusal takes the focus again and keeps the second time.
  field(1).focus();
  await move(1, "2027-03-28T02:45");
  expect(field(1).value).toBe("2027-03-28T02:45");
  answer();
});

it("shows how the appointment is now when somebody else changed it, and keeps the typed time", async () => {
  await show([visit(1)]);
  core.change.mockRejectedValue(new ActivityInputError("stale"));
  await move(1, "2026-12-28T09:00");
  expect(revalidatePath.mock.calls.flat()).toEqual(["/agenda", `/contacts/${id(9)}`]);
  await show([visit(1, { localTime: "2026-12-25T16:15", revision: id(6) })]);
  expect(answer().textContent).toMatch(/Nothing was saved.*Now: Dec 25, 2026, 4:15\sPM\./);
  expect(field(1).value).toBe("2026-12-28T09:00");
  // The next attempt is about the appointment as the page shows it now.
  await submit(field(1).form);
  expect(core.change.mock.lastCall?.[4]).toMatchObject({
    revision: id(6),
    localTime: "2026-12-28T09:00",
  });
});

it("still says the typed time when the field or the row is gone", async () => {
  core.change.mockRejectedValue(new ActivityInputError("stale"));
  await show([visit(1), visit(2)]);
  await move(1, "2026-12-28T09:00");
  await show([closed, visit(2)], {}, { undo: id(7) });
  expect(row(1).contains(answer())).toBe(true);
  expect(answer().textContent).toMatch(/You typed: Dec 28, 2026, 9:00\sAM\./);
  await show([visit(2)]);
  expect(answer().textContent).toMatch(/no longer in this list\. You typed: Dec 28, 2026/);
  expect(answer().querySelector("a")?.getAttribute("href")).toBe(`/contacts/${id(9)}#activities`);
});

it("puts a refused undo in the place of the notice, and a saved change ends the refusal", async () => {
  const done = { done: "appointment", change: "move", of: id(9), appointmentUndo: id(7) };
  await show([visit(1)], done);
  expect(place.querySelector("[role=status]")?.textContent).toContain("Change saved.");
  await submit(place.querySelector("input[value=undo]")?.closest("form"));
  expect(answer().closest("section")).toBeNull();
  expect(place.querySelector("[role=status]")).toBeNull();
  await show([visit(1)], { ...done, appointmentUndo: id(8) });
  expect(place.querySelector("[role=alert]")).toBeNull();
  expect(place.querySelector("[role=status]")?.textContent).toContain("Change saved.");
});

it("keeps the chosen colleague after a refusal, while they are in the list", async () => {
  const people = [
    { id: id(6), name: "Luca" },
    { id: id(3), name: "Giulia" },
    { id: id(4), name: "Sara" },
  ];
  const choice = () => row(1).querySelector("select[name=assignee]") as HTMLSelectElement;
  await show([visit(1)], {}, { people, follower: id(3) });
  expect(choice().value).toBe(id(3));
  core.change.mockRejectedValue(new ActivityInputError("assignee"));
  choice().value = id(4);
  await move(1, "2026-12-28T09:00");
  expect(core.change.mock.lastCall?.[4]).toMatchObject({ assignee: id(4) });
  expect(answer().textContent).toContain("Choose somebody else");
  expect(choice().value).toBe(id(4));
  expect(field(1).value).toBe("2026-12-28T09:00");
  // Sara can no longer follow it: the choice is again who follows it now.
  await show([visit(1)], {}, { people: people.slice(0, 2), follower: id(3) });
  expect(choice().value).toBe(id(3));
});

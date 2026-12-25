// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// "Schedule activity" and "Assign task" after a refusal, with the real page part and action.
import { setImmediate } from "node:timers";
import type { ContactActivities } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  addContactActivity: core.add,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
const redirect = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => ({ kind: "user", id: "person" }),
}));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "fixture" }));

import { ActivityInputError } from "@weft/core";
import { Activities } from "../app/contacts/[id]/activities";
import { translator } from "../i18n/translate";
import "./default-selected";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const people = [
  { id: id(1), name: "Giulia" },
  { id: id(2), name: "Sara" },
];
const view = {
  rows: [],
  next: null,
  canAdd: true,
  editableTasks: [],
  timeZone: "Europe/Rome",
  assignees: people,
  colleagues: { people, left: true },
  options: [{ code: "came", it: "Presentato", en: "Came", active: true }],
} as unknown as ContactActivities;
let root: Root;
let place: HTMLElement;

const settle = (go: () => void) =>
  act(async () => {
    go();
    for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
  });
const show = (more: Partial<ContactActivities> = {}) =>
  settle(() =>
    root.render(
      <Activities
        t={translator("en")}
        locale="en"
        contact={id(9)}
        view={{ ...view, ...more }}
        done={undefined}
        error={undefined}
        peoplePrefix=""
        undo={null}
        query={{}}
        now={new Date("2026-12-25T08:00:00Z")}
      />,
    ),
  );
const form = (label: string) =>
  place.querySelector(`form[aria-label="${label}"]`) as HTMLFormElement;
const field = (label: string, name: string) =>
  form(label).elements.namedItem(name) as HTMLInputElement;
const send = async (label: string, values: Record<string, string>) => {
  for (const [name, value] of Object.entries(values)) field(label, name).value = value;
  await settle(() => {
    form(label).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
};
const values = (label: string, names: string[]) =>
  Object.fromEntries(names.map((name) => [name, field(label, name).value]));

beforeEach(() => {
  core.add.mockReset().mockRejectedValue(new ActivityInputError("time"));
  redirect.mockReset();
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("keeps everything that was typed for a call or an appointment, in the open form", async () => {
  await show();
  const label = "Schedule activity";
  expect(form(label).closest("details")?.open).toBe(false);
  expect(field(label, "assignee").value, "who writes comes first").toBe(id(1));
  expect(form(label).textContent).toContain("Some colleagues are not in the list");
  const typed = {
    kind: "meeting",
    outcome: "came",
    title: "Fitting",
    localTime: "2027-03-28T02:30",
    assignee: id(2),
  };
  await send(label, typed);
  expect(core.add.mock.lastCall?.[4]).toMatchObject({ kind: "meeting", assignee: id(2) });
  expect(values(label, Object.keys(typed))).toEqual(typed);
  expect(form(label).closest("details")?.open).toBe(true);
  const alert = form(label).querySelector("[role=alert]");
  expect(alert?.textContent).toMatch(/exist/);
  expect(document.activeElement).toBe(alert);
  expect(redirect).not.toHaveBeenCalled();
  // The other form says nothing.
  expect(form("Assign task").querySelector("[role=alert]")).toBeNull();
  expect(form("Assign task").closest("details")?.open).toBe(false);

  core.add.mockRejectedValue(new ActivityInputError("assignee"));
  await send(label, { title: "Second fitting" });
  expect(form(label).querySelector("[role=alert]")?.textContent).toContain("Choose somebody else");
  expect(field(label, "title").value).toBe("Second fitting");
  expect(field(label, "assignee").value).toBe(id(2));
});

it("keeps what was typed for a task", async () => {
  await show();
  const typed = { title: "Send samples", localTime: "2027-03-28T02:30", assignee: id(2) };
  await send("Assign task", typed);
  expect(values("Assign task", Object.keys(typed))).toEqual(typed);
  expect(form("Assign task").querySelector("[role=alert]")).not.toBeNull();
  expect(form("Schedule activity").querySelector("[role=alert]")).toBeNull();
});

it("asks nothing about the colleague on a database that cannot tell", async () => {
  const { colleagues: _, ...before } = view;
  await show({ ...before, colleagues: null });
  expect(form("Schedule activity").elements.namedItem("assignee")).toBeNull();
});

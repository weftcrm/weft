// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The form of the opening hours, with the real component and an action that records what it gets.
import { SITE_HOURS_BOUNDS, type SiteHours, type SiteHoursView } from "@weft/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SiteHoursForm } from "../app/settings/site-hours-form";
import {
  SITE_HOURS_TEXTS,
  type SiteHoursAnswer,
  type SiteHoursTexts,
} from "../app/settings/site-hours-texts";
import { type MessageKey, translator } from "../i18n/translate";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const t = translator("en");
const texts = Object.fromEntries(
  SITE_HOURS_TEXTS.map((name) => [name, t(`settings.hours.${name}` as MessageKey)]),
) as SiteHoursTexts;
const WEEK = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const action = vi.fn(
  async (
    _: SiteHoursAnswer,
    _change: { site: string; mark: string; data: SiteHours },
  ): Promise<SiteHoursAnswer> => null,
);
const view = (more: Partial<SiteHoursView> = {}): SiteHoursView => ({
  id: "site",
  zone: "Europe/Rome",
  mark: "seen",
  saved: null,
  today: "2031-03-03",
  people: [
    { id: "anna", name: "Anna" },
    { id: "bruno", name: null },
  ],
  problem: "hours",
  late: false,
  next: null,
  ...more,
});
let root: Root;
let place: HTMLElement;

const show = (more: Partial<SiteHoursView> = {}) =>
  act(async () =>
    root.render(
      <SiteHoursForm
        view={view(more)}
        weekdays={WEEK}
        bounds={SITE_HOURS_BOUNDS}
        texts={texts}
        action={action}
      />,
    ),
  );
const press = (label: string) =>
  act(async () => {
    const found = [...place.querySelectorAll("button")].find(
      (one) => (one.getAttribute("aria-label") ?? one.textContent) === label,
    );
    if (!found) throw new Error(`no button "${label}"`);
    found.click();
  });
const tick = (name: string) =>
  act(async () => {
    const label = [...place.querySelectorAll("label")].find((one) => one.textContent === name);
    label?.querySelector("input")?.click();
  });
const sent = () => action.mock.lastCall?.[1];

beforeEach(() => {
  action.mockReset().mockResolvedValue(null);
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("gives the same hours to six days with five taps", async () => {
  await show();
  await press("Monday: Add hours");
  await press("Monday: Add hours");
  await press("Same hours from Monday to Saturday");
  await tick("Anna");
  await press("Save the hours");
  expect(sent()).toMatchObject({ site: "site", mark: "seen", data: { receivers: ["anna"] } });
  expect(sent()?.data.hours).toEqual(
    [1, 2, 3, 4, 5, 6].flatMap((weekday) => [
      { weekday, day: null, opens: "09:00", closes: "13:00" },
      { weekday, day: null, opens: "15:00", closes: "19:00" },
    ]),
  );
});

it("replaces the hours of the other days, and leaves Sunday and the special days", async () => {
  const hours = [
    { weekday: 1, day: null, opens: "10:00", closes: "12:00" },
    { weekday: 3, day: null, opens: "08:00", closes: "20:00" },
    { weekday: 7, day: null, opens: "16:00", closes: "18:00" },
    { weekday: null, day: "2031-03-02", opens: null, closes: null },
    { weekday: null, day: "2031-03-03", opens: null, closes: null },
  ];
  await show({
    saved: { minutes: 45, gap: 5, notice: 180, daysAhead: 20, receivers: ["anna", "gone"], hours },
  });
  await press("Same hours from Monday to Saturday");
  await press("Add a day");
  await press("Save the hours");
  const data = sent()?.data;
  // Who left the site and the date that is over are not sent again.
  expect(data).toMatchObject({ minutes: 45, gap: 5, notice: 180, daysAhead: 20 });
  expect(data?.receivers).toEqual(["anna"]);
  expect(data?.hours.map((row) => `${row.weekday ?? row.day} ${row.opens}`)).toEqual([
    "1 10:00",
    "7 16:00",
    "2031-03-03 null",
    "2 10:00",
    "3 10:00",
    "4 10:00",
    "5 10:00",
    "6 10:00",
    "2031-03-04 null",
  ]);
});

it("chooses the only person of the site, and hides a name that the reader may not see", async () => {
  await show({ people: [{ id: "bruno", name: null }] });
  expect(place.textContent).toContain("Name hidden");
  await press("Save the hours");
  expect(sent()?.data.receivers).toEqual(["bruno"]);
});

it("keeps what the person wrote when the data changed, and offers to reload", async () => {
  action.mockResolvedValue("error.changed");
  await show();
  await press("Tuesday: Add hours");
  await press("Save the hours");
  expect(place.querySelector("[role=alert]")?.textContent).toBe(texts["error.changed"]);
  expect(place.querySelector("a")?.textContent).toBe("Reload the page");
  expect(place.querySelectorAll("[data-weekday='2'] input[type=time]")).toHaveLength(2);
  await press("Tuesday: remove");
  expect(place.querySelectorAll("[data-weekday='2'] input[type=time]")).toHaveLength(0);
});

it("offers a visit by video only when the owner says so", async () => {
  await show();
  await press(texts.save);
  expect(sent()?.data.video).toBe(false);
  await tick(texts.video);
  await press(texts.save);
  expect(sent()?.data.video).toBe(true);
});

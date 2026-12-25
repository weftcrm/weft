// SPDX-License-Identifier: AGPL-3.0-only
// What Settings says about the key of the website of each site.
import type { SiteKeyView } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("../app/settings/actions", () => ({ siteKeyAction: async () => ({}) }));

import { SiteKeyPart } from "../app/settings/site-key";

const view = (more: Partial<SiteKeyView>, key?: Partial<NonNullable<SiteKeyView["key"]>>) => ({
  id: "site",
  zone: "Europe/Rome",
  key: key
    ? {
        id: "seen",
        active: true,
        madeAt: "2031-03-01T10:00:00Z",
        usedAt: null,
        agent: null,
        oldUntil: null,
        refused: 0,
        ...key,
      }
    : null,
  today: 0,
  waiting: null,
  people: [],
  ...more,
});
const say = (...views: SiteKeyView[]) =>
  renderToStaticMarkup(
    <SiteKeyPart locale="en" views={views} names={new Map([["site", "Milano"]])} />,
  );

it("shows nothing to a person who may not change a site", () => expect(say()).toBe(""));

it("says when the key was used, how many requests arrived, and in the time of the site", () => {
  expect(say(view({}))).toContain("No key: the website cannot send requests.");
  expect(say(view({}, {}))).toContain("On · never used · requests today: 0");
  const html = say(view({ today: 7 }, { active: false, usedAt: "2031-03-03T10:00:00Z" }));
  expect(html).toMatch(/Off · last used [^·]*11:00[^·]* · requests today: 7/);
});

it("says since when requests wait, how many were refused, and until when the old key works", () => {
  const html = say(
    view({ waiting: "2031-03-03T10:00:00Z" }, { refused: 4, oldUntil: "2031-03-03T12:00:00Z" }),
  );
  expect(html).toMatch(/waiting since [^.]*11:00/);
  expect(html).toContain("too many: 4.");
  expect(html).toMatch(/previous key also works, until [^.]*1:00/);
});

it("counts the bookings, the ones refused by the limit, and the ones that wait for a decision", () => {
  const quiet = say(view({ bookings: { today: 3, refused: 0, stuck: 0 } }, {}));
  expect(quiet).toContain("requests today: 0 · bookings today: 3");
  expect(quiet).not.toContain("form__notice");
  const html = say(view({ bookings: { today: 30, refused: 5, stuck: 2 } }, {}));
  expect(html).toContain("Bookings refused today: 5.");
  expect(html).toContain("Bookings that wait for a decision: 2.");
});

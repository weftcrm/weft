// SPDX-License-Identifier: AGPL-3.0-only
// What the pages say about a visit that was booked from the website, and about one by video.
import type { Activity, NotificationEntry, SiteBooking, SiteRequest } from "@weft/core";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("../app/contacts/actions", () => ({
  settleBookingAction: async () => {},
  changeAppointmentAction: async () => ({ attempt: 0 }),
}));
vi.mock("../app/notifications/actions", () => ({
  markReadAction: async () => {},
  openAction: async () => {},
}));

import { SiteRequestBody, StuckBookings } from "../app/contacts/[id]/site-request";
import { NotificationList } from "../app/notifications/entry";
import { translator } from "../i18n/translate";
import { ActivityList } from "../ui/activity-list";
import { Appointment } from "../ui/appointment";

const html = (node: ReactNode) => renderToStaticMarkup(node);
const visit: Activity = {
  id: "a",
  contactId: "c",
  contactName: "Lia Verdi",
  kind: "meeting",
  title: "Website",
  assigneeName: "Anna",
  localTime: "2031-03-04T10:00",
  startsAt: "2031-03-04T09:00:00Z",
  timeZone: "Europe/Rome",
  revision: "r",
  website: true,
  video: true,
};
const booking: SiteBooking = {
  id: "b",
  state: "stuck",
  reason: "person",
  at: "2031-03-04T09:00:00Z",
  zone: "Europe/Rome",
  minutes: 60,
  video: true,
};
const list = (entry: Activity, locale: "it" | "en" = "it") =>
  html(<ActivityList agenda rows={[entry]} t={translator(locale)} locale={locale} />);

it("says in the agenda that an appointment is by video and comes from the website", () => {
  expect(list(visit)).toContain("Visita prenotata dal sito");
  expect(list(visit)).toContain("Appuntamento in video");
  expect(list(visit, "en")).toContain("Visit booked from the website");
  expect(list({ ...visit, video: false })).toContain(">Incontro<");
  // A person can write the same word: only a booking is translated.
  expect(list({ ...visit, website: false })).toContain("<strong>Website</strong>");
});

it("changes an appointment to one by video and back, and leaves a call alone", () => {
  const forms = (entry: Activity) =>
    html(
      <Appointment
        entry={entry}
        state={{}}
        now={new Date("2031-03-03T09:00:00Z")}
        t={translator("en")}
        locale="en"
      />,
    );
  expect(forms(visit)).toMatch(/name="operation" value="shop".*Change to the shop/);
  expect(forms({ ...visit, video: false })).toMatch(/value="video".*Change to video/);
  const { video: _, ...call } = visit;
  expect(forms({ ...call, kind: "call" })).not.toMatch(/Change to/);
});

it("asks for a decision about a booking without an appointment, in the time of the site", () => {
  const requests: SiteRequest[] = [
    { id: "r", at: "2031-03-03T08:00:00Z", details: { name: "Lia" }, booking },
    {
      id: "s",
      at: "2031-03-03T08:00:00Z",
      details: { name: "Lia" },
      booking: { ...booking, id: "other", state: "booked", reason: null },
    },
  ];
  const part = (people: { id: string; name: string }[], query = {}) =>
    html(
      <StuckBookings locale="en" contact="c" requests={requests} people={people} query={query} />,
    );
  const page = part([{ id: "anna", name: "Anna" }]);
  expect(page).toMatch(/10:00[^<]*by video/);
  expect(page).toContain("no longer works at this site");
  expect(page).toContain("Give the hour back");
  expect(page).not.toContain("other");
  expect(part([]), "a reader who cannot decide").not.toContain("<form");
  expect(part([], { bookingError: "stale" })).toContain("Somebody else decided already.");
  expect(part([], { bookingError: "<b>" })).not.toContain("&lt;b");
});

it("shows the hour of a booking with the request, and nothing for a contact form", () => {
  const body = (one: SiteBooking | null) =>
    html(
      <SiteRequestBody
        t={translator("it")}
        locale="it"
        details={{ name: "Lia" }}
        booking={one}
        when={String}
      />,
    );
  expect(body({ ...booking, state: "booked", video: false })).toMatch(
    /martedì 4 marzo 2031[^<]*10:00 · in negozio · prenotata</,
  );
  expect(body(null)).not.toContain("prenotata");
});

it("tells who receives the visit, and who must decide, without the name of the visitor", () => {
  const rows = [
    {
      id: "1",
      kind: "task_assigned",
      createdAt: "2031-03-03T08:00:00Z",
      read: false,
      actorName: null,
      activity: "meeting",
      website: true,
    },
    {
      id: "2",
      kind: "web_booking",
      createdAt: "2031-03-03T08:00:00Z",
      read: false,
      at: booking.at,
      zone: booking.zone,
    },
  ] as NotificationEntry[];
  const when = new Intl.DateTimeFormat("en", { timeZone: "UTC", timeStyle: "short" });
  const page = html(<NotificationList rows={rows} t={translator("en")} when={when} />);
  expect(page).toContain("New appointment booked from the website.");
  expect(page).toMatch(/A visit booked from the website for Mar 4, 2031, 10:00/);
});

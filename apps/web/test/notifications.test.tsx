// SPDX-License-Identifier: AGPL-3.0-only
// The notifications pages without a database (slice S24): the preferences
// form, the bell's count and the addresses, the way back to a notification
// through sign-in, the app's address as the worker reads it, and the names
// of the actions of a row.
import { type NotificationEntry, NotificationInputError, readAppOrigin } from "@weft/core";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { historyActionLabel } from "../app/history/labels";
import { NotificationItem, NotificationList } from "../app/notifications/entry";
import { translator } from "../i18n/translate";
import {
  afterSignIn,
  DESTINATION_COOKIE,
  destinationCookie,
  signInDestination,
} from "../lib/destination";
import { EDGE_HEADER, readBaseURL } from "../lib/edge";
import { bellCount, notificationPath, readPreferenceForm } from "../lib/notifications";
import { recoveryCodesPage } from "../lib/second-factor";
import { proxy } from "../proxy";

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};

describe("notifications pages", () => {
  it("read a ticked box as on and a missing one as off", () => {
    expect(
      readPreferenceForm(form({ kind: "task_assigned", inApp: "on", email: "on", locale: "it" })),
    ).toEqual({ kind: "task_assigned", inApp: true, email: true, locale: "it" });
    expect(readPreferenceForm(form({ kind: "task_assigned", locale: "en" }))).toEqual({
      kind: "task_assigned",
      inApp: false,
      email: false,
      locale: "en",
    });
  });

  it("refuse a choice Weft does not know, and a box sent with another value", () => {
    for (const fields of [
      { kind: "contact_created", locale: "en" },
      { kind: "task_assigned" },
      { kind: "task_assigned", locale: "fr" },
      { kind: "task_assigned", locale: "en", email: "true" },
      { kind: "task_assigned", locale: "en", inApp: "" },
      { locale: "en" },
    ]) {
      expect(() => readPreferenceForm(form(fields)), JSON.stringify(fields)).toThrow(
        NotificationInputError,
      );
    }
  });

  it("show the bell's count up to 99, then 99+", () => {
    expect([0, 1, 99, 100, 200].map(bellCount)).toEqual(["0", "1", "99", "99+", "99+"]);
  });

  it("open a notification at its own address", () => {
    const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    expect(notificationPath(id)).toBe(`/notifications/${id}`);
    expect(notificationPath("../x")).toBe("/notifications/..%2Fx");
  });
});

const ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

it.each([
  ["en", "Status change notification sent", "Action completed", "Record or value already exists"],
  [
    "it",
    "Notifica interna di cambio stato inviata",
    "Azione completata",
    "Record o valore già presente",
  ],
] as const)(
  "labels status history and shared rule results in %s",
  (lang, label, saved, conflict) => {
    const t = translator(lang);
    expect(historyActionLabel(t, "core.contact.status_notified")).toBe(label);
    expect(t("automation.result.saved")).toBe(saved);
    expect(t("automation.result.conflict")).toBe(conflict);
  },
);

it.each([
  ["en", "A contact’s status changed.", "contact_status"],
  ["it", "È cambiato lo stato di un contatto.", "contact_status"],
  ["en", "A record was created or changed.", "record_saved"],
  ["it", "Una scheda è stata creata o modificata.", "record_saved"],
] as const)("shows a fixed notice and its open button in %s", (lang, text, kind) => {
  const markup = renderToStaticMarkup(
    NotificationItem({
      entry: {
        id: ID,
        createdAt: "2026-07-01T10:00:00Z",
        read: false,
        kind,
        actorName: "Invisible",
      },
      t: translator(lang),
      when: new Intl.DateTimeFormat(lang, { timeZone: "UTC" }),
      markRead: false,
    }),
  );
  expect(markup).toContain(text);
  expect(markup).toContain("<form");
  expect(markup).not.toContain("Invisible");
});

describe("a contact given to another person", () => {
  it("names who gave it, and opens only what the person still reads", () => {
    const row = (
      kind: "contact_received" | "contact_lost",
      canOpen: boolean,
      stays = 0,
      contacts = 1,
    ) =>
      renderToStaticMarkup(
        NotificationItem({
          entry: {
            id: ID,
            createdAt: "2026-07-01T10:00:00Z",
            read: false,
            kind,
            canOpen,
            stays,
            contacts,
            actorName: "Sara",
          },
          t: translator("en"),
          when: new Intl.DateTimeFormat("en", { timeZone: "UTC" }),
          markRead: false,
        }),
      );
    expect(row("contact_received", true)).toContain("Sara gave you a contact.");
    expect(row("contact_received", true)).toContain("<form");
    expect(row("contact_lost", false)).toContain(
      "Sara gave one of your contacts to another person.",
    );
    expect(row("contact_lost", false)).not.toContain("<form");
    expect(row("contact_lost", false)).not.toContain("restricted");
    expect(row("contact_lost", false, 1)).toContain(
      "to another person. A restricted activity that also concerns another contact stays with you.",
    );
    expect(row("contact_lost", false, 3)).toContain(
      "3 restricted activities that also concern other contacts stay with you.",
    );
    // A group: one notice for all of it, which leads to the list and to no contact.
    const received = row("contact_received", false, 0, 12);
    expect(received).toContain("Sara gave you 12 contacts.");
    expect(received).toContain('href="/contacts?view=mine"');
    const lost = row("contact_lost", false, 1, 12);
    expect(lost).toContain("Sara gave 12 of your contacts to another person. A restricted");
    expect(lost).not.toContain("href");
  });
});

describe("a contact taken over", () => {
  it("names the contact to the people responsible only", () => {
    const row = (kind: "contact_taken" | "contact_taken_team", contactName?: string, stays = 0) =>
      renderToStaticMarkup(
        NotificationItem({
          entry: {
            id: ID,
            createdAt: "2026-07-01T10:00:00Z",
            read: false,
            kind,
            canOpen: false,
            actorName: "Marco",
            stays,
            contacts: 1,
            ...(contactName && { contactName }),
          },
          t: translator("en"),
          when: new Intl.DateTimeFormat("en", { timeZone: "UTC" }),
          markRead: false,
        }),
      );
    expect(row("contact_taken")).toContain("Marco took over one of your contacts.");
    expect(row("contact_taken")).not.toContain("restricted");
    expect(row("contact_taken", undefined, 1)).toContain(
      "your contacts. A restricted activity that also concerns another contact stays with you.",
    );
    expect(row("contact_taken_team", "Anna")).toContain(
      "Marco took over a contact of a colleague: Anna.",
    );
    expect(row("contact_taken_team")).toContain("Marco took over a contact of a colleague.");
  });
});

describe("the way back to a notification through sign-in", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps only the path of one notification's page, nothing else", () => {
    expect(signInDestination(`/notifications/${ID}`)).toBe(`/notifications/${ID}`);
    for (const value of [
      undefined,
      "",
      "/",
      "/contacts",
      "/notifications",
      `/notifications/${ID.toUpperCase()}`,
      `/notifications/${ID}/`,
      `/notifications/${ID}?x=1`,
      `//weft.example.test/notifications/${ID}`,
      `https://weft.example.test/notifications/${ID}`,
      `/notifications/${ID}\r\nSet-Cookie: x=1`,
      "/notifications/../admin",
    ]) {
      expect(signInDestination(value), String(value)).toBeUndefined();
      expect(afterSignIn(value as string | undefined), String(value)).toBe("/");
    }
    expect(afterSignIn(`/notifications/${ID}`)).toBe(`/notifications/${ID}`);
    expect(destinationCookie("/contacts", true)).toBeUndefined();
    expect(destinationCookie(`/notifications/${ID}`, true)).toBe(
      `${DESTINATION_COOKIE}=/notifications/${ID}; Path=/; Max-Age=900; HttpOnly; SameSite=Lax; Secure`,
    );
    expect(destinationCookie(`/notifications/${ID}`, false)).not.toContain("Secure");
  });

  it("is kept by the proxy when a signed-out visitor opens the link of an email", async () => {
    const EDGE = "e".repeat(32);
    vi.stubEnv("WEFT_EDGE_SECRET", EDGE);
    vi.stubEnv("WEFT_DATABASE_URL", "");
    vi.stubEnv("WEFT_BASE_URL", "https://weft.example.test");
    const visit = (path: string, method = "GET") =>
      proxy(
        new NextRequest(`http://127.0.0.1:3100${path}`, {
          method,
          headers: { [EDGE_HEADER]: EDGE },
        }),
      );
    const opened = await visit(`/notifications/${ID}`);
    expect(opened?.status).toBe(303);
    expect(opened?.headers.get("location")).toBe("https://weft.example.test/sign-in");
    expect(opened?.headers.getSetCookie()).toEqual([
      `${DESTINATION_COOKIE}=/notifications/${ID}; Path=/; Max-Age=900; HttpOnly; SameSite=Lax; Secure`,
    ]);
    // Any other page is not kept.
    for (const path of ["/contacts", "/notifications", `/notifications/${ID}x`]) {
      const other = await visit(path);
      expect(other?.status, path).toBe(303);
      expect(other?.headers.getSetCookie(), path).toEqual([]);
    }
  });

  it("ends the page of recovery codes at the kept notification, and home otherwise", () => {
    const headers = new Headers({ "accept-language": "en" });
    expect(recoveryCodesPage(headers, ["a1b2-c3d4"], `/notifications/${ID}`)).toContain(
      `<a href="/notifications/${ID}">`,
    );
    expect(recoveryCodesPage(headers, ["a1b2-c3d4"], "https://elsewhere.example.test/")).toContain(
      '<a href="/">',
    );
    expect(recoveryCodesPage(headers, ["a1b2-c3d4"])).toContain('<a href="/">');
  });
});

describe("the app's address", () => {
  it("is read by the worker with the app's own rule", () => {
    for (const base of [
      undefined,
      "",
      "weft.example.test",
      "https://weft.example.test",
      "https://weft.example.test:8443/x?y#z",
      "http://weft.example.test",
      "http://localhost:3000",
      "http://127.0.0.1:3100/",
      "http://192.0.2.10",
      "https://user:secret@weft.example.test",
      "https://user@weft.example.test",
      "ftp://weft.example.test",
      "javascript:alert(1)",
    ]) {
      expect(readAppOrigin(base), String(base)).toEqual(readBaseURL(base));
    }
  });
});

describe("a row of the bell", () => {
  const entry: NotificationEntry = {
    id: ID,
    kind: "task_assigned",
    createdAt: "2030-05-08T08:00:00.000Z",
    read: false,
    actorName: "Marco",
  };
  const when = new Intl.DateTimeFormat("it", { timeZone: "Europe/Rome" });

  it("distinguishes a delegated assignment by a personal key from one by an app", () => {
    for (const [locale, assistantKind, text] of [
      ["it", "access", "Assistente di Marco (Demo)"],
      ["en", "access", "Assistant of Marco (Demo)"],
      ["it", "key", "Assistente di Marco (chiave personale: Demo)"],
      ["en", "key", "Assistant of Marco (personal key: Demo)"],
    ] as const) {
      const html = renderToStaticMarkup(
        <NotificationItem
          entry={{ ...entry, assistantKind, assistantLabel: "Demo" }}
          t={translator(locale)}
          when={when}
          markRead
        />,
      );
      expect(html).toContain(text);
    }
  });

  it("links a credit limit notice to AI settings without a task action", () => {
    for (const locale of ["en", "it"] as const) {
      const t = translator(locale);
      const html = renderToStaticMarkup(
        <NotificationItem
          entry={{ id: ID, createdAt: entry.createdAt, read: false, kind: "ai_limit" }}
          t={t}
          when={when}
          markRead
        />,
      );
      expect(html).toContain(t("ai.notice"));
      expect(html).toContain('href="/settings/ai"');
      expect(html).toContain(t("notifications.markRead"));
      expect(html).not.toContain(t("notifications.open"));
    }
  });

  it("links a kept-sale review reminder to privacy reviews without any name", () => {
    for (const locale of ["en", "it"] as const) {
      const t = translator(locale);
      const html = renderToStaticMarkup(
        <NotificationItem
          entry={{ id: ID, createdAt: entry.createdAt, read: false, kind: "sales_review_due" }}
          t={t}
          when={when}
          markRead
        />,
      );
      expect(html).toContain(t("notifications.sales_review_due"));
      expect(html).toContain('href="/records#privacy"');
      expect(html).toContain(t("notifications.markRead"));
    }
  });

  it("names the personal key on connection and confirmation notices", () => {
    for (const notice of [
      { kind: "assistant_connected", app: "Demo", origin: null },
      { kind: "assistant_confirmation", confirmation: ID },
    ] as const) {
      const html = renderToStaticMarkup(
        <NotificationItem
          entry={{
            id: ID,
            createdAt: entry.createdAt,
            read: false,
            ...notice,
            actorName: "Marco",
            assistantKind: "key",
            assistantLabel: "Demo",
          }}
          t={translator("it")}
          when={when}
          markRead
        />,
      );
      expect(html).toContain("Assistente di Marco (chiave personale: Demo)");
    }
  });

  it("names each action with the text, the contact and the time of its row, and opens with a POST", () => {
    const html = renderToStaticMarkup(
      <ul>
        <NotificationItem entry={entry} t={translator("it")} when={when} markRead />
      </ul>,
    );
    const name = ` – Marco ti ha assegnato un compito. – ${when.format(new Date(entry.createdAt))}`;
    expect(html).toContain(`Apri<span class="shell__hidden">${name}</span>`);
    expect(html).toContain(`Segna come letta<span class="shell__hidden">${name}</span>`);
    // No link that opens on a GET.
    expect(html).not.toContain("<a ");
    expect(html).toContain(`name="id" value="${ID}"`);
  });

  it("gives two rows of the same actor and title different names: their contacts and times differ", () => {
    const other: NotificationEntry = {
      ...entry,
      id: "2a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      createdAt: "2030-05-09T08:00:00.000Z",
    };
    const html = renderToStaticMarkup(
      <ul>
        <NotificationItem entry={entry} t={translator("it")} when={when} markRead />
        <NotificationItem entry={other} t={translator("it")} when={when} markRead />
      </ul>,
    );
    const names = [...html.matchAll(/Apri<span class="shell__hidden">([^<]*)<\/span>/g)].map(
      (match) => match[1],
    );
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    // A hidden contact is named as hidden, not left out.
    // S66 supersedes that rule for notices. Omit even the contact placeholder.
    expect(html).not.toContain("Contatto:");
  });

  it("numbers the rows of the list that share every word: two tasks of one title, contact and minute", () => {
    const twin: NotificationEntry = {
      ...entry,
      id: "4a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      createdAt: "2030-05-08T08:00:40.000Z",
    };
    const minute = new Intl.DateTimeFormat("it", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Europe/Rome",
    });
    expect(minute.format(new Date(twin.createdAt))).toBe(minute.format(new Date(entry.createdAt)));
    const html = renderToStaticMarkup(
      <NotificationList rows={[entry, twin]} t={translator("it")} when={minute} />,
    );
    for (const action of ["Apri", "Segna come letta"]) {
      const names = [
        ...html.matchAll(new RegExp(`${action}<span class="shell__hidden">([^<]*)</span>`, "g")),
      ].map((match) => match[1]);
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(2);
      expect(names[0]).toMatch(/ – 1 di 2 uguali$/);
      expect(names[1]).toMatch(/ – 2 di 2 uguali$/);
    }
    // A row whose name is its own gets no number.
    const alone = renderToStaticMarkup(
      <NotificationList rows={[entry]} t={translator("it")} when={minute} />,
    );
    expect(alone).not.toContain("uguali");
  });
});

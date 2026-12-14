// SPDX-License-Identifier: AGPL-3.0-only
// Render tests of the app shell and the empty rooms, in each interface language.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AgendaPage, { generateMetadata as agendaMetadata } from "../app/agenda/page";
import ContactsPage, { generateMetadata as contactsMetadata } from "../app/contacts/(list)/page";
import RootLayout, { generateMetadata as layoutMetadata } from "../app/layout";
import NotificationsPage from "../app/notifications/page";
import HomePage from "../app/page";
import SettingsPage, { generateMetadata as settingsMetadata } from "../app/settings/page";
import { translator } from "../i18n/translate";
import { AppShell } from "../ui/shell";
import { SEQUENCES } from "../ui/shortcuts";
import { resetFakeRequest } from "./fake-request";

vi.mock("next/headers", () => import("./fake-request"));
const navigation = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ push: () => undefined }),
}));

const LANGUAGES = [
  {
    language: "English",
    locale: "en",
    menu: ["Contacts", "Agenda", "Settings"],
    records: "Record types",
    notificationsShortcut: "Go to Notifications",
    menuName: "Main menu",
    skip: "Skip to content",
    description: "Open source modular platform with AI at the center, launched as a CRM.",
    home: ["Welcome to Weft", "Choose a section from the menu."],
    contacts: ["Contacts", "The people and companies you work with.", "No contacts yet."],
    agenda: ["Agenda", "Calls, meetings and tasks, day by day.", "Nothing scheduled."],
    settings: ["Settings", "Language", "Interface language", "Save"],
    titles: ["Contacts · Weft", "Agenda · Weft", "Settings · Weft"],
  },
  {
    language: "Italian",
    locale: "it",
    menu: ["Contatti", "Agenda", "Impostazioni"],
    records: "Tipi di record",
    notificationsShortcut: "Vai a Notifiche",
    menuName: "Menu principale",
    skip: "Vai al contenuto",
    description: "Piattaforma modulare open source con l&#x27;AI al centro, lanciata come CRM.",
    home: ["Ti diamo il benvenuto in Weft", "Scegli una sezione dal menu."],
    contacts: ["Contatti", "Le persone e le aziende con cui lavori.", "Ancora nessun contatto."],
    agenda: [
      "Agenda",
      "Chiamate, appuntamenti e compiti, giorno per giorno.",
      "Niente in programma.",
    ],
    settings: ["Impostazioni", "Lingua", "Lingua dell&#x27;interfaccia", "Salva"],
    titles: ["Contatti · Weft", "Agenda · Weft", "Impostazioni · Weft"],
  },
] as const;

const render = async (page: Promise<ReactElement>) => renderToStaticMarkup(await page);

describe.each(LANGUAGES)("the app in $language", (expected) => {
  beforeEach(() => {
    resetFakeRequest({ cookie: expected.locale });
    navigation.pathname = "/contacts";
  });

  it("renders the shell with the main menu", async () => {
    const html = await render(RootLayout({ children: <p>page</p> }));
    // Without a session: Weft's default appearance, the mode left to the system (S24b).
    expect(html).toMatch(
      new RegExp(
        `^<html lang="${expected.locale}" data-mode-choice="system" data-theme="company" data-shortcuts="on" style="--theme-default-light:#4f5bd5;`,
      ),
    );
    expect(html).not.toMatch(/^<html[^>]* data-mode="/);
    expect(html).toContain(`<nav class="shell__nav" aria-label="${expected.menuName}">`);
    expect(html).toContain(`<a class="shell__skip" href="#content">${expected.skip}</a>`);
    const links = [
      ...html.matchAll(/<a class="shell__link"[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g),
    ];
    expect(links.map(([, href, label]) => [href, label])).toEqual([
      ["/contacts", expected.menu[0]],
      ["/agenda", expected.menu[1]],
      ["/settings", expected.menu[2]],
    ]);
    expect(html).toContain("<p>page</p>");
    expect(html).toContain('aria-label="Home"');
    expect(html).not.toContain(`>${expected.records}<`);
    expect(html).not.toContain(expected.notificationsShortcut);
    expect(html).not.toContain('href="/records"');
    expect(html).not.toContain('href="/notifications"');
  });

  it("marks the current section in the menu", async () => {
    navigation.pathname = "/settings";
    const html = await render(RootLayout({ children: null }));
    const current = [...html.matchAll(/<a class="shell__link" aria-current="page"[^>]*>([^<]+)</g)];
    expect(current.map(([, label]) => label)).toEqual([expected.menu[2]]);
  });

  it("renders the home room", async () => {
    const html = await render(HomePage());
    for (const text of expected.home) expect(html).toContain(text);
  });

  it("renders the empty contacts room", async () => {
    const html = await render(ContactsPage());
    const [title, intro, empty] = expected.contacts;
    expect(html).toContain(`<h1 class="room__title">${title}</h1>`);
    expect(html).toContain(`<p class="room__intro">${intro}</p>`);
    expect(html).toContain(`<p class="list list--empty">${empty}</p>`);
  });

  it("renders the empty agenda room", async () => {
    const html = await render(AgendaPage());
    const [title, intro, empty] = expected.agenda;
    expect(html).toContain(`<h1 class="room__title">${title}</h1>`);
    expect(html).toContain(`<p class="room__intro">${intro}</p>`);
    expect(html).toContain(`<p class="list list--empty">${empty}</p>`);
  });

  it("renders the settings room with the language choice", async () => {
    const html = await render(SettingsPage({ searchParams: Promise.resolve({}) }));
    // The team is only for the person of a full session; a visitor without one sees no trace of it.
    expect(html.includes('id="team"'), "the team section").toBe(false);
    const [title, heading, label, save] = expected.settings;
    expect(html).toContain(`<h1 class="room__title">${title}</h1>`);
    expect(html).toContain(`<h2 class="room__heading" id="settings-language">${heading}</h2>`);
    // The label names the language select: its "for" is the select's own id.
    const field =
      /<label class="field__label" for="([^"]+)">([^<]+)<\/label><select id="([^"]+)" name="locale"/.exec(
        html,
      );
    expect(field?.[2]).toBe(label);
    expect(field?.[3]).toBe(field?.[1]);
    // Each language is offered by its own name, and the current one is selected.
    const options = [...html.matchAll(/<option value="(\w+)"( selected="")?>([^<]+)<\/option>/g)];
    expect(
      options.map(([, value, selected, name]) => [value, selected !== undefined, name]),
    ).toEqual([
      ["en", expected.locale === "en", "English"],
      ["it", expected.locale === "it", "Italiano"],
    ]);
    expect(html).toContain(`<button type="submit" class="button button--primary">${save}</button>`);
  });

  it("titles every page in its language", async () => {
    expect(await layoutMetadata()).toEqual({
      title: "Weft",
      description: expected.description.replace("&#x27;", "'"),
    });
    const titles = [await contactsMetadata(), await agendaMetadata(), await settingsMetadata()];
    expect(titles.map((metadata) => metadata.title)).toEqual(expected.titles);
  });
});

describe("the interface language", () => {
  it("follows the browser when nothing was picked in Settings", async () => {
    resetFakeRequest({ acceptLanguage: "it-IT,it;q=0.9,en;q=0.8" });
    expect(await render(ContactsPage())).toContain("Ancora nessun contatto.");
    resetFakeRequest({ acceptLanguage: "de-DE,de;q=0.9" });
    expect(await render(ContactsPage())).toContain("No contacts yet.");
  });

  it("follows the choice made in Settings over the browser", async () => {
    resetFakeRequest({ cookie: "en", acceptLanguage: "it-IT,it;q=0.9" });
    const html = await render(RootLayout({ children: await ContactsPage() }));
    expect(html).toMatch(/^<html lang="en" /);
    expect(html).toContain("No contacts yet.");
  });
});

describe("records and the bell shortcut", () => {
  const t = translator("en");

  it("omits records for a person who cannot read types, and G N when the bell is absent", () => {
    const html = renderToStaticMarkup(
      <AppShell t={t} signedIn records={false}>
        {null}
      </AppShell>,
    );
    expect(html).not.toContain(">Record types<");
    expect(html).not.toContain("Go to Notifications");
    expect(html).not.toContain('href="/notifications"');
    expect(SEQUENCES).not.toHaveProperty("n");
  });

  it("offers records and G N when the catalog is readable and the bell is in the menu", () => {
    const html = renderToStaticMarkup(
      <AppShell t={t} signedIn records bell={0}>
        {null}
      </AppShell>,
    );
    expect(html).toContain(">Record types<");
    expect(html).toContain("Go to Notifications");
    expect(html).toContain('href="/notifications"');
  });

  it("keeps G N off a signed-out shell", () => {
    const html = renderToStaticMarkup(<AppShell t={t}>{null}</AppShell>);
    expect(html).not.toContain("Go to Notifications");
    expect(html).not.toContain("Record types");
  });
});

describe("notifications without a session", () => {
  it("shows a sign-in state instead of a blank body", async () => {
    resetFakeRequest({ cookie: "en" });
    const html = await render(NotificationsPage());
    expect(html).toContain("Sign in to read your notifications.");
    expect(html).toContain("The bell lists tasks assigned to you.");
    expect(html).toContain('href="/sign-in"');
    expect(html).toContain(">Sign in<");
    expect(html).not.toContain("Your notifications");
  });

  it("shows the same sign-in state in Italian", async () => {
    resetFakeRequest({ cookie: "it" });
    const html = await render(NotificationsPage());
    expect(html).toContain("Accedi per leggere le tue notifiche.");
    expect(html).toContain("La campanella elenca i compiti assegnati a te.");
    expect(html).toContain('href="/sign-in"');
  });
});

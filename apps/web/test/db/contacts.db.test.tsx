// SPDX-License-Identifier: AGPL-3.0-only
// The contacts on the web, against a real database (slices S14 to S16): Marco, the
// owner, sets up the sites Milano and Torino and the team from the settings;
// then Giulia (sales, Milano), signed in with her own session, adds Anna from
// the form, opens her page and writes a note; Luca (sales, Torino) sees no
// Anna in his list, finds no page at her address, and the server refuses the
// note he sends anyway. Marco sees every contact and filters the list. Carla
// (read only, Milano) sees the contacts of Milano and is offered no form.
// Then (S15) Giulia moves Anna to "In contatto" from her page, and the history
// names her; Luca's and Carla's changes are refused; the list shows each
// contact's status and filters by it; Marco renames, recolours, moves and adds
// statuses in Settings, and the type of a status never changes.
// Then (S16) Luca adds his own Anna at Torino: the form warns him she is
// already present at another site, Milano, assigned to Giulia, and tells him
// nothing else of her; he adds her anyway. Marco merges Luca's Anna into
// Giulia's from her page and undoes the merge; Giulia may not merge them.
//
// People sign in for real, with the runtime role (sign-in); the contacts are
// read and changed with the business role, which proves each session again.
//
// The people and the company are fictional; addresses use example.test. The
// assertions hand the matcher booleans, counts and fixed labels, never a page,
// a cookie or a session (test/secret-matchers.ts).
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  addContactActivity,
  BUSINESS_ROLE,
  configureAgenda,
  createOwner,
  createPool,
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readContactActivities,
  recordInstallation,
  totpCode,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import saluti from "@weft/plugin-saluti/manifest.json";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import AgendaPage from "../../app/agenda/page";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import ContactsPage from "../../app/contacts/(list)/page";
import ContactPage from "../../app/contacts/[id]/page";
import { GET as pluginTabs } from "../../app/contacts/[id]/plugin-tabs/route";
import { POST as openedWhatsapp } from "../../app/contacts/[id]/whatsapp/route";
import {
  addActivityAction,
  addNoteAction,
  bulkStatusAction,
  changeAppointmentAction,
  changeDetailsAction,
  changeTaskAction,
  checkDetailsAction,
  checkDuplicatesAction,
  createContactAction,
  findContactsAction,
  giveGroupAction,
  handOverAction,
  mergeAction,
  offerTakeAction,
  setStatusAction,
  takeContactAction,
  unmergeAction,
} from "../../app/contacts/actions";
import NewContactPage from "../../app/contacts/new/page";
import { viewer } from "../../app/contacts/read";
import { undoHistoryAction } from "../../app/history/actions";
import HomePage from "../../app/page";
import { POST as pluginAction } from "../../app/plugins/[pluginId]/actions/route";
import {
  addPerson,
  addSite,
  createStatusAction,
  deactivateAction,
  editStatusAction,
  moveStatusAction,
  setRoles,
  setSites,
} from "../../app/settings/actions";
import SettingsPage from "../../app/settings/page";
import { submitPluginAction } from "../../app/settings/plugins-actions";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import {
  businessPool,
  closeBusinessPool,
  closePluginHostPool,
  closeRuntimePool,
} from "../../lib/database";
import { pluginMenuShell } from "../../lib/plugins-menu";
import { ForbiddenError } from "../../lib/visitor";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const BASE = "http://127.0.0.1:3100";
const MARCO = { email: "marco@example.test", password: "una password lunga per Marco" };
const GIULIA = {
  name: "Giulia",
  email: "giulia@example.test",
  password: "una password per Giulia",
};
const LUCA = { name: "Luca", email: "luca@example.test", password: "una password per Luca" };
const CARLA = { name: "Carla", email: "carla@example.test", password: "una password per Carla" };
const ANNA = {
  kind: "person",
  name: "Anna",
  source: "website",
  email: "anna@example.test",
  phone: "+39 02 0000 0000",
  address: "",
};

let database: TestDatabase;
let admin: pg.Client;
let runtime: pg.Pool;
let company: string;
let sites: Record<string, string> = {};
/** Anna's id, once Giulia adds her. */
let anna = "";
/** Cookie headers of full sessions, by person. */
const full: Record<string, string> = {};
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
  jobs: process.env.WEFT_JOBS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

function form(entries: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) {
    for (const each of Array.isArray(value) ? value : [value]) data.append(name, each);
  }
  return data;
}

/** The session cookie a response sets, as the browser sends it back. */
function cookieOf(response: Response): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith("weft.session_token=") && pair !== "weft.session_token=") return pair;
  }
  return undefined;
}

/** Signs in with a password: the cookie of the session it opens. */
async function signIn(person: { email: string; password: string }): Promise<string> {
  const response = await authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: person.email, password: person.password }),
    }),
  );
  expect(response.status).toBe(200);
  return cookieOf(response) as string;
}

/** The secret behind the key the enrolment page shows, read as an authenticator app reads it. */
function secretOfKey(key: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const letter of key.replaceAll(" ", "")) {
    value = (value << 5) | alphabet.indexOf(letter);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Signs `person` in and enrols the second factor: the cookie of the full session it opens. */
async function fullSession(person: { email: string; password: string }): Promise<string> {
  const restricted = await signIn(person);
  resetFakeRequest();
  fakeRequest.headers.set("cookie", restricted);
  const html = renderToStaticMarkup(await TwoFactorPage({ searchParams: Promise.resolve({}) }));
  const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
  const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
  const code = totpCode(secretOfKey(key), Math.floor(Date.now() / 30_000));
  const enrolled = await enrolForm(
    new NextRequest(`${BASE}/two-factor/enrol`, {
      method: "POST",
      headers: { cookie: restricted, origin: BASE },
      body: new URLSearchParams({ ticket, code }),
    }),
  );
  expect(enrolled.status).toBe(200);
  const cookie = cookieOf(enrolled);
  expect(cookie !== undefined, "a new session after enrolment").toBe(true);
  return cookie as string;
}

/** Acts as the browser holding `cookie`, or as one without a session. */
function as(cookie: string | undefined): void {
  resetFakeRequest();
  if (cookie !== undefined) fakeRequest.headers.set("cookie", cookie);
}

/** The contacts list as the browser holding `cookie` sees it. */
async function list(
  cookie: string | undefined,
  query: Record<string, string> = {},
): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await ContactsPage({ searchParams: Promise.resolve(query) }));
}

/** The page of contact `id` as the browser holding `cookie` sees it. */
function page(
  cookie: string | undefined,
  id: string,
  query: Record<string, string> = {},
): Promise<string> {
  as(cookie);
  return ContactPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(query),
  }).then((element) => renderToStaticMarkup(element));
}

/** The form of a new contact as the browser holding `cookie` sees it. */
async function newForm(
  cookie: string | undefined,
  query: Record<string, string> = {},
): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await NewContactPage({ searchParams: Promise.resolve(query) }));
}

/** The id of the person signing in with `email`. */
async function idOf(email: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft_auth.users where email = $1",
    [email],
  );
  return found.rows[0]?.id as string;
}

/** The id of the ready role `key` of the company, read by the admin. */
async function readyRole(key: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft.roles where company_id = $1 and ready_key = $2",
    [company, key],
  );
  return found.rows[0]?.id as string;
}

/** The id of the contact named `name`, read by the admin past row-level security. */
async function contactNamed(name: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft.contacts where company_id = $1 and name = $2",
    [company, name],
  );
  return found.rows[0]?.id as string;
}

/** The id of the ready status `key` of the company, read by the admin. */
async function readyStatus(key: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft.contact_statuses where company_id = $1 and ready_key = $2",
    [company, key],
  );
  return found.rows[0]?.id as string;
}

/** Settings as the browser holding `cookie` sees it. */
async function settings(
  cookie: string | undefined,
  query: Record<string, string> = {},
): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve(query) }));
}

/** An open task of Giulia on Anna whose day is long over. */
async function lateTask(title: string, contact = anna): Promise<void> {
  as(full.giulia);
  const giulia = await viewer();
  const pool = businessPool();
  if (!giulia || !pool) throw new Error("Giulia is not signed in");
  await addContactActivity(pool, company, giulia, contact, {
    kind: "task",
    title,
    localTime: "2026-01-12T10:00",
    assignee: giulia.id,
  });
}

/** Counts rows as the migration owner, past row-level security. */
async function count(sql: string, values: unknown[] = []): Promise<number> {
  const result = await admin.query<{ n: number }>(sql, values);
  return result.rows[0]?.n ?? -1;
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  await closeBusinessPool();
  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_JOBS_DATABASE_URL = database.urlFor(JOBS_ROLE);
  process.env.WEFT_AUTH_SECRET = randomBytes(32).toString("hex");
  process.env.WEFT_BASE_URL = BASE;
  company = randomUUID();
  process.env.WEFT_COMPANY_ID = company;
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  await recordInstallation(runtime, company);
  const code = await issueInstallCode(runtime, company);
  await createOwner(runtime, company, { code, name: "Marco", email: MARCO.email }, () =>
    hashPassword(MARCO.password),
  );
  full.marco = await fullSession(MARCO);

  // The team, set up by Marco from the settings (S10).
  for (const name of ["Milano", "Torino"]) {
    as(full.marco);
    await expectEnds(addSite(form({ name })), { redirect: "/settings?done=site#team" });
  }
  const found = await admin.query<{ name: string; id: string }>(
    "select name, id::text from weft.sites where company_id = $1",
    [company],
  );
  sites = Object.fromEntries(found.rows.map((row) => [row.name, row.id]));
  for (const [person, role, site] of [
    [GIULIA, "sales", "Milano"],
    [LUCA, "sales", "Torino"],
    [CARLA, "read_only", "Milano"],
  ] as const) {
    as(full.marco);
    await expectEnds(addPerson(form({ ...person, confirm: person.password })), {
      redirect: "/settings?done=person#team",
    });
    const id = await idOf(person.email);
    as(full.marco);
    await expectEnds(setRoles(form({ person: id, role: await readyRole(role) })), {
      redirect: "/settings?done=roles#team",
    });
    as(full.marco);
    await expectEnds(setSites(form({ person: id, site: sites[site] as string })), {
      redirect: "/settings?done=sites#team",
    });
  }
  // No role of theirs requires two-step sign-in (S11): a password opens a full session.
  full.giulia = await signIn(GIULIA);
  full.luca = await signIn(LUCA);
  full.carla = await signIn(CARLA);
}, 60_000);

afterAll(async () => {
  await closePluginHostPool();
  await runtime?.end();
  await closeRuntimePool();
  await closeBusinessPool();
  for (const [name, value] of [
    ["WEFT_DATABASE_URL", saved.url],
    ["WEFT_BUSINESS_DATABASE_URL", saved.business],
    ["WEFT_JOBS_DATABASE_URL", saved.jobs],
    ["WEFT_COMPANY_ID", saved.company],
    ["WEFT_AUTH_SECRET", saved.secret],
    ["WEFT_BASE_URL", saved.base],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

beforeEach(() => resetFakeRequest());

// The tests run in order: the first adds Anna, whom the others use.
describe("contacts on the web", () => {
  it("let Giulia add Anna at Milano and write a note on her page; Luca cannot see her, nor note her", async () => {
    const offer = await newForm(full.giulia);
    expectHolds(offer, "Add the contact");
    expectHolds(offer, `<option value="${sites.Milano}">Milano</option>`);
    expectLacks(offer, "Torino");
    expectHolds(offer, '<option value="website">Website</option>');

    as(full.giulia);
    const adding = createContactAction(form({ ...ANNA, site: sites.Milano as string }));
    await adding.catch(() => undefined);
    anna = await contactNamed("Anna");
    await expectEnds(adding, { redirect: `/contacts/${anna}?done=created` });

    const added = await page(full.giulia, anna, { done: "created" });
    expectHolds(added, '<h1 class="room__title">Anna</h1>');
    expectHolds(added, "The contact was added and assigned to you.");
    expectHolds(added, "<dt>Source</dt><dd>Website</dd>");
    expectHolds(added, "<dt>Site</dt><dd>Milano</dd>");
    expect(
      /<dt>Assigned to<\/dt><dd><span class="avatar badge--[a-z]+" aria-hidden="true">G<\/span>Giulia<\/dd>/.test(
        added,
      ),
      "assignee avatar and name",
    ).toBe(true);
    expectHolds(added, "<dt>Added by</dt><dd>Giulia</dd>");
    expectHolds(added, '<a href="mailto:anna@example.test">anna@example.test</a>');
    expectHolds(added, '<a href="tel:+390200000000">+39 02 0000 0000</a>');
    expectHolds(added, "No notes yet.");
    expectHolds(added, 'data-slot="contact.detail.tab"');
    expectHolds(added, "From plugins");

    as(full.giulia);
    await expectEnds(
      addNoteAction(form({ contact: anna, body: "Asked for a quote.\nCall back on Monday." })),
      { redirect: `/contacts/${anna}?done=noted#notes` },
    );
    as(full.giulia);
    await expectEnds(addNoteAction(form({ contact: anna, body: "   " })), {
      redirect: `/contacts/${anna}?error=note#notes`,
    });
    const back = "/contacts?q=Anna&view=mine&sort=desc";
    as(full.giulia);
    await expectEnds(addNoteAction(form({ contact: anna, body: " ", return: back })), {
      redirect: `/contacts/${anna}?error=note&from=${encodeURIComponent(back)}#notes`,
    });
    as(full.giulia);
    await expectEnds(
      addNoteAction(form({ contact: anna, body: " ", return: "https://example.test/contacts" })),
      { redirect: `/contacts/${anna}?error=note#notes` },
    );
    const noted = await page(full.giulia, anna, { done: "noted" });
    expectHolds(noted, "The note was added.");
    expectHolds(noted, '<p class="notes__body">Asked for a quote.\nCall back on Monday.</p>');
    expectHolds(noted, '<p class="notes__meta">Giulia, ');

    const mine = await list(full.giulia);
    expectHolds(mine, "Contacts shown: 1");
    as(full.giulia);
    const matches = await findContactsAction("  Anna  ");
    expect(matches?.length).toBe(1);
    expect(matches?.[0]?.href === `/contacts/${anna}`).toBe(true);
    expect(Object.keys(matches?.[0] ?? {}).sort()).toEqual(["href", "name", "siteName"]);
    as(full.luca);
    expect((await findContactsAction("Anna"))?.length).toBe(0);
    expect((await findContactsAction(" "))?.length).toBe(0);
    expectHolds(mine, `<a class="list__title" href="/contacts/${anna}">Anna</a>`);
    expectHolds(mine, "New contact");

    // Luca, at Torino: no Anna in his list, no page at her address, no note.
    const his = await list(full.luca);
    expectHolds(his, "Contacts shown: 0");
    expectLacks(his, "Anna");
    await expectEnds(page(full.luca, anna), { notFound: true });
    const before = await count("select count(*)::integer as n from weft.notes");
    as(full.luca);
    await expectEnds(addNoteAction(form({ contact: anna, body: "Not mine." })), {
      redirect: `/contacts/${anna}?error=denied#notes`,
    });
    expect(await count("select count(*)::integer as n from weft.notes")).toBe(before);

    // Marco, the owner, sees her; each change is a fact of Giulia, through the web.
    expectHolds(await list(full.marco), `href="/contacts/${anna}">Anna</a>`);
    const facts = await admin.query<{ action: string; n: number }>(
      `select action_id || '@' || action_version as action, count(*)::integer as n
         from weft.audit_facts
        where actor_kind = 'user' and actor_name = $1 and via = 'web' and outcome = 'succeeded'
        group by 1 order by 1`,
      [await idOf(GIULIA.email)],
    );
    expect(facts.rows).toEqual([
      { action: "core.contact.created@1", n: 1 },
      { action: "core.contact.note_added@1", n: 1 },
    ]);
  });

  it("filter the list by text, kind, source, site and the contacts assigned to the person", async () => {
    as(full.marco);
    const adding = createContactAction(
      form({
        kind: "company",
        name: "Mobili Esempio",
        site: sites.Torino as string,
        source: "event",
      }),
    );
    await adding.catch(() => undefined);
    const mobili = await contactNamed("Mobili Esempio");
    await expectEnds(adding, { redirect: `/contacts/${mobili}?done=created` });

    const everything = await list(full.marco);
    expectHolds(everything, "Contacts shown: 2");
    expectLacks(everything, "Clear the filters");
    for (const [query, shown, hidden] of [
      [{ q: "ANNA" }, "Anna", "Mobili Esempio"],
      [{ q: "0000" }, "Anna", "Mobili Esempio"],
      [{ kind: "company" }, "Mobili Esempio", "Anna"],
      [{ source: "website" }, "Anna", "Mobili Esempio"],
      [{ site: sites.Torino as string }, "Mobili Esempio", "Anna"],
      [{ mine: "1" }, "Mobili Esempio", "Anna"],
    ] as const) {
      const narrowed = await list(full.marco, query);
      const label = Object.keys(query).join(",");
      expect(narrowed.includes("Contacts shown: 1"), `one contact for ${label}`).toBe(true);
      expect(narrowed.includes(`>${shown}</a>`), `${shown} for ${label}`).toBe(true);
      expect(narrowed.includes(`>${hidden}</a>`), `no ${hidden} for ${label}`).toBe(false);
      expectHolds(narrowed, "Clear the filters");
    }
    const none = await list(full.marco, { q: "nobody", kind: "supplier" });
    expectHolds(none, "Contacts shown: 0");
    expectHolds(none, "No contact matches these filters.");
    // A value that is not one of the list is left out, as if it was not sent.
    expectHolds(none, '<option value="" selected="">Any kind</option>');

    // Carla, read only at Milano: Anna but not Mobili Esempio, and no form.
    const hers = await list(full.carla);
    expectHolds(hers, "Contacts shown: 1");
    expectHolds(hers, ">Anna</a>");
    expectLacks(hers, "New contact");
    expectLacks(hers, 'href="/contacts/new"');
    const annaForCarla = await page(full.carla, anna);
    expectHolds(annaForCarla, "Asked for a quote.");
    expectLacks(annaForCarla, "Add the note");
    expectHolds(await newForm(full.carla), "Your roles do not allow you to add contacts.");
    await expectEnds(page(full.carla, mobili), { notFound: true });
  });

  it("refuse a form that is not acceptable, or that a person without a full session sends", async () => {
    const before = await count("select count(*)::integer as n from weft.contacts");
    for (const [entries, error] of [
      [{ name: "  " }, "name"],
      [{ email: "anna-at-example.test" }, "email"],
      [{ phone: "call me" }, "phone"],
      [{ source: "billboard" }, "source"],
      [{ site: "milano" }, "site"],
      // Torino is not Giulia's site: a contact goes only to one of hers.
      [{ site: sites.Torino as string }, "site"],
    ] as const) {
      as(full.giulia);
      await expectEnds(
        createContactAction(form({ ...ANNA, site: sites.Milano as string, ...entries })),
        { redirect: `/contacts/new?error=${error}` },
        error,
      );
    }
    expect(await count("select count(*)::integer as n from weft.contacts")).toBe(before);
    expectHolds(
      await newForm(full.giulia, { error: "name" }),
      "Write a name of at most 200 characters, on one line.",
    );

    // Marco enrolled the second factor: a password alone opens a restricted session for him.
    const restricted = await signIn(MARCO);
    for (const cookie of [undefined, restricted]) {
      for (const run of [
        () => createContactAction(form({ ...ANNA, site: sites.Milano as string })),
        () => addNoteAction(form({ contact: anna, body: "Not signed in." })),
        () => findContactsAction("Anna"),
      ]) {
        as(cookie);
        const error = await run().catch((caught: unknown) => caught);
        expect(error instanceof ForbiddenError, "refused with 403").toBe(true);
      }
      // Nor do they see a contact: the list stays the empty room, the page is not found.
      const room = await list(cookie);
      expectHolds(room, '<p class="list list--empty">No contacts yet.</p>');
      expectLacks(room, "Anna");
      await expectEnds(page(cookie, anna), { notFound: true });
    }
    expect(await count("select count(*)::integer as n from weft.contacts")).toBe(before);
  });

  it("refuse the forms Carla sends anyway, read only: no contact, no note, no fact of hers", async () => {
    const contactsBefore = await count("select count(*)::integer as n from weft.contacts");
    const notesBefore = await count("select count(*)::integer as n from weft.notes");
    as(full.carla);
    await expectEnds(createContactAction(form({ ...ANNA, site: sites.Milano as string })), {
      redirect: "/contacts/new?error=denied",
    });
    as(full.carla);
    await expectEnds(addNoteAction(form({ contact: anna, body: "Not hers to write." })), {
      redirect: `/contacts/${anna}?error=denied#notes`,
    });
    expect(await count("select count(*)::integer as n from weft.contacts")).toBe(contactsBefore);
    expect(await count("select count(*)::integer as n from weft.notes")).toBe(notesBefore);
    expect(
      await count(
        `select count(*)::integer as n from weft.audit_facts
          where actor_kind = 'user' and actor_name = $1 and action_id like 'core.contact.%'`,
        [await idOf(CARLA.email)],
      ),
    ).toBe(0);
  });

  it("lead an email address with the delimiters of an address to a message to that address only, and name the fields no single role adds together", async () => {
    as(full.giulia);
    const adding = createContactAction(
      form({
        ...ANNA,
        name: "Paola",
        email: "paola?subject=ciao@example.test",
        phone: "",
        site: sites.Milano as string,
      }),
    );
    await adding.catch(() => undefined);
    const paola = await contactNamed("Paola");
    await expectEnds(adding, { redirect: `/contacts/${paola}?done=created` });
    const shown = await page(full.giulia, paola);
    expectHolds(
      shown,
      '<a href="mailto:paola%3Fsubject%3Dciao@example.test">paola?subject=ciao@example.test</a>',
    );
    as(full.giulia);
    await expectEnds(
      createContactAction(
        form({ ...ANNA, email: "anna;paolo@example.test", site: sites.Milano as string }),
      ),
      { redirect: "/contacts/new?error=email" },
    );
    expectHolds(
      await newForm(full.giulia, { error: "fields" }),
      "No single role of yours adds a contact with all of these details.",
    );
    await admin.query("delete from weft.contacts where id = $1", [paola]);
  });

  it("go on page after page, and say there is more only when there is", async () => {
    const marco = await idOf(MARCO.email);
    await admin.query(
      `insert into weft.contacts (company_id, id, kind, name, site_id, assignee, created_by)
       select $1, gen_random_uuid(), 'company', 'Omonimo', $2, $3, $3
         from generate_series(1, 211)`,
      [company, sites.Milano, marco],
    );
    try {
      const cursors: string[] = [];
      const names = new Set<string>();
      let after = "";
      for (let index = 0; index <= 14; index++) {
        const html = await list(full.marco, { q: "omonimo", after });
        const start = index * 15 + 1;
        const size = index === 14 ? 1 : 15;
        expectHolds(html, `Contacts shown: ${size}`);
        expectHolds(html, `${start}–${start + size - 1} of 211`);
        for (const match of html.matchAll(/class="list__title" href="\/contacts\/([0-9a-f-]+)/g)) {
          names.add(match[1] as string);
        }
        expect(names.size).toBe(start + size - 1);
        if (!index) expectLacks(html, "Back to the first page");
        else if (index === 1)
          expectHolds(html, 'aria-label="Back to the first page" href="/contacts?q=omonimo"');
        else
          expectHolds(
            html,
            `aria-label="Previous page" href="/contacts?q=omonimo&amp;after=${cursors[index - 2]}"`,
          );
        if (index === 14) {
          expectLacks(html, "Next page");
          break;
        }
        const next = /class="button contacts__next" href="([^"]+)" aria-label="Next page"/.exec(
          html,
        )?.[1];
        expect(next?.startsWith("/contacts?q=omonimo&amp;after="), "a link to the next page").toBe(
          true,
        );
        after =
          new URLSearchParams(next?.replaceAll("&amp;", "&").split("?")[1]).get("after") ?? "";
        expect(after).toMatch(/^[a-f0-9-]{36}$/);
        cursors.push(after);
      }
      await admin.query(
        "delete from weft.contacts where id = (select max(id::text)::uuid from weft.contacts where name = 'Omonimo')",
      );
      const exact = await list(full.marco, { q: "omonimo", after: cursors[12] as string });
      expectHolds(exact, "Contacts shown: 15");
      expectHolds(exact, "196–210 of 210");
      expectLacks(exact, "Next page");
      expectLacks(exact, "Only the first");
    } finally {
      await admin.query("delete from weft.contacts where name = 'Omonimo'");
    }
  });

  it("keep an address at an internationalized domain in its ASCII form, with fields that count as the server counts", async () => {
    // The browser holds what the server decides: no native limit in UTF-16 units, no email check of its own.
    const offer = await newForm(full.giulia);
    const email = /<input[^>]*name="email"[^>]*>/.exec(offer)?.[0] ?? "";
    expect(email.includes('type="text"'), "the email field is plain text").toBe(true);
    expect(email.includes('inputMode="email"'), "with the keyboard of an email").toBe(true);
    expect(email.includes("maxLength"), "and no native limit").toBe(false);
    const notes = await page(full.giulia, anna);
    const body = /<textarea[^>]*name="body"[^>]*>/.exec(notes)?.[0] ?? "";
    expect(body === "", "the note field is there").toBe(false);
    expect(body.includes("maxLength"), "the note field has no native limit").toBe(false);

    as(full.giulia);
    const adding = createContactAction(
      form({
        ...ANNA,
        kind: "company",
        name: "Caffè Esempio",
        email: "Info@Caffè.example",
        phone: "",
        site: sites.Milano as string,
      }),
    );
    await adding.catch(() => undefined);
    const caffe = await contactNamed("Caffè Esempio");
    try {
      await expectEnds(adding, { redirect: `/contacts/${caffe}?done=created` });
      expectHolds(
        await page(full.giulia, caffe),
        '<a href="mailto:info@xn--caff-8oa.example">info@xn--caff-8oa.example</a>',
      );
    } finally {
      await admin.query("delete from weft.contacts where name = 'Caffè Esempio'");
    }
  });

  it("refuse a new contact as denied, not with the database's error, when the session ends between the check of the caller and the database", async () => {
    const dora = { name: "Dora", email: "dora@example.test", password: "una password per Dora" };
    as(full.marco);
    await expectEnds(addPerson(form({ ...dora, confirm: dora.password })), {
      redirect: "/settings?done=person#team",
    });
    const doraId = await idOf(dora.email);
    as(full.marco);
    await expectEnds(setRoles(form({ person: doraId, role: await readyRole("sales") })), {
      redirect: "/settings?done=roles#team",
    });
    as(full.marco);
    await expectEnds(setSites(form({ person: doraId, site: sites.Milano as string })), {
      redirect: "/settings?done=sites#team",
    });
    full.dora = await signIn(dora);

    // Dora's form passes the check of the caller; Marco deactivates her before
    // the database is first asked about her new contact.
    as(full.dora);
    const adding = beforeStatements(
      [
        {
          marker: "weft.prove_session($1) as person",
          run: async () => {
            as(full.marco);
            await deactivateAction(form({ person: doraId })).catch(() => undefined);
          },
        },
      ],
      () =>
        createContactAction(
          form({ kind: "person", name: "Dopo la fine", site: sites.Milano as string }),
        ),
    );
    await expectEnds(adding, { redirect: "/contacts/new?error=denied" });
    expect(await contactNamed("Dopo la fine")).toBeUndefined();
    expect(
      await count("select count(*)::integer as n from weft.audit_facts where actor_name = $1", [
        doraId,
      ]),
    ).toBe(0);
  });
});

// The tests run in order, after those above: Anna is at Milano, Giulia's.
describe("contact status on the web", () => {
  it("demo: Giulia moves Anna to In contatto from her page, and the history names her; Luca cannot", async () => {
    const fresh = await page(full.giulia, anna);
    expectHolds(fresh, '<h2 class="room__heading" id="contact-status">Status</h2>');
    expectHolds(fresh, '<span class="badge badge--blue">New</span>');
    expectHolds(fresh, "The status has not changed since the contact was added.");
    expectHolds(fresh, "Change the status");
    const inContact = await readyStatus("in_contact");

    as(full.giulia);
    await expectEnds(setStatusAction(form({ contact: anna, status: inContact })), {
      redirect: `/contacts/${anna}?done=status#status`,
    });
    const moved = await page(full.giulia, anna, { done: "status" });
    expectHolds(moved, "The status was changed.");
    expectHolds(moved, '<span class="badge badge--teal">In contact</span>');
    expectHolds(moved, "From New to In contact, Giulia, ");
    // The note form says nothing about a change of status.
    expectLacks(moved, "The note was added.");

    // In Italian: "In contatto".
    as(full.giulia);
    fakeRequest.headers.set("accept-language", "it");
    const italian = renderToStaticMarkup(
      await ContactPage({
        params: Promise.resolve({ id: anna }),
        searchParams: Promise.resolve({}),
      }),
    );
    expectHolds(italian, '<span class="badge badge--teal">In contatto</span>');
    expectHolds(italian, "Da Nuovo a In contatto, Giulia, ");

    // Luca, at Torino: refused as for a contact that does not exist, nothing recorded.
    const changes = "select count(*)::integer as n from weft.contact_status_changes";
    const before = await count(changes);
    for (const target of [anna, randomUUID()]) {
      as(full.luca);
      await expectEnds(setStatusAction(form({ contact: target, status: inContact })), {
        redirect: `/contacts/${target}?status=denied#status`,
      });
    }
    expect(await count(changes)).toBe(before);
    const lucaList = await list(full.luca);
    expectHolds(lucaList, "Contacts shown: 0");
    expectLacks(lucaList, 'aria-label="Saved views"');
    expectLacks(lucaList, 'aria-label="Find contacts"');

    const facts = await admin.query<{ action: string; n: number }>(
      `select action_id || '@' || action_version as action, count(*)::integer as n
         from weft.audit_facts
        where actor_name = $1 and via = 'web' and outcome = 'succeeded'
          and action_id = 'core.contact.status_changed'
        group by 1`,
      [await idOf(GIULIA.email)],
    );
    expect(facts.rows).toEqual([{ action: "core.contact.status_changed@1", n: 1 }]);
  });

  it("show Carla the status and its history, read only, and refuse the change she sends anyway", async () => {
    const hers = await page(full.carla, anna);
    expectHolds(hers, '<span class="badge badge--teal">In contact</span>');
    expectHolds(hers, "From New to In contact, Giulia, ");
    expectLacks(hers, "Change the status");
    const before = await count("select count(*)::integer as n from weft.contact_status_changes");
    as(full.carla);
    await expectEnds(setStatusAction(form({ contact: anna, status: await readyStatus("lost") })), {
      redirect: `/contacts/${anna}?status=denied#status`,
    });
    expect(await count("select count(*)::integer as n from weft.contact_status_changes")).toBe(
      before,
    );
    expectHolds(
      await page(full.carla, anna, { status: "denied" }),
      "Your roles do not allow this. Nothing changed.",
    );
  });

  it("refuse a status that is not one of the company's, and a form without a full session", async () => {
    as(full.giulia);
    await expectEnds(setStatusAction(form({ contact: anna, status: "In contatto" })), {
      redirect: `/contacts/${anna}?status=status#status`,
    });
    as(full.giulia);
    await expectEnds(setStatusAction(form({ contact: anna, status: randomUUID() })), {
      redirect: `/contacts/${anna}?status=status#status`,
    });
    as(full.giulia);
    await expectEnds(setStatusAction(form({ contact: "Anna", status: randomUUID() })), {
      redirect: "/contacts",
    });
    expectHolds(
      await page(full.giulia, anna, { status: "status" }),
      "Choose a status from the list.",
    );
    const restricted = await signIn(MARCO);
    for (const cookie of [undefined, restricted]) {
      as(cookie);
      const error = await setStatusAction(
        form({ contact: anna, status: await readyStatus("lost") }),
      ).catch((caught: unknown) => caught);
      expect(error instanceof ForbiddenError, "refused with 403").toBe(true);
    }
  });

  it("show each contact's status in the list and filter by it, sub-statuses included", async () => {
    const marcoList = await list(full.marco);
    expectHolds(marcoList, '<span class="badge badge--teal">In contact</span>');
    expectHolds(marcoList, '<span class="badge badge--blue">New</span>');
    const inContact = await list(full.marco, { status: await readyStatus("in_contact") });
    expectHolds(inContact, "Contacts shown: 1");
    expectHolds(inContact, ">Anna</a>");
    expectHolds(inContact, "Clear the filters");
    const fresh = await list(full.marco, { status: await readyStatus("new") });
    expectHolds(fresh, ">Mobili Esempio</a>");
    expectLacks(fresh, ">Anna</a>");
    expectHolds(fresh, ">Any status</option>");
  });

  it("use the saved view for a contact's position and neighbours unless a status overrides it", async () => {
    // Anna is In contact, but only work that is due puts her among those to call back.
    const idle = await page(full.marco, anna, { from: "/contacts?view=callback" });
    expectLacks(idle, 'class="contact-pager"');
    await lateTask("Send Anna the samples");
    const callback = await page(full.marco, anna, { from: "/contacts?view=callback" });
    expectHolds(callback, 'class="contact-pager"><span>1 of 1</span>');
    expectLacks(callback, 'data-command="previous"');
    expectLacks(callback, 'data-command="next"');

    const customers = await page(full.marco, anna, { from: "/contacts?view=customers" });
    expectLacks(customers, 'class="contact-pager"');
    const override = await page(full.marco, anna, {
      from: `/contacts?view=customers&status=${await readyStatus("in_contact")}`,
    });
    expectHolds(override, 'class="contact-pager"><span>1 of 1</span>');
  });

  it("let Marco rename, recolour, move and add statuses in Settings, the type staying; others see no such part", async () => {
    const inContact = await readyStatus("in_contact");
    const offered = await settings(full.marco);
    expectHolds(offered, '<h2 class="room__heading" id="settings-statuses">Contact statuses</h2>');
    expectHolds(offered, "Type: Customer");
    for (const cookie of [full.giulia, full.carla]) {
      expectLacks(await settings(cookie), "Contact statuses");
    }

    as(full.marco);
    await expectEnds(
      editStatusAction(form({ status: inContact, label: "  Contattato ", colour: "amber" })),
      { redirect: "/settings?statuses=changed#statuses" },
    );
    const renamed = await page(full.giulia, anna);
    expectHolds(renamed, '<span class="badge badge--amber">Contattato</span>');
    const type = await admin.query<{ type: string }>(
      "select type from weft.contact_statuses where id = $1",
      [inContact],
    );
    expect(type.rows).toEqual([{ type: "open" }]);
    // An empty name gives a ready status its translated name back.
    as(full.marco);
    await expectEnds(editStatusAction(form({ status: inContact, label: "", colour: "teal" })), {
      redirect: "/settings?statuses=changed#statuses",
    });
    expectHolds(await page(full.giulia, anna), '<span class="badge badge--teal">In contact</span>');

    as(full.marco);
    await expectEnds(
      createStatusAction(
        form({
          parent: await readyStatus("lost"),
          type: "open",
          label: "Troppo caro",
          colour: "red",
        }),
      ),
      { redirect: "/settings?statuses=created#statuses" },
    );
    const added = await admin.query<{ type: string; parent: string }>(
      "select type, parent_id::text as parent from weft.contact_statuses where label = 'Troppo caro'",
    );
    expect(added.rows).toEqual([{ type: "lost", parent: await readyStatus("lost") }]);
    as(full.marco);
    await expectEnds(
      createStatusAction(form({ parent: "", type: "won", label: "X", colour: "red" })),
      {
        redirect: "/settings?statuses=type#statuses",
      },
    );

    as(full.marco);
    await expectEnds(moveStatusAction(form({ status: inContact, direction: "up" })), {
      redirect: "/settings?statuses=moved#statuses",
    });
    const order = await admin.query<{ key: string }>(
      `select ready_key as key from weft.contact_statuses
        where company_id = $1 and parent_id is null order by position`,
      [company],
    );
    expect(order.rows.map((row) => row.key)).toEqual(["in_contact", "new", "customer", "lost"]);
    as(full.marco);
    await expectEnds(moveStatusAction(form({ status: inContact, direction: "down" })), {
      redirect: "/settings?statuses=moved#statuses",
    });

    // Giulia sends the owner's forms anyway: refused, nothing changed, no fact of hers.
    for (const run of [
      () => editStatusAction(form({ status: inContact, label: "Mio", colour: "red" })),
      () => moveStatusAction(form({ status: inContact, direction: "down" })),
      () => createStatusAction(form({ parent: "", type: "open", label: "Mio", colour: "red" })),
    ]) {
      as(full.giulia);
      await expectEnds(run(), { redirect: "/settings?statuses=denied#statuses" });
    }
    expect(
      await count(
        `select count(*)::integer as n from weft.audit_facts
          where actor_name = $1 and action_id like 'core.contact_status.%'`,
        [await idOf(GIULIA.email)],
      ),
    ).toBe(0);
    expect(
      await count("select count(*)::integer as n from weft.contact_statuses where label = 'Mio'"),
    ).toBe(0);
    expectHolds(
      await settings(full.marco, { statuses: "label" }),
      "Write a name of at most 60 characters, on one line.",
    );
  });
});

/**
 * Runs each hook before its matching statement reaches PostgreSQL.
 * A hook can hold or release a lock, or simulate a rejected database request.
 */
async function beforeStatements<T>(
  hooks: readonly { marker: string; occurrence?: number; run: () => Promise<void> }[],
  work: () => Promise<T>,
): Promise<T> {
  const original = pg.Client.prototype.query;
  const pending = hooks.map((hook) => ({ ...hook, remaining: hook.occurrence ?? 1 }));
  const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0];
    const text = typeof first === "string" ? first : String((first as { text?: unknown }).text);
    const hook = pending.find((each) => each.remaining > 0 && text.includes(each.marker));
    if (hook && --hook.remaining === 0) {
      const apply = () => (original as (...given: unknown[]) => unknown).apply(this, args);
      const last = args.at(-1);
      if (typeof last === "function") {
        hook.run().then(apply, (failure: unknown) => (last as (error: unknown) => void)(failure));
        return undefined;
      }
      return hook.run().then(apply);
    }
    return (original as (...given: unknown[]) => unknown).apply(this, args);
  } as never);
  try {
    return await work();
  } finally {
    spy.mockRestore();
  }
}

describe("notes on the web, for a role that adds them without reading them", () => {
  it("shows Iva the note form on Anna's page and takes her note; a contact out of her reading and one that does not exist are refused alike", async () => {
    const IVA = { name: "Iva", email: "iva@example.test", password: "una password per Iva" };
    const role = await admin.query<{ id: string }>(
      "insert into weft.roles (company_id, name) values ($1, 'Accoglienza') returning id::text",
      [company],
    );
    const roleId = role.rows[0]?.id as string;
    for (const [operation, fields] of [
      ["read", "{name}"],
      ["update", "{notes}"],
    ] as const) {
      await admin.query(
        `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
         values ($1, $2, 'contact', $3, $4, 'site')`,
        [company, roleId, operation, fields],
      );
    }
    as(full.marco);
    await expectEnds(addPerson(form({ ...IVA, confirm: IVA.password })), {
      redirect: "/settings?done=person#team",
    });
    const id = await idOf(IVA.email);
    as(full.marco);
    await expectEnds(setRoles(form({ person: id, role: roleId })), {
      redirect: "/settings?done=roles#team",
    });
    as(full.marco);
    await expectEnds(setSites(form({ person: id, site: sites.Milano as string })), {
      redirect: "/settings?done=sites#team",
    });
    full.iva = await signIn(IVA);

    const annaForIva = await page(full.iva, anna);
    expectHolds(annaForIva, "Add the note");
    expectLacks(annaForIva, "Asked for a quote.");
    const before = await count("select count(*)::integer as n from weft.notes");
    as(full.iva);
    await expectEnds(addNoteAction(form({ contact: anna, body: "Richiamare lunedì." })), {
      redirect: `/contacts/${anna}?done=noted#notes`,
    });
    expect(await count("select count(*)::integer as n from weft.notes")).toBe(before + 1);

    const mobili = await contactNamed("Mobili Esempio");
    for (const target of [mobili, randomUUID()]) {
      as(full.iva);
      await expectEnds(addNoteAction(form({ contact: target, body: "Negata." })), {
        redirect: `/contacts/${target}?error=denied#notes`,
      });
    }
    expect(await count("select count(*)::integer as n from weft.notes")).toBe(before + 1);
  });
});

// The tests run in order, after those above: Anna is at Milano, Giulia's.
describe("duplicates on the web", () => {
  /** Luca's Anna, at Torino, once he adds her. */
  let lucaAnna = "";

  it("demo: Luca adding Anna at Torino reads già presente in un'altra sede, learns nothing else of her, and adds her anyway", async () => {
    as(full.luca);
    fakeRequest.headers.set("accept-language", "it");
    const probe = form({ ...ANNA, site: sites.Torino as string });
    const warning = await checkDuplicatesAction(probe);
    expect(warning).toEqual({
      seen: [],
      notes: ["Già presente in un'altra sede: Milano, assegnato a Giulia."],
    });
    // Not her id, her phone number or anything else of hers.
    expectLacks(JSON.stringify(warning), anna);
    expectLacks(JSON.stringify(warning), "0000");

    as(full.luca);
    const adding = createContactAction(probe);
    await adding.catch(() => undefined);
    const found = await admin.query<{ id: string }>(
      "select id::text from weft.contacts where company_id = $1 and name = 'Anna' and site_id = $2",
      [company, sites.Torino],
    );
    lucaAnna = found.rows[0]?.id as string;
    await expectEnds(adding, { redirect: `/contacts/${lucaAnna}?done=created` });

    // Each page says only what its reader may learn of the other Anna.
    const his = await page(full.luca, lucaAnna);
    expectHolds(his, 'id="duplicates"');
    expectHolds(his, "Already present at another site: Milano, assigned to Giulia.");
    expectLacks(his, anna);
    expectLacks(his, "Merge into this contact");
    const hers = await page(full.giulia, anna);
    expectHolds(hers, "Already present at another site: Torino, assigned to Luca.");
    expectLacks(hers, lucaAnna);
  });

  it("let Marco merge Luca's Anna into Giulia's from her page and undo it; Giulia may not", async () => {
    const offered = await page(full.marco, anna);
    expectHolds(offered, `<a href="/contacts/${lucaAnna}">Anna (Torino, assigned to Luca)</a>`);
    expectHolds(offered, `name="absorbed" value="${lucaAnna}"`);
    expectHolds(offered, "Merge into this contact");

    // Giulia does not see Luca's Anna: her merge is refused, and nothing moves.
    as(full.giulia);
    await expectEnds(mergeAction(form({ contact: anna, absorbed: lucaAnna })), {
      redirect: `/contacts/${anna}?merge=merge#duplicates`,
    });
    expectHolds(
      await page(full.giulia, anna, { merge: "merge" }),
      "These two contacts cannot be merged",
    );
    const active = () =>
      count(
        "select count(*)::integer as n from weft.contacts where id = $1 and merged_into is null",
        [lucaAnna],
      );
    expect(await active()).toBe(1);

    // Luca moves his Anna to In contact: that change comes along with her, and
    // her history says so.
    as(full.luca);
    await expectEnds(
      setStatusAction(form({ contact: lucaAnna, status: await readyStatus("in_contact") })),
      { redirect: `/contacts/${lucaAnna}?done=status#status` },
    );
    expectLacks(await page(full.luca, lucaAnna), "(from a merged contact)");

    as(full.marco);
    await expectEnds(mergeAction(form({ contact: anna, absorbed: lucaAnna })), {
      redirect: `/contacts/${anna}?done=merged#duplicates`,
    });
    expect(await active()).toBe(0);
    const merged = await page(full.marco, anna, { done: "merged" });
    expectHolds(merged, "The contacts were merged into this one.");
    expectHolds(merged, "Anna, merged by Marco, ");
    expectHolds(merged, "Undo the merge");
    expectHolds(merged, "From New to In contact, Luca, ");
    expectHolds(merged, "(from a merged contact)");
    // Marco is sent to the contact that is left. Luca cannot read that one, so he learns nothing.
    expect(await page(full.marco, lucaAnna)).toBe(
      `<meta http-equiv="refresh" content="0;url=/contacts/${anna}?done=joined"/>`,
    );
    await expectEnds(page(full.luca, lucaAnna), { notFound: true });

    // Luca's Anna was never Giulia's to see: her page lists no such merge,
    // and her undo is refused.
    const hers = await page(full.giulia, anna);
    expectLacks(hers, "merged by Marco");
    expectLacks(hers, lucaAnna);
    as(full.giulia);
    await expectEnds(unmergeAction(form({ contact: anna, absorbed: lucaAnna })), {
      redirect: `/contacts/${anna}?merge=merge#duplicates`,
    });
    expect(await active()).toBe(0);

    as(full.marco);
    await expectEnds(unmergeAction(form({ contact: anna, absorbed: lucaAnna })), {
      redirect: `/contacts/${anna}?done=unmerged#duplicates`,
    });
    expect(await active()).toBe(1);
    const undone = await page(full.marco, anna, { done: "unmerged" });
    expectHolds(undone, "The merge was undone.");
    expectLacks(undone, "(from a merged contact)");
    expectHolds(await page(full.luca, lucaAnna), '<h1 class="room__title">Anna</h1>');

    const facts = await admin.query<{ action: string }>(
      `select action_id || '@' || action_version as action
         from weft.audit_facts
        where actor_name = $1 and via = 'web' and outcome = 'succeeded'
          and action_id in ('core.contact.merged', 'core.contact.unmerged')
        order by occurred_at, action_id`,
      [await idOf(MARCO.email)],
    );
    expect(facts.rows.map((row) => row.action)).toEqual([
      "core.contact.merged@1",
      "core.contact.unmerged@1",
    ]);
  });

  it("show a merge to a person who may not undo it without the contact it absorbed", async () => {
    as(full.marco);
    const adding = createContactAction(
      form({
        ...ANNA,
        kind: "company",
        name: "Studio Esempio",
        email: "",
        phone: "",
        site: sites.Milano as string,
      }),
    );
    await adding.catch(() => undefined);
    const found = await admin.query<{ id: string }>(
      "select id::text from weft.contacts where company_id = $1 and name = 'Studio Esempio'",
      [company],
    );
    const studio = found.rows[0]?.id as string;
    await expectEnds(adding, { redirect: `/contacts/${studio}?done=created` });
    as(full.marco);
    await expectEnds(mergeAction(form({ contact: anna, absorbed: studio })), {
      redirect: `/contacts/${anna}?done=merged#duplicates`,
    });
    expectHolds(await page(full.marco, anna), "Studio Esempio, merged by Marco, ");

    // Carla reads both contacts of Milano and changes none: the page tells her
    // a contact was merged, by whom and when, never which.
    const hers = await page(full.carla, anna);
    expectHolds(hers, "A contact, merged by Marco, ");
    expectLacks(hers, studio);
    expectLacks(hers, "Studio Esempio");
    expectLacks(hers, "Undo the merge");

    as(full.marco);
    await expectEnds(unmergeAction(form({ contact: anna, absorbed: studio })), {
      redirect: `/contacts/${anna}?done=unmerged#duplicates`,
    });
  });

  it("refuse a merge, an undo and a check without a full session, and a merge form that names no other contact", async () => {
    const restricted = await signIn(MARCO);
    for (const cookie of [undefined, restricted]) {
      for (const run of [
        () => checkDuplicatesAction(form(ANNA)),
        () => mergeAction(form({ contact: anna, absorbed: lucaAnna })),
        () => unmergeAction(form({ contact: anna, absorbed: lucaAnna })),
      ]) {
        as(cookie);
        const error = await run().catch((caught: unknown) => caught);
        expect(error instanceof ForbiddenError, "refused with 403").toBe(true);
      }
    }
    for (const absorbed of ["anna", anna]) {
      as(full.marco);
      await expectEnds(mergeAction(form({ contact: anna, absorbed })), {
        redirect: `/contacts/${anna}?merge=merge#duplicates`,
      });
    }
    expect(
      await count("select count(*)::integer as n from weft.contact_merges where undone_at is null"),
    ).toBe(0);
  });

  it("say nothing when nothing matches, and tell a person past the budget of checks to wait", async () => {
    as(full.giulia);
    expect(await checkDuplicatesAction(form({ name: "Nessuno Esempio" }))).toBeNull();
    as(full.giulia);
    expect(await checkDuplicatesAction(form({ name: "" }))).toBeNull();
    const giulia = await idOf(GIULIA.email);
    await admin.query("delete from weft.duplicate_checks where person = $1", [giulia]);
    await admin.query(
      `insert into weft.duplicate_checks (company_id, person, checked_at)
         select $1, $2, now() from generate_series(1, 40)`,
      [company, giulia],
    );
    as(full.giulia);
    expect(await checkDuplicatesAction(form({ name: "Anna" }))).toEqual({
      seen: [],
      notes: [
        "Too many duplicate checks in a short time, so this one did not run. Try again in a few minutes.",
      ],
      limited: true,
    });
    // The page of her Anna still reads; only what it would say of a contact
    // she does not see waits.
    const limited = await page(full.giulia, anna);
    expectHolds(limited, '<h1 class="room__title">Anna</h1>');
    expectHolds(
      limited,
      "Too many duplicate checks in a short time: contacts you do not see are not compared on this page for now.",
    );
    expectLacks(limited, "Already present at another site");
  });
});

describe("WhatsApp on the card of a contact", () => {
  const button = 'href="https://wa.me/390200000000" target="_blank" rel="noopener noreferrer"';
  const hint = "Add the international prefix to the number, for example +39, to use WhatsApp";
  const added = async (name: string, phone: string) => {
    as(full.giulia);
    await createContactAction(
      form({ ...ANNA, site: sites.Milano as string, email: "", name, phone }),
    ).catch(() => undefined);
    return contactNamed(name);
  };

  it("opens the app for who follows the contact, and the history says so without the number", async () => {
    const id = await added("Whitney", "+39 02 0000 0000");
    expectHolds(await page(full.giulia, id), button);
    // Carla reads the number and changes nothing.
    const read = await page(full.carla, id);
    expectHolds(read, "+39 02 0000 0000");
    expectLacks(read, "wa.me");
    const opened = async (cookie: string) =>
      (
        await openedWhatsapp(
          new Request(`${BASE}/contacts/${id}/whatsapp`, {
            method: "POST",
            headers: { cookie, origin: BASE },
          }),
          { params: Promise.resolve({ id }) },
        )
      ).status;
    expect(await opened(full.carla as string)).toBe(403);
    expect(await opened(full.giulia as string)).toBe(204);
    expect(await opened(full.giulia as string)).toBe(204);
    const seen = await page(full.giulia, id);
    expect(seen.split("WhatsApp opened from the card; sending not verified").length - 1).toBe(1);
  });

  it("without a prefix shows no button, and says why only to who would see it", async () => {
    const id = await added("Wilma", "02 0000 0000");
    const seen = await page(full.giulia, id);
    expectLacks(seen, "wa.me");
    expectHolds(seen, hint);
    expectLacks(await page(full.carla, id), hint);
    expectLacks(await page(full.giulia, await added("Wanda", "")), hint);
  });
});

describe("the correction of a contact on the web", () => {
  /** A contact of Giulia, at Milano. */
  async function added(entries: Record<string, string>): Promise<string> {
    as(full.giulia);
    await createContactAction(form({ ...ANNA, site: sites.Milano as string, ...entries })).catch(
      () => undefined,
    );
    return await contactNamed(entries.name as string);
  }

  /** What the window of `cookie` sends without a change, with `entries` written over it. */
  async function written(
    cookie: string | undefined,
    contact: string,
    entries: Record<string, string> = {},
  ): Promise<FormData> {
    const html = await page(cookie, contact);
    const sent = form({ contact });
    const plain = (value: string) => value.replaceAll("&amp;", "&").replaceAll("&#x27;", "'");
    for (const [, name, value] of html.matchAll(/name="was:([^"]+)" value="([^"]*)"/g)) {
      sent.set(`was:${name}`, plain(value as string));
      sent.set(name as string, plain(value as string));
    }
    for (const [name, value] of Object.entries(entries)) {
      const only = [...sent.keys()].find((key) => key.startsWith(`${name}:`));
      sent.set(only ?? name, value);
    }
    return sent;
  }

  const at = (contact: string, answer: string) => ({
    redirect: `/contacts/${contact}?${answer}#contact-channels`,
  });

  it("Giulia corrects name, source, address, email and phone in one save, and takes it all back", async () => {
    const id = await added({
      name: "Bianca",
      email: "bianca@example.test",
      phone: "+39 02 555 01",
    });
    expectHolds(await page(full.giulia, id), "Edit contact data");
    const sent = await written(full.giulia, id, {
      name: "Bianca Esempio",
      source: "",
      address: "Via Esempio 1",
      email: "bianca.esempio@example.test",
      phone: "+39 02 555 02",
    });
    as(full.giulia);
    await expectEnds(changeDetailsAction(sent), at(id, "done=corrected"));
    const after = await page(full.giulia, id, { done: "corrected" });
    expectHolds(after, "The data of the contact was saved.");
    for (const value of ["Bianca Esempio", "Via Esempio 1", "bianca.esempio@example.test"])
      expectHolds(after, value);
    expectHolds(after, "Phone: from “+39 02 555 01” to “+39 02 555 02”");

    const fact = await admin.query<{ id: string }>(
      "select id::text from weft.audit_facts where target_id=$1 and action_id='core.contact.details_changed'",
      [id],
    );
    const undo = form({ kind: "contact", record: id, fact: fact.rows[0]?.id as string });
    as(full.giulia);
    await expectEnds(undoHistoryAction(undo), {
      redirect: `/contacts/${id}?historyAnswer=undone#record-history`,
    });
    const back = await page(full.giulia, id);
    expectHolds(back, '<h1 class="room__title">Bianca</h1>');
    expectHolds(back, '<a href="mailto:bianca@example.test">bianca@example.test</a>');
  });

  it("the second of two people reads that the data changed, and nothing of theirs is written", async () => {
    const id = await added({ name: "Dora", email: "dora@example.test", phone: "+39 02 555 03" });
    const first = await written(full.giulia, id, { name: "Dora Esempio" });
    const second = await written(full.marco, id, { name: "Dora Prova", address: "Via Prova 2" });
    as(full.giulia);
    await expectEnds(changeDetailsAction(first), at(id, "done=corrected"));
    as(full.marco);
    const error = await changeDetailsAction(second).catch((caught: unknown) => caught);
    const answer = /\?([^=]+)=changed#/.exec((error as { digest: string }).digest)?.[1] as string;
    const seen = await page(full.marco, id, { [answer]: "changed" });
    expectHolds(seen, "The data of this contact changed in the meantime. Nothing was saved.");
    expectHolds(seen, '<h1 class="room__title">Dora Esempio</h1>');
    expectLacks(seen, "Via Prova 2");
    // A different field, from the page of before the save, is not of the same people's quarrel.
    const other = form({ contact: id, "was:address": "", address: "Via Prova 2" });
    as(full.marco);
    await expectEnds(changeDetailsAction(other), at(id, "done=corrected"));
    expectHolds(await page(full.marco, id), '<h1 class="room__title">Dora Esempio</h1>');
  });

  it("a person without the right finds no window and saves nothing; a contact taken meanwhile stays as it is", async () => {
    const id = await added({ name: "Elsa", email: "elsa@example.test", phone: "+39 02 555 04" });
    const sent = await written(full.giulia, id, { name: "Elsa Esempio" });
    expectLacks(await page(full.carla, id), "Edit contact data");
    as(full.carla);
    const refused = await changeDetailsAction(sent).catch((caught: unknown) => caught);
    expect((refused as { digest: string }).digest.includes("done="), "Carla").toBe(false);
    await admin.query("update weft.contacts set assignee=$2, site_id=$3 where id=$1", [
      id,
      await idOf(LUCA.email),
      sites.Torino,
    ]);
    as(full.giulia);
    await expectListAnswer(changeDetailsAction(sent), "moved", id);
    expect(
      await count("select count(*)::integer n from weft.contacts where name='Elsa Esempio'"),
    ).toBe(0);
    for (const cookie of [undefined, await signIn(MARCO)]) {
      as(cookie);
      const error = await changeDetailsAction(sent).catch((caught: unknown) => caught);
      expect(error instanceof ForbiddenError, "refused with 403").toBe(true);
    }
  });

  it("warns as at the creation for a value of another contact, and says nothing of one they may not see", async () => {
    await admin.query("delete from weft.duplicate_checks");
    const id = await added({
      name: "Fulvia",
      email: "fulvia@example.test",
      phone: "+39 02 555 05",
    });
    const near = await added({ name: "Gaia", email: "gaia@example.test", phone: "+39 02 555 06" });
    as(full.luca);
    await createContactAction(
      form({
        ...ANNA,
        name: "Irma Segreta",
        email: "irma@example.test",
        phone: "+39 02 555 07",
        site: sites.Torino as string,
      }),
    ).catch(() => undefined);
    const hidden = await contactNamed("Irma Segreta");

    const both = async (entries: Record<string, string>) => {
      const correction = await written(full.giulia, id, entries);
      as(full.giulia);
      const correcting = await checkDetailsAction(correction);
      as(full.giulia);
      const creating = await checkDuplicatesAction(form({ name: "", email: "", ...entries }));
      return { correcting, creating };
    };
    for (const entries of [{ phone: "+39 02 555 06" }, { email: "gaia@example.test" }]) {
      const { correcting, creating } = await both(entries);
      expect(correcting, "the same warning").toEqual(creating);
      expect(correcting?.seen.map(({ href }) => href)).toEqual([`/contacts/${near}`]);
    }
    for (const entries of [{ phone: "+39 02 555 07" }, { email: "irma@example.test" }]) {
      const { correcting, creating } = await both(entries);
      expect(correcting, "the same warning").toEqual(creating);
      expect(correcting?.seen).toEqual([]);
      expect(correcting?.notes).toHaveLength(1);
      for (const secret of [hidden, "Irma", "irma@", "555"])
        expectLacks(JSON.stringify(correcting), secret);
    }
    // The contact is no duplicate of itself, and what did not change asks nothing.
    expect((await both({ name: "Fulvia" })).correcting).toBeNull();
    expect((await both({ phone: "+390255505" })).correcting).toBeNull();

    // The warning never stops the save.
    const sent = await written(full.giulia, id, { phone: "+39 02 555 07" });
    as(full.giulia);
    await expectEnds(changeDetailsAction(sent), at(id, "done=corrected"));
  });

  it("says why an undo is refused, in the words of a new correction", async () => {
    const id = await added({ name: "Lia", email: "lia@example.test", kind: "company" });
    const son = await added({ name: "Mina", email: "mina@example.test" });
    const sent = await written(full.giulia, id, { kind: "person" });
    as(full.giulia);
    await expectEnds(changeDetailsAction(sent), at(id, "done=corrected"));
    await admin.query(
      "insert into weft.contact_relations(company_id,first_id,second_id,type,revision) values($1,least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid),'family',gen_random_uuid())",
      [company, id, son],
    );
    const fact = await admin.query<{ id: string }>(
      "select id::text from weft.audit_facts where target_id=$1 and action_id='core.contact.details_changed'",
      [id],
    );
    as(full.giulia);
    await expectEnds(
      undoHistoryAction(form({ kind: "contact", record: id, fact: fact.rows[0]?.id as string })),
      { redirect: `/contacts/${id}?historyAnswer=kind_closed#record-history` },
    );
    const seen = await page(full.giulia, id, { historyAnswer: "kind_closed" });
    expectHolds(seen, "This contact must stay a person: a relative, a consent");
    expectHolds(seen, "This contact stays a person: a relative, a consent");
  });
});

describe("bulk status and saved views on the list", () => {
  it("refuse a bulk change from a read-only person, a bad status, and a session that is not full", async () => {
    const lost = await readyStatus("lost");
    const before = await count("select count(*)::integer as n from weft.contact_status_changes");
    as(full.giulia);
    await expectListAnswer(
      bulkStatusAction(
        form({ contact: anna, status: "not-a-status", confirm: "1", return: "/contacts" }),
      ),
      "error",
      "status",
    );
    as(full.giulia);
    await expectListAnswer(
      bulkStatusAction(
        form({ contact: anna, status: randomUUID(), confirm: "1", return: "/contacts" }),
      ),
      "error",
      "status",
    );
    as(full.carla);
    await expectListAnswer(
      bulkStatusAction(form({ contact: anna, status: lost, confirm: "1", return: "/contacts" })),
      "bulk",
      "denied",
    );
    expect(await count("select count(*)::integer as n from weft.contact_status_changes")).toBe(
      before,
    );
    const restricted = await signIn(MARCO);
    for (const cookie of [undefined, restricted]) {
      as(cookie);
      const error = await bulkStatusAction(
        form({ contact: anna, status: lost, confirm: "1", return: "/contacts" }),
      ).catch((caught: unknown) => caught);
      expect(error instanceof ForbiddenError, "refused with 403").toBe(true);
    }
    expect(await count("select count(*)::integer as n from weft.contact_status_changes")).toBe(
      before,
    );
  });

  it("keep Mine, To call back and Customers to the people, the due work and the status they name", async () => {
    const mine = await list(full.marco, { view: "mine" });
    expectHolds(mine, ">Mobili Esempio</a>");
    expectLacks(mine, ">Anna</a>");
    expectHolds(mine, 'aria-current="page">Mine');
    expectLacks(mine, 'name="view"');
    const giulia = await list(full.giulia, { view: "mine" });
    expectHolds(giulia, ">Anna</a>");
    expectLacks(giulia, "Mobili Esempio");
    expectLacks(giulia, 'name="view"');
    // Giulia still has to send Anna the samples.
    const callback = await list(full.marco, { view: "callback" });
    expectHolds(callback, ">Anna</a>");
    expectLacks(callback, ">Mobili Esempio</a>");
    expectHolds(callback, 'aria-current="page">To call back');
    expectLacks(callback, 'name="view"');
    const customers = await list(full.marco, { view: "customers" });
    expectHolds(customers, "Contacts shown: 0");
    expectLacks(customers, ">Anna</a>");
    expectLacks(customers, ">Mobili Esempio</a>");
  });

  it("show Giulia her late task first on Home and in Agenda, where she completes it and takes it back", async () => {
    const title = "Send Anna the samples";
    const desk = async (cookie: string | undefined, query: Record<string, string> = {}) => {
      as(cookie);
      return renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve(query) }));
    };
    const agenda = async (cookie: string | undefined) => {
      as(cookie);
      return renderToStaticMarkup(await AgendaPage({ searchParams: Promise.resolve({}) }));
    };
    for (const page of [await desk(full.giulia), await agenda(full.giulia)]) {
      expectHolds(page, 'id="late-tasks"');
      expectHolds(page, title);
      expect(page.indexOf(title) < page.indexOf('class="week"'), "late tasks come first").toBe(
        true,
      );
    }
    expectLacks(await desk(full.marco), title);
    expectLacks(await agenda(full.luca), title);

    const found = await admin.query<{ id: string; revision: string }>(
      "select id::text, coalesce(revision, id)::text as revision from weft.activities where title = $1",
      [title],
    );
    const task = found.rows[0];
    if (!task) throw new Error("the late task is missing");
    const complete = { contact: anna, task: task.id, revision: task.revision, desk: "/" };
    as(full.luca);
    await expectEnds(changeTaskAction(form({ ...complete, operation: "complete" })), {
      redirect: `/?activity=denied&task=${anna}#late-tasks`,
    });
    as(full.giulia);
    const answer = await changeTaskAction(form({ ...complete, operation: "complete" })).then(
      () => "",
      (error: { digest?: string }) => error.digest ?? "",
    );
    const undo = /taskUndo=([0-9a-f-]+)&task=/.exec(answer)?.[1];
    expect(undo !== undefined, "the answer names the change to undo").toBe(true);
    const done = await desk(full.giulia, { done: "task", task: anna, taskUndo: undo ?? "" });
    expectHolds(done, "Task updated.");
    expectHolds(done, "Undo task change");
    expectLacks(done, title);
    as(full.giulia);
    await changeTaskAction(
      form({ contact: anna, revision: undo ?? "", operation: "undo", desk: "/" }),
    ).catch(() => undefined);
    expectHolds(await desk(full.giulia), title);
  });

  it("let Giulia move, close and cancel a visit from Agenda and from the page of Anna", async () => {
    const title = "Fitting at the shop";
    const pool = businessPool();
    if (!pool) throw new Error("the database is missing");
    const actorOf = async (cookie: string | undefined) => {
      as(cookie);
      const who = await viewer();
      if (!who) throw new Error("nobody is signed in");
      return who;
    };
    const actor = await actorOf(full.giulia);
    const agenda = async (query: Record<string, string>) => {
      as(full.giulia);
      return renderToStaticMarkup(await AgendaPage({ searchParams: Promise.resolve(query) }));
    };
    const visit = async () => {
      const row = (await readContactActivities(pool, company, actor, anna))?.rows.find(
        (entry) => entry.title === title,
      );
      if (!row) throw new Error("the visit is missing");
      return row;
    };
    const send = async (entries: Record<string, string>) =>
      changeAppointmentAction({ attempt: 0 }, form({ contact: anna, ...entries })).then(
        (answer) => answer.problem ?? "",
        (error: { digest?: string }) => error.digest ?? "",
      );
    await configureAgenda(pool, company, await actorOf(full.marco), {
      revision: null,
      code: "came",
      it: "Presentato",
      en: "Came",
      active: true,
    });
    await addContactActivity(pool, company, actor, anna, {
      kind: "meeting",
      title,
      localTime: "2027-05-18T10:00",
      assignee: null,
    });
    const first = await visit();
    const change = { appointment: first.id, revision: first.revision ?? "" };
    const day = { day: "2027-05-18" };
    const planned = await agenda(day);
    expectHolds(planned, title);
    expectHolds(planned, "Manage");
    // Somebody without the right, and an address that is not a page of the program.
    as(full.luca);
    expect(await send({ ...change, operation: "cancel" })).toBe("denied");
    as(full.giulia);
    const moved = await send({
      ...change,
      operation: "move",
      localTime: "2027-05-20 11:30",
      desk: "/agenda?day=2027-05-18",
    });
    expect(
      moved.includes(`/agenda?day=2027-05-18&done=appointment&change=move&of=${anna}`),
      "back to the same day",
    ).toBe(true);
    expect(moved.includes("&to=2027-05-20#day-list"), "names the new day").toBe(true);
    const undo = /appointmentUndo=([0-9a-f-]+)/.exec(moved)?.[1] ?? "";
    const left = await agenda({
      ...day,
      done: "appointment",
      change: "move",
      of: anna,
      appointmentUndo: undo,
      to: "2027-05-20",
    });
    expectHolds(left, "Change saved.");
    expectHolds(left, 'href="/agenda?day=2027-05-20"');
    expectLacks(left, title);
    // The page of before the move saves nothing.
    as(full.giulia);
    const again = await send({ ...change, operation: "cancel" });
    expect(again).toBe("stale");
    // The hour that the change of clock skips does not exist, whatever the browser accepts.
    as(full.giulia);
    const skipped = { operation: "move", localTime: "2027-03-28T02:30" };
    expect(await send({ ...change, revision: (await visit()).revision ?? "", ...skipped })).toBe(
      "time",
    );
    as(full.giulia);
    await send({
      ...change,
      revision: (await visit()).revision ?? "",
      operation: "close",
      outcome: "came",
    });
    const closed = await agenda({ day: "2027-05-20" });
    expectHolds(closed, title);
    expectHolds(closed, "Came");
    expectHolds(closed, "Undo last change");
    expectLacks(closed, "Manage");
    as(full.giulia);
    const overview = await page(full.giulia, anna);
    expect(overview.split(title).length > 1, "in the history of the contact").toBe(true);
    as(full.giulia);
    const { appointments } = (await readContactActivities(pool, company, actor, anna))!;
    await send({ operation: "undo", revision: appointments?.[first.id]?.undo ?? "" });
    as(full.giulia);
    await send({ ...change, revision: (await visit()).revision ?? "", operation: "cancel" });
    expectLacks(await agenda({ day: "2027-05-20" }), title);
    const cancelled = await page(full.giulia, anna, { done: "appointment", change: "cancel" });
    expectHolds(cancelled, "Cancelled. It stays in the activities of the contact.");
    expectHolds(cancelled, title);
  });

  it("let Giulia book for a colleague and open the Agenda of a shop that she may read", async () => {
    const title = "Measures at the shop";
    const day = "2027-06-08";
    const carla = await idOf(CARLA.email);
    const luca = await idOf(LUCA.email);
    const open = async (cookie: string | undefined, query: Record<string, string> = {}) => {
      as(cookie);
      return renderToStaticMarkup(
        await AgendaPage({ searchParams: Promise.resolve({ day, ...query }) }),
      );
    };
    const shown = await page(full.giulia, anna);
    expectHolds(shown, "Who follows it");
    expectHolds(shown, `<option value="${carla}">Carla</option>`);
    expectLacks(shown, luca);
    const entries = { contact: anna, kind: "meeting", title, localTime: `${day}T10:00` };
    // Luca works at the other shop: the refusal gives back what was typed, outside the address.
    as(full.giulia);
    const refused = await addActivityAction({ attempt: 0 }, form({ ...entries, assignee: luca }));
    expect(refused).toMatchObject({ attempt: 1, problem: "assignee", values: { title } });
    as(full.giulia);
    await expectEnds(addActivityAction({ attempt: 1 }, form({ ...entries, assignee: carla })), {
      redirect: `/contacts/${anna}?done=activity#activities`,
    });
    const own = await open(full.giulia);
    expectLacks(own, title);
    expectHolds(own, "Whole shop");
    const milano = sites.Milano as string;
    const shop = await open(full.giulia, { shop: milano });
    expectHolds(shop, title);
    expectHolds(shop, "Carla");
    expectHolds(shop, `shop=${milano}`);
    // One shop: no menu. A shop out of reach opens hers and names nothing of the other.
    expect(/<select[^>]*name="shop"/.test(shop), "no menu").toBe(false);
    const other = await open(full.giulia, { shop: sites.Torino as string });
    expectHolds(other, title);
    expectLacks(other, sites.Torino as string);
    expectLacks(other, "Torino");
    expectLacks(await open(full.luca, { shop: milano }), title);
    // The owner reads both, and chooses.
    const both = await open(full.marco, { shop: milano });
    expect(/<select[^>]*name="shop"/.test(both), "a menu").toBe(true);
    expectHolds(both, "Torino");
    expectHolds(both, title);
  });

  it("show Home, Agenda and the list as before on a database that does not have the new reads", async () => {
    const names = [
      "agenda_overdue()",
      "agenda_days(date,date,boolean)",
      "contacts_recent(integer)",
      "agenda_shops()",
    ];
    const rename = async (away: boolean) => {
      for (const name of names) {
        const [plain, args] = [name.slice(0, name.indexOf("(")), name.slice(name.indexOf("("))];
        await admin.query(
          away
            ? `alter function weft.${name} rename to ${plain}_away`
            : `alter function weft.${plain}_away${args} rename to ${plain}`,
        );
      }
    };
    await rename(true);
    try {
      as(full.giulia);
      const home = renderToStaticMarkup(await HomePage());
      expectHolds(home, ">Anna</a>");
      expectLacks(home, 'id="late-tasks"');
      as(full.giulia);
      const agenda = renderToStaticMarkup(await AgendaPage({ searchParams: Promise.resolve({}) }));
      expectHolds(agenda, "month");
      expectLacks(agenda, "data-busy");
      expectLacks(agenda, "Whole shop");
    } finally {
      await rename(false);
    }
  });

  it("change the contacts in reach and skip one at another site", async () => {
    const mobili = await contactNamed("Mobili Esempio");
    const lost = await readyStatus("lost");
    const inContact = await readyStatus("in_contact");
    as(full.giulia);
    await expectListAnswer(
      bulkStatusAction(
        form({ contact: [anna, mobili], status: lost, confirm: "1", return: "/contacts" }),
      ),
      "bulk",
      "partial",
    );
    expectHolds(await list(full.marco, { status: lost }), ">Anna</a>");
    expectLacks(await list(full.marco, { status: lost }), ">Mobili Esempio</a>");
    as(full.giulia);
    await expectEnds(setStatusAction(form({ contact: anna, status: inContact })), {
      redirect: `/contacts/${anna}?done=status#status`,
    });
  });

  it("hide the count, the views and the filters when the person cannot read contacts", async () => {
    const nila = {
      name: "Nila",
      email: "nila@example.test",
      password: "una password per Nila",
    };
    const role = await admin.query<{ id: string }>(
      "insert into weft.roles (company_id, name) values ($1, 'Front desk notes') returning id::text",
      [company],
    );
    const roleId = role.rows[0]?.id as string;
    await admin.query(
      `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
       values ($1, $2, 'contact', 'update', '{notes}', 'site')`,
      [company, roleId],
    );
    as(full.marco);
    await expectEnds(addPerson(form({ ...nila, confirm: nila.password })), {
      redirect: "/settings?done=person#team",
    });
    const id = await idOf(nila.email);
    as(full.marco);
    await expectEnds(setRoles(form({ person: id, role: roleId })), {
      redirect: "/settings?done=roles#team",
    });
    as(full.marco);
    await expectEnds(setSites(form({ person: id, site: sites.Milano as string })), {
      redirect: "/settings?done=sites#team",
    });
    const html = await list(await signIn(nila));
    expectHolds(html, "You cannot see the contacts");
    expectLacks(html, "Contacts shown:");
    expectLacks(html, 'aria-label="Saved views"');
    expectLacks(html, 'aria-label="Find contacts"');
  });
});

describe("handing a contact over on the web", () => {
  it("puts the notice of the list where the eye sees it, on a phone and on a wide screen", async () => {
    const told = await list(full.giulia, { q: "a", done: "status", n: randomUUID() });
    // On a phone it is before the search, and where there is room it is after it.
    const places = ["contacts__notice--phone", "<search", "contacts__notice--wide"];
    const found = places.map((text) => told.indexOf(text));
    expect(found).not.toContain(-1);
    expect(found).toEqual([...found].sort((a, b) => a - b));
    expect(await list(full.giulia, { q: "a" })).not.toContain("contacts__notice");
  });

  it("lets Giulia give Bruno and his family to a colleague, who gives him back from the history", async () => {
    const nora = { name: "Nora", email: "nora@example.test", password: "una password per Nora" };
    as(full.marco);
    await expectEnds(addPerson(form({ ...nora, confirm: nora.password })), {
      redirect: "/settings?done=person#team",
    });
    const id = await idOf(nora.email);
    const giulia = await idOf(GIULIA.email);
    as(full.marco);
    await expectEnds(setRoles(form({ person: id, role: await readyRole("sales") })), {
      redirect: "/settings?done=roles#team",
    });
    as(full.marco);
    await expectEnds(setSites(form({ person: id, site: sites.Milano as string })), {
      redirect: "/settings?done=sites#team",
    });
    const add = async (name: string) => {
      as(full.giulia);
      await createContactAction(form({ kind: "person", name, site: sites.Milano as string })).catch(
        () => undefined,
      );
      return contactNamed(name);
    };
    const bruno = await add("Bruno");
    const wife = await add("Bruna");
    const son = await add("Bruno junior");
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    for (const relative of [wife, son])
      await admin.query(
        "insert into weft.contact_relations(company_id,first_id,second_id,type,revision) values($1,least($2::uuid,$3::uuid),greatest($2::uuid,$3::uuid),'family',gen_random_uuid())",
        [company, bruno, relative],
      );
    // The page of a read-only colleague and of the giver, before and after the choice.
    expectLacks(await page(full.carla, bruno), "Give to a colleague");
    const first = await page(full.giulia, bruno);
    expectHolds(first, 'name="giveTo"');
    expectHolds(first, ">Nora</option>");
    expectLacks(first, ">Luca</option>");
    const second = await page(full.giulia, bruno, { giveTo: id });
    expectHolds(second, "Give to Nora");
    expectHolds(second, "Nothing stops.");
    // One box for the whole family, with what the save finds again.
    expectHolds(second, `value="${wife}:${giulia},${son}:${giulia}"`);
    expectHolds(second, "Linked relatives too: Bruna, Bruno junior");
    expect(second.split('name="family"').length, "one box").toBe(2);
    expectLacks(second, "restricted activit");
    // A restricted task about Bruno and his wife stays when only one of them passes.
    const task = randomUUID();
    await admin.query("set session_replication_role=replica");
    await admin.query(
      `insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_at,scheduled_local,time_zone)
       values($1,$2,$3,$3,'task','Private words',$4,$4,now()+interval '1 day','2030-01-01','UTC')`,
      [company, task, bruno, giulia],
    );
    for (const named of [bruno, wife])
      await admin.query(
        "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'activity',$2,$3,'manual','health',true)",
        [company, task, named],
      );
    await admin.query("reset session_replication_role");
    const stays = await page(full.giulia, bruno, { giveTo: id });
    expectHolds(
      stays,
      'data-stays="alone">A restricted activity that also concerns another contact stays with you.</p>',
    );
    expectLacks(stays, 'data-stays="together"');

    const entries = { contact: bruno, from: giulia, to: id, return: "/contacts?view=mine" };
    // An older page knew only one of the two relatives.
    as(full.giulia);
    await expectEnds(handOverAction(form({ ...entries, family: `${wife}:${giulia}` })), {
      redirect: `/contacts/${bruno}?handover=family&from=%2Fcontacts%3Fview%3Dmine#contact-channels`,
    });
    expectHolds(
      await page(full.giulia, bruno, { handover: "family" }),
      "The linked relatives changed in the meantime. Nothing changed.",
    );
    // A relative of somebody else closes the box, and the page says no more.
    const luca = await idOf(LUCA.email);
    await admin.query("update weft.contacts set assignee=$2 where id=$1", [son, luca]);
    const closed = await page(full.giulia, bruno, { giveTo: id });
    expectHolds(closed, "The linked relatives cannot pass to Nora with this contact.");
    expect(/<input[^>]*disabled[^>]*name="family"|name="family"[^>]*disabled/.test(closed)).toBe(
      true,
    );
    expectLacks(closed, `${wife}:${giulia}`);
    await admin.query("update weft.contacts set assignee=$2 where id=$1", [son, giulia]);

    as(full.giulia);
    await expectListAnswer(
      handOverAction(form({ ...entries, family: `${wife}:${giulia},${son}:${giulia}` })),
      "done",
      "handed_over",
    );
    const told = await list(full.giulia, { done: "handed_over", n: randomUUID() });
    expectHolds(told, "The contact now belongs to the new person.");
    expect(
      await count(
        "select count(*)::integer as n from weft.contacts where id = any($1) and assignee = $2",
        [[bruno, wife, son], id],
      ),
    ).toBe(3);

    // Giulia still has the old page open: the list tells her who has him now.
    as(full.giulia);
    await expectListAnswer(handOverAction(form(entries)), "moved", bruno);
    expectHolds(
      await list(full.giulia, { moved: bruno, n: randomUUID() }),
      "Meanwhile it passed to Nora. Nothing changed.",
    );
    expectLacks(await list(full.luca, { moved: bruno, n: randomUUID() }), "Nora");

    // The owner had the old page open too, and still reads the contact.
    as(full.marco);
    await expectEnds(handOverAction(form(entries)), {
      redirect: `/contacts/${bruno}?handover=passed&from=%2Fcontacts%3Fview%3Dmine#contact-channels`,
    });
    expectHolds(
      await page(full.marco, bruno, { handover: "passed" }),
      "Meanwhile it passed to Nora. Nothing changed.",
    );

    full.nora = await signIn(nora);
    const history = await page(full.nora, bruno);
    expectHolds(history, "From Giulia to Nora");
    const fact = await admin.query<{ id: string }>(
      "select id::text from weft.audit_facts where target_id = $1 and action_id = 'core.contact.handed_over' and outcome = 'succeeded'",
      [bruno],
    );
    as(full.nora);
    await expectEnds(
      undoHistoryAction(form({ kind: "contact", record: bruno, fact: fact.rows[0]?.id as string })),
      { redirect: "/contacts?done=handed_over" },
    );
    expectHolds(await page(full.giulia, bruno), "From Nora to Giulia");

    as(full.giulia);
    await expectEnds(handOverAction(form({ contact: bruno, from: giulia, to: "nobody" })), {
      redirect: `/contacts/${bruno}?handover=failed#contact-channels`,
    });
    as(undefined);
    const refused = await handOverAction(form(entries)).catch((caught: unknown) => caught);
    expect(refused instanceof ForbiddenError, "refused with 403").toBe(true);
  });
});

describe("taking a contact over on the web", () => {
  it("offers Giulia's customer to Nora in the check on duplicates only, and gives him to her", async () => {
    const zeno = { name: "Zeno Esempio", phone: "+39 02 0000 7777" };
    const probe = { kind: "person", site: sites.Milano as string, name: "", phone: zeno.phone };
    as(full.giulia);
    await createContactAction(form({ ...probe, name: zeno.name })).catch(() => undefined);
    const id = await contactNamed(zeno.name);
    const giulia = await idOf(GIULIA.email);
    // Torino hears that the contact exists, as before, and nothing more.
    as(full.luca);
    const away = await checkDuplicatesAction(form(probe));
    expect(away?.notes).toHaveLength(1);
    expect(away).not.toHaveProperty("take");
    as(full.nora);
    expect(await checkDuplicatesAction(form({ ...probe, phone: "", name: zeno.name }))).toEqual({
      seen: [],
      notes: ["Already present at Milano, assigned to Giulia, among the contacts you do not see."],
    });
    const warning = await checkDuplicatesAction(form(probe));
    expect(warning).toMatchObject({ seen: [], take: true });
    const offer = await offerTakeAction(form(probe));
    if (!("seen" in offer)) throw new Error(offer.refused);
    expect(offer.text).toContain("Giulia loses this contact at once.");
    for (const secret of [id, giulia, zeno.name])
      expect(JSON.stringify([warning, offer])).not.toContain(secret);
    // Four letters may be in a digest by chance.
    const { seen, ...words } = offer;
    for (const mark of Object.values(seen)) expect(mark).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify([warning, words])).not.toContain("Zeno");

    // Without what the page showed, or without a session, nothing changes.
    expect(await takeContactAction(form(probe))).toEqual({
      refused: "Meanwhile it passed to Giulia. Nothing changed.",
    });
    const confirm = form({
      ...probe,
      takeContact: offer.seen.contact,
      takeFamily: offer.seen.family,
    });
    as(undefined);
    for (const send of [() => offerTakeAction(form(probe)), () => takeContactAction(confirm)]) {
      const refused = await send().catch((caught: unknown) => caught);
      expect(refused instanceof ForbiddenError, "refused with 403").toBe(true);
    }
    as(full.nora);
    await expectEnds(takeContactAction(confirm), { redirect: `/contacts/${id}?done=taken` });
    const mine = await page(full.nora, id, { done: "taken" });
    expectHolds(mine, "The contact is now yours.");
    expectHolds(mine, "From Giulia to Nora");
    expectHolds(mine, "Taken over");

    // Giulia leaves while the page is open: its Undo says why nothing goes back.
    const fact = await admin.query<{ id: string }>(
      "select id from weft.audit_facts where target_id=$1 and action_id='core.contact.taken'",
      [id],
    );
    const undo = form({ kind: "contact", record: id, fact: fact.rows[0]?.id as string });
    const why = "Undo is not available: the former person is no longer active";
    expectHolds(mine, fact.rows[0]?.id as string);
    expectLacks(mine, why);
    const active = (value: string) =>
      admin.query(`update weft_auth.users set deactivated_at=${value} where id=$1`, [giulia]);
    await active("now()");
    try {
      await expectEnds(undoHistoryAction(undo), {
        redirect: `/contacts/${id}?historyAnswer=left#record-history`,
      });
      const after = await page(full.nora, id, { historyAnswer: "left" });
      expect(after.split(why), "in the answer and in the history").toHaveLength(3);
      expectLacks(after, `value="${fact.rows[0]?.id}"`);
    } finally {
      await active("null");
    }
  });
});

describe("giving the contacts of a colleague on the web", () => {
  it("opens from Team for the person responsible, says what stays and gives the others", async () => {
    const [giulia, nora] = [await idOf(GIULIA.email), await idOf("nora@example.test")];
    const marco = await idOf(MARCO.email);
    const link = `/contacts?person=${giulia}`;
    const team = await settings(full.marco);
    expectHolds(team, `href="${link}"`);
    expectHolds(team, "Give their contacts to a colleague");
    expectHolds(team, `href="/contacts?person=${marco}"`);
    expectHolds(team, "Give your contacts to colleagues");
    expectLacks(await settings(full.giulia), "/contacts?person=");

    const add = async (name: string) => {
      as(full.giulia);
      await createContactAction(form({ kind: "person", name, site: sites.Milano as string })).catch(
        () => undefined,
      );
      return contactNamed(name);
    };
    const chosen: string[] = [];
    for (let i = 0; i < 16; i += 1)
      chosen.push(await add(`Partenza ${String(i).padStart(2, "0")}`));
    const [moved, closed] = chosen as [string, string];
    // Up to a hundred on one page, all of Giulia's, for the bar of the owner only.
    const shown = await list(full.marco, { person: giulia, q: "Partenza" });
    for (const id of chosen) expectHolds(shown, `value="${id}"`);
    expectHolds(shown, "Assigned to: Giulia");
    // The view of the work that is due holds as many.
    for (const id of chosen) await lateTask("Call back", id);
    const due = await list(full.marco, { person: giulia, q: "Partenza", view: "callback" });
    for (const id of chosen) expectHolds(due, `value="${id}"`);
    expectHolds(shown, `name="person" value="${giulia}"`);
    expectLacks(await list(full.giulia, { person: giulia }), "Contacts that stay where they are");

    const group = (more: Record<string, string> = {}) => {
      const data = form({ from: giulia, to: nora, ...more });
      for (const id of chosen) data.append("contact", id);
      return data;
    };
    // While the page is open one passes to the owner, and one gets a request about personal data.
    as(full.giulia);
    await handOverAction(form({ contact: moved, from: giulia, to: await idOf(MARCO.email) })).catch(
      () => undefined,
    );
    await admin.query(
      "insert into weft.person_rights(company_id,ordinal,operation,subject_id) select $1,coalesce(max(ordinal),0)+1,1,$2 from weft.person_rights where company_id=$1",
      [company, closed],
    );
    const stayed = [
      "Partenza 00: meanwhile it passed to Marco",
      "Partenza 01: Nora cannot receive it",
    ];
    as(full.marco);
    expect(await giveGroupAction(group())).toEqual({
      heading: "Give to Nora",
      lines: ["Nothing stops."],
      stayed,
      to: nora,
    });
    expect(
      await count(
        "select count(*)::integer as n from weft.contacts where assignee=$1 and id=any($2)",
        [nora, chosen],
      ),
    ).toBe(0);
    as(full.marco);
    expect(await giveGroupAction(group({ confirm: "1" }))).toEqual({
      heading: "Contacts given to Nora: 14",
      lines: [],
      stayed,
    });
    // A colleague who may not give them learns only how many, and changes nothing.
    as(full.luca);
    expect(await giveGroupAction(group({ confirm: "1" }))).toMatchObject({
      lines: ["Contacts that you can no longer give: 16"],
      stayed: [],
    });
    expect(
      await count(
        "select count(*)::integer as n from weft.notifications where recipient=$1 and contacts=14",
        [nora],
      ),
    ).toBe(1);
    as(full.marco);
    expect(await giveGroupAction(form({ from: giulia, to: nora }))).toMatchObject({ stayed: [] });
    as(undefined);
    const refused = await giveGroupAction(group()).catch((caught: unknown) => caught);
    expect(refused instanceof ForbiddenError, "refused with 403").toBe(true);
  });

  it("lets the person responsible give their own contacts without notifying themselves", async () => {
    const [marco, nora] = [await idOf(MARCO.email), await idOf("nora@example.test")];
    const add = async (name: string) => {
      as(full.marco);
      await createContactAction(form({ kind: "person", name, site: sites.Milano as string })).catch(
        () => undefined,
      );
      return contactNamed(name);
    };
    const chosen = [await add("Proprio 01"), await add("Proprio 02")];
    const shown = await list(full.marco, { person: marco, q: "Proprio" });
    for (const id of chosen) expectHolds(shown, `value="${id}"`);
    expectHolds(shown, "Assigned to: Marco");
    expectHolds(shown, `name="person" value="${marco}"`);

    const group = (more: Record<string, string> = {}) => {
      const data = form({ from: marco, to: nora, ...more });
      for (const id of chosen) data.append("contact", id);
      return data;
    };
    as(full.marco);
    expect(await giveGroupAction(group())).toEqual({
      heading: "Give to Nora",
      lines: ["Nothing stops."],
      stayed: [],
      to: nora,
    });
    as(full.marco);
    expect(await giveGroupAction(group({ confirm: "1" }))).toEqual({
      heading: "Contacts given to Nora: 2",
      lines: [],
      stayed: [],
    });
    expect(
      await count(
        "select count(*)::integer as n from weft.contacts where assignee=$1 and id=any($2)",
        [nora, chosen],
      ),
    ).toBe(2);
    expect(
      await count(
        "select count(*)::integer as n from weft.notifications where recipient=$1 and kind='contact_received' and contacts=2",
        [nora],
      ),
    ).toBe(1);
    expect(
      await count(
        "select count(*)::integer as n from weft.notifications where recipient=$1 and kind='contact_lost' and subject_id=any($2)",
        [marco, chosen],
      ),
    ).toBe(0);
  });
});

/** A bulk answer returns to the list with a fresh settlement token. The token stays out of the label. */
async function expectListAnswer(run: Promise<unknown>, key: string, value: string): Promise<void> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const digest = (error as { digest?: unknown } | undefined)?.digest;
  const match = typeof digest === "string" ? /^NEXT_REDIRECT;replace;([^;]*);/.exec(digest) : null;
  let ok = false;
  if (match?.[1]) {
    const url = new URL(match[1], BASE);
    const token = url.searchParams.get("n") ?? "";
    ok =
      url.pathname === "/contacts" &&
      url.searchParams.get(key) === value &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(token);
  }
  expect(ok, `ends with the list answer ${key}`).toBe(true);
}

function lookupPluginTabs(cookie: string | undefined, id = anna) {
  as(cookie);
  return pluginTabs(new Request(`${BASE}/contacts/${id}/plugin-tabs`), {
    params: Promise.resolve({ id }),
  });
}

const salutiTab = {
  pluginId: saluti.id,
  content: saluti.ui[0]?.content,
  editors: [{ resource: "saluti.greeting", recordKey: "greeting" }],
  saluti: { name: "Anna", phoneDenied: true },
};

it("reads only live validated tabs on a contact the viewer may see", async () => {
  const operation = async (value: string, answer: string) => {
    as(full.marco);
    await expectEnds(submitPluginAction(form({ operation: value, plugin: saluti.id })), {
      redirect: `/settings?pluginAnswer=${answer}#settings-plugins`,
    });
  };
  const lookup = lookupPluginTabs;
  await operation("official", "installed");
  const visible = await lookup(full.giulia);
  expect(visible.status).toBe(200);
  expect(visible.headers.get("cache-control")).toBe("private, no-store");
  expect(isDeepStrictEqual(await visible.json(), [salutiTab]), "exact Saluti projection").toBe(
    true,
  );
  expect(await count("select count(*)::integer as n from weft.plugin_contexts")).toBe(0);
  for (const hidden of [await lookup(full.luca), await lookup(full.giulia, randomUUID())]) {
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual([]);
  }

  // Bypass the app validator to model a bad stored declaration.
  const storedDeclaration = saluti.ui[0];
  if (!storedDeclaration) throw new Error("Missing Saluti view fixture");
  const replacePublisher = (publisher: string) =>
    admin.query(
      "update weft.plugins set manifest = jsonb_set(manifest, '{publisher}', to_jsonb($2::text)) where plugin_id = $1",
      [saluti.id, publisher],
    );
  await replacePublisher("another");
  try {
    const sameId = await lookup(full.giulia);
    expect(sameId.status).toBe(200);
    expect(
      isDeepStrictEqual(await sameId.json(), [
        { pluginId: saluti.id, content: storedDeclaration.content },
      ]),
      "a different publisher receives the static tab",
    ).toBe(true);
    expect(await count("select count(*)::integer as n from weft.plugin_contexts")).toBe(0);
  } finally {
    await replacePublisher(saluti.publisher);
  }
  const stored = await admin.query<{ manifest: object }>(
    "select manifest from weft.plugins where plugin_id = $1",
    [saluti.id],
  );
  const card = stored.rows[0]?.manifest;
  if (!card) throw new Error("Missing installed Saluti card");
  const write = (manifest: object) =>
    admin.query("update weft.plugins set manifest = $2::jsonb where plugin_id = $1", [
      saluti.id,
      JSON.stringify(manifest),
    ]);
  const withView = (declaration: object) => ({ ui: [declaration] });
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    for (const [patch, code, path] of [
      // The view itself is valid; an unknown key elsewhere still refuses the whole card.
      [{ unknown: true }, "unknown_property", "manifest"],
      [{ ui: {} }, "type", "manifest.ui"],
      [{ unknown: "x".repeat(262_145) }, "size", "manifest"],
      [
        withView({
          ...storedDeclaration,
          content: {
            ...storedDeclaration.content,
            blocks: [{ ...storedDeclaration.content.blocks[0], component: "unknown" }],
          },
        }),
        "unknown_component",
        "manifest.ui[0].content.blocks[0].component",
      ],
      [
        withView({
          ...storedDeclaration,
          content: {
            ...storedDeclaration.content,
            title: { en: "Sample\u2061text", it: "Esempio" },
          },
        }),
        "pattern",
        "manifest.ui[0].content.title.en",
      ],
      [
        withView({ ...storedDeclaration, slot: "contact.not.available" }),
        "unknown_slot",
        "manifest.ui[0].slot",
      ],
      [
        withView({ ...storedDeclaration, lineKind: "sample.line" }),
        "value",
        "manifest.ui[0].lineKind",
      ],
    ] as const) {
      log.mockClear();
      await write({ ...card, ...patch });
      const refused = await lookup(full.giulia);
      expect(refused.status).toBe(200);
      expect(await refused.json()).toEqual([]);
      const event = code === "unknown_component" ? "unknown_component" : "invalid";
      expect(log.mock.calls).toEqual([
        [`weft: plugin_slot.${event} plugin_id=${saluti.id} code=${code} path=${path}`],
      ]);
    }

    await write({ ...card, unknown: true });
    const english = await settings(full.marco);
    expectHolds(english, "Weft cannot read its card, so it does not load it.");
    expectHolds(english, "[unknown_property] manifest: Unknown property.");
    as(full.marco);
    fakeRequest.cookies.set("weft_locale", "it");
    const italian = renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve({}) }));
    expectHolds(italian, "Weft non riesce a leggere la sua scheda e per questo non lo carica.");
    expectHolds(italian, "[unknown_property] manifest: Proprietà sconosciuta.");
  } finally {
    log.mockRestore();
    await write(card);
  }
  expect(await (await lookup(full.giulia)).json()).toEqual([salutiTab]);

  for (const [value, answer] of [
    ["disable", "disabled"],
    ["uninstall", "uninstalled"],
  ] as const) {
    await operation(value, answer);
    const inactive = await lookup(full.giulia);
    expect(inactive.status).toBe(200);
    expect(await inactive.json()).toEqual([]);
  }
  await operation("official", "restored");
  expect(
    isDeepStrictEqual(await (await lookup(full.giulia)).json(), [salutiTab]),
    "exact restored Saluti projection",
  ).toBe(true);
});

it("retries plugin context contention once and keeps it distinct from denial", async () => {
  const lookup = () => lookupPluginTabs(full.giulia);
  const marker = "weft.plugin_context_issue";
  await admin.query("begin");
  try {
    await admin.query("select id from weft.plugins where plugin_id = $1 for update", [saluti.id]);
    const busy = await beforeStatements(
      [
        {
          marker,
          occurrence: 3,
          run: async () => {
            throw new Error("Unexpected third attempt");
          },
        },
      ],
      lookup,
    );
    expect(busy.status).toBe(200);
    expect(
      isDeepStrictEqual(await busy.json(), [
        { ...salutiTab, saluti: { status: "plugin_context_contended" } },
      ]),
      "contended tab has its own status and no projected fields",
    ).toBe(true);

    const recovered = await beforeStatements(
      [
        {
          marker,
          occurrence: 2,
          run: async () => {
            await admin.query("rollback");
          },
        },
      ],
      lookup,
    );
    expect(recovered.status).toBe(200);
    expect(isDeepStrictEqual(await recovered.json(), [salutiTab]), "retry projects Saluti").toBe(
      true,
    );
  } finally {
    await admin.query("rollback");
  }
});

it("logs plugin context release failure without replacing the projection result", async () => {
  const lookup = () => lookupPluginTabs(full.giulia);
  const release = {
    marker: "weft.plugin_context_release",
    run: async () => {
      throw Object.assign(new Error("Fixture release failure"), { code: "08006" });
    },
  };
  const projection = {
    marker: "weft.plugin_context_project",
    run: async () => {
      throw Object.assign(new Error("Fixture projection failure"), { code: "57014" });
    },
  };
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const visible = await beforeStatements([release], lookup);
    expect(visible.status).toBe(200);
    expect(
      isDeepStrictEqual(await visible.json(), [salutiTab]),
      "projection survives cleanup failure",
    ).toBe(true);
    expect(log.mock.calls).toEqual([
      ["weft: plugin_slot.context-release-failed name=Error code=08006"],
    ]);

    log.mockClear();
    const unavailable = await beforeStatements([projection, release], lookup);
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual([]);
    expect(log.mock.calls).toEqual([
      ["weft: plugin_slot.context-release-failed name=Error code=08006"],
      ["weft: plugin_slot.unavailable name=Error code=57014"],
    ]);
  } finally {
    log.mockRestore();
  }
});

it("submits interactive plugin forms on contact tabs and menu views, enforces two-site access and refuses once disabled", async () => {
  const pluginId = "com.example.bottega";
  const actionRef = "bottega.shelf.save@1";
  const pingRef = "bottega.shelf.ping@1";
  const viewContent = {
    title: { en: "Shelf", it: "Scaffale" },
    messages: {
      en: {
        note: "Shelf note",
        priority: "Priority",
        normal: "Normal",
        high: "High",
        save: "Save shelf",
        ping: "Check shelf",
      },
      it: {
        note: "Nota scaffale",
        priority: "Priorità",
        normal: "Normale",
        high: "Alta",
        save: "Salva scaffale",
        ping: "Verifica scaffale",
      },
    },
    blocks: [
      { component: "field", input: "text", name: "shelf_note", label: "note", required: true },
      {
        component: "field",
        input: "choice",
        name: "priority",
        label: "priority",
        options: [
          { value: "normal", label: "normal" },
          { value: "high", label: "high" },
        ],
        value: "normal",
      },
      {
        component: "button",
        label: "save",
        variant: "primary",
        submit: true,
        action: actionRef,
      },
      {
        component: "button",
        label: "ping",
        variant: "secondary",
        action: pingRef,
      },
    ],
  };
  const manifest = {
    format: 2,
    id: pluginId,
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <2.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: {
      adds: { recordTypes: [], lineKinds: [] },
      grants: [],
      export: false,
      search: [],
    },
    actions: [
      { id: "bottega.shelf.save", version: 1, risk: "internal_write", effects: ["records.write"] },
      { id: "bottega.shelf.ping", version: 1, risk: "read", effects: [] },
    ],
    ui: [
      {
        slot: "contact.detail.tab",
        kind: "declarative",
        view: "./views/tab.json",
        content: viewContent,
      },
      {
        slot: "app.menu",
        kind: "declarative",
        view: "./views/menu.json",
        content: viewContent,
      },
    ],
  };

  const postAction = (
    cookie: string | undefined,
    body: unknown,
    origin: string | null = BASE,
    targetPluginId: string = pluginId,
  ): Promise<Response> => {
    as(cookie);
    return pluginAction(
      new Request(`${BASE}/plugins/${encodeURIComponent(targetPluginId)}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(origin !== null ? { origin } : {}),
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ pluginId: targetPluginId }) },
    );
  };

  as(full.marco);
  const installForm = new FormData();
  installForm.set("operation", "install");
  const file = Buffer.from(JSON.stringify(manifest));
  const upload = (bytes: number) =>
    installForm.set(
      "manifest",
      new File([Buffer.concat([file, Buffer.alloc(bytes - file.length, " ")])], "manifest.json", {
        type: "application/json",
      }),
    );
  // 128 KiB in the file is the most a manifest may have.
  upload(131_073);
  await expectEnds(submitPluginAction(installForm), {
    redirect: "/settings?pluginAnswer=manifest&pluginIssue=size#settings-plugins",
  });
  upload(131_072);
  await expectEnds(submitPluginAction(installForm), {
    redirect: "/settings?pluginAnswer=installed#settings-plugins",
  });

  try {
    // Menu entry is exposed in both languages while enabled.
    as(full.giulia);
    expect(await pluginMenuShell("it")).toEqual([
      { href: `/plugins/${pluginId}`, title: "Scaffale", keys: [] },
    ]);
    expect(await pluginMenuShell("en")).toEqual([
      { href: `/plugins/${pluginId}`, title: "Shelf", keys: [] },
    ]);

    // Giulia (Milano) submits valid contact tab, menu form and non-submit actions.
    const tabOk = await postAction(full.giulia, {
      slot: "contact.detail.tab",
      contactId: anna,
      action: actionRef,
      values: { shelf_note: "Top row", priority: "high" },
    });
    expect(tabOk.status).toBe(422);
    expect(tabOk.headers.get("cache-control")).toBe("private, no-store");
    expect(await tabOk.json()).toEqual({ status: "action_unavailable", reason: "no_code" });

    const menuOk = await postAction(full.giulia, {
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: "Menu entry", priority: "normal" },
    });
    expect(menuOk.status).toBe(422);
    expect(await menuOk.json()).toEqual({ status: "action_unavailable", reason: "no_code" });

    const pingOk = await postAction(full.giulia, {
      slot: "app.menu",
      action: pingRef,
      values: {},
    });
    expect(pingOk.status).toBe(422);
    expect(await pingOk.json()).toEqual({ status: "action_unavailable", reason: "no_code" });

    // Non-submit button rejects non-empty values.
    const pingWithValues = await postAction(full.giulia, {
      slot: "app.menu",
      action: pingRef,
      values: { shelf_note: "Not allowed" },
    });
    expect(pingWithValues.status).toBe(400);
    expect(await pingWithValues.json()).toEqual({ status: "invalid_values" });

    // Field validation: required, non-string, invalid choice, extra field.
    const missingRequired = await postAction(full.giulia, {
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: "   ", priority: "normal" },
    });
    expect(missingRequired.status).toBe(400);
    expect(await missingRequired.json()).toEqual({
      status: "validation_error",
      field: "shelf_note",
    });

    const nonStringField = await postAction(full.giulia, {
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: 123, priority: "normal" },
    });
    expect(nonStringField.status).toBe(400);
    expect(await nonStringField.json()).toEqual({
      status: "validation_error",
      field: "shelf_note",
    });

    const badChoice = await postAction(full.giulia, {
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: "Ok", priority: "urgent" },
    });
    expect(badChoice.status).toBe(400);
    expect(await badChoice.json()).toEqual({
      status: "validation_error",
      field: "priority",
    });

    const extraField = await postAction(full.giulia, {
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: "Ok", priority: "normal", extra: "bad" },
    });
    expect(extraField.status).toBe(400);
    expect(await extraField.json()).toEqual({ status: "invalid_values" });

    // Undeclared action, core.* action, HTML action, unknown slot, contactId on app.menu.
    for (const badAction of [
      "bottega.shelf.other@1",
      "core.contact.read@1",
      "<script>alert(1)</script>",
    ]) {
      const refused = await postAction(full.giulia, {
        slot: "app.menu",
        action: badAction,
        values: { shelf_note: "Ok", priority: "normal" },
      });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ status: "invalid_action" });
    }

    const unknownSlot = await postAction(full.giulia, {
      slot: "unknown.slot",
      action: actionRef,
      values: {},
    });
    expect(unknownSlot.status).toBe(400);
    expect(await unknownSlot.json()).toEqual({ status: "invalid" });

    const contactOnMenu = await postAction(full.giulia, {
      slot: "app.menu",
      contactId: anna,
      action: actionRef,
      values: { shelf_note: "Ok", priority: "normal" },
    });
    expect(contactOnMenu.status).toBe(400);
    expect(await contactOnMenu.json()).toEqual({ status: "invalid" });

    // CSRF and authentication checks: cross-origin, missing Origin/Sec-Fetch-Site, no session.
    const wrongOrigin = await postAction(
      full.giulia,
      { slot: "app.menu", action: actionRef, values: { shelf_note: "Ok", priority: "normal" } },
      "https://other.example",
    );
    expect(wrongOrigin.status).toBe(403);
    expect(await wrongOrigin.json()).toEqual({ status: "forbidden" });

    const missingOrigin = await postAction(
      full.giulia,
      { slot: "app.menu", action: actionRef, values: { shelf_note: "Ok", priority: "normal" } },
      null,
    );
    expect(missingOrigin.status).toBe(403);
    expect(await missingOrigin.json()).toEqual({ status: "forbidden" });

    const noSession = await postAction(
      undefined,
      { slot: "app.menu", action: actionRef, values: { shelf_note: "Ok", priority: "normal" } },
      BASE,
    );
    expect(noSession.status).toBe(403);
    expect(await noSession.json()).toEqual({ status: "forbidden" });

    // Oversized body over 16 KiB (with Content-Length and chunked stream without Content-Length).
    const oversized = JSON.stringify({
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: "x".repeat(20_000), priority: "normal" },
    });
    as(full.giulia);
    const oversizedFixed = await pluginAction(
      new Request(`${BASE}/plugins/${encodeURIComponent(pluginId)}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(oversized)),
          origin: BASE,
          ...(full.giulia ? { cookie: full.giulia } : {}),
        },
        body: oversized,
      }),
      { params: Promise.resolve({ pluginId }) },
    );
    expect(oversizedFixed.status).toBe(400);
    expect(await oversizedFixed.json()).toEqual({ status: "invalid" });

    const chunkedStream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(oversized.slice(0, 8192)));
        controller.enqueue(encoder.encode(oversized.slice(8192)));
        controller.close();
      },
    });
    as(full.giulia);
    const oversizedChunked = await pluginAction(
      new Request(`${BASE}/plugins/${encodeURIComponent(pluginId)}/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE,
          ...(full.giulia ? { cookie: full.giulia } : {}),
        },
        body: chunkedStream,
        duplex: "half",
      } as RequestInit),
      { params: Promise.resolve({ pluginId }) },
    );
    expect(oversizedChunked.status).toBe(400);
    expect(await oversizedChunked.json()).toEqual({ status: "invalid" });

    // Vendite is excluded from generic /plugins app.menu actions.
    const venditeMenu = await postAction(
      full.giulia,
      { slot: "app.menu", action: "sales.quotes.list@1", values: {} },
      BASE,
      "com.weft.vendite",
    );
    expect(venditeMenu.status).toBe(409);
    expect(await venditeMenu.json()).toEqual({ status: "plugin_disabled" });

    // Two-site permission boundary: Luca (Torino) cannot act on Anna (Milano).
    const otherSite = await postAction(full.luca, {
      slot: "contact.detail.tab",
      contactId: anna,
      action: actionRef,
      values: { shelf_note: "Denied", priority: "normal" },
    });
    expect(otherSite.status).toBe(404);
    expect(await otherSite.json()).toEqual({ status: "not_found" });

    // Plugin disabled between open and submit: both slots refuse with 409 plugin_disabled.
    as(full.marco);
    await expectEnds(submitPluginAction(form({ operation: "disable", plugin: pluginId })), {
      redirect: "/settings?pluginAnswer=disabled#settings-plugins",
    });

    const tabAfterDisable = await postAction(full.giulia, {
      slot: "contact.detail.tab",
      contactId: anna,
      action: actionRef,
      values: { shelf_note: "After disable", priority: "normal" },
    });
    expect(tabAfterDisable.status).toBe(409);
    expect(await tabAfterDisable.json()).toEqual({ status: "plugin_disabled" });

    const menuAfterDisable = await postAction(full.giulia, {
      slot: "app.menu",
      action: actionRef,
      values: { shelf_note: "After disable", priority: "normal" },
    });
    expect(menuAfterDisable.status).toBe(409);
    expect(await menuAfterDisable.json()).toEqual({ status: "plugin_disabled" });

    as(full.giulia);
    expect(await pluginMenuShell("it")).toEqual([]);
  } finally {
    as(full.marco);
    await expectEnds(submitPluginAction(form({ operation: "uninstall", plugin: pluginId })), {
      redirect: "/settings?pluginAnswer=uninstalled#settings-plugins",
    });
  }
});

it("persists a signed contact form only at the declared key and quarantines a revoked review", async () => {
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const dir = await mkdtemp(join(tmpdir(), "weft-form-"));
  const trustPath = join(dir, "trust.json");
  const pluginId = "com.example.bottega.form";
  const action = "bottega.note.save@1";
  const content = {
    title: { en: "Note", it: "Nota" },
    messages: {
      en: { label: "Label", value: "Value", save: "Save" },
      it: { label: "Nome", value: "Valore", save: "Salva" },
    },
    blocks: [
      { component: "field", input: "text", name: "label", label: "label", required: true },
      { component: "field", input: "text", name: "value", label: "value", required: true },
      { component: "button", label: "save", submit: true, action },
    ],
  };
  const manifest = {
    ...saluti,
    id: pluginId,
    publisher: "bottega",
    actions: [
      {
        id: "bottega.note.save",
        version: 1,
        risk: "internal_write",
        effects: ["records.write"],
        record: { resource: "saluti.greeting", key: "note", op: "create" },
      },
    ],
    ui: ["contact.detail.tab", "app.menu"].map((slot) => ({
      slot,
      kind: "declarative",
      view: "./views/note.json",
      content,
    })),
  };
  const publishers = { bottega: [publisher.publicKey] };
  const trustJson = encodePrivateTrustConfig({ reviewerActive: reviewer.publicKey, publishers });
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": JSON.stringify(manifest) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const trust = parsePrivateTrustConfig(trustJson);
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw Error(preview.answer);
  const post = (cookie: string | undefined) => {
    as(cookie);
    return pluginAction(
      new Request(`${BASE}/plugins/${pluginId}/actions`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json", cookie: cookie ?? "" },
        body: JSON.stringify({
          slot: "contact.detail.tab",
          contactId: anna,
          action,
          values: { label: "Example", value: "First" },
        }),
      }),
      { params: Promise.resolve({ pluginId }) },
    );
  };
  try {
    await writeFile(trustPath, trustJson);
    vi.stubEnv("WEFT_PRIVATE_PLUGIN_KEYS", trustPath);
    as(full.marco);
    const owner = await viewer(),
      pool = businessPool();
    if (!owner || !pool) throw Error("missing manager");
    expect(
      await installPrivatePlugin(pool, company, owner, raw, preview.preview.consentDigest, {
        trust,
      }),
    ).toEqual({ answer: "installed" });
    expect((await post(full.luca)).status).toBe(404);
    expect(await (await post(full.giulia)).json()).toEqual({
      status: "accepted",
      version: 1,
      simulated: false,
    });
    expect(
      (
        await admin.query(
          "select record_key,label from weft.plugin_data d join weft.plugins p on p.id=d.plugin where p.plugin_id=$1",
          [pluginId],
        )
      ).rows,
    ).toEqual([{ record_key: "note", label: "Example" }]);
    expect(await pluginMenuShell("en")).toHaveLength(1);
    await writeFile(
      trustPath,
      encodePrivateTrustConfig({
        reviewerActive: generateKeyPairSync("ed25519").publicKey,
        reviewerRevoked: [reviewer.publicKey],
        publishers,
      }),
    );
    expect(await pluginMenuShell("en")).toEqual([]);
    expect((await post(full.giulia)).status).toBe(409);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

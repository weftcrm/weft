// SPDX-License-Identifier: AGPL-3.0-only
// The team settings on the web, against a real database (slice S10): Marco, the
// owner, adds the sites Milano and Torino, then Giulia (sales, Milano) and Luca
// (sales, Torino), from the settings page, each form a server action that acts
// in his name. Giulia, signed in with her own full session, sees the people by
// name only and no form, and the server refuses each form she sends anyway: her
// roles do not cover it, so the database denies it and nothing changes. A
// visitor without a full session cannot send one at all.
//
// People sign in for real, with the runtime role (sign-in); the team is read
// and changed with the business role, which proves each session again.
//
// The people are fixtures of the fictional company "Bottega Esempio". The
// assertions hand the matcher booleans, counts and fixed labels, never a page,
// a cookie or a session (test/secret-matchers.ts).
import { randomBytes, randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createOwner,
  createPool,
  issueInstallCode,
  RUNTIME_ROLE,
  recordInstallation,
  totpCode,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import {
  addPerson,
  addSite,
  saveSiteHoursAction,
  setRoles,
  setSites,
} from "../../app/settings/actions";
import SettingsPage from "../../app/settings/page";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import { closeBusinessPool, closeRuntimePool } from "../../lib/database";
import { ForbiddenError } from "../../lib/visitor";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const MARCO = { email: "marco@bottega-esempio.example", password: "una password lunga per Marco" };
const GIULIA = {
  name: "Giulia",
  email: "giulia@bottega-esempio.example",
  password: "una password lunga per Giulia",
};
const LUCA = {
  name: "Luca",
  email: "luca@bottega-esempio.example",
  password: "una password lunga per Luca",
};

let database: TestDatabase;
let admin: pg.Client;
let runtime: pg.Pool;
let company: string;
let marcoId: string;
/** Cookie headers of full sessions, by person. */
const full: Record<string, string> = {};
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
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

/** Signs in with a password: the restricted session's cookie. */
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

/** The settings page as the browser holding `cookie` sees it. */
async function settings(
  cookie: string | undefined,
  query: Record<string, string> = {},
): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve(query) }));
}

/** The id of the person signing in with `email`. */
async function idOf(email: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft_auth.users where email = $1",
    [email],
  );
  return found.rows[0]?.id as string;
}

/** The sites of the company by name, read by the admin. */
async function sitesByName(): Promise<Record<string, string>> {
  const found = await admin.query<{ name: string; id: string }>(
    "select name, id::text from weft.sites where company_id = $1",
    [company],
  );
  return Object.fromEntries(found.rows.map((row) => [row.name, row.id]));
}

/** The id of the ready role `key` of the company, read by the admin. */
async function readyRole(key: string): Promise<string> {
  const found = await admin.query<{ id: string }>(
    "select id::text from weft.roles where company_id = $1 and ready_key = $2",
    [company, key],
  );
  return found.rows[0]?.id as string;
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
  marcoId = await createOwner(runtime, company, { code, name: "Marco", email: MARCO.email }, () =>
    hashPassword(MARCO.password),
  );
  full.marco = await fullSession(MARCO);
});

afterAll(async () => {
  await runtime?.end();
  await closeRuntimePool();
  await closeBusinessPool();
  for (const [name, value] of [
    ["WEFT_DATABASE_URL", saved.url],
    ["WEFT_BUSINESS_DATABASE_URL", saved.business],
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

// The tests run in order: the first builds the team the others use.
describe("team settings on the web", () => {
  it("let the owner add Milano and Torino, then Giulia (sales, Milano) and Luca (sales, Torino), each change a fact of his", async () => {
    const empty = await settings(full.marco as string);
    expectHolds(empty, '<h2 class="room__heading" id="team">Team</h2>');
    expectHolds(empty, "No site yet.");
    expectHolds(empty, "Add the site");
    expectHolds(empty, "Add the person");

    as(full.marco);
    await expectEnds(addSite(form({ name: "Milano" })), { redirect: "/settings?done=site#team" });
    as(full.marco);
    await expectEnds(addSite(form({ name: "Torino" })), { redirect: "/settings?done=site#team" });
    as(full.marco);
    await expectEnds(addSite(form({ name: "  " })), { redirect: "/settings?error=name#team" });
    for (const person of [GIULIA, LUCA]) {
      as(full.marco);
      await expectEnds(addPerson(form({ ...person, confirm: person.password })), {
        redirect: "/settings?done=person#team",
      });
    }
    // The same address twice: refused, and the person is not added again.
    as(full.marco);
    await expectEnds(addPerson(form({ ...GIULIA, confirm: GIULIA.password })), {
      redirect: "/settings?error=taken#team",
    });

    const sites = await sitesByName();
    const sales = await readyRole("sales");
    const giulia = await idOf(GIULIA.email);
    const luca = await idOf(LUCA.email);
    for (const [person, site] of [
      [giulia, sites.Milano],
      [luca, sites.Torino],
    ] as const) {
      as(full.marco);
      await expectEnds(setRoles(form({ person, role: sales })), {
        redirect: "/settings?done=roles#team",
      });
      as(full.marco);
      await expectEnds(setSites(form({ person, site: site as string })), {
        redirect: "/settings?done=sites#team",
      });
    }
    // A choice that is not an id is refused before anything runs.
    as(full.marco);
    await expectEnds(setRoles(form({ person: giulia, role: "owner" })), {
      redirect: "/settings?error=choice#team",
    });

    const page = await settings(full.marco as string, { done: "sites" });
    expectHolds(page, "The sites were saved.");
    expectHolds(page, "<li>Milano</li>");
    expectHolds(page, "<li>Torino</li>");
    expectHolds(page, "<strong>Giulia</strong><span> · giulia@bottega-esempio.example</span>");
    expectHolds(page, "<strong>Luca</strong><span> · luca@bottega-esempio.example</span>");
    expectHolds(page, "Roles: Sales");
    expectHolds(page, "Sites: Milano");
    expectHolds(page, "Sites: Torino");
    expectHolds(page, "Save the roles");

    // Every change is a fact of Marco, acting as himself, through the web.
    const facts = await admin.query<{ action: string; n: number }>(
      `select action_id || '@' || action_version as action, count(*)::integer as n
         from weft.audit_facts
        where actor_kind = 'user' and actor_name = $1 and via = 'web' and outcome = 'succeeded'
        group by 1 order by 1`,
      [marcoId],
    );
    expect(facts.rows).toEqual([
      { action: "core.person.created@1", n: 2 },
      { action: "core.person.roles_set@1", n: 2 },
      { action: "core.person.sites_set@1", n: 2 },
      { action: "core.site.created@1", n: 2 },
    ]);
  });

  it("let the owner set the opening hours of a site, and tell the second of two changes that the data changed", async () => {
    const { Milano: site = "" } = await sitesByName();
    const before = await settings(full.marco as string);
    expectHolds(before, "No free visit: the opening hours are missing.");
    const { rows } = await admin.query<{ mark: string }>(
      "select weft.site_hours_mark(null) as mark",
    );
    const mark = rows[0]?.mark ?? "";
    const data = {
      minutes: 60,
      gap: 0,
      notice: 0,
      daysAhead: 30,
      receivers: [await idOf(GIULIA.email)],
      hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        weekday,
        day: null,
        opens: "09:00",
        closes: "13:00",
      })),
    };
    const send = (change: object) => {
      as(full.marco);
      return saveSiteHoursAction(null, { site, mark, data: { ...data, ...change } });
    };
    expect(await send({ minutes: 1 })).toBe("error.number");
    expect(await send({ hours: "all" })).toBe("error.date");
    expect(await send({ hours: null })).toBe("error.failed");
    await expectEnds(send({}), { redirect: "/settings?done=hours#team" });
    expect(await send({ minutes: 30 })).toBe("error.changed");
    const page = await settings(full.marco as string, { done: "hours" });
    expectHolds(page, "The opening hours were saved.");
    // The page reads the real clock, so the day and the hour change; the hours of the site do not.
    expect(/First free visit: [^<]+\b(09|10|11|12):00\s[AP]M/.test(page), "first free visit").toBe(
      true,
    );
  });

  it("show a salesperson the names of the team and no form, and refuse on the server every form she sends anyway", async () => {
    full.giulia = await fullSession(GIULIA);
    const page = await settings(full.giulia);
    expectHolds(page, '<h2 class="room__heading" id="team">Team</h2>');
    expectHolds(page, "<strong>Giulia</strong>");
    expectHolds(page, "<strong>Luca</strong>");
    expectHolds(page, "<strong>Marco</strong>");
    // Her bundles name no address, no role and no site of a person: not shown, not sent.
    expectLacks(page, "luca@bottega-esempio.example");
    expectLacks(page, "marco@bottega-esempio.example");
    expectHolds(page, "Roles: Not visible to you");
    for (const form of [
      "Add the site",
      "Add the person",
      "Save the roles",
      "Save the sites",
      "Opening hours",
    ]) {
      expectLacks(page, form);
    }

    const before = await count("select count(*)::integer as n from weft.audit_facts");
    const sitesBefore = await count("select count(*)::integer as n from weft.sites");
    const giulia = await idOf(GIULIA.email);
    const owner = await readyRole("owner");
    const milano = (await sitesByName()).Milano as string;
    const luca = await idOf(LUCA.email);
    for (const [label, run] of [
      ["add a site", () => addSite(form({ name: "Napoli" }))],
      [
        "add a person",
        () =>
          addPerson(
            form({
              name: "Nuova",
              email: "nuova@bottega-esempio.example",
              password: GIULIA.password,
              confirm: GIULIA.password,
            }),
          ),
      ],
      // An address in use gets the same answer: a refused form tells nothing about addresses.
      [
        "add a person with an address in use",
        () => addPerson(form({ ...LUCA, confirm: LUCA.password })),
      ],
      ["make herself owner", () => setRoles(form({ person: giulia, role: owner }))],
      ["move Luca to Milano", () => setSites(form({ person: luca, site: milano }))],
    ] as const) {
      as(full.giulia);
      await expectEnds(run(), { redirect: "/settings?error=denied#team" }, label);
    }
    expect(await count("select count(*)::integer as n from weft.audit_facts")).toBe(before);
    expect(await count("select count(*)::integer as n from weft.sites")).toBe(sitesBefore);
    expect(
      await count("select count(*)::integer as n from weft.user_roles where role_id = $1", [owner]),
    ).toBe(1);
  });

  it("refuse every form to a visitor without a full session, before anything runs", async () => {
    // Giulia enrolled above: a password alone opens a restricted session for her.
    // (Luca has not, and no role of his requires it: his would be a full one, S11.)
    const restricted = await signIn(GIULIA);
    const before = await count("select count(*)::integer as n from weft.audit_facts");
    for (const cookie of [undefined, restricted]) {
      for (const run of [
        () => addSite(form({ name: "Napoli" })),
        () => setRoles(form({ person: marcoId, role: randomUUID() })),
      ]) {
        as(cookie);
        const error = await run().catch((caught: unknown) => caught);
        expect(error instanceof ForbiddenError, "refused with 403").toBe(true);
      }
    }
    expect(await count("select count(*)::integer as n from weft.audit_facts")).toBe(before);
    // Nor do they see the team.
    const anonymous = await settings(undefined);
    expectLacks(anonymous, 'id="team"');
    const half = await settings(restricted);
    expectLacks(half, 'id="team"');
  });
});

// SPDX-License-Identifier: AGPL-3.0-only
// The disk cap on the web, against a real database (slice S13): Marco, the
// owner of "Bottega Esempio", sees the disk space of the instance in Settings,
// part by part, and Giulia does not. Once the server measures the instance at
// its 5 GB cap, a team form that adds a record comes back with its own clear
// reason, while Settings still reads and both sign in again; only Marco's
// authorisation of a larger cap lets the same form through again. Nobody else
// may authorise one, and the form refuses a cap that is not larger or that the
// disk does not hold.
//
// The assertions hand the matcher booleans, counts and fixed labels, never a
// password, a cookie or a session token (test/secret-matchers.ts).
import { randomBytes, randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createOwner,
  createPool,
  DISK_DEFAULTS,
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
import { addSite, authoriseDiskCapAction } from "../../app/settings/actions";
import SettingsPage from "../../app/settings/page";
import { POST as enrolForm } from "../../app/two-factor/enrol/route";
import TwoFactorPage from "../../app/two-factor/page";
import { closeBusinessPool, closeRuntimePool } from "../../lib/database";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectLacks } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const GB = 1_000_000_000;
const MARCO = { email: "marco@bottega-esempio.example", password: "la password lunga di Marco" };
const GIULIA = { email: "giulia@bottega-esempio.example", password: "la password lunga di Giulia" };

let database: TestDatabase;
let admin: pg.Client;
let company: string;
const cookies = { marco: "", giulia: "" };
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  business: process.env.WEFT_BUSINESS_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

function signIn(email: string, password: string): Promise<Response> {
  return authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    }),
  );
}

function sessionCookie(response: Response): string {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith("weft.session_token=") && pair !== "weft.session_token=") return pair;
  }
  return "";
}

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

/** Signs in and enrols the app, as the person does the first time; the cookie of the full session. */
async function signInFully(person: { email: string; password: string }): Promise<string> {
  const restricted = sessionCookie(await signIn(person.email, person.password));
  resetFakeRequest();
  fakeRequest.headers.set("cookie", restricted);
  const html = renderToStaticMarkup(await TwoFactorPage({ searchParams: Promise.resolve({}) }));
  const key = /data-secret="key">([A-Z2-7 ]+)</.exec(html)?.[1] ?? "";
  const ticket = /name="ticket" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1] ?? "";
  const code = totpCode(secretOfKey(key), Math.floor(Date.now() / 30_000));
  const response = await enrolForm(
    new NextRequest(`${BASE}/two-factor/enrol`, {
      method: "POST",
      headers: { cookie: restricted, origin: BASE },
      body: new URLSearchParams({ ticket, code }),
    }),
  );
  expect(response.status, "the enrolment answers with the recovery codes").toBe(200);
  return sessionCookie(response);
}

function as(cookie: string | undefined): void {
  resetFakeRequest();
  if (cookie !== undefined) fakeRequest.headers.set("cookie", cookie);
}

async function settings(cookie?: string, values: Record<string, string> = {}): Promise<string> {
  as(cookie);
  return renderToStaticMarkup(await SettingsPage({ searchParams: Promise.resolve(values) }));
}

/** Records a measurement of `filesGb` GB of files and 1 GB of each other part but logs, as the server does. */
async function measure(filesGb: number, freeGb = 20): Promise<void> {
  await admin.query("select weft.record_disk_measurement($1, $2, $3, $4, $5, $6, $7)", [
    GB,
    GB,
    GB,
    filesGb * GB,
    0,
    freeGb * GB,
    DISK_DEFAULTS.alertBytes,
  ]);
}

async function capBytes(): Promise<number> {
  const result = await admin.query<{ cap: string }>(
    "select cap_bytes::text as cap from weft_meta.disk_budget",
  );
  return Number(result.rows[0]?.cap);
}

async function siteCount(): Promise<number> {
  const result = await admin.query<{ n: number }>(
    "select count(*)::int as n from weft.sites where company_id = $1",
    [company],
  );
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
  const setup = createPool(database.urlFor(RUNTIME_ROLE));
  try {
    await withCompany(setup, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    await recordInstallation(setup, company);
    const code = await issueInstallCode(setup, company);
    await createOwner(setup, company, { code, name: "Marco", ...MARCO }, () =>
      hashPassword(MARCO.password),
    );
  } finally {
    await setup.end();
  }
  const user = await admin.query<{ id: string }>(
    "insert into weft_auth.users (name, email) values ('Giulia', $1) returning id",
    [GIULIA.email],
  );
  const id = user.rows[0]?.id as string;
  await admin.query(
    `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
     values ($1, $2, 'credential', $3)`,
    [id, id, await hashPassword(GIULIA.password)],
  );
});

afterAll(async () => {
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

// The tests run in order: the instance fills up, then Marco authorises a larger cap.
describe("disk cap on the web", () => {
  it("shows Marco the disk space part by part and the alert at 4 GB, and Giulia nothing of it", async () => {
    cookies.marco = await signInFully(MARCO);
    cookies.giulia = await signInFully(GIULIA);
    expectHolds(await settings(cookies.marco), "The server has not measured the disk yet.");
    await measure(0);
    const owner = await settings(cookies.marco);
    expectHolds(owner, '<h2 class="room__heading" id="settings-disk">Disk space</h2>');
    expectHolds(owner, "Weft uses 3.00 GB of its cap of 5.00 GB.");
    for (const part of ["Images: 1.00 GB", "Build cache: 1.00 GB", "Database: 1.00 GB"])
      expectHolds(owner, part);
    expectHolds(owner, "Files: 0.00 GB");
    expectHolds(owner, "Logs: 0.00 GB");
    expectHolds(owner, 'name="capGb"');
    await measure(1); // 4 GB: the alert.
    expectHolds(
      await settings(cookies.marco),
      "Weft uses 4.00 GB of its cap of 5.00 GB: it is past the alert at 4.00 GB.",
    );
    expectLacks(await settings(cookies.giulia), 'id="settings-disk"');
    expectLacks(await settings(), 'id="settings-disk"');
  });

  it("refuses a new site with a clear reason once the instance reaches 5 GB, while Settings reads and both sign in", async () => {
    as(cookies.marco);
    await expectEnds(addSite(form({ name: "Milano" })), { redirect: "/settings?done=site#team" });
    expect(await siteCount()).toBe(1);
    await measure(2); // 3 GB of the other parts and 2 GB of files: the 5 GB cap.
    as(cookies.marco);
    await expectEnds(addSite(form({ name: "Torino" })), {
      redirect: "/settings?error=disk_full#team",
    });
    expect(await siteCount(), "nothing was added").toBe(1);
    const owner = await settings(cookies.marco, { error: "disk_full" });
    expectHolds(owner, "The disk cap is reached: Weft uses 5.00 GB of its cap of 5.00 GB.");
    expectHolds(owner, "Weft has used up the disk space its owner allows");
    expectHolds(owner, "Milano");
    for (const person of [MARCO, GIULIA])
      expect((await signIn(person.email, person.password)).status, person.email).toBe(200);
  });

  it("lets only Marco authorise a larger cap, only a larger one the disk holds; then the site goes in", async () => {
    as(cookies.giulia);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "8" })), {
      redirect: "/settings?disk=denied",
    });
    as(undefined);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "8" })), {
      redirect: "/settings?disk=denied",
    });
    as(cookies.marco);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "otto" })), {
      redirect: "/settings?disk=bounds",
    });
    as(cookies.marco);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "5" })), {
      redirect: "/settings?disk=not_larger",
    });
    as(cookies.marco);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "500" })), {
      redirect: "/settings?disk=no_room",
    });
    expect(await capBytes(), "the cap never moved").toBe(DISK_DEFAULTS.capBytes);
    as(cookies.marco);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "8" })), {
      redirect: "/settings?disk=authorised",
    });
    expect(await capBytes()).toBe(8 * GB);
    expectHolds(
      await settings(cookies.marco, { disk: "authorised" }),
      "The larger cap applies from now.",
    );
    as(cookies.marco);
    await expectEnds(addSite(form({ name: "Torino" })), { redirect: "/settings?done=site#team" });
    expect(await siteCount()).toBe(2);
  });

  it("refuses a new site on a stale measurement with its own reason, which points to the measurement and not the cap", async () => {
    await measure(1);
    await admin.query(
      "update weft_meta.disk_budget set measured_at = now() - interval '16 minutes'",
    );
    as(cookies.marco);
    await expectEnds(addSite(form({ name: "Bologna" })), {
      redirect: "/settings?error=disk_stale#team",
    });
    expect(await siteCount(), "nothing was added").toBe(2);
    const owner = await settings(cookies.marco, { error: "disk_stale" });
    expectHolds(owner, "Weft cannot add anything new until the server measures its disk again.");
    expectHolds(owner, "The disk cap is not the cause");
    expectHolds(owner, "The server has no recent measurement of the disk");

    // On a managed server, an authorisation needs a recent measurement too.
    await admin.query("select weft.manage_disk_budget()");
    as(cookies.marco);
    await expectEnds(authoriseDiskCapAction(form({ capGb: "9" })), {
      redirect: "/settings?disk=no_measurement",
    });
    expect(await capBytes(), "the cap did not move").toBe(8 * GB);

    // A fresh measurement: the site goes in.
    await measure(1);
    as(cookies.marco);
    await expectEnds(addSite(form({ name: "Bologna" })), { redirect: "/settings?done=site#team" });
    expect(await siteCount()).toBe(3);
  });
});

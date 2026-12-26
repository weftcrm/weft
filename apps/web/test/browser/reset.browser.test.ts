// SPDX-License-Identifier: AGPL-3.0-only
// The demo of S08 in a real browser, against the local SMTP stub: Giulia has
// forgotten her password. She opens "Password dimenticata?" from the sign-in
// page and types her address; the worker sends the mail with the reset link to
// the stub (never a real mail server); she opens the link, chooses a new
// password, and signs in with it. The old password no longer works, and the
// link works once.
//
// Giulia is a fixture row the test writes with @weft/core's runtime role: people
// other than the first owner arrive with S10. The worker's part runs in the
// test, as `node src/cli.ts work` would run it: the job that issues the link
// (the request only queued it), then the same adapter (mailSetup),
// pointed at a stub on 127.0.0.1 with an allow-list of Giulia's exact address,
// and the sign-in secret the app has (WEFT_AUTH_SECRET), from which the token
// is derived. CI sets no WEFT_SMTP_* variable.
//
// The token of the link stays out of what CI keeps, also when a test fails:
// - This file records no trace, no screenshot and no attachment, and the runner
//   writes no page snapshot into error-context.md (PLAYWRIGHT_NO_COPY_PROMPT).
// - The browser is sent to the link by a script (no step title names it), and
//   the reset page removes the fragment from the address bar as soon as it
//   loads. No assertion hands the token to a matcher: the test compares in its
//   own code and asserts booleans.
// - Every request the browser makes is checked: no address and no Referer
//   carries the token (the fragment is never sent).
// - Every assertion goes through check() or until(), which take a fixed label
//   and a boolean or a count only (their types refuse a string): no address of
//   the page, no text of the page, no mail, no link and no page error reaches a
//   matcher or a reporter, so a failing run prints none of them. A guard in
//   tooling/test-guards refuses any other use of expect in this file.
// CI then searches the artefact anyway (scripts/scan-browser-artefact.mjs, which
// knows the shape of a reset token).
import { randomBytes } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  createPool,
  deliverPendingEffects,
  JOBS_ROLE,
  type MailSettings,
  mailSetup,
  runOnce,
  withCompany,
} from "@weft/core";
import { mailText, type SmtpStub, startSmtpStub } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import type pg from "pg";

const EMAIL = "giulia@example.test";
// Made for this run, kept only in memory.
const OLD_PASSWORD = randomBytes(16).toString("hex");
const NEW_PASSWORD = randomBytes(16).toString("hex");

// No trace, no screenshot: see above.
test.use({ trace: "off", screenshot: "off", locale: "it-IT" });

function environment(): { url: string; company: string; secret: string } {
  const url = process.env.WEFT_DATABASE_URL;
  const company = process.env.WEFT_COMPANY_ID;
  const secret = process.env.WEFT_AUTH_SECRET;
  if (!url || !company || !secret) {
    throw new Error("WEFT_DATABASE_URL, WEFT_COMPANY_ID and WEFT_AUTH_SECRET must be set");
  }
  return { url, company, secret };
}

/** The connection of the worker: the jobs role on the app's database. */
function jobsUrl(runtimeUrl: string): string {
  const url = new URL(runtimeUrl);
  url.username = JOBS_ROLE;
  url.password = "";
  return url.href;
}

/** "Bottega Esempio" if it is not there yet, and Giulia with her old password. */
async function giuliaWithOldPassword(pool: pg.Pool, company: string): Promise<void> {
  const existing = await withCompany(pool, company, (client) =>
    client.query("select 1 from weft.companies"),
  );
  if (existing.rowCount === 0) {
    await withCompany(pool, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
  }
  const hash = await hashPassword(OLD_PASSWORD);
  const user = await pool.query<{ id: string }>("select id from weft_auth.users where email = $1", [
    EMAIL,
  ]);
  let id = user.rows[0]?.id;
  if (id === undefined) {
    const created = await pool.query<{ id: string }>(
      "insert into weft_auth.users (name, email) values ('Giulia', $1) returning id",
      [EMAIL],
    );
    id = created.rows[0]?.id as string;
    await pool.query(
      `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
       values ($1, $2, 'credential', $3)`,
      [id, id, hash],
    );
  } else {
    await pool.query(
      "update weft_auth.accounts set password = $2 where user_id = $1 and provider_id = 'credential'",
      [id, hash],
    );
  }
}

/** Types `value` into `field` without the value showing in the report's step title. */
async function typeQuietly(field: Locator, value: string): Promise<void> {
  await field.evaluate((input, typed) => {
    (input as HTMLInputElement).value = typed;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

/**
 * The one assertion of this file: `actual`, a boolean or a count, is
 * `expected`. A failure prints `label` and the two numbers or booleans.
 */
function check(label: string, actual: boolean | number, expected: boolean | number): void {
  expect(actual, label).toBe(expected);
}

/**
 * Waits until `holds` holds. A failure prints `label` and a boolean, never the
 * address or the text of the page.
 */
async function until(label: string, holds: () => Promise<boolean> | boolean): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          return await holds();
        } catch {
          return false;
        }
      },
      { message: label, timeout: 15_000 },
    )
    .toBe(true);
}

/** Whether the page is at `path`, with exactly `search` as its query. */
function at(page: Page, path: string, search = ""): boolean {
  const url = new URL(page.url());
  return url.pathname === path && url.search === search;
}

/** Whether the one element `locator` finds holds `fixed`, a fixed text. */
async function holds(locator: Locator, fixed: string): Promise<boolean> {
  return ((await locator.textContent({ timeout: 1_000 })) ?? "").includes(fixed);
}

async function signIn(page: Page, password: string): Promise<void> {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(EMAIL);
  await typeQuietly(page.getByLabel("Password", { exact: true }), password);
  await page.getByRole("button", { name: "Accedi" }).click();
}

/**
 * Refreshes the page from the server as Next.js does, waits until its router has written the address
 * again, and says whether that address has a fragment. The same as router-refresh.ts, which this
 * file cannot import: see tooling/test-guards.
 */
async function fragmentAfterRefresh(page: Page): Promise<boolean> {
  await page.evaluate(() => {
    History.prototype.replaceState.call(history, { ...history.state, seen: true }, "");
    (window as unknown as { next: { router: { refresh(): void } } }).next.router.refresh();
  });
  await page.waitForFunction(() => history.state?.seen !== true);
  return page.evaluate(() => location.hash !== "");
}

test.describe("password reset in a real browser", () => {
  let stub: SmtpStub;
  let runtime: pg.Pool;
  let jobs: pg.Pool;

  test.beforeAll(async () => {
    const { url, company } = environment();
    stub = await startSmtpStub();
    runtime = createPool(url);
    jobs = createPool(jobsUrl(url), { role: JOBS_ROLE });
    await giuliaWithOldPassword(runtime, company);
  });

  test.afterAll(async () => {
    await stub?.stop();
    await runtime?.end();
    await jobs?.end();
  });

  test("Giulia asks for a link, gets it by mail from the stub, and sets a new password", async ({
    page,
  }) => {
    const { company, secret } = environment();
    // Counted, never kept: a page error could quote what the page holds.
    let errors = 0;
    page.on("pageerror", () => {
      errors++;
    });
    const sent: { url: string; referer: string }[] = [];
    page.on("request", (request) =>
      sent.push({ url: request.url(), referer: request.headers().referer ?? "" }),
    );

    // From the sign-in page to "Password dimenticata?".
    await page.goto("/sign-in");
    await page.getByRole("link", { name: "Password dimenticata?" }).click();
    await until("on the forgot-password page", () => at(page, "/forgot-password"));
    await until("the heading asks to change the password", () =>
      holds(page.getByRole("heading", { level: 1 }), "Cambia la password"),
    );
    await page.getByLabel("Email").fill(EMAIL);
    await page.getByRole("button", { name: "Manda il link" }).click();
    await until("the page says the link is on its way", () =>
      holds(page.getByRole("status"), "il link sta arrivando"),
    );

    // The worker's pass: the mail goes to the stub, and only to Giulia's exact address.
    const settings: MailSettings = {
      host: stub.host,
      port: stub.port,
      user: stub.user,
      password: stub.password,
      from: "noreply@example.test",
      allowList: [EMAIL],
      security: "local",
    };
    const worker = mailSetup(settings, secret);
    // The request only queued the job; the worker issues the link and writes its mail.
    let issued = 0;
    for (;;) {
      const pass = await runOnce(jobs, company, { handlers: worker.handlers });
      if (pass.claimed === null) break;
      if (pass.finished !== null) issued++;
    }
    check("jobs finished", issued, 1);
    check("mails delivered", await deliverPendingEffects(jobs, company, worker.deliver), 1);
    check("mails at the stub", stub.received.length, 1);
    const mail = stub.received[0];
    check("to Giulia only", mail?.to.length === 1 && mail.to[0] === EMAIL, true);
    check("from Weft", mail?.from === "noreply@example.test", true);
    const text = mail ? mailText(mail) : "";
    check("the mail in Italian", text.includes("Funziona una volta sola"), true);
    const link = /http:\/\/127\.0\.0\.1:3100\/reset-password#token=wpr_[A-Za-z0-9_-]{43}/.exec(
      text,
    )?.[0];
    check("the mail holds a reset link", link === undefined, false);
    const token = (link ?? "").slice((link ?? "").indexOf("wpr_"));

    // Giulia opens the link. The page takes the token and clears the address.
    await page.evaluate((address) => {
      window.location.href = address;
    }, link ?? "");
    await page.waitForFunction(
      () => window.location.pathname === "/reset-password" && window.location.hash === "",
    );
    await until("the heading asks for a new password", () =>
      holds(page.getByRole("heading", { level: 1 }), "Scegli una nuova password"),
    );
    const shown = await page.evaluate(() => `${window.location.href} ${document.title}`);
    check("the address bar holds the token", shown.includes(token), false);
    check("the page holds the token", (await page.content()).includes(token), false);
    check("a refresh brings the token back", await fragmentAfterRefresh(page), false);

    await typeQuietly(page.getByLabel("Nuova password", { exact: true }), NEW_PASSWORD);
    await typeQuietly(page.getByLabel("Ripeti la nuova password"), NEW_PASSWORD);
    await page.getByRole("button", { name: "Cambia la password" }).click();
    await until("back on sign-in, after the reset", () => at(page, "/sign-in", "?reset=done"));
    await until("the page says the password changed", () =>
      holds(page.getByRole("status"), "La password è cambiata. Accedi con quella nuova."),
    );

    // The old password no longer works; the new one does. Giulia has no role
    // that requires the second factor (S11), so the password alone lets her in.
    await signIn(page, OLD_PASSWORD);
    await until("the old password is refused", () => at(page, "/sign-in", "?error=credentials"));
    await signIn(page, NEW_PASSWORD);
    await until("the new password lets her in", () => at(page, "/"));

    // The link works once.
    await page.context().clearCookies();
    await page.evaluate((address) => {
      window.location.href = address;
    }, link ?? "");
    await page.waitForFunction(
      () => window.location.pathname === "/reset-password" && window.location.hash === "",
    );
    await typeQuietly(page.getByLabel("Nuova password", { exact: true }), OLD_PASSWORD);
    await typeQuietly(page.getByLabel("Ripeti la nuova password"), OLD_PASSWORD);
    await page.getByRole("button", { name: "Cambia la password" }).click();
    await until("the used link is refused", () =>
      page.getByRole("alert").filter({ hasText: "non funziona più" }).isVisible(),
    );

    // No request carried the token in its address or its Referer.
    check("requests seen", sent.length > 0, true);
    const carried = sent.filter(
      ({ url, referer }) => url.includes(token) || referer.includes(token),
    );
    check("requests that carried the token", carried.length, 0);
    check("page errors", errors, 0);
  });
});

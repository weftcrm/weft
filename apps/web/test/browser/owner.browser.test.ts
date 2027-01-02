// SPDX-License-Identifier: AGPL-3.0-only
// The owner's demo of S06 in a real browser: the installer has issued an
// install code; Marco opens the setup page, creates himself as the owner of
// "Bottega Esempio" and lands on the enrolment page, signed in. Until he enrols
// a second factor (S07) every other page answers 403. He signs out, the setup
// page is gone, and he signs in again with his password.
//
// Then the owner's demo of S07: Marco enrols the code of an authenticator app
// from that restricted session, sees his recovery codes once and goes home;
// later he signs in with the password and a recovery code, and once more with
// the password and the code of the app. The test plays the app: it takes the
// key and the recovery codes from the pages and works out the codes itself.
//
// The app under test (`next start`) reads WEFT_DATABASE_URL, WEFT_COMPANY_ID,
// WEFT_AUTH_SECRET and WEFT_BASE_URL from the environment, as CI sets them. The
// test creates the company and issues the code through @weft/core, as an
// install would; the code never leaves the test.
//
// Then the owner's demo of S10: signed in with the password and the code of
// the app, Marco opens the settings, adds the sites Milano and Torino, then
// Giulia and Luca, and gives each the sales role and a site: Giulia Milano,
// Luca Torino. (The composition of two roles, bundle by bundle, is shown on
// contacts by packages/core/test/db/grants.db.test.ts: contacts arrive with S14.)
//
// Then the demo of S15: Giulia opens Anna's page and moves her to "In
// contatto"; the badge, the history (with Giulia's name), the list and its
// filter by status follow.
//
// Credentials stay out of the artefact CI keeps, pass or fail:
// - This file is a sealed browser test (scripts/test-classes.mjs: only
//   *.public.browser.test.ts files publish anything). run-tests.mjs runs it on
//   its own, with no trace, screenshot, video or HTML report, and with its
//   results, error-context.md included, in a temporary folder it deletes once
//   it has read the outcome. Nothing of it reaches .test-results/browser/.
// - The browser never holds the key or a recovery code all the same. Every
//   page of the second factor is fetched by the test (maskSecrets) and handed
//   to the browser with the key, its otpauth:// address and the recovery codes
//   replaced by "_" of the same length (test/browser/secrets.ts). Only the
//   sealed run keeps synthetic sign-in fixtures across worker restarts.
//   After each such page the test checks that neither the HTML nor the
//   accessibility tree holds what was masked.
// - The code, the password, the codes of the app and the recovery code are
//   typed without naming them in the steps the runner prints, and no assertion
//   hands one to a matcher: addresses and the page's errors are checked with
//   test/browser/safe-expect.ts, which prints neither, since the CI log keeps
//   what a failing matcher prints.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer as createFixture, request as httpRequest } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { deserialize, serialize } from "node:v8";
import {
  type APIResponse,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  type Route,
  test,
} from "@playwright/test";
import {
  addContactActivity,
  answerConsent,
  BUSINESS_ROLE,
  changeAutomation,
  changeConnector,
  changePlugin,
  changeQuoteEditions,
  checkContactDuplicates,
  closeImportSession,
  configureSurplus,
  consentOptions,
  createContact,
  createOwnerWithImportedPasswordHash,
  createPerson,
  createPool,
  createPrivatePluginPackage,
  createSite,
  DUPLICATE_CHECK_BUDGET,
  declareHistoricalConsent,
  deliverPendingEffects,
  encodePrivateTrustConfig,
  INDEXER_ROLE,
  importAgenda,
  importAsset,
  importContact,
  importConversation,
  importPayment,
  importSalesRevision,
  importStatusChange,
  importSubjectRecord,
  importUserPasswordHash,
  installPlugin,
  isCompanySetUp,
  isNativeScryptHash,
  issueAssetLink,
  issueConsent,
  issueInstallCode,
  JOBS_ROLE,
  listConnectors,
  listPrices,
  loadPrintFonts,
  mailSetup,
  mergeContacts,
  openImportSession,
  openSignature,
  type PersonActor,
  passwordResetJobs,
  publicKnowledge,
  publishContactFields,
  readContactCustomFields,
  readContactCustomSettings,
  readContactSites,
  readContactStatuses,
  readPayments,
  readPrintedText,
  readRecordHistory,
  readRecordTypes,
  readRoles,
  readTeam,
  receiveConversationMessage,
  recordInstallation,
  resetLinkKey,
  revokeAsset,
  runOnce,
  SURPLUS,
  saveSmsSettings,
  saveSmsTemplate,
  setContactCustomValue,
  setPersonRoles,
  setPersonSites,
  setRoleSecondFactor,
  surplusOptions,
  surplusTerms,
  totpCode,
  totpStep,
  undoHistory,
  withCompany,
  writeRecordContract,
} from "@weft/core";
import { createOAuthBackchannel } from "@weft/core/assistants";
import { targetBarrierStatus } from "@weft/core/plugin-barrier";
import {
  fixtureCredential,
  hashBcryptForTest,
  mailText,
  sampleConsentCard,
  sampleSalesRevision,
  simulateConnectorEffect,
  startSmtpStub,
} from "@weft/core/testing";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { PRESETS, themeVariables } from "@weft/theme";
import pg from "pg";
import { withImport, withShelf, workshopFiles } from "../../../../examples/workshop/package.ts";
import { samplePdf } from "../../../../packages/core/test/knowledge-pdf-fixture.ts";
import { paidSale } from "../retained-sale";
import { accessibilityFindings, expectAccessible, expectVisibleFocus } from "./a11y";
import { compareAll, reviewOnPhone, scanFile } from "./paper-review";
import { reviewEditions } from "./quote-editions";
import { type ReleaseRoot, releaseRoot } from "./release-root";
import { fragmentAfterRefresh } from "./router-refresh";
import { expectAt, expectNoPageErrors, pageErrors } from "./safe-expect";
import { maskSecrets, nothingMasked, secretsInBrowser } from "./secrets";

/** "rgb(r, g, b)" or "rgba(...)" to its channels. */
const channels = (value: string): number[] =>
  (/rgba?\(([^)]+)\)/.exec(value)?.[1] ?? "")
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(Number);
/** The WCAG contrast ratio of two opaque colours given as rgb(). */
const contrast = (a: string, b: string): number => {
  const lum = (c: number[]) =>
    [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
      const s = (c[i] ?? 0) / 255;
      return sum + weight * (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
    }, 0);
  const [x, y] = [lum(channels(a)), lum(channels(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const EMAIL = "marco@bottega-esempio.example";
// Made for this run (CI makes it, masks it and searches the artefact for it).
let PASSWORD = process.env.WEFT_BROWSER_PASSWORD || randomBytes(16).toString("hex");

/** What the second test leaves for the third: the secret of Marco's app, and the last step it used. */
const marco: { secret: Buffer; lastStep: number } = { secret: Buffer.alloc(0), lastStep: 0 };

/** The first passwords Marco gives Giulia and Luca (made for this sealed run). */
const people = { Giulia: "", Luca: "" };

/** What the gate test of S12 leaves for the contacts (S14): the secret of Giulia's app, and its last step. */
const giuliaApp: { secret: Buffer; lastStep: number } = { secret: Buffer.alloc(0), lastStep: 0 };

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
let marcoState: StorageState | undefined;
let giuliaState: StorageState | undefined;

// The sealed suite runs one worker at a time. A replacement needs the same
// synthetic credentials as the database, including the last used app steps.
// run-tests.mjs creates this private directory outside the package and removes
// it in finally. Never use a Playwright output path or a published run.
let snapshot: string | undefined;
test.beforeAll(async () => {
  const sealed = process.env.WEFT_BROWSER_SEALED_DIR;
  if (process.env.WEFT_BROWSER_RUN !== "sealed" || !sealed) return;
  const dir = await lstat(sealed);
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid?.()) {
    throw new Error("Sealed browser fixtures require a private runner directory");
  }
  snapshot = join(sealed, "owner-sessions.bin");
  try {
    const saved = deserialize(await readFile(snapshot));
    PASSWORD = saved.password;
    Object.assign(people, saved.people);
    marcoState = saved.marcoState;
    giuliaState = saved.giuliaState;
    Object.assign(marco, saved.marco);
    Object.assign(giuliaApp, saved.giuliaApp);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new Error("Could not restore sealed browser fixtures");
  }
});

test.afterEach(async () => {
  if (!snapshot) return;
  const temporary = `${snapshot}.${randomUUID()}`;
  await writeFile(
    temporary,
    serialize({ password: PASSWORD, people, marcoState, giuliaState, marco, giuliaApp }),
    { flag: "wx", mode: 0o600 },
  );
  await rename(temporary, snapshot);
});

/** Reuse neither a consumed step nor one that expired during a long test. */
async function nextAppStep(page: Page, lastStep: number): Promise<number> {
  while (totpStep(Date.now()) < lastStep) await page.waitForTimeout(500);
  return Math.max(lastStep + 1, totpStep(Date.now()));
}

/** Types `value` into `field` without the value showing in the report's step title. */
async function typeQuietly(field: Locator, value: string): Promise<void> {
  await field.evaluate((input, typed) => {
    (input as HTMLInputElement).value = typed;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

/** Installs "Bottega Esempio" if needed and returns a fresh install code. */
async function installAndIssueCode(
  company = process.env.WEFT_COMPANY_ID,
  url = process.env.WEFT_DATABASE_URL,
): Promise<string> {
  if (!url || !company) throw new Error("WEFT_DATABASE_URL and WEFT_COMPANY_ID must be set");
  const pool = createPool(url);
  try {
    const existing = await withCompany(pool, company, (client) =>
      client.query("select 1 from weft.companies"),
    );
    if (existing.rowCount === 0) {
      await withCompany(pool, company, (client) =>
        client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
          company,
        ]),
      );
      await recordInstallation(pool, company);
    }
    if (await isCompanySetUp(pool, company)) {
      throw new Error("this database already has its owner: run the demo on a fresh database");
    }
    return await issueInstallCode(pool, company);
  } finally {
    await pool.end();
  }
}

/** The secret behind a key shown on the page, read back as an authenticator app reads it. */
function secretOfKey(key: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const letter of key.replace(/\s/g, "")) {
    value = (value << 5) | alphabet.indexOf(letter);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Signs in with the password, from a browser that holds no session. */
async function signInWithPassword(page: Page): Promise<void> {
  await page.context().clearCookies();
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(EMAIL);
  await typeQuietly(page.getByLabel("Password", { exact: true }), PASSWORD);
  await page.getByRole("button", { name: "Accedi" }).click();
  await expectAt(page, /\/two-factor$/);
}

/** The session cookie the browser holds now, never printed. */
async function sessionToken(page: Page): Promise<string | undefined> {
  const cookies = await page.context().cookies();
  return cookies.find(({ name }) => name === "weft.session_token")?.value;
}

async function actorOf(
  runtime: ReturnType<typeof createPool>,
  companyId: string,
  page: Page,
  email: string,
): Promise<PersonActor> {
  const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0] ?? "";
  const id = await withCompany(
    runtime,
    companyId,
    async (c) =>
      (await c.query("select id from weft_auth.users where email=$1", [email])).rows[0].id,
  );
  return { kind: "user", id, credential: { kind: "web", session } };
}

test.describe("first owner in a real browser", () => {
  test.use({ locale: "it-IT" });

  test("creates Marco with the install code and lands on the enrolment page", async ({ page }) => {
    const errors = pageErrors(page);
    const masked = nothingMasked();
    await maskSecrets(page, masked);
    const code = await installAndIssueCode();

    const setup = await page.goto("/setup");
    expect(setup?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Prepara Weft");
    await expectAccessible(page, "the owner setup form before any values are entered");
    await typeQuietly(page.getByLabel("Codice di installazione"), code);
    await page.getByLabel("Il tuo nome").fill("Marco");
    await page.getByLabel("Email").fill(EMAIL);
    await typeQuietly(page.getByLabel("Password", { exact: true }), PASSWORD);
    await typeQuietly(page.getByLabel("Ripeti la password"), PASSWORD);
    await page.getByRole("button", { name: "Crea il titolare" }).click();

    // The demo: Marco is signed in and lands on the enrolment page.
    await expectAt(page, /\/two-factor$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Accesso in due passaggi");
    await expect(page.getByText(`Hai fatto l'accesso come Marco (${EMAIL}).`)).toBeVisible();
    // The page offered a key, and the browser holds only its mask. No
    // screenshot of it is kept all the same.
    expect(masked.keys.length, "keys masked").toBe(1);
    expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
    expectNoPageErrors(errors);

    // Without a second factor, everything else is refused.
    for (const path of ["/", "/contacts", "/settings", "/stato", "/setup"]) {
      const refused = await page.goto(path);
      expect(refused?.status(), path).toBe(403);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Non permesso");
    }
    // Better Auth's routes too: a route the session may not use is 403; a
    // closed or unknown one is 404; OPTIONS is never answered with 204.
    expect((await page.request.get("/api/auth/get-session")).status()).toBe(403);
    expect((await page.request.post("/api/auth/sign-up/email", { data: {} })).status()).toBe(404);
    expect((await page.request.get("/api/auth/no-such-route")).status()).toBe(404);
    for (const path of ["/api/auth/sign-in/email", "/api/auth/no-such-route"]) {
      expect((await page.request.fetch(path, { method: "OPTIONS" })).status(), path).toBe(404);
    }
    for (const path of ["/", "/two-factor", "/sign-out"]) {
      expect((await page.request.fetch(path, { method: "OPTIONS" })).status(), path).toBe(405);
    }
    await page.getByRole("link", { name: "Vai all'accesso in due passaggi" }).click();
    await expectAt(page, /\/two-factor$/);

    // Signing out ends the session; the setup page is gone for good.
    await page.getByRole("button", { name: "Esci" }).click();
    await expectAt(page, /\/sign-in$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Accedi");
    const artwork = page.locator(".room--entry .loom--entry");
    await expect(artwork).toBeVisible();
    await expect(artwork).toHaveAttribute("aria-hidden", "true");
    await expect(artwork).toHaveCSS("background-color", "rgb(252, 252, 250)");
    await expect(artwork).toHaveCSS("height", `${page.viewportSize()?.height}px`);
    const layers = artwork.locator("img");
    await expect(layers).toHaveCount(3);
    for (const layer of await layers.all()) {
      await layer.evaluate((image: HTMLImageElement) => image.decode());
      await expect(layer).toHaveCSS("object-fit", "cover");
      await expect(layer).toHaveCSS("animation-name", "none");
      expect(await layer.boundingBox()).toEqual(await artwork.boundingBox());
    }
    await expectAccessible(page, "sign in");
    expect((await page.goto("/setup"))?.status()).toBe(404);

    // Marco signs in again with his password, and lands on the enrolment page again.
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(EMAIL);
    await typeQuietly(page.getByLabel("Password", { exact: true }), PASSWORD);
    await page.getByRole("button", { name: "Accedi" }).click();
    await expectAt(page, /\/two-factor$/);
    await expect(page.getByText(`Hai fatto l'accesso come Marco (${EMAIL}).`)).toBeVisible();
    expectNoPageErrors(errors);
  });
  test("entry layers stay inside the narrow strip above each form", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of ["/sign-in", "/forgot-password", "/reset-password"]) {
      await page.goto(route);
      const strip = page.locator(".room--entry .loom--entry");
      const box = await strip.boundingBox();
      expect(box?.width).toBe(390);
      expect(box?.height).toBeCloseTo(route === "/reset-password" ? 100 : 844 * 0.18, 1);
      const layers = strip.locator("img");
      await expect(layers).toHaveCount(3);
      for (const layer of await layers.all()) {
        await expect(layer).toHaveCSS("animation-name", "none");
        expect(await layer.boundingBox()).toEqual(box);
      }
      const body = await page.locator(".entry__body").boundingBox();
      expect(body?.y).toBe(box?.height);
      await expect(page.getByRole("heading", { level: 1 })).toBeInViewport({ ratio: 1 });
    }
  });

  test("enrols the code of the app from the restricted session, sees the recovery codes once, then signs in with one", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    const masked = nothingMasked();
    await maskSecrets(page, masked);
    await signInWithPassword(page);
    const restricted = await sessionToken(page);

    // Marco adds the key to the app. The test has it from the mask; the page
    // shows "_" in its place, and offers no recovery code yet.
    await expect(page.getByRole("heading", { level: 2, name: /Aggiungi Weft/ })).toBeVisible();
    expect(masked.keys.length, "keys masked").toBe(1);
    expect(masked.codes.length, "recovery codes on the enrolment page").toBe(0);
    expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
    const secret = secretOfKey(masked.keys[0] ?? "");
    expect(secret.length).toBe(20);
    marco.secret = secret;
    const enrolledAt = totpStep(Date.now());
    await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(secret, enrolledAt));
    await page.getByRole("button", { name: "Attiva l'accesso in due passaggi" }).click();

    // The demo: enrolled, the recovery codes shown once, in a new session.
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("I tuoi codici di riserva");
    expect(masked.codes.length, "recovery codes masked").toBe(10);
    expect(masked.codePages, "answers that held recovery codes").toBe(1);
    expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
    const recoveryCodes = [...masked.codes];
    const full = await sessionToken(page);
    expect(full === undefined || full === restricted, "the session changed").toBe(false);
    await page.getByRole("link", { name: "Li ho conservati: continua su Weft" }).click();
    await expectAt(page, /\/$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Ti diamo il benvenuto in Weft",
    );
    await expect(page.locator(".start a").first()).toHaveAttribute("href", "/settings#team");
    await expectAccessible(page, "the first visit after enrolment");
    for (const path of ["/contacts", "/settings", "/stato"]) {
      expect((await page.goto(path))?.status(), path).toBe(200);
    }
    // The enrolment page has nothing more to offer, and no page shows the codes again.
    await page.goto("/two-factor");
    await expectAt(page, /\/$/);

    // Later, without the phone: the password, then a recovery code.
    await signInWithPassword(page);
    await expect(page.getByRole("heading", { level: 2, name: "Senza il telefono" })).toBeVisible();
    await expect(page.locator('[data-secret="key"]')).toHaveCount(0);
    expect((await page.goto("/contacts"))?.status()).toBe(403);
    await page.goto("/two-factor");
    await typeQuietly(page.getByLabel("Codice di riserva"), recoveryCodes[0] ?? "");
    await page.getByRole("button", { name: "Entra con un codice di riserva" }).click();
    await expectAt(page, /\/$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Ti diamo il benvenuto in Weft",
    );
    expect((await page.goto("/contacts"))?.status()).toBe(200);

    // The same recovery code does not work twice.
    await signInWithPassword(page);
    await expect(page.getByText("Te ne restano 9.")).toBeVisible();
    await typeQuietly(page.getByLabel("Codice di riserva"), recoveryCodes[0] ?? "");
    await page.getByRole("button", { name: "Entra con un codice di riserva" }).click();
    await expectAt(page, /\/two-factor\?error=code$/);
    await expect(
      page.getByText("Il codice non è giusto, oppure è già stato usato. Riprova."),
    ).toBeVisible();

    // With the phone: the next code of the app.
    marco.lastStep = await nextAppStep(page, enrolledAt);
    await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(secret, marco.lastStep));
    await page.getByRole("button", { name: "Continua" }).click();
    await expectAt(page, /\/$/);
    expect((await page.goto("/contacts"))?.status()).toBe(200);
    // No answer but the one after enrolment ever held a recovery code.
    expect(masked.codes.length, "recovery codes masked").toBe(10);
    expect(masked.codePages, "answers that held recovery codes").toBe(1);
    expectNoPageErrors(errors);
  });

  test("sets up the team: Milano and Torino, then Giulia (sales, Milano) and Luca (sales, Torino)", async ({
    page,
  }) => {
    // The code of the app may have to wait for the next step after the last one used.
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    await signInMarco(page);

    await createSalesTeam(page, people, "bottega-esempio.example");
    expectNoPageErrors(errors);
  });

  test("takes a contact from a readable card at the same site", async ({
    browser,
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const seller = await browser.newPage({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      await signInAs(seller, GIULIA, people.Giulia);
      await expectAt(seller, /\/$/);
      await seller.goto("/contacts/new");
      await seller.getByLabel("Tipo").selectOption({ label: "Persona" });
      await seller.getByLabel("Nome", { exact: true }).fill("Esempio Presa");
      await submitUniqueContact(seller);
      await expectAt(seller, CONTACT_PAGE);
      await signInMarco(page);
      await page.goto("/settings");
      const me = page.locator("li[data-person]").filter({ hasText: "Marco" });
      const site = me.getByLabel("Milano");
      const save = me.getByRole("button", { name: "Salva le sedi" });
      const joined = await site.isChecked();
      if (!joined) {
        await site.check();
        await save.click();
        await expectAt(page, /done=sites/);
      }
      await page.goto(seller.url());
      const take = page.getByRole("button", { name: "Servo io questo cliente" });
      await take.click();
      await page.getByRole("button", { name: "Prendi in carico" }).click();
      await expectAt(page, /done=taken/);
      await expect(take).toHaveCount(0);
      if (!joined) {
        await page.goto("/settings");
        await site.uncheck();
        await save.click();
        await expectAt(page, /done=sites/);
      }
    } finally {
      await seller.close();
    }
  });
});

// The auth acceptance gate of S12 in a real browser, after the demos above:
// Marco, Giulia and Luca exist, and only Marco has the second factor.
// - A visitor who is not signed in is sent to sign in from every page but the
//   public ones, and every other form is refused.
// - Marco deactivates Luca from the settings: Luca's open session, in another
//   browser, ends at its next page; reactivated, he signs in again.
// - A second `next start` of the same build, on another port and the same
//   database, is a second app process: a session, a sign-out and the lock count
//   hold on both, and a session outlives a restart of the process.
// - Marco makes the second factor required for sales: Giulia enrols the code of
//   an app, signs in with it, and loses it when Marco resets it.

const PACKAGE = fileURLToPath(new URL("../..", import.meta.url));
/** Weft's own origin (WEFT_BASE_URL), which a sign-in request must come from. */
const ORIGIN = process.env.WEFT_BASE_URL || "http://127.0.0.1:3100";
const SECOND_PORT = 3101;
const SECOND = `http://127.0.0.1:${SECOND_PORT}`;
/** A third process of the same build, behind a trusted edge (lib/edge.ts). */
const EDGE_PORT = 3102;
const EDGE_ORIGIN = `http://127.0.0.1:${EDGE_PORT}`;
/** The headers of the trusted edge (lib/edge.ts, lib/auth.ts). */
const EDGE_HEADER = "x-weft-edge-secret";
const CLIENT_IP_HEADER = "x-weft-client-ip";
const GIULIA = "giulia@bottega-esempio.example";
const LUCA = "luca@bottega-esempio.example";

/** A browser that holds Marco's full session, opened by an earlier test. */
async function ownerContext(
  browser: Browser,
  baseURL: string | undefined,
  hasTouch = false,
  javaScriptEnabled = true,
): Promise<BrowserContext> {
  if (marcoState === undefined)
    throw new Error("Marco's session was not opened by the test before");
  return browser.newContext({
    baseURL: baseURL ?? ORIGIN,
    storageState: marcoState,
    javaScriptEnabled,
    locale: "it-IT",
    hasTouch,
  });
}

/**
 * Runs the worker once, as `node src/cli.ts work` would, against a local SMTP
 * stub that accepts mail for `to` only: the number of mails `to` received. It
 * leaves the queue empty for the tests after this one.
 */
async function mailsFromWorker(to: string): Promise<number> {
  return (await mailTextsFromWorker(to)).length;
}

/** As mailsFromWorker: the text of each mail `to` received. */
async function mailTextsFromWorker(
  to: string,
  url = process.env.WEFT_DATABASE_URL,
  company = process.env.WEFT_COMPANY_ID,
  origin = ORIGIN,
): Promise<string[]> {
  const secret = process.env.WEFT_AUTH_SECRET;
  if (!url || !company || !secret) {
    throw new Error("WEFT_DATABASE_URL, WEFT_COMPANY_ID and WEFT_AUTH_SECRET must be set");
  }
  const jobsUrl = new URL(url);
  jobsUrl.username = JOBS_ROLE;
  jobsUrl.password = "";
  const stub = await startSmtpStub();
  const jobs = createPool(jobsUrl.href, { role: JOBS_ROLE });
  try {
    const worker = mailSetup(
      {
        host: stub.host,
        port: stub.port,
        user: stub.user,
        password: stub.password,
        from: "noreply@bottega-esempio.example",
        allowList: [to],
        security: "local",
      },
      secret,
      {},
      // A notification email asks the database, on the delivery's own
      // connection, just before it leaves, whether and to whom it may go (S24).
      origin,
    );
    while ((await runOnce(jobs, company, { handlers: worker.handlers })).claimed !== null) {
      // One job per pass, until none is left.
    }
    await deliverPendingEffects(jobs, company, worker.deliver);
    return stub.received.filter((mail) => mail.to.includes(to)).map(mailText);
  } finally {
    await stub.stop();
    await jobs.end();
  }
}

/** Signs Marco in with the password and the next code of the app. */
async function signInMarco(page: Page): Promise<void> {
  await signInWithPassword(page);
  const step = await nextAppStep(page, marco.lastStep);
  marco.lastStep = step;
  await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(marco.secret, step));
  await page.getByRole("button", { name: "Continua" }).click();
  await expectAt(page, /\/$/);
}

/** Signs in with an address and a password on the sign-in page. */
async function signInAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(email);
  await typeQuietly(page.getByLabel("Password", { exact: true }), password);
  await page.getByRole("button", { name: "Accedi" }).click();
}

/**
 * Sends 8,454,145 bytes, one past the upload cap plus its overhead, and does
 * not end the body. The server must answer before any further byte is written.
 */
function pausedOversizedUpload(
  contactId: string,
  cookie: string,
): Promise<{ status: number; location: string }> {
  const target = new URL(ORIGIN);
  const cap = 8_454_145;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const req = httpRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `/contacts/${contactId}/files`,
        method: "POST",
        headers: {
          host: target.host,
          origin: ORIGIN,
          cookie,
          "content-type": "multipart/form-data; boundary=weftS23bound",
        },
      },
      (response) => {
        response.resume();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          status: response.statusCode ?? 0,
          location: String(response.headers.location ?? ""),
        });
        req.destroy();
      },
    );
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error("the upload was not refused before the rest of the body"));
    }, 20_000);
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (settled || error.code === "ECONNRESET") return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    const chunk = Buffer.alloc(64 * 1024);
    let sent = 0;
    const pump = () => {
      while (sent < cap) {
        const size = Math.min(chunk.length, cap - sent);
        sent += size;
        const more = req.write(size === chunk.length ? chunk : chunk.subarray(0, size));
        if (!more) {
          req.once("drain", pump);
          return;
        }
      }
    };
    pump();
  });
}

/** Whether anything answers HTTP on `port`. */
async function answersOn(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/stato`, { redirect: "manual" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts another app process of the same build on `port`, with `env` over the
 * test's environment, once its status page answers `ready.status` to a request
 * with `ready.headers`. The port must be free before, and the process still
 * running when it answers, so the answer is its own. With `cwd`, the process
 * starts there, so it reads the barrier of the release root above that folder.
 */
async function startApp(
  port: number,
  env: Record<string, string> = {},
  ready: { status: number; headers?: Record<string, string> } = { status: 200 },
  cwd?: string,
): Promise<ChildProcess> {
  if (await answersOn(port)) throw new Error(`port ${port} is in use by another process`);
  const options = {
    env: { ...process.env, ...env, PORT: String(port) },
    stdio: "ignore",
    detached: true,
  } as const;
  const child =
    cwd === undefined
      ? spawn("pnpm", ["run", "--silent", "serve:browser"], { ...options, cwd: PACKAGE })
      : spawn(
          process.execPath,
          [
            ...(env.WORKSHOP_SOCKET
              ? ["--import", new URL("./workshop-launcher.mjs", import.meta.url).href]
              : []),
            fileURLToPath(new URL("../../server.ts", import.meta.url)),
          ],
          {
            ...options,
            cwd,
          },
        );
  const running = () => child.exitCode === null && child.signalCode === null;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const answer = await fetch(`http://127.0.0.1:${port}/stato`, {
        headers: ready.headers ?? {},
        redirect: "manual",
      });
      if (answer.status === ready.status && running()) return child;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline || !running()) {
      await stopApp(child);
      throw new Error(`the app process did not start on port ${port}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Stops an app process started by startApp, with everything it started. */
async function stopApp(child: ChildProcess | undefined): Promise<void> {
  if (child?.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    return;
  }
  await exited;
}

/** Signs in through the sign-in route of the process at `base`: the status, and the session cookie. */
async function signInOn(
  base: string,
  email: string,
  password: string,
): Promise<{ status: number; cookie: string | undefined }> {
  const response = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
    redirect: "manual",
  });
  const cookie = response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0] ?? "")
    .find((pair) => pair.startsWith("weft.session_token=") && pair !== "weft.session_token=");
  return { status: response.status, cookie };
}

/** Whether the process at `base` reads a session from `cookie`. */
async function hasSession(base: string, cookie: string): Promise<boolean> {
  const response = await fetch(`${base}/api/auth/get-session`, { headers: { cookie } });
  return response.status === 200 && (await response.json()) !== null;
}

/** What the process at `base` answers a GET of `path` with `cookie`, without following it. */
async function statusOn(base: string, path: string, cookie: string): Promise<number> {
  return (await fetch(`${base}${path}`, { headers: { cookie }, redirect: "manual" })).status;
}

test.describe("auth acceptance gate in a real browser", () => {
  test.use({ locale: "it-IT" });

  test("sends a visitor who is not signed in to sign in from every page but the public ones, and refuses every other form", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    for (const path of ["/contacts", "/agenda", "/settings", "/two-factor", "/nothing-here"]) {
      await page.goto(path);
      await expectAt(page, /\/sign-in$/);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Accedi");
    }
    for (const path of ["/", "/stato", "/sign-in", "/forgot-password", "/reset-password"]) {
      expect((await page.goto(path))?.status(), path).toBe(200);
    }
    // The setup page is public, and gone once the owner exists.
    expect((await page.goto("/setup"))?.status()).toBe(404);
    for (const path of ["/contacts", "/settings", "/two-factor/enrol", "/two-factor/verify"]) {
      const refused = await page.request.post(path, { form: {}, maxRedirects: 0 });
      expect(refused.status(), path).toBe(403);
    }
    const toSignIn = await page.request.get("/settings", { maxRedirects: 0 });
    expect(toSignIn.status()).toBe(303);
    // Next writes a Location on Weft's own address back as a path.
    const location = new URL(toSignIn.headers().location ?? "", ORIGIN);
    expect(location.origin === new URL(ORIGIN).origin && location.pathname === "/sign-in").toBe(
      true,
    );
    expectNoPageErrors(errors);
  });

  test("lets Marco deactivate Luca: Luca's open session ends at its next page, and he cannot sign in until Marco reactivates him", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      const lucaPage = await luca.newPage();
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      expect((await lucaPage.goto("/contacts"))?.status()).toBe(200);

      await signInMarco(page);
      marcoState = await page.context().storageState();
      await page.goto("/settings");
      const person = page.locator("li[data-person]").filter({ hasText: "Luca" });
      await person.getByRole("button", { name: "Disattiva" }).click();
      await expectAt(page, /\/settings\?done=deactivated(#team)?$/);
      await expect(person.locator('[data-active="false"]')).toBeVisible();

      // Luca's next page: his session is gone, and his password opens nothing.
      await lucaPage.goto("/contacts");
      await expectAt(lucaPage, /\/sign-in$/);
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/sign-in\?error=credentials$/);

      await person.getByRole("button", { name: "Riattiva" }).click();
      await expectAt(page, /\/settings\?done=reactivated(#team)?$/);
      await expect(person.locator('[data-active="true"]')).toBeVisible();
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      expectNoPageErrors(errors);
    } finally {
      await luca.close();
    }
  });

  test("opens a retained sale with a reason only for the owner and closes it before deciding", async ({
    browser,
    baseURL,
    page,
  }) => {
    const company = process.env.WEFT_COMPANY_ID,
      runtimeUrl = process.env.WEFT_DATABASE_URL,
      businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    if (!company || !runtimeUrl || !businessUrl) throw new Error("Missing browser database");
    const runtime = createPool(runtimeUrl),
      pool = createPool(businessUrl, { role: BUSINESS_ROLE });
    const owner = await ownerContext(browser, baseURL);
    try {
      const room = await owner.newPage();
      await room.goto("/contacts/new");
      const siteId = await room
        .locator('select[name="site"] option', { hasText: "Milano" })
        .first()
        .getAttribute("value");
      const session = decodeURIComponent((await sessionToken(room)) ?? "").split(".")[0];
      if (!siteId || !session) throw new Error("Missing site or session");
      const id = await withCompany(
        runtime,
        company,
        async (client) =>
          (await client.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
      );
      const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
      const subject = await createContact(pool, company, actor, {
        kind: "person",
        name: "Irene Esempio",
        siteId,
      });
      expect(await paidSale(pool, company, actor, subject)).toMatchObject({ review: true });
      await signInAs(page, GIULIA, people.Giulia);
      await expectAt(page, /\/$/);
      await page.goto("/records");
      await expect(page.locator("body")).not.toContainText(
        /ORD-2019\/0091|Mensola in rovere|Vedi la vendita/,
      );
      await room.goto("/records#privacy");
      const card = room.locator("#privacy article").filter({ hasText: "ORD-2019/0091" });
      await expect(card).not.toContainText("Mensola in rovere");
      const open = card.getByRole("button", { name: "Vedi la vendita" });
      await open.press("Enter");
      const reason = card.getByLabel(/Motivo della consultazione/);
      await expect(reason).toBeFocused();
      await reason.fill("Controllo del saldo");
      const response = room.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().includes("/records"),
      );
      await reason.press("Enter");
      expect((await response).headers()["cache-control"]).toContain("no-store");
      await expect(card).toContainText("Mensola in rovere");
      await expect(card).toContainText("11,02 EUR");
      await expect(card).toContainText("12/10/2019");
      expect(room.url()).toBe(`${baseURL}/records#privacy`);
      for (const phone of [false, true])
        for (const mode of ["light", "dark"] as const)
          await quoteShot(room, `sale-${phone ? "phone" : "desktop"}-${mode}`, mode, phone, true);
      await room.setViewportSize({ width: 390, height: 844 });
      expect(await room.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await card.getByRole("button", { name: "Chiudi la vendita" }).press("Enter");
      await expect(open).toBeFocused();
      await expect(card).not.toContainText("Mensola in rovere");
      await card.locator('[name="note"]').fill("Verifica contabile");
      await card.getByLabel("Data di revisione").fill("2035-10-12");
      await card.getByRole("button", { name: "Conserva", exact: true }).click();
      await expectAt(room, /\/records\?erased=[\w.-]+#privacy$/);
      await expect(room.locator("#privacy").getByRole("status")).toHaveText(
        "Dati personali cancellati.",
      );
      await expect(card).toContainText("Verifica contabile");
      await expect(card).not.toContainText("Mensola in rovere");
      await open.click();
      await reason.fill("Controllo della ricevuta");
      await reason.press("Enter");
      await expect(card).toContainText("Mensola in rovere");
      await room.goto("/settings");
      await room.goBack();
      await expect(open).toBeVisible();
      await expect(card).not.toContainText("Mensola in rovere");
      await card.getByRole("checkbox").check();
      await card.getByRole("button", { name: "Cancella ora" }).click();
      await expect(card).toHaveCount(0);
    } finally {
      await owner.close();
      await pool.end();
      await runtime.end();
    }
  });

  test("shares a session, its sign-out and the lock count between two app processes, and keeps the session across a restart", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const first = baseURL ?? ORIGIN;
    let second = await startApp(SECOND_PORT);
    try {
      // A session the first process opens is a session for the second.
      const opened = await signInOn(first, LUCA, people.Luca);
      expect(opened.status).toBe(200);
      const cookie = opened.cookie ?? "";
      expect(await hasSession(SECOND, cookie), "the session on the second process").toBe(true);
      expect(await statusOn(SECOND, "/contacts", cookie)).toBe(200);

      // The second process restarts: the session holds.
      await stopApp(second);
      second = await startApp(SECOND_PORT);
      expect(await hasSession(SECOND, cookie), "the session after a restart").toBe(true);

      // Signing out on the first closes it on the second.
      const out = await fetch(`${first}/api/auth/sign-out`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: "{}",
      });
      expect(out.status).toBe(200);
      expect(await hasSession(SECOND, cookie), "the session after sign-out").toBe(false);
      expect(await statusOn(SECOND, "/contacts", cookie)).toBe(303);

      // Wrong passwords on both processes lock Luca on both.
      for (const base of [first, SECOND, first, SECOND, first]) {
        expect((await signInOn(base, LUCA, "non è la password di Luca")).status).toBe(401);
      }
      for (const base of [first, SECOND]) {
        const refused = await signInOn(base, LUCA, people.Luca);
        expect(refused.status).toBe(401);
        expect(refused.cookie === undefined, "no session while locked").toBe(true);
      }

      // Marco unlocks him from the settings.
      const owner = await ownerContext(browser, baseURL);
      try {
        const ownerPage = await owner.newPage();
        await ownerPage.goto("/settings");
        const locked = ownerPage.getByTestId("locked-accounts").locator("li", { hasText: "Luca" });
        await locked.getByRole("button", { name: "Sblocca" }).click();
        await expectAt(ownerPage, /\/settings\?lockout=unlocked$/);
      } finally {
        await owner.close();
      }
      // The lock, counted by both processes, sent Luca one notice.
      expect(await mailsFromWorker(LUCA), "lock notices to Luca").toBe(1);
      const again = await signInOn(SECOND, LUCA, people.Luca);
      expect(again.status).toBe(200);
      expect(await hasSession(first, again.cookie ?? ""), "the new session on the first").toBe(
        true,
      );
    } finally {
      await stopApp(second);
    }
  });

  test("lets Giulia enrol the code of an app once sales requires it, sign in with it, and enrol again after Marco resets it", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    const masked = nothingMasked();
    await maskSecrets(page, masked);
    const owner = await ownerContext(browser, baseURL);
    try {
      const ownerPage = await owner.newPage();
      // Sales does not require it yet: a password alone opens a full session.
      await signInAs(page, GIULIA, people.Giulia);
      await expectAt(page, /\/$/);

      await ownerPage.goto("/settings");
      const sales = ownerPage.locator('[data-team="requirements"] li', { hasText: "Commerciale" });
      await sales.getByRole("button", { name: "Richiedilo" }).click();
      await expectAt(ownerPage, /\/settings\?done=requirement(#team)?$/);

      // Giulia's next page is refused until she enrols.
      expect((await page.goto("/contacts"))?.status()).toBe(403);
      await page.goto("/two-factor");
      await expect(page.getByRole("heading", { level: 2, name: /Aggiungi Weft/ })).toBeVisible();
      expect(masked.keys.length, "keys masked").toBe(1);
      expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
      const secret = secretOfKey(masked.keys[0] ?? "");
      let step = totpStep(Date.now());
      await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(secret, step));
      await page.getByRole("button", { name: "Attiva l'accesso in due passaggi" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("I tuoi codici di riserva");
      expect(masked.codes.length, "recovery codes masked").toBe(10);
      expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
      await page.getByRole("link", { name: "Li ho conservati: continua su Weft" }).click();
      await expectAt(page, /\/$/);
      expect((await page.goto("/contacts"))?.status()).toBe(200);

      // Later: the password, then the next code of the app.
      await page.context().clearCookies();
      await signInAs(page, GIULIA, people.Giulia);
      await expectAt(page, /\/two-factor$/);
      expect((await page.goto("/contacts"))?.status()).toBe(403);
      await page.goto("/two-factor");
      step = await nextAppStep(page, step);
      await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(secret, step));
      await page.getByRole("button", { name: "Continua" }).click();
      await expectAt(page, /\/$/);
      expect((await page.goto("/contacts"))?.status()).toBe(200);

      // Marco resets it: Giulia's session closes, and she must enrol a new key.
      await ownerPage.goto("/settings");
      const giulia = ownerPage.locator("li[data-person]").filter({ hasText: "Giulia" });
      await expect(giulia.locator('[data-second-factor="true"]')).toBeVisible();
      await giulia.getByRole("button", { name: "Azzera l'accesso in due passaggi" }).click();
      await expectAt(ownerPage, /\/settings\?done=reset(#team)?$/);
      await expect(giulia.locator('[data-second-factor="false"]')).toBeVisible();
      await page.goto("/contacts");
      await expectAt(page, /\/sign-in$/);
      await signInAs(page, GIULIA, people.Giulia);
      await expectAt(page, /\/two-factor$/);
      await expect(page.getByRole("heading", { level: 2, name: /Aggiungi Weft/ })).toBeVisible();
      expect(masked.keys.length > 1 && masked.keys.at(-1) !== masked.keys[0], "a new key").toBe(
        true,
      );
      expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
      // She enrols the new key: the old one no longer counts.
      const renewed = secretOfKey(masked.keys.at(-1) ?? "");
      const renewedStep = totpStep(Date.now());
      await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(renewed, renewedStep));
      giuliaApp.secret = renewed;
      giuliaApp.lastStep = renewedStep;
      await page.getByRole("button", { name: "Attiva l'accesso in due passaggi" }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("I tuoi codici di riserva");
      expect(masked.codes.length, "new recovery codes masked").toBe(20);
      expect(await secretsInBrowser(page, masked), "secrets in the browser").toBe(0);
      await page.getByRole("link", { name: "Li ho conservati: continua su Weft" }).click();
      await expectAt(page, /\/$/);
      expect((await page.goto("/contacts"))?.status()).toBe(200);

      // Sales no longer requires it.
      await ownerPage.goto("/settings");
      await sales.getByRole("button", { name: "Non richiederlo più" }).click();
      await expectAt(ownerPage, /\/settings\?done=requirement(#team)?$/);
      expectNoPageErrors(errors);
    } finally {
      await owner.close();
    }
  });

  test("streams the sign-in redirect through an HTTPS edge without reloading the document", async ({
    page,
  }) => {
    const secret = randomBytes(32).toString("hex");
    const app = await startApp(
      EDGE_PORT,
      { NODE_ENV: "production", WEFT_BASE_URL: "https://weft.example", WEFT_EDGE_SECRET: secret },
      { status: 200, headers: { [EDGE_HEADER]: secret } },
      PACKAGE,
    );
    try {
      await page.route(`${EDGE_ORIGIN}/**`, (route) =>
        route.continue({
          headers: {
            ...route.request().headers(),
            [EDGE_HEADER]: secret,
            [CLIENT_IP_HEADER]: "192.0.2.1",
            "x-forwarded-host": new URL(EDGE_ORIGIN).host,
            "x-forwarded-proto": "https",
          },
        }),
      );
      await page.goto(`${EDGE_ORIGIN}/sign-in`);
      let reloads = 0;
      page.on("request", (request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) reloads++;
      });
      const action = page.waitForResponse((response) => response.request().method() === "POST");
      // Exercise redirect() before any account lookup.
      await page.locator("form.form").evaluate((form: HTMLFormElement) => {
        form.noValidate = true;
        form.requestSubmit();
      });
      await expectAt(page, /\/sign-in\?error=credentials$/);
      await expect(page.locator(".form__error")).toBeVisible();
      const headers = (await action).headers();
      expect(headers["x-action-redirect"]).toContain("/sign-in?error=credentials");
      expect(headers["content-type"] ?? "").toContain("text/x-component");
      expect(reloads).toBe(0);
    } finally {
      await stopApp(app);
    }
  });

  test("answers behind a trusted edge only what carries its secret: built files, pages, server actions, route handlers and every method of the sign-in routes, before the rate limit counts anything", async () => {
    test.setTimeout(180_000);
    const secret = randomBytes(32).toString("hex");
    const app = await startApp(
      EDGE_PORT,
      { WEFT_BASE_URL: EDGE_ORIGIN, WEFT_EDGE_SECRET: secret },
      { status: 200, headers: { [EDGE_HEADER]: secret } },
    );
    try {
      const send = (path: string, init: RequestInit, edge: string | undefined) =>
        fetch(`${EDGE_ORIGIN}${path}`, {
          ...init,
          redirect: "manual",
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            ...(edge === undefined ? {} : { [EDGE_HEADER]: edge }),
          },
        });
      // A file of the build, as the home page links it.
      const home = await (await send("/", {}, secret)).text();
      const built = /\/_next\/static\/[^"'\s]+\.js/.exec(home)?.[0];
      expect(built !== undefined, "a built file on the home page").toBe(true);
      const json = { origin: EDGE_ORIGIN, "content-type": "application/json" };
      // What each answers through the edge (an address without an account
      // counts toward no lock).
      const targets: { name: string; path: string; init: RequestInit; through: number }[] = [
        { name: "built file", path: built ?? "", init: {}, through: 200 },
        { name: "page", path: "/stato", init: {}, through: 200 },
        { name: "page HEAD", path: "/stato", init: { method: "HEAD" }, through: 200 },
        { name: "closed page", path: "/settings", init: {}, through: 303 },
        {
          name: "server action",
          path: "/settings",
          init: { method: "POST", headers: { "next-action": "7f00", origin: EDGE_ORIGIN } },
          through: 403,
        },
        {
          name: "route handler",
          path: "/sign-out",
          init: { method: "POST", headers: { origin: EDGE_ORIGIN } },
          through: 303,
        },
        { name: "session", path: "/api/auth/get-session", init: {}, through: 200 },
        {
          name: "session HEAD",
          path: "/api/auth/get-session",
          init: { method: "HEAD" },
          through: 200,
        },
        {
          name: "sign-in",
          path: "/api/auth/sign-in/email",
          init: {
            method: "POST",
            headers: json,
            body: JSON.stringify({ email: "nessuno@bottega-esempio.example", password: "x" }),
          },
          through: 401,
        },
        {
          name: "sign-in OPTIONS",
          path: "/api/auth/sign-in/email",
          init: { method: "OPTIONS" },
          through: 404,
        },
        {
          name: "sign-in PUT",
          path: "/api/auth/sign-in/email",
          init: { method: "PUT", headers: json, body: "{}" },
          through: 404,
        },
        { name: "unknown route", path: "/api/auth/ok", init: {}, through: 404 },
      ];
      for (const target of targets) {
        for (const [variant, edge] of [
          ["no secret", undefined],
          ["empty secret", ""],
          ["wrong secret", randomBytes(32).toString("hex")],
        ] as const) {
          const answer = await send(target.path, target.init, edge);
          const label = `${target.name}, ${variant}`;
          expect(answer.status, label).toBe(403);
          expect(answer.headers.get("cache-control"), label).toBe("no-store");
          expect(await answer.text(), label).toBe("");
        }
        const answer = await send(target.path, target.init, secret);
        expect(answer.status, `${target.name}, through the edge`).toBe(target.through);
        if (target.through === 403) {
          // Weft's own refusal page, not the edge's empty answer.
          expect((await answer.text()).length > 0, `${target.name}: the refusal page`).toBe(true);
        }
      }

      for (const path of [
        "/api/connectors",
        "/api/connectors/mail",
        "/contacts/11111111-1111-4111-8111-111111111111/files",
        "/files/c/download",
        "/files/s/download",
        "/files/s/preview",
      ]) {
        for (const method of ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE", "PROPFIND"]) {
          const direct = await send(path, { method }, undefined);
          expect(direct.status, `${method} ${path} bypassing the edge`).toBe(403);
          expect(direct.headers.get("cache-control")).toBe("no-store");
          expect(await direct.text()).toBe("");
          const through = await send(path, { method }, secret);
          expect(through.status, `${method} ${path} through the edge`).toBe(405);
          expect(through.headers.get("allow")).toBe("POST");
          expect(through.headers.get("cache-control")).toBe("no-store");
          expect(await through.text()).toBe("");
        }
        expect((await send(path, { method: "POST" }, undefined)).status).toBe(403);
      }

      // Requests that bypass the edge, naming a client's address, never reach
      // Better Auth: none is answered by its rate limit (429), and they spend
      // none of that address's budget (three sign-ins in ten seconds).
      const client = { ...json, [CLIENT_IP_HEADER]: "203.0.113.7" };
      const signIn = (edge: string | undefined, password: string) =>
        send(
          "/api/auth/sign-in/email",
          { method: "POST", headers: client, body: JSON.stringify({ email: EMAIL, password }) },
          edge,
        );
      for (const edge of [undefined, "", randomBytes(32).toString("hex"), undefined, "", "x"]) {
        expect((await signIn(edge, PASSWORD)).status, "bypassing the edge").toBe(403);
      }
      // The client itself, through the edge, signs in at once.
      const opened = await signIn(secret, PASSWORD);
      expect(opened.status, "the client through the edge").toBe(200);
      expect(
        opened.headers.getSetCookie().some((each) => each.startsWith("weft.session_token=")),
        "a session",
      ).toBe(true);
      // The limit itself holds through the edge.
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await signIn(secret, PASSWORD)).status);
      expect(statuses.includes(429), "the rate limit through the edge").toBe(true);

      // Next.js answers a path with a trailing slash with its own redirect
      // (308) before the proxy runs: it carries only the path without the
      // slash, which is then refused like any other.
      const slash = await send("/stato/", {}, undefined);
      expect(slash.status).toBe(308);
      expect(slash.headers.get("location")).toBe("/stato");
      expect((await send("/stato", {}, undefined)).status).toBe(403);
    } finally {
      await stopApp(app);
    }
  });

  test("serves nothing at an address that is not this computer while the edge is not configured", async () => {
    test.setTimeout(180_000);
    const app = await startApp(
      EDGE_PORT,
      { WEFT_BASE_URL: "https://weft.example", WEFT_EDGE_SECRET: "" },
      { status: 503 },
    );
    try {
      for (const [method, path] of [
        ["GET", "/"],
        ["GET", "/stato"],
        ["GET", "/favicon.ico"],
        ["POST", "/sign-out"],
        ["GET", "/api/auth/get-session"],
        ["POST", "/api/auth/sign-in/email"],
        ["OPTIONS", "/api/auth/sign-in/email"],
        ["PUT", "/api/auth/sign-in/email"],
      ] as const) {
        for (const edge of [undefined, randomBytes(32).toString("hex")]) {
          const answer = await fetch(`${EDGE_ORIGIN}${path}`, {
            method,
            redirect: "manual",
            headers: edge === undefined ? {} : { [EDGE_HEADER]: edge },
          });
          const label = `${method} ${path}${edge === undefined ? "" : ", with a secret"}`;
          expect(answer.status, label).toBe(503);
          expect(answer.headers.get("cache-control"), label).toBe("no-store");
        }
      }
    } finally {
      await stopApp(app);
    }
  });
});

// The contacts of S14 in a real browser, after the demos above: Giulia (sales,
// Milano) now signs in with her password and the code of her app; Luca (sales,
// Torino) with his password alone.
// - Giulia adds Anna from the list, lands on her page, writes a note there and
//   sees the place the plugins will fill; she finds her with the filters.
// - Luca sees no Anna in his list, and her address is not found for him.
// - Marco, the owner, sees her, assigned to Giulia.

const CONTACT_PAGE = /\/contacts\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

/** Signs Giulia in with the password and the next code of her app. */
async function signInGiulia(page: Page): Promise<void> {
  await signInAs(page, GIULIA, people.Giulia);
  await expectAt(page, /\/two-factor$/);
  const step = await nextAppStep(page, giuliaApp.lastStep);
  giuliaApp.lastStep = step;
  await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(giuliaApp.secret, step));
  await page.getByRole("button", { name: "Continua" }).click();
  await expectAt(page, /\/$/);
}

/** Use the server-rendered controls while the application scripts are still in flight. */
async function beforeScripts(page: Page, url: string, work: () => Promise<void>) {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scripts = "**/_next/static/**";
  let held = false;
  const delay = async (route: Route) => {
    if (route.request().resourceType() === "script") {
      held = true;
      await wait;
    }
    await route.continue();
  };
  await page.route(scripts, delay);
  try {
    await page.goto(url, { waitUntil: "commit" });
    await expect.poll(() => held).toBe(true);
    await work();
  } finally {
    release();
    await page.waitForLoadState("load");
    await page.unroute(scripts, delay);
  }
}

test("keeps the record site and fields after a refusal", async ({ browser, baseURL }) => {
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/records");
    await page.getByLabel("Nome del tipo").fill(`Sample ${randomUUID()}`);
    await page.getByLabel("Nome del campo", { exact: true }).fill("Subject");
    await page.getByLabel("Obbligatorio", { exact: true }).check();
    await page.getByRole("button", { name: "Definisci tipo di record" }).click();
    await expectAt(page, /\/records\?type=[\w-]+&answer=saved$/);
    const form = page.locator("#record-form");
    const site = form.getByLabel("Sede");
    const subject = form.getByLabel("Subject", { exact: true });
    const save = form.getByRole("button", { name: "Crea record" });
    await site.selectOption({ label: "Torino" });
    await save.click();
    await expect(subject).toBeFocused();
    await expect(subject).toHaveAttribute("aria-invalid", "true");
    await expect(form.getByText("Compila questo campo.")).toBeVisible();
    await expect(site.locator("option:checked")).toHaveText("Torino");
    await subject.fill("Draft");
    await site.selectOption("");
    await save.click();
    await expect(site).toBeFocused();
    await expect(subject).toHaveValue("Draft");
    await expectAt(page, /\/records\?type=[\w-]+&answer=saved$/);
    await site.selectOption({ label: "Torino" });
    await save.click();
    await expectAt(page, /\/records\?record=[\w-]+&answer=saved$/);
    await expect(subject).toHaveValue("Draft");
    await page.getByRole("link", { name: "Apri il tipo di record" }).click();
    await expect(save).toBeVisible();
    await expect(site).toHaveValue("");
    await expect(subject).toHaveValue("");
    await site.selectOption({ label: "Torino" });
    await subject.fill("Left behind");
    await page.goto("/settings");
    await page.goBack();
    await expect(site).toHaveValue("");
    await expect(subject).toHaveValue("");
  } finally {
    await context.close();
  }
});

test("keeps the role scope, permissions and second factor after a refusal", async ({
  browser,
  baseURL,
}) => {
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    const form = page.locator("form:has(input[type=checkbox][name=required])");
    const bundle = form.locator("fieldset:has(select)").first();
    const permission = bundle.getByRole("checkbox").first();
    await beforeScripts(page, "/settings", async () => {
      await page.locator("summary").filter({ hasText: "Crea ruolo" }).click();
      await form.locator("input[name=required]").check();
      await bundle.locator("select").selectOption("site");
      await permission.check();
    });
    await form.locator("input[name=name]").fill("   ");
    await form.getByRole("button").click();
    await expect(
      page.getByText("Inserisci un nome del ruolo di massimo 200 caratteri."),
    ).toBeVisible();
    await expect(bundle.locator("select")).toHaveValue("site");
    await expect(permission).toBeChecked();
    await expect(form.locator("input[name=required]")).toBeChecked();
    await expectAt(page, /\/settings$/);
    await page.goto("/records");
    await page.goBack();
    await expect(bundle.locator("select")).toHaveValue("own");
    await expect(bundle.locator("input[type=checkbox]").first()).not.toBeChecked();
    await expect(form.locator("input[name=required]")).not.toBeChecked();
  } finally {
    await context.close();
  }
});

test("shows the role error without JavaScript after a refusal", async ({ browser, baseURL }) => {
  const context = await ownerContext(browser, baseURL, false, false);
  try {
    const page = await context.newPage();
    await page.goto("/settings?done=role#team");
    await page.locator("summary").filter({ hasText: "Crea ruolo" }).click();
    const form = page.locator("form:has(input[type=checkbox][name=required])");
    await form.locator("input[name=name]").fill("   ");
    await form.getByRole("button").click();
    await expect(form.getByRole("alert")).toBeVisible();
    await expect(page.getByText("Ruolo creato.")).toBeHidden();
  } finally {
    await context.close();
  }
});

test("Back after a refusal keeps the source audience consistent with the save button", async ({
  browser,
  baseURL,
}) => {
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/knowledge");
    const form = page.locator("form:has(select[name=visibility])");
    const title = form.locator("[name=title]");
    const body = form.locator("[name=body]");
    const audience = form.locator("[name=visibility]");
    const confirm = form.locator("[name=confirmed]");
    const save = form.getByRole("button");
    const refuseAndReturn = async () => {
      await title.fill("   ");
      await confirm.check();
      await save.click();
      await expect(form.getByRole("alert")).toBeVisible();
      await page.goto("/settings");
      await page.goBack();
      await expect(confirm).not.toBeChecked();
      await expect(save).toBeDisabled();
      await expect(save).toHaveText("Salva fonte interna");
    };

    await body.fill("Public draft");
    await audience.selectOption("publish");
    await expect(save).toHaveText("Pubblica per tutti");
    await refuseAndReturn();
    await expect(audience).toHaveValue("owner");
    await expect(body).toHaveValue("");

    await title.fill("Team guide");
    await body.fill("Internal text");
    await audience.selectOption("team");
    await form.locator("[name=role]").selectOption({ label: "Commerciale" });
    await form.locator("[name=site]").selectOption({ label: "Torino" });
    await confirm.check();
    await save.click();
    await expectAt(page, /\/knowledge\?ref=[a-f0-9-]+$/);
    await expect(page.locator("article")).toContainText("Interna per ruolo e sede");
    await audience.selectOption("owner");
    await refuseAndReturn();
    await expect(audience).toHaveValue("team");
    await expect(form.locator("[name=role]")).toBeVisible();
    await expect(body).toHaveValue("Internal text");
    await audience.selectOption("owner");
    await confirm.check();
    await save.click();
    await expect(page.locator("article")).toContainText("Solo titolari");
  } finally {
    await context.close();
  }
});

test("keeps the source audience and confirmation after a refusal", async ({ browser, baseURL }) => {
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/knowledge");
    const title = page.getByLabel("Titolo della fonte");
    const body = page.getByLabel("Testo della fonte");
    const confirm = page.locator("input[name=confirmed]");
    const visibility = page.locator("select[name=visibility]");
    await title.fill("   ");
    await body.fill("Sample source");
    await visibility.selectOption("team");
    await page.locator("select[name=role]").selectOption({ label: "Commerciale" });
    await page.locator("select[name=site]").selectOption({ label: "Torino" });
    await confirm.check();
    await page.getByRole("button", { name: "Salva fonte interna" }).click();
    await expect(page.getByText(/Salvataggio non riuscito/)).toBeVisible();
    await expect(visibility).toHaveValue("team");
    await expect(page.locator("select[name=role] option:checked")).toHaveText("Commerciale");
    await expect(page.locator("select[name=site] option:checked")).toHaveText("Torino");
    await expect(body).toHaveValue("Sample source");
    await expect(confirm).toBeChecked();
    await expectAt(page, /\/knowledge$/);
    await title.fill("Corrected");
    await expect(confirm).not.toBeChecked();
  } finally {
    await context.close();
  }
});

test("keeps a team source read-only until its editor scripts load", async ({
  browser,
  baseURL,
}) => {
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.goto("/knowledge");
    const form = page.locator("form:has(select[name=visibility])");
    const title = form.locator("[name=title]");
    const audience = form.locator("[name=visibility]");
    const confirm = form.locator("[name=confirmed]");
    const save = form.getByRole("button");
    await title.fill("Slow editor");
    await form.locator("[name=body]").fill("Example");
    await audience.selectOption("team");
    await form.locator("[name=role]").selectOption({ label: "Commerciale" });
    await form.locator("[name=site]").selectOption({ label: "Torino" });
    await confirm.check();
    await save.click();
    await expectAt(page, /\/knowledge\?ref=[a-f0-9-]+$/);
    await expect(page.locator("article")).toContainText("Interna per ruolo e sede");

    await beforeScripts(page, page.url(), async () => {
      await expect(audience).toHaveValue("team");
      await expect(audience).toBeDisabled();
      await expect(page.getByRole("status").filter({ hasText: "serve JavaScript" })).toBeVisible();
      await expect(confirm).toBeDisabled();
      await expect(title).toBeDisabled();
      await expect(form.locator("[name=body]")).toBeDisabled();
      await expect(form.locator("[name=role]")).toBeDisabled();
      await expect(form.locator("[name=site]")).toBeDisabled();
      await expect(save).toBeDisabled();
    });
    await expect(audience).toBeEnabled();
    await expect(confirm).not.toBeChecked();
    await audience.selectOption("owner");
    await title.fill("Owners only");
    await confirm.check();
    await save.click();
    await expect(page.locator("article")).toContainText("Solo titolari");
  } finally {
    await context.close();
  }
});

test.describe("contacts in a real browser", () => {
  test("finds a reviewed source without AI and retires the cited revision", async ({
    browser,
    baseURL,
  }) => {
    const context = await ownerContext(browser, baseURL, true);
    try {
      const page = await context.newPage();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/knowledge");
      const title = page.getByLabel("Titolo della fonte");
      const body = page.getByLabel("Testo della fonte");
      const confirm = page.getByLabel("Ho verificato testo e destinatari.");
      const save = page.getByRole("button", { name: "Salva fonte interna" });
      await title.fill("Guida ceramiche");
      await body.fill("Bozza");
      await expect(confirm).toHaveAttribute("required", "");
      await expect(save).toBeDisabled();
      await title.press("Enter");
      await expectAt(page, /\/knowledge$/);
      // Bypass browser validation to exercise the server's own refusal.
      await save.evaluate((button) => {
        if (!(button instanceof HTMLButtonElement) || !button.form) throw new Error("Missing form");
        button.form.noValidate = true;
        button.form.requestSubmit();
      });
      await expect(page.getByText(/Salvataggio non riuscito/)).toBeVisible();
      await page.goto("/knowledge");
      await title.fill("Guida ceramiche");
      await page.getByLabel("Lingua della fonte").selectOption("it");
      await page
        .getByLabel("PDF testuale")
        .setInputFiles({ name: "guida.pdf", mimeType: "application/pdf", buffer: samplePdf() });
      await page.getByRole("button", { name: "Sostituisci la bozza con il testo del PDF" }).click();
      await expect(body).toHaveValue("Vasi sul ripiano rosso.");
      await expect(save).toBeDisabled();
      await confirm.check();
      await body.fill("Vasi sul ripiano azzurro.");
      await expect(confirm).not.toBeChecked();
      await confirm.check();
      await save.tap();
      await expectAt(page, /\/knowledge\?ref=[a-f0-9-]+$/);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByLabel("Parole da cercare").fill("azzurro");
      await page.getByLabel("Parole da cercare").press("Enter");
      await expectAt(page, /\/knowledge\?q=azzurro$/);
      await expect(page.locator("blockquote")).toHaveText("Vasi sul ripiano azzurro.");
      await expect(page.locator("article")).toContainText("Revisione");
      await page.getByRole("link", { name: "Guida ceramiche" }).click();
      const url = process.env.WEFT_BUSINESS_DATABASE_URL,
        company = process.env.WEFT_COMPANY_ID;
      if (!url || !company) throw new Error("Missing browser database");
      const pool = createPool(url, { role: BUSINESS_ROLE });
      try {
        const search = () => publicKnowledge(pool, company, { query: "azzurro" });
        expect(await search()).toEqual([]);
        await page.getByLabel("Chi può leggerla?").selectOption("publish");
        const publish = page.getByRole("button", { name: "Pubblica per tutti" });
        await expect(publish).toBeDisabled();
        await page.getByLabel("Ho verificato il testo e autorizzo").check();
        await publish.click();
        await expect(page.locator("article")).toContainText("Pubblica su siti e chat esterne");
        expect((await search()).map((x) => x.body)).toEqual(["Vasi sul ripiano azzurro."]);
      } finally {
        await pool.end();
      }
      await page.getByLabel("So che i riferimenti").check();
      await page.getByRole("button", { name: "Rimuovi fonte" }).click();
      await expect(page.getByText("Fonte non disponibile o nessun risultato.")).toBeVisible();
      await expect(page.locator("blockquote")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  // A device away from the shop: the pages say which clock their times are on.
  test.use({ locale: "it-IT", timezoneId: "America/New_York" });

  test("lets Giulia add Anna and note her on her page, find her with the filters, and hides her from Luca", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    await signInGiulia(page);

    // The list, then the form of a new contact.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/contacts");
    await expect(page.getByText("Contatti mostrati: 0")).toBeVisible();
    await expect(page.locator(".contacts__count")).toHaveText("0");
    await page.locator(".room__header").getByRole("link", { name: "Nuovo contatto" }).click();
    await expectAt(page, /\/contacts\/new$/);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Nuovo contatto");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Anna");
    await expect(page.getByLabel("Sede")).toHaveText("Milano");
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByLabel("Email").fill("anna@example.test");
    await page.getByLabel("Telefono").fill("+39 02 0000 0000");
    // A valid draft gets a save command, but opening the bar and pressing
    // Enter without choosing Save takes us back to the name field.
    await page.keyboard.press("ControlOrMeta+k");
    const createBar = page.getByRole("dialog", { name: "Cerca o salta" });
    await expect(createBar.getByRole("option", { name: "Aggiungi il contatto" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Nome", { exact: true })).toBeFocused();
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();

    // Her page: the details, the channels, the notes and the place of the plugins.
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
    const anna = new URL(page.url()).pathname;
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Anna");
    await expect(page.getByText("Il contatto è stato aggiunto e assegnato a te.")).toBeVisible();
    const details = page.locator("dl.contact__details");
    await expect(details.locator("div", { hasText: "Provenienza" })).toContainText("Sito web");
    await expect(details.locator("div", { hasText: "Sede" })).toContainText("Milano");
    await expect(details.locator("div", { hasText: "Assegnato a" })).toContainText("Giulia");
    await expect(page.getByRole("link", { name: "anna@example.test" })).toHaveAttribute(
      "href",
      "mailto:anna@example.test",
    );
    await expect(page.locator(".contact-feed").getByText("Ancora nessuna nota.")).toBeVisible();
    await expect(page.getByRole("tab", { name: "Panoramica" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator(".record-panel:visible")).toHaveCount(1);
    const slot = page.locator('[data-slot="contact.detail.tab"]');
    await expect(slot.locator(":scope > div:not([hidden])")).toBeAttached();
    const overview = page.getByRole("tab", { name: "Panoramica" });
    await overview.press("ArrowRight");
    await expect(page.getByRole("tab", { name: /^Attività/ })).toBeFocused();
    await expect(page.locator("#activities")).toBeVisible();
    await expect(page.locator("#overview")).toBeHidden();
    await page.keyboard.press("End");
    await expect(page.getByRole("tab", { name: "Storico" })).toBeFocused();
    await expect(page.locator("#record-history")).toBeVisible();
    await page.keyboard.press("Home");
    await expect(overview).toBeFocused();
    await page.keyboard.press("p");
    await expect(page.locator("#contact-plugins")).toBeFocused();
    await expect(slot.getByRole("heading", { name: "Dai plugin" })).toBeVisible();
    await expect(slot.locator(":scope > div:not([hidden])")).toBeVisible();
    await expect(page.locator(".section-links")).toBeInViewport();

    // The launcher opens the real form. A blank draft cannot be posted.
    const bar = page.getByRole("dialog", { name: "Cerca o salta" });
    await page.keyboard.press("ControlOrMeta+k");
    await expect(bar.getByRole("option", { name: "Aggiungi la nota" })).toHaveCount(0);
    await bar.getByRole("combobox").fill("Nuova nota");
    await bar.locator("summary").filter({ hasText: "Azioni e permessi" }).click();
    await expect(bar.getByText("core.contact.note_added@1")).toBeVisible();
    await bar.getByRole("option", { name: "Nuova nota" }).click();
    await expect(page.getByLabel("Nuova nota")).toBeFocused();
    await page.getByRole("checkbox", { name: "Solo l’assegnatario" }).check();
    await page.getByLabel("Nuova nota").fill("Ha chiesto un preventivo.\nRichiamare lunedì.");
    await page.keyboard.press("ControlOrMeta+k");
    await bar.getByRole("combobox").fill("Aggiungi la nota");
    await expect(bar.getByRole("option", { name: "Aggiungi la nota" })).toBeVisible();
    await page.keyboard.press("Enter");
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=noted(#notes)?$`));
    await expect(page.getByText("La nota è stata aggiunta.")).toBeVisible();
    await expect(page.getByRole("tab", { name: /^Note/ })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(".notes__body")).toHaveText(
      "Ha chiesto un preventivo.\nRichiamare lunedì.",
    );
    await expect(page.locator(".notes__meta")).toContainText("Giulia");

    // The list finds her, and the filters narrow it.
    await page.getByRole("link", { name: "Torna ai contatti" }).click();
    await expectAt(page, /\/contacts$/);
    await expect(page.getByText("Contatti mostrati: 1")).toBeVisible();
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toHaveAttribute(
      "href",
      anna,
    );
    await expect(
      page.getByRole("table").getByRole("link", { name: "anna@example.test" }),
    ).toHaveAttribute("href", "mailto:anna@example.test");
    await page.keyboard.press("j");
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeFocused();
    await page.keyboard.press("Space");
    const preview = page.getByRole("dialog", { name: "Anna", exact: true });
    await expect(preview).not.toContainText("Richiamare lunedì");
    await expect(preview.getByRole("link", { name: "Apri la scheda" })).toBeFocused();
    await expect(preview.getByRole("link", { name: "anna@example.test" })).toHaveAttribute(
      "href",
      "mailto:anna@example.test",
    );
    await expect(page.locator("tr[data-preview]")).toHaveCount(1);
    await expectAccessible(page, "a preview in the scoped contact list");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeFocused();
    await page.keyboard.press("ControlOrMeta+k");
    await bar.getByRole("combobox").fill("@Anna");
    await expect(bar.getByRole("option", { name: "Anna · Milano" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(bar).toBeHidden();
    await page.keyboard.press("/");
    const filters = page.locator("form.contacts__filters");
    await expect(filters.getByLabel("Cerca")).toBeFocused();
    await filters.getByLabel("Cerca").fill("Richiamare");
    await filters.getByRole("button", { name: "Filtra" }).click();
    await expectAt(page, /\/contacts\?q=Richiamare/);
    await expect(page.getByText("Nessun contatto corrisponde a questi filtri.")).toBeVisible();
    await page.locator(".empty").getByRole("link", { name: "Togli i filtri" }).click();
    await expectAt(page, /\/contacts$/);
    await expect(filters.getByRole("button", { name: "Filtri", exact: true })).toBeEnabled();
    await page.keyboard.press("f");
    await expect(filters.getByLabel("Tipo", { exact: true })).toBeFocused();
    await filters.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await filters.getByLabel("Solo i contatti assegnati a me").check();
    await filters.locator("#contact-filters").getByRole("button", { name: "Filtra" }).click();
    await expectAt(page, /\/contacts\?.*source=website.*mine=1/);
    await expect(page.getByText("Contatti mostrati: 1")).toBeVisible();
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?from=`));
    await expect(page.getByRole("link", { name: "Torna ai contatti" })).toHaveAttribute(
      "href",
      /source=website.*mine=1/,
    );
    await expect(page.locator(".notes__body")).toHaveCount(1);
    expectNoPageErrors(errors);

    // Luca, at Torino: no Anna in his list, and her page is not found.
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      const lucaPage = await luca.newPage();
      const lucaErrors = pageErrors(lucaPage);
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      await lucaPage.goto("/contacts");
      await expect(lucaPage.getByText("Contatti mostrati: 0")).toBeVisible();
      await expect(lucaPage.getByRole("link", { name: "Anna", exact: true })).toHaveCount(0);
      await lucaPage.keyboard.press("ControlOrMeta+k");
      const lucaBar = lucaPage.getByRole("dialog", { name: "Cerca o salta" });
      await lucaBar.getByRole("combobox").fill("@Anna");
      await expect(lucaBar.getByRole("status")).toHaveText("Nessun risultato.");
      await expect(lucaBar.getByRole("option")).toHaveCount(0);
      await lucaPage.keyboard.press("Escape");
      expect((await lucaPage.goto(anna))?.status()).toBe(404);
      await expect(lucaPage.locator("main h1")).toHaveText("Pagina non disponibile");
      await expect(lucaPage.locator("main")).not.toContainText("Anna");
      await expect(lucaPage.locator('main a[href="/"]')).toBeVisible();
      await expect(lucaPage.getByRole("link", { name: "Torna ai contatti" })).toHaveAttribute(
        "href",
        "/contacts",
      );
      expectNoPageErrors(lucaErrors);
    } finally {
      await luca.close();
    }

    // Marco, the owner, sees her, assigned to Giulia.
    const owner = await ownerContext(browser, baseURL);
    try {
      const ownerPage = await owner.newPage();
      const ownerErrors = pageErrors(ownerPage);
      await ownerPage.goto("/contacts");
      await ownerPage.getByRole("link", { name: "Anna", exact: true }).click();
      await expectAt(ownerPage, new RegExp(`${CONTACT_PAGE.source}$`));
      const ownerDetails = ownerPage.locator("dl.contact__details");
      await expect(ownerDetails.locator("div", { hasText: "Assegnato a" })).toContainText("Giulia");
      expectNoPageErrors(ownerErrors);
    } finally {
      await owner.close();
    }
  });

  test("moves Anna to In contatto on her page: the badge, the history with Giulia, the list and its filter follow", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    await signInGiulia(page);

    // Anna, added by the test before, starts as "Nuovo".
    await page.goto("/contacts");
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}$`));
    await page.locator("#open-status").click();
    const status = page.locator("#status");
    await expect(page.getByRole("dialog", { name: "Cambia lo stato" })).toBeVisible();
    await expect(status.getByRole("heading", { name: "Stato" })).toBeVisible();
    await expectAccessible(page, "status dialog");
    await expect(status.locator('[data-testid="contact-status"] .badge')).toHaveText("Nuovo");
    await expect(
      status.getByText("Lo stato non è cambiato da quando il contatto è stato aggiunto."),
    ).toBeVisible();

    await status.getByLabel("Scadenza manuale (UTC)").fill("2030-05-10T09:00");
    // The demo: Anna moves to "In contatto".
    await status.getByLabel("Nuovo stato").selectOption({ label: "In contatto" });
    await status.getByRole("button", { name: "Cambia lo stato" }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=status(#status)?$`));
    await expect(page.getByText("Lo stato è stato cambiato.")).toBeVisible();
    await expect(status.locator('[data-testid="contact-status"] .badge')).toHaveText("In contatto");
    await expect(status.locator('[data-testid="status-history"] li')).toHaveCount(1);
    await expect(status.locator('[data-testid="status-history"] li')).toContainText(
      "Da Nuovo a In contatto, Giulia,",
    );

    await expect(status.locator("time[datetime='2030-05-10T09:00:00.000Z']")).toHaveCount(1);
    // The list shows her status, and the filter by status finds her.
    await page.goto("/contacts");
    const row = page.locator(".list__item", {
      has: page.getByRole("link", { name: "Anna", exact: true }),
    });
    await expect(row.locator(".badge")).toHaveText("In contatto");
    const filters = page.locator("form.contacts__filters");
    await filters.getByRole("button", { name: "Filtri", exact: true }).click();
    await filters.getByLabel("Stato", { exact: true }).selectOption({ label: "In contatto" });
    await filters.locator("#contact-filters").getByRole("button", { name: "Filtra" }).click();
    await expectAt(page, /\/contacts\?.*status=/);
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeVisible();
    await filters.getByRole("button", { name: "Filtri", exact: true }).click();
    await filters.getByLabel("Stato", { exact: true }).selectOption({ label: "Perso" });
    await filters.locator("#contact-filters").getByRole("button", { name: "Filtra" }).click();
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toHaveCount(0);
    expectNoPageErrors(errors);
  });

  test("switches saved views, changes a status in bulk, and keeps the contact page at 390px", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    await signInGiulia(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/contacts");

    await page.getByRole("link", { name: "Miei", exact: true }).click();
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeVisible();
    const directory = page.locator("form.contacts__filters");
    const filterButton = directory.getByRole("button", { name: "Filtri", exact: true });
    await expect(filterButton).toBeEnabled();
    await directory.getByLabel("Cerca").fill("Anna");
    await directory.getByLabel("Cerca").press("Enter");
    await expectAt(page, /\/contacts\?q=Anna.*mine=1.*view=mine/);
    await expect(page.getByRole("link", { name: "Miei", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await filterButton.click();
    await directory.getByLabel("Solo i contatti assegnati a me").uncheck();
    await directory.locator("#contact-filters").getByRole("button", { name: "Filtra" }).click();
    await expect(page.getByRole("link", { name: "Tutti", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.goto("/contacts");
    // Anna is in contact, but nobody has to call her back: no work on her is due.
    await page.getByRole("link", { name: "Da richiamare", exact: true }).click();
    await expect(page.getByRole("link", { name: "Da richiamare", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Clienti", exact: true }).click();
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Tutti", exact: true }).click();
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeVisible();

    const row = page.locator(".list__item", {
      has: page.getByRole("link", { name: "Anna", exact: true }),
    });
    await expect(row).toHaveCSS("display", "table-row");
    const nameHeader = await page.getByRole("columnheader", { name: "Nome" }).boundingBox();
    const nameCell = await row.locator("td").nth(1).boundingBox();
    expect(Math.abs((nameHeader?.x ?? 0) - (nameCell?.x ?? 1))).toBeLessThan(2);
    await page.getByRole("checkbox", { name: "Seleziona Anna" }).check();
    await expectAccessible(page, "open bulk bar");
    await page.getByRole("button", { name: "Annulla la selezione" }).click();
    await expect(
      page.getByRole("checkbox", { name: "Seleziona tutti i contatti in questa pagina" }),
    ).toBeFocused();
    await expect(page.getByRole("checkbox", { name: "Conferma il cambio di stato" })).toHaveCount(
      0,
    );
    await page.getByRole("checkbox", { name: "Seleziona Anna" }).check();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("checkbox", { name: "Conferma il cambio di stato" })).toHaveCount(
      0,
    );
    await page.getByRole("checkbox", { name: "Seleziona Anna" }).focus();
    await page.keyboard.press("x");
    await expect(page.getByRole("checkbox", { name: "Seleziona Anna" })).toBeChecked();
    await expect(page.getByRole("button", { name: "Cambia stato", exact: true })).toBeVisible();
    await page.keyboard.press("s");
    await expect(page.getByRole("dialog", { name: "Cambia stato" })).toBeVisible();
    await expectAccessible(page, "bulk confirmation");
    await page.getByLabel("Nuovo stato").selectOption({ label: "Perso" });
    await page.getByRole("checkbox", { name: "Conferma il cambio di stato" }).check();
    await page.getByRole("button", { name: "Cambia lo stato" }).click();
    const shownNotice = page.locator(".contacts__notice:visible");
    await expect(shownNotice).toBeFocused();
    // The keyboard and a screen reader follow what the eye sees, at every width.
    const placeOfNotice = () =>
      shownNotice.evaluate((notice) => {
        const search = document.querySelector("search") as HTMLElement;
        const before = notice.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING;
        const above = notice.getBoundingClientRect().top < search.getBoundingClientRect().top;
        return { inPage: before ? "before" : "after", seen: above ? "before" : "after" };
      });
    expect(await placeOfNotice()).toEqual({ inPage: "after", seen: "after" });
    await expect(page.getByRole("checkbox", { name: "Conferma il cambio di stato" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("checkbox", { name: "Seleziona Anna" })).not.toBeChecked();
    await expect(row.locator(".badge")).toHaveText("Perso");
    // On a phone the box that selects all stays in the row of the order, and covers no notice.
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      expect(await placeOfNotice(), `${width}px`).toEqual({ inPage: "before", seen: "before" });
      await shownNotice.focus();
      await page.keyboard.press("Tab");
      await expect(page.locator("search :focus")).toHaveCount(1);
      const notice = await shownNotice.boundingBox();
      const all = await page
        .getByRole("checkbox", { name: "Seleziona tutti i contatti in questa pagina" })
        .boundingBox();
      const sort = await page.locator(".contacts__sort").boundingBox();
      if (!notice || !all || !sort) throw new Error("the list has no notice, box or order");
      expect(all.y, `${width}px`).toBeGreaterThanOrEqual(notice.y + notice.height);
      expect(notice.x + notice.width, `${width}px`).toBeLessThanOrEqual(width);
      expect(Math.abs(all.y + all.height / 2 - sort.y - sort.height / 2)).toBeLessThan(8);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole("link", { name: "Anna", exact: true }).click();
    await expect(page.locator(".room__name #open-status .badge")).toBeVisible();
    await expect(page.locator(".contact__actions .badge")).toHaveCount(0);
    await expect(page.locator(".room__header").getByRole("link", { name: "Email" })).toBeVisible();
    await expect(page.locator(".room__header").getByRole("link", { name: "Chiama" })).toBeVisible();
    await page.locator("#open-status").click();
    const status = page.locator("#status");
    await expect(page.getByRole("dialog", { name: "Cambia lo stato" })).toBeVisible();
    await status.getByLabel("Nuovo stato").selectOption({ label: "In contatto" });
    await status.getByRole("button", { name: "Cambia lo stato" }).click();
    await expect(status.locator('[data-testid="contact-status"] .badge')).toHaveText("In contatto");

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Cambia lo stato" })).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("heading", { level: 1, name: "Anna" })).toBeVisible();
    const email = page.getByRole("link", { name: "anna@example.test" });
    const notes = page.locator(".contact-feed").getByText("Ha chiesto un preventivo.");
    await expect(email).toBeVisible();
    await expect(notes).toBeVisible();
    const emailBox = await email.boundingBox();
    const notesBox = await notes.boundingBox();
    expect(emailBox?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(notesBox?.y ?? 0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await expect(
      page.locator(".contact-feed").getByText("Ha chiesto un preventivo."),
    ).toBeVisible();
    const toggleDetails = page.locator('button[aria-controls="contact-fields"]');
    await expect(page.locator("#contact-fields")).toBeHidden();
    await toggleDetails.press("Enter");
    await expect(page.locator("#contact-fields")).toBeVisible();
    await toggleDetails.press("Space");
    await expect(page.locator("#contact-fields")).toBeHidden();
    await expect(toggleDetails).toBeFocused();
    await expectAccessible(page, "contact overview on a phone");
    const feed = page.locator(".contact-feed");
    await feed.getByRole("button", { name: "Email" }).click();
    await expect(feed.getByText("Ha chiesto un preventivo.")).toHaveCount(0);
    await feed.getByRole("button", { name: "Note" }).click();
    await expect(notes).toBeVisible();
    await page.getByRole("tab", { name: /^Note/ }).click();
    await expect(page.getByRole("heading", { name: "Note", exact: true })).toBeVisible();
    await expect(page.locator(".notes__body")).toContainText("Ha chiesto un preventivo.");
    await expect(feed).toBeHidden();
    await page.keyboard.press("n");
    await expect(page.getByLabel("Nuova nota")).toBeFocused();
    await expect(page.locator(".record-panel:visible")).toHaveCount(1);
    await page.goto("/contacts");
    await expect(page.getByRole("search", { name: "Trova contatti" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await expect(
      page.getByRole("checkbox", { name: "Seleziona tutti i contatti in questa pagina" }),
    ).toBeVisible();
    await expect(page.locator("thead input")).toHaveCount(1);
    await page.locator("thead input").check();
    await expect(page.getByRole("checkbox", { name: "Seleziona Anna" })).toBeChecked();
    await page.locator("thead input").uncheck();
    const card = page.locator("tr.list__item", {
      has: page.getByRole("link", { name: "Anna", exact: true }),
    });
    await expect(card).not.toHaveCSS("display", "flex");
    await expect(card.getByRole("link", { name: "anna@example.test" })).toHaveCount(0);
    // The place and the address, then who is in charge.
    await expect(card.locator(".contacts-table__summary")).toHaveText([
      "Milano · anna@example.test",
      "In carico a Giulia",
    ]);
    await card.getByRole("button", { name: "Anteprima · Anna" }).click();
    const peek = page.getByRole("dialog", { name: "Anna" });
    for (const label of ["Email", "Sede", "Assegnato a"]) {
      await expect(peek.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(peek.getByText("Giulia", { exact: true })).toBeVisible();
    await expectAccessible(page, "phone contact preview");
    await page.keyboard.press("Escape");
    expectNoPageErrors(errors);
  });

  test("keeps a note as long as the form says, counted in characters, and an address at an accented domain in its ASCII form", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    await signInGiulia(page);

    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Azienda" });
    await page.getByLabel("Nome", { exact: true }).fill("Caffè Esempio");
    await expect(page.getByLabel("Sede")).toHaveText("Milano");
    await page.getByLabel("Email").fill("Info@Caffè.example");
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
    await expect(page.getByRole("link", { name: "info@xn--caff-8oa.example" })).toHaveAttribute(
      "href",
      "mailto:info@xn--caff-8oa.example",
    );

    // 5,001 faces are 5,001 characters, within the 10,000 the hint promises,
    // but 10,002 UTF-16 units: typed as a person types them, every one stays.
    const note = page.getByLabel("Nuova nota");
    await note.click();
    await page.keyboard.insertText("\u{1f600}".repeat(5_001));
    expect(
      await note.evaluate((field) => Array.from((field as HTMLTextAreaElement).value).length),
      "characters in the note field",
    ).toBe(5_001);
    await page.getByRole("button", { name: "Aggiungi la nota" }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=noted(#notes)?$`));
    await expect(page.getByText("La nota è stata aggiunta.")).toBeVisible();
    expect(
      await page
        .locator(".notes__body")
        .evaluate((body) => Array.from(body.textContent ?? "").length),
      "characters of the note kept",
    ).toBe(5_001);

    // On a phone the first selection reveals the unchecked targets too.
    await page.goto("/contacts?view=mine&sort=desc");
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("button", { name: "Filtri", exact: true })).toBeEnabled();
    const other = page.getByRole("checkbox", { name: "Seleziona Caffè Esempio" });
    await expect(other).toHaveCSS("opacity", "0");
    await page.getByRole("checkbox", { name: "Seleziona Anna" }).check();
    await expect(other).not.toBeChecked();
    await expect(other).toHaveCSS("opacity", "1");
    await page.keyboard.press("Escape");
    await expect(other).toHaveCSS("opacity", "0");
    await page.setViewportSize({ width: 1440, height: 900 });

    // The composer logs the message as a labelled note. The timeline
    // recognises it after a full read, independently of the editor mode.
    await page.getByRole("link", { name: "Caffè Esempio", exact: true }).click();
    const loaded = page.locator('[data-slot="contact.detail.tab"] > div:not([hidden])');
    await expect(loaded).toBeAttached();
    const overview = page.getByRole("tab", { name: "Panoramica" });
    await expect(overview).toHaveAttribute("aria-selected", "true");
    await page.locator(".note-composer").getByRole("button", { name: "Email" }).click();
    await expect(note).toBeFocused();
    await note.fill("Confermato il nuovo orario.");
    await note.press("ControlOrMeta+Enter");
    await expect(page.locator(".notes__body").first()).toHaveText(
      "[Email] Confermato il nuovo orario.",
    );
    await expect(page.getByRole("link", { name: "Torna ai contatti" })).toHaveAttribute(
      "href",
      /view=mine.*sort=desc/,
    );
    await overview.click();
    const timeline = page.locator(".contact-feed");
    await timeline.getByRole("button", { name: "Email" }).click();
    await expect(timeline.locator("li")).toHaveCount(1);
    await expect(timeline.getByText("Confermato il nuovo orario.")).toBeVisible();
    await timeline.getByRole("button", { name: "Note" }).click();
    await expect(timeline.getByText("Confermato il nuovo orario.")).toHaveCount(0);

    // Previous and next follow the saved view and descending order.
    await expect(loaded).toBeAttached();
    await expect(page.locator(".contact-pager")).toContainText("1 di 2");
    await page.keyboard.press("j");
    await expect(page.getByRole("heading", { name: "Anna", level: 1 })).toBeVisible();
    await expect(page.locator(".contact-pager")).toContainText("2 di 2");
    await expect(loaded).toBeAttached();
    await page.keyboard.press("k");
    await expect(page.getByRole("heading", { name: "Caffè Esempio", level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Torna ai contatti" })).toHaveAttribute(
      "href",
      /view=mine.*sort=desc/,
    );
    expectNoPageErrors(errors);
  });

  test("demo: Luca adding Anna at Torino reads già presente in un'altra sede and adds her anyway; Marco merges the two and undoes it", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    let lucaAnna = "";
    try {
      const page = await luca.newPage();
      const errors = pageErrors(page);
      await signInAs(page, LUCA, people.Luca);
      await expectAt(page, /\/$/);
      await page.goto("/contacts/new");
      await page.getByLabel("Tipo").selectOption({ label: "Persona" });
      await page.getByLabel("Nome", { exact: true }).fill("Anna");
      await expect(page.getByLabel("Sede")).toHaveText("Torino");
      await page.getByLabel("Email").fill("anna@example.test");
      await page.getByRole("button", { name: "Aggiungi il contatto" }).click();

      // The warning: where the other Anna is and who has her, nothing else.
      const warning = page.getByTestId("duplicate-warning");
      await expect(warning).toContainText("Questo contatto potrebbe esistere già.");
      await expect(warning).toContainText(
        "Già presente in un'altra sede: Milano, assegnato a Giulia.",
      );
      await expect(warning.getByRole("link")).toHaveCount(0);
      await expect(warning).not.toContainText("anna@example.test");
      await expect(warning).not.toContainText("Richiamare lunedì");
      await expectAt(page, /\/contacts\/new$/);

      // He adds her anyway.
      await page.getByRole("button", { name: "Crea comunque" }).click();
      await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
      lucaAnna = new URL(page.url()).pathname;
      await expect(page.locator("#duplicates")).toContainText(
        "Già presente in un'altra sede: Milano, assegnato a Giulia.",
      );
      expectNoPageErrors(errors);
    } finally {
      await luca.close();
    }

    // Marco sees both: from Luca's Anna he opens Giulia's, merges Luca's into
    // it, and undoes the merge.
    const owner = await ownerContext(browser, baseURL);
    try {
      const page = await owner.newPage();
      const errors = pageErrors(page);
      await page.goto("/contacts");
      await expect(page.getByRole("link", { name: "Anna", exact: true })).toHaveCount(2);
      await page.getByRole("link", { name: "Miei", exact: true }).click();
      await expect(page.getByRole("link", { name: "Anna", exact: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Miei", exact: true })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await page.goto(lucaAnna);
      const duplicates = page.locator("#duplicates");
      await page.getByRole("link", { name: "Verifica possibili doppioni" }).press("Enter");
      await expect(duplicates).toBeFocused();
      await expectAccessible(page, "visible duplicate suggestions");
      await duplicates.getByRole("link", { name: "Anna (Milano, assegnato a Giulia)" }).click();
      await expectAt(page, new RegExp(`${CONTACT_PAGE.source}$`));
      const giuliaAnna = new URL(page.url()).pathname;
      await expect(page.locator("body")).not.toContainText("Richiamare lunedì");
      await page.reload();
      await expect(page.locator("body")).not.toContainText("Richiamare lunedì");
      const offered = page.locator("#duplicates li", {
        has: page.locator(`a[href="${lucaAnna}"]`),
      });
      await offered.getByRole("button", { name: "Unisci a questo contatto" }).click();
      await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=merged(#duplicates)?$`));
      await expect(page.getByText("I contatti sono stati uniti in questo.")).toBeVisible();
      const merges = page.getByTestId("contact-merges");
      await expect(merges).toContainText("Anna, unito da ");
      // Marco reads both, so the address of the merged one leads him to the one that is left.
      await page.goto(lucaAnna);
      await expectAt(page, new RegExp(`${giuliaAnna}\\?done=joined$`));

      await page.goto(giuliaAnna);
      await page.getByRole("button", { name: "Annulla l'unione" }).click();
      await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=unmerged(#duplicates)?$`));
      await expect(page.getByText("L'unione è stata annullata.")).toBeVisible();
      expect((await page.goto(lucaAnna))?.status()).toBe(200);
      expectNoPageErrors(errors);
    } finally {
      await owner.close();
    }
  });

  test("demo: Marco links Anna and Paolo as family while Luca sees no link to Anna", async ({
    browser,
    baseURL,
  }) => {
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    const marco = await ownerContext(browser, baseURL);
    try {
      const salesPage = await luca.newPage();
      await signInAs(salesPage, LUCA, people.Luca);
      await expectAt(salesPage, /\/$/);
      await salesPage.goto("/contacts/new");
      await salesPage.getByLabel("Tipo").selectOption({ label: "Persona" });
      await salesPage.getByLabel("Nome", { exact: true }).fill("Paolo Bianchi");
      await salesPage.getByRole("button", { name: "Aggiungi il contatto", exact: true }).click();
      await expectAt(salesPage, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
      const paolo = new URL(salesPage.url()).pathname;

      const page = await marco.newPage();
      await page.goto(paolo);
      await page.getByRole("tab", { name: /^Relazioni/ }).click();
      const relations = page.locator("#relations");
      await expect(relations.getByLabel("Contatto e tipo di relazione")).toHaveCount(0);
      await relations.getByLabel("Cerca per nome del contatto").fill("Anna");
      await relations.getByRole("button", { name: "Cerca contatti", exact: true }).click();
      await expectAt(page, /\?relatedSearch=Anna#relations$/);
      await relations.getByLabel("Contatto e tipo di relazione").selectOption({
        label: "Anna (Milano) · Famiglia",
      });
      await relations.getByRole("button", { name: "Aggiungi relazione", exact: true }).click();
      await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=relation(#relations)?$`));
      await expect(relations.getByRole("status")).toHaveText("La relazione è stata salvata.");
      const links = relations.getByTestId("contact-relations");
      await expect(links.getByText("Famiglia", { exact: true })).toBeVisible();
      await links.getByRole("link", { name: "Anna", exact: true }).click();
      await expect(
        page.locator(".related-contacts").getByRole("link", { name: "Paolo Bianchi" }),
      ).toHaveAttribute("href", paolo);
      await page.getByRole("tab", { name: /^Relazioni/ }).click();
      await expect(links.getByRole("link", { name: "Paolo Bianchi", exact: true })).toHaveAttribute(
        "href",
        paolo,
      );
      await expect(links.getByText("Famiglia", { exact: true })).toBeVisible();

      await salesPage.goto(paolo);
      await salesPage.getByRole("tab", { name: /^Relazioni/ }).click();
      const salesRelations = salesPage.locator("#relations");
      await expect(
        salesRelations.getByText("Nessuna relazione visibile.", { exact: true }),
      ).toBeVisible();
      await expect(salesRelations.getByRole("link")).toHaveCount(0);

      await links.getByLabel("Nuovo tipo di relazione").selectOption({ label: "Collegamento" });
      await links.getByRole("button", { name: "Cambia tipo", exact: true }).click();
      await expect(links.locator("li > span")).toHaveText("Collegamento");
      await links.getByRole("button", { name: "Rimuovi relazione", exact: true }).click();
      await expect(
        relations.getByText("Nessuna relazione visibile.", { exact: true }),
      ).toBeVisible();
    } finally {
      await marco.close();
      await luca.close();
    }
  });

  test("demo: Giulia schedules a call with Anna and sees it in her agenda", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const settingsContext = await ownerContext(browser, baseURL);
    try {
      const settings = await settingsContext.newPage();
      await settings.goto("/settings#statuses");
      const draft = settings.getByTestId("outcome-new");
      await settings
        .getByText("Esiti delle attività e scadenze degli stati", { exact: true })
        .click();
      await draft.locator('[name="code"]').fill("answered");
      await draft.locator('[name="it"]').fill("Risposto");
      await draft.locator('[name="en"]').fill("Answered");
      await draft.getByRole("button").click();
      const entry = settings.getByTestId("outcome-answered");
      await expect(entry).toBeAttached();
      const details = entry.locator("..");
      if (!(await entry.isVisible())) await details.locator("summary").click();
      await entry.locator('[name="it"]').fill("Temporaneo");
      await entry.getByRole("button", { name: "Salva impostazione" }).click();
      await expect(entry.locator('[name="restore"]')).toBeAttached();
      if (!(await entry.isVisible())) await details.locator("summary").click();
      await entry.locator('[name="restore"]').click();
      await expect(entry.locator('[name="it"]')).toHaveValue("Risposto");
    } finally {
      await settingsContext.close();
    }
    await test.step("agenda-sign-in", () => signInGiulia(page));
    await page.goto("/contacts");
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    const anna = new URL(page.url()).pathname;
    const activity = page.getByRole("form", { name: "Programma attività" });
    // The slot read finishes after hydration. The server HTML alone has no key listener.
    await expect(
      page.locator('[data-slot="contact.detail.tab"] > div:not([hidden])'),
    ).toBeAttached();
    await page.keyboard.press("p");
    await expect(
      page.locator('[data-slot="contact.detail.tab"] > div:not([hidden])'),
    ).toBeVisible();
    await page.keyboard.press("a");
    await expect(activity.getByLabel("Tipo di attività")).toBeFocused();
    await activity.getByLabel("Tipo di attività").selectOption("call");
    await activity.getByLabel("Esito").selectOption("answered");
    await activity.getByLabel("Titolo").fill("Richiamare Anna");
    await activity.getByLabel("Data e ora").fill("2030-05-08T10:00");
    await expect(activity.getByRole("button", { name: "Programma attività" })).toBeEnabled();
    await activity.getByLabel("Titolo").press("ControlOrMeta+Enter");
    await expectAt(page, /\?done=activity#activities$/);
    const contactActivities = page.getByTestId("contact-activities");
    await expect(contactActivities.locator("time")).toHaveAttribute(
      "datetime",
      "2030-05-08T08:00:00Z",
    );
    await expect(contactActivities).toContainText("Ora dell’Europa centrale");
    await expect(contactActivities).toContainText("Risposto");

    await page.locator("summary").filter({ hasText: "Assegna compito" }).click();
    await page.getByLabel("Cerca per nome dell’assegnatario").fill("Luca");
    await page.getByRole("button", { name: "Cerca assegnatari" }).click();
    await expectAt(page, /\?assigneePrefix=Luca#activities$/);
    const task = page.getByRole("form", { name: "Assegna compito" });
    await task.getByLabel("Titolo").fill("Preparare il riepilogo");
    await task.getByLabel("Assegnatario").selectOption({ label: "Luca" });
    await task.getByLabel("Scadenza").fill("2030-05-08T11:00");
    await task.getByRole("button", { name: "Assegna compito" }).click();
    await expectAt(page, /\?done=activity#activities$/);
    await expect(contactActivities).toContainText("Preparare il riepilogo");
    await expect(contactActivities).toContainText("Luca");

    await page.getByRole("link", { name: "Agenda", exact: true }).click();
    await page.getByLabel("Data dell’agenda").fill("2030-05-08");
    await page.getByRole("button", { name: "Mostra il giorno" }).click();
    await expectAt(page, /\/agenda\?day=2030-05-08$/);
    const month = page.getByRole("grid", { name: /maggio 2030/i });
    const selected = month.locator('[aria-current="date"]');
    await expect(selected).toHaveText("8");
    // The day says that it has something, and the next one does not.
    await expect(selected).toHaveAccessibleName(/con attività$/);
    await expect(month.locator('[href$="2030-05-09"]')).not.toHaveAccessibleName(/con attività/);
    await selected.press("ArrowDown");
    await expect(month.locator('[href$="2030-05-15"]')).toBeFocused();
    await page.keyboard.press("Home");
    await expect(month.locator('[href$="2030-05-13"]')).toBeFocused();
    await page.keyboard.press("Enter");
    await expectAt(page, /\/agenda\?day=2030-05-13$/);
    await page.getByRole("link", { name: "Mese precedente" }).click();
    await expectAt(page, /\/agenda\?day=2030-04-13$/);
    await page.getByRole("link", { name: "Mese successivo" }).click();
    await expectAt(page, /\/agenda\?day=2030-05-13$/);
    await month.locator('[href$="2030-05-08"]').click();
    await expectAt(page, /\/agenda\?day=2030-05-08$/);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(month).toBeHidden();
    await expect(
      page.getByRole("navigation", { name: "Scegli un giorno della settimana" }),
    ).toBeVisible();
    await expect(page.getByLabel("Data dell’agenda")).toHaveValue("2030-05-08");
    await expectAccessible(page, "agenda week on a phone");
    await page.setViewportSize({ width: 1280, height: 900 });
    const entries = page.getByTestId("agenda-entries");
    await expect(entries.locator("li")).toHaveCount(1);
    await expect(entries).toHaveAccessibleDescription("Ora dell’Europa centrale");
    await expect(entries.locator("li")).not.toContainText("Ora dell’Europa centrale");
    await expect(entries).toContainText("Richiamare Anna");
    await expect(entries.getByRole("link", { name: "Anna", exact: true })).toHaveAttribute(
      "href",
      `${anna}#activities`,
    );
    await entries.getByRole("link", { name: "Anna", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Anna", level: 1 })).toBeVisible();

    // A device on the clock of the shop does not need the name of the time zone.
    const atHome = await browser.newContext({
      baseURL: baseURL ?? ORIGIN,
      locale: "it-IT",
      timezoneId: "Europe/Rome",
      storageState: await page.context().storageState(),
    });
    try {
      const homePage = await atHome.newPage();
      await homePage.goto("/agenda?day=2030-05-08");
      await expect(homePage.getByTestId("agenda-entries")).toContainText("Richiamare Anna");
      await expect(homePage.locator(".day-zone").first()).toBeHidden();
    } finally {
      await atHome.close();
    }

    const luca = await browser.newContext({
      baseURL: baseURL ?? ORIGIN,
      locale: "it-IT",
      timezoneId: "America/New_York",
    });
    try {
      const lucaPage = await luca.newPage();
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      await lucaPage.goto("/agenda?day=2030-05-08");
      await expect(lucaPage.getByTestId("agenda-entries")).toHaveCount(0);
      await expect(lucaPage.getByText("Preparare il riepilogo")).toHaveCount(0);
      const response = await lucaPage.goto(anna);
      expect(response?.status()).toBe(404);
    } finally {
      await luca.close();
    }
    giuliaState = await page.context().storageState();
  });

  test("Giulia completes, edits, reassigns and restores the task from the agenda demo", async ({
    page,
  }) => {
    if (!giuliaState) throw new Error("Missing salesperson session fixture");
    await page.context().addCookies(giuliaState.cookies);
    await page.goto("/contacts");
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    await expect(
      page.locator('[data-slot="contact.detail.tab"] > div:not([hidden])'),
    ).toBeAttached();
    await page.getByRole("tab", { name: /^Attività/ }).click();
    const contactActivities = page.getByTestId("contact-activities");
    const row = contactActivities.locator("li").filter({ hasText: "Preparare il riepilogo" });
    const undo = page.getByRole("button", { name: "Annulla modifica al compito", exact: true });
    const openEditor = async () => {
      if ((await row.locator("details").getAttribute("open")) === null) {
        await row.locator("summary").click();
      }
    };
    await openEditor();
    await row.getByRole("button", { name: "Completa compito", exact: true }).click();
    await expect(row.getByText("Completato", { exact: true })).toBeVisible();
    await undo.click();
    await expect(row.getByText("Completato", { exact: true })).toHaveCount(0);

    await openEditor();
    const edit = row.getByRole("form", { name: "Modifica compito" });
    await edit.getByLabel("Scadenza").fill("2030-05-08T12:15");
    await edit.getByRole("button", { name: "Modifica compito" }).click();
    await expect(row.locator("time")).toHaveAttribute("datetime", "2030-05-08T10:15:00Z");
    await openEditor();
    const reassign = row.getByRole("form", { name: "Riassegna compito" });
    await reassign.getByLabel("Assegnatario").selectOption({ label: "Giulia" });
    await reassign.getByRole("button", { name: "Riassegna compito" }).click();
    await expect(row.getByTestId("task-assignee")).toHaveText("Giulia");

    await openEditor();
    await row.getByRole("button", { name: "Elimina compito", exact: true }).click();
    await expect(row).toHaveCount(0);
    await undo.click();
    await expect(row.getByTestId("task-assignee")).toHaveText("Giulia");
    await expect(row.locator("time")).toHaveAttribute("datetime", "2030-05-08T10:15:00Z");
    await page.getByRole("tab", { name: "Panoramica" }).click();
    const upcoming = page.locator(".upcoming li").filter({ hasText: "Preparare il riepilogo" });
    const complete = upcoming.getByRole("button", {
      name: "Completa · Preparare il riepilogo",
      exact: true,
    });
    await complete.click();
    await expect(row.getByText("Completato", { exact: true })).toBeVisible();
    await undo.click();
    await expect(row.getByText("Completato", { exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: "Panoramica" }).click();
    await complete.press("ControlOrMeta+Enter");
    await expect(row.getByText("Completato", { exact: true })).toBeVisible();
    await undo.click();
    await expect(row.getByText("Completato", { exact: true })).toHaveCount(0);

    await page.getByRole("tab", { name: "Panoramica" }).click();
    const assistant = page.getByRole("region", { name: "Assistente scheda" });
    await page.setViewportSize({ width: 390, height: 844 });
    await assistant.locator("summary").first().press("Enter");
    await expect(assistant).toContainText("AI non configurata");
    await assistant.locator('[name="time"]').fill("2031-04-02T09:30");
    await assistant.getByRole("button", { name: "Registra chiamata" }).click();
    await expect(assistant).toContainText("Chiamata registrata.");
    await page.setViewportSize({ width: 1440, height: 900 });
    await assistant.getByRole("button", { name: "Annulla chiamata" }).press("Enter");
    await expect(assistant).toContainText("Chiamata annullata.");
    await expect(page).toHaveURL(/#overview$/);
    await expect(page.getByRole("tab", { name: "Panoramica" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await assistant.locator("summary").first().click();
    await expect(assistant.locator("details").first()).toHaveJSProperty("open", false);
  });

  test("Giulia completes a late task from Home, takes it back and finds it in her agenda", async ({
    page,
  }) => {
    if (!giuliaState) throw new Error("Missing salesperson session fixture");
    await page.context().addCookies(giuliaState.cookies);
    await page.goto("/contacts");
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    await page.getByRole("tab", { name: /^Attività/ }).click();
    await page.locator("summary").filter({ hasText: "Assegna compito" }).click();
    const form = page.getByRole("form", { name: "Assegna compito" });
    await form.getByLabel("Titolo").fill("Mandare i campioni");
    await form.getByLabel("Assegnatario").selectOption({ label: "Giulia" });
    await form.getByLabel("Scadenza").fill("2026-01-12T10:00");
    await form.getByRole("button", { name: "Assegna compito" }).click();
    await expectAt(page, /\?done=activity#activities$/);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    const late = page.getByRole("region", { name: "In ritardo" });
    const complete = late.getByRole("button", {
      name: "Completa compito · Mandare i campioni",
      exact: true,
    });
    await expect(late.locator("time")).toHaveAttribute("datetime", "2026-01-12T09:00:00Z");
    await expect(complete).toBeInViewport({ ratio: 1 });
    await expectAccessible(page, "late tasks on a phone");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    await complete.press("Enter");
    await expect(late.getByRole("status")).toHaveText("Compito aggiornato.");
    await expect(complete).toHaveCount(0);
    await late.getByRole("button", { name: "Annulla modifica al compito" }).press("Enter");
    await expect(complete).toBeVisible();

    // The phone goes back to Home from its own bar, and the call to Anna is due.
    await page.goto("/contacts?view=callback");
    await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeVisible();
    const menu = page.getByRole("navigation", { name: "Menu principale" });
    await menu.getByRole("link", { name: "Home", exact: true }).click();
    await expect(complete).toBeVisible();

    // The title of every room starts at the same place.
    await page.setViewportSize({ width: 1440, height: 900 });
    const place = async (path: string) => {
      await page.goto(path);
      const box = await page.getByRole("heading", { level: 1 }).boundingBox();
      return { x: Math.round(box?.x ?? -1), y: Math.round(box?.y ?? -1) };
    };
    const agenda = await place("/agenda");
    await expect(complete).toBeVisible();
    expect(await place("/contacts")).toEqual(agenda);
    await page.goto("/agenda");
    await complete.click();
    await expectAt(page, /\/agenda\?day=.*done=task.*#late-tasks$/);
    await expect(complete).toHaveCount(0);
    giuliaState = await page.context().storageState();
  });

  test("adds no contact on an answer for values changed while the check ran: the next press checks the new ones", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const errors = pageErrors(page);
    await signInGiulia(page);
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Zeno Esempio");
    await expect(page.getByLabel("Sede")).toHaveText("Milano");

    // The first check is held until the name has changed.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sent: () => void = () => undefined;
    const asked = new Promise<void>((resolve) => {
      sent = resolve;
    });
    let checkId: string | undefined;
    const calls: string[] = [];
    await page.route("**/contacts/new", async (route) => {
      const request = route.request();
      const id = request.headers()["next-action"];
      if (request.method() !== "POST" || id === undefined) return route.continue();
      calls.push(id);
      if (checkId === undefined) {
        checkId = id;
        sent();
        await held;
      }
      return route.continue();
    });
    const submit = page.getByRole("button", { name: "Aggiungi il contatto" });
    await submit.click();
    await asked;
    // While it runs, Giulia writes the name of her own Anna instead.
    await page.getByLabel("Nome", { exact: true }).fill("Anna");
    const answered = page.waitForResponse(
      (response) => response.request().headers()["next-action"] === checkId,
    );
    release();
    await answered;

    // The answer was for "Zeno Esempio": nothing is sent and nothing is said.
    await expect(submit).toBeEnabled();
    await expect(page.getByTestId("duplicate-warning")).toHaveCount(0);
    await expectAt(page, /\/contacts\/new$/);
    expect(calls).toEqual([checkId]);

    // The next press checks "Anna", and the warning names her.
    await submit.click();
    const warning = page.getByTestId("duplicate-warning");
    await expect(warning).toContainText("Questo contatto potrebbe esistere già.");
    await expect(warning.getByRole("link", { name: /^Anna / }).first()).toBeVisible();
    await expectAt(page, /\/contacts\/new$/);
    expect(calls).toEqual([checkId, checkId]);
    await page.unroute("**/contacts/new");
    expectNoPageErrors(errors);
    giuliaState = await page.context().storageState();
  });

  test("demo: Giulia undoes Anna's wrong phone change from record history", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    if (giuliaState === undefined)
      throw new Error("Giulia’s session was not opened by the test before");
    await page.context().addCookies(giuliaState.cookies);
    const refused = await page.goto("/settings/audit");
    expect(refused?.status()).toBe(403);
    await page.goto("/contacts");
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    const wrong = "+39 02 0000 0102";
    const original = "+39 02 0000 0000";
    const editPhone = page.getByRole("button", { name: "Modifica i dati", exact: true });
    const dialog = page.getByRole("dialog", { name: "Modifica i dati" });
    const phone = dialog.getByLabel("Telefono", { exact: true });
    await expect(
      page.locator('[data-slot="contact.detail.tab"] > div:not([hidden])'),
    ).toBeAttached();
    await page.getByRole("tab", { name: /^Note/ }).click();
    await expect(editPhone).toBeHidden();
    await page.keyboard.press("e");
    await expect(page.getByRole("tab", { name: "Panoramica" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // The second failure redirects to the same URL. Both replies must be visible.
    for (const invalid of ["non valido", "ancora errato"]) {
      await expect(dialog.getByLabel("Nome", { exact: true })).toBeFocused();
      await phone.fill(invalid);
      const submitted = page.waitForResponse((response) => response.request().method() === "POST");
      await dialog.getByRole("button", { name: "Salva", exact: true }).click();
      await submitted;
      await expect(dialog).toBeHidden();
      await expect(page.getByText(/^Scrivi un numero di telefono solo con cifre/)).toBeVisible();
      await editPhone.click();
    }
    await phone.fill(wrong);
    await dialog.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("I dati del contatto sono stati salvati.")).toBeVisible();
    await expect(page.getByRole("link", { name: wrong, exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Storico" }).click();
    const history = page.getByTestId("history-entries");
    const entry = history.locator("li").filter({ hasText: "Dati del contatto corretti" });
    await entry.getByRole("button", { name: "Annulla", exact: true }).click();
    await expect(page.getByText("Modifica annullata.", { exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Panoramica" }).click();
    await expect(page.getByRole("link", { name: original, exact: true })).toBeVisible();

    const marco = await ownerContext(browser, baseURL);
    try {
      const settings = await marco.newPage();
      await settings.goto("/settings");
      await settings
        .locator(".team__person")
        .filter({ has: settings.getByText("Giulia", { exact: true }) })
        .getByRole("link", { name: "Cerca nel registro per persona" })
        .click();
      await settings.getByLabel("Motivo di sicurezza").fill(" ");
      const denied = settings.waitForResponse((response) => response.request().method() === "POST");
      await settings.getByRole("button", { name: "Cerca", exact: true }).click();
      expect((await denied).status()).toBe(400);
      await expect(settings.getByRole("alert")).toBeVisible();
      await settings.getByLabel("Motivo di sicurezza").fill("Verifica della scheda");
      await settings.getByRole("button", { name: "Cerca", exact: true }).click();
      await expect(
        settings.getByText("core.contact.details_changed@1", { exact: true }),
      ).toHaveCount(2);
      await expect(settings.getByText(wrong, { exact: true })).toHaveCount(0);
    } finally {
      await marco.close();
    }
  });

  test("demo: Marco publishes Visita and keeps the first record pinned", async ({
    browser,
    baseURL,
  }) => {
    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await marco.newPage();
      await page.goto("/settings");
      await page.getByRole("link", { name: "Tipi di record" }).click();
      await page.getByLabel("Nome del tipo").fill("Visita");
      const field = page.getByLabel("Nome del campo", { exact: true });
      const required = page.getByLabel("Obbligatorio", { exact: true });
      await field.fill("Oggetto");
      await required.check();
      await page.getByRole("button", { name: "Definisci tipo di record" }).click();
      await expect(page.getByRole("heading", { name: "Visita", exact: true })).toBeVisible();
      await expectAt(page, /\/records\?type=[\w-]+&answer=saved$/);
      const record = page.locator("#record-form");
      const subject = record.getByLabel("Oggetto", { exact: true });
      await record.getByLabel("Sede").selectOption({ label: "Milano" });
      await subject.fill("Verifica");
      await record.getByRole("button", { name: "Crea record" }).click();
      await expect(page.getByText("Visita · Milano · Versione 1")).toBeVisible();
      const firstUrl = new URL(page.url());
      const first = firstUrl.searchParams.get("record");
      if (first === null) throw new Error("Missing first record");
      await page.getByRole("link", { name: "Apri il tipo di record" }).click();
      await field.fill("Durata");
      await required.check();
      await expect(page.locator("#record-type-draft").getByRole("alert")).toHaveText(
        "Un campo nuovo deve essere facoltativo: i record salvati non lo hanno.",
      );
      const publish = page.getByRole("button", { name: "Pubblica nuova versione" });
      await expect(publish).toBeDisabled();
      await required.uncheck();
      await publish.click();
      await expect(page.getByText("Schema JSON · Versione 2", { exact: true })).toBeVisible();

      await page.goto(`/records?record=${first}`);
      await expect(page.getByText("Visita · Milano · Versione 1")).toBeVisible();
      await expect(record.getByLabel("Durata", { exact: true })).toHaveCount(0);
      await expect(subject).toHaveValue("Verifica");
      await subject.fill("Confermata");
      await record.getByRole("button", { name: "Salva record" }).click();
      await expect(page.getByRole("heading", { name: "Confermata", level: 1 })).toBeVisible();
      await page
        .getByTestId("history-entries")
        .locator("li")
        .filter({ hasText: "Record modificato" })
        .getByRole("button", { name: "Annulla", exact: true })
        .click();
      await expect(page.getByRole("heading", { name: "Verifica", level: 1 })).toBeVisible();
      await expect(subject).toHaveValue("Verifica");
    } finally {
      await marco.close();
    }
  });

  test("composes a record type in a private draft, and refuses beside the field what would break its records", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    const name = "Sopralluogo riservato";
    try {
      const owner = await marco.newPage();
      const editor = owner.locator("#record-type-draft");
      const type = editor.getByLabel("Nome del tipo", { exact: true });
      const field = editor.getByLabel("Nome del campo", { exact: true });
      const required = editor.getByLabel("Obbligatorio", { exact: true });
      const preview = editor.getByRole("region", { name: "Anteprima del record" });
      const alert = editor.getByRole("alert");
      const define = editor.getByRole("button", { name: "Definisci tipo di record" });
      const publish = editor.getByRole("button", { name: "Pubblica nuova versione" });
      if (!giuliaState) throw new Error("Missing salesperson session fixture");
      await page.context().addCookies(giuliaState.cookies);
      const colleagueReads = async () => {
        const response = await page.goto("/records");
        if (!response?.ok()) throw new Error("Missing colleague response");
        await expect(page.locator("#record-type-draft")).toHaveCount(0);
        return (await response.text()).includes(name);
      };

      await test.step("D goes to the first field that can be seen, on every width", async () => {
        for (const width of [390, 1280]) {
          await owner.setViewportSize({ width, height: 844 });
          await owner.goto("/records");
          await expect(async () => {
            await owner.keyboard.press("d");
            await expect(type).toBeFocused({ timeout: 500 });
          }).toPass();
        }
      });

      await test.step("the JSON has the whole draft and waits for an incomplete field", async () => {
        const add = editor.getByRole("button", { name: "Aggiungi campo" });
        const toJson = editor.getByRole("button", { name: /Modifica JSON/ });
        const raw = editor.getByRole("textbox", { name: "Schema JSON", exact: true });
        await expect(editor.getByText("32 disponibili")).toBeVisible();
        for (const name of ["Uno", "Due"]) {
          await field.fill(name);
          await add.click();
        }
        await expect(editor.getByText("30 disponibili")).toBeVisible();
        await expect(preview.getByLabel("Nuovo campo")).toHaveCount(0);
        await editor.locator(".segmented").getByText("Numero", { exact: true }).click();
        await editor.getByRole("button", { name: "Uno", exact: true }).click();
        await toJson.click();
        await expect(raw).toHaveCount(0);
        await expect(editor.locator(".field-draft__field")).toContainText(
          "Il JSON non è stato aperto.",
        );
        await expect(field).toBeFocused();
        await expect(field).toHaveValue("");
        await editor.locator(".segmented").getByText("Testo", { exact: true }).click();
        await toJson.click();
        expect(Object.keys(JSON.parse(await raw.inputValue()).properties)).toEqual(["uno", "due"]);
        await editor.getByRole("button", { name: "Torna al modulo" }).click();
        await editor.getByRole("button", { name: "Svuota bozza" }).click();
      });

      await test.step("a name in use or of plugins is refused beside the name", async () => {
        await field.fill("Indirizzo");
        for (const [wrong, reason] of [
          ["visita", "Un tipo ha già questo nome."],
          ["bottega.visita", "sono riservati ai plugin"],
        ] as const) {
          await type.fill(wrong);
          await expect(type).toHaveAttribute("aria-invalid", "true");
          await expect(alert).toContainText(reason);
          await expect(define).toBeDisabled();
        }
        // The field, the preview and the published type say the same name.
        await type.fill(name.replace(" ", "\t\u200e"));
        await expect(preview).toContainText(name);
        await field.focus();
        await expect(type).toHaveValue(name);
        await expect(alert).toHaveCount(0);
      });

      await test.step("nobody else sees the draft before it is published", async () => {
        await required.check();
        await expect(preview).toContainText(name);
        await expect(preview.getByLabel("Indirizzo")).toBeVisible();
        expect(await colleagueReads()).toBe(false);
        await expectAccessible(owner, "the draft of a new record type");
        // The key comes from the clean name, also while the cursor is still in the field.
        await field.fill("Indi\u200erizzo");
        await field.press("ControlOrMeta+Enter");
        await expect(owner.getByRole("heading", { name, exact: true })).toBeVisible();
        await expectAt(owner, /\/records\?type=[\w-]+&answer=saved$/);
        expect(await colleagueReads()).toBe(true);
      });

      await test.step("the next version previews only its fields, and D goes to the new one", async () => {
        await expect(preview.getByLabel("Indirizzo")).toBeVisible();
        await expect(preview.getByLabel("Nuovo campo")).toHaveCount(0);
        await owner.reload();
        await expect(async () => {
          await owner.keyboard.press("d");
          await expect(field).toBeFocused({ timeout: 500 });
        }).toPass();
      });

      const other = await marco.newPage();
      await other.goto(owner.url());
      const theirs = other.locator("#record-type-draft");
      await theirs.getByLabel("Nome del campo", { exact: true }).fill("Bozza concorrente");

      await test.step("a published field can change neither type nor place", async () => {
        const kept = "Questo campo è pubblicato";
        await field.fill("Ore");
        await editor.locator(".segmented").getByText("Numero", { exact: true }).click();
        await editor.getByRole("button", { name: "Indirizzo", exact: true }).press("Enter");
        await expect(field).toBeFocused();
        await expect(field).toHaveValue("Indirizzo");
        await expect(alert).toHaveCount(0);
        const restore = editor.getByRole("button", { name: "Ripristina campo" });
        for (const change of [
          () => editor.locator(".segmented").getByText("Numero", { exact: true }).click(),
          () => editor.getByRole("button", { name: "Elimina campo" }).click(),
          () => required.uncheck(),
        ]) {
          await change();
          await expect(alert).toContainText(kept);
          await expect(field).toHaveAttribute("aria-invalid", "true");
          await expect(publish).toBeDisabled();
          await restore.press("Enter");
          await expect(alert).toHaveCount(0);
        }
        await editor.getByRole("button", { name: "Ore", exact: true }).click();
        await required.check();
        await expect(alert).toContainText("Un campo nuovo deve essere facoltativo");
        await expect(required).toHaveAttribute("aria-invalid", "true");
        await expect(publish).toBeDisabled();
      });

      await test.step("the form fits a phone and a zoomed page in both themes", async () => {
        for (const colorScheme of ["light", "dark"] as const) {
          await owner.emulateMedia({ colorScheme });
          // The first is also 1280 pixels at a zoom of 400%.
          for (const width of [320, 390, 1280]) {
            await owner.setViewportSize({ width, height: 844 });
            expect(
              await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth),
            ).toBeLessThanOrEqual(0);
            await expectAccessible(owner, `record type draft, ${colorScheme}, ${width} px`);
          }
        }
      });

      await test.step("the second of two drafts is kept and publishes nothing", async () => {
        await required.uncheck();
        await publish.click();
        await expect(editor.getByText("Salvato.", { exact: true })).toBeFocused();
        await expect(owner.getByText("Schema JSON · Versione 2", { exact: true })).toBeVisible();
        await theirs.getByRole("button", { name: "Pubblica nuova versione" }).click();
        await expect(theirs.getByRole("alert")).toContainText("bozza è ancora qui");
        await expect(theirs.getByLabel("Nome del campo", { exact: true })).toHaveValue(
          "Bozza concorrente",
        );
        await owner.reload();
        await expect(owner.getByText("Schema JSON · Versione 3", { exact: true })).toHaveCount(0);
      });

      await test.step("the definition as JSON is refused by the server with the same words", async () => {
        await field.fill("Note");
        await editor.getByRole("button", { name: /Modifica JSON/ }).click();
        const raw = editor.getByLabel("Schema della nuova versione");
        const draft = JSON.parse(await raw.inputValue());
        delete draft.properties.indirizzo;
        await raw.fill(JSON.stringify({ ...draft, required: undefined }));
        await publish.click();
        await expect(alert).toContainText("Indirizzo: Questo campo è pubblicato");
        await expect(alert).toBeFocused();
        await expect(owner.getByText("Schema JSON · Versione 3", { exact: true })).toHaveCount(0);
      });

      await test.step("the form speaks English", async () => {
        const context = await browser.newContext({
          ...(baseURL !== undefined && { baseURL }),
          locale: "en-US",
        });
        try {
          await context.addCookies(
            (await marco.cookies()).filter((cookie) => cookie.name !== "weft_locale"),
          );
          const english = await context.newPage();
          await english.goto("/records");
          const form = english.locator("#record-type-draft");
          await form.getByLabel("Type name", { exact: true }).fill("workshop.visit");
          await expect(form.getByRole("alert")).toContainText("reserved for plugins");
          await expect(form.getByLabel("Required", { exact: true })).toBeVisible();
        } finally {
          await context.close();
        }
      });
    } finally {
      await marco.close();
    }
  });

  test("fills in, corrects, finds and links records with the form, and shows a colleague only what they may read", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const url = process.env.WEFT_BUSINESS_DATABASE_URL;
    const runtimeUrl = process.env.WEFT_DATABASE_URL;
    const company = process.env.WEFT_COMPANY_ID;
    if (!url || !runtimeUrl || !company || !giuliaState) throw new Error("Missing record fixtures");
    const runtime = createPool(runtimeUrl);
    const business = createPool(url, { role: BUSINESS_ROLE });
    const marco = await ownerContext(browser, baseURL);
    await page.context().addCookies(giuliaState.cookies);
    try {
      const owner = await marco.newPage();
      await owner.goto("/records");
      const actor = await actorOf(runtime, company, owner, EMAIL);
      const schema = (extra: object) =>
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { titolo: { type: "string", title: "Titolo", minLength: 3 }, ...extra },
          required: ["titolo"],
          additionalProperties: false,
        });
      const type = await writeRecordContract(business, company, actor, {
        operation: "define",
        name: "Rilievo",
        schema: schema({}),
      });
      const versions = async () =>
        (await readRecordTypes(business, company, actor, type))?.selected?.versions ?? [];
      const [one] = await versions();
      if (!one) throw new Error("Missing version");
      await writeRecordContract(business, company, actor, {
        operation: "publish",
        target: type,
        expectedVersion: one.id,
        schema: schema({
          altezza: { type: "number", title: "Altezza", maximum: 10 },
          esito: { type: "string", title: "Esito", enum: ["Buono", "Da rifare"] },
        }),
      });
      const sites = (await readRecordTypes(business, company, actor, type))?.selected?.sites ?? [];
      const at = (name: string) => sites.find((site) => site.name === name)?.id ?? "";
      await page.goto("/records");
      const giulia = await actorOf(runtime, company, page, GIULIA);
      const create = (who: PersonActor, titolo: string, siteId: string) =>
        writeRecordContract(business, company, who, {
          operation: "create",
          versionId: one.id,
          siteId,
          data: JSON.stringify({ titolo }),
        });
      const form = (at: Page) => at.locator("#record-form");
      const field = (at: Page, name: string) => form(at).getByLabel(name, { exact: true });
      const save = (at: Page, name = "Salva record") => form(at).getByRole("button", { name });

      await test.step("a new record with the keyboard, and what is wrong beside its field", async () => {
        await owner.goto(`/records?type=${type}`);
        await expect(field(owner, "Sede")).toBeEnabled();
        await field(owner, "Sede").selectOption({ label: "Milano" });
        await expect(field(owner, "Versione").locator("option:checked")).toHaveText("Versione 2");
        await field(owner, "Titolo").fill("Sc");
        await field(owner, "Altezza").fill("12,5");
        await field(owner, "Esito").selectOption({ label: "Da rifare" });
        await field(owner, "Altezza").press("ControlOrMeta+Enter");
        await expect(field(owner, "Titolo")).toBeFocused();
        for (const name of ["Titolo", "Altezza"])
          await expect(field(owner, name)).toHaveAttribute("aria-invalid", "true");
        await expect(field(owner, "Altezza")).toHaveValue("12,5");
        await expect(field(owner, "Esito").locator("option:checked")).toHaveText("Da rifare");
        await expect(field(owner, "Sede").locator("option:checked")).toHaveText("Milano");
        // A search in the same page does not take away what is being written.
        await owner.getByRole("searchbox", { name: "Cerca nei record" }).fill("niente");
        await owner.getByRole("searchbox", { name: "Cerca nei record" }).press("Enter");
        await expect(owner.getByText("Nessun record trovato per «niente».")).toBeVisible();
        await expect(field(owner, "Altezza")).toHaveValue("12,5");
        for (const colorScheme of ["light", "dark"] as const) {
          await owner.emulateMedia({ colorScheme });
          // The first is also 1280 pixels at a zoom of 400%.
          for (const width of [320, 390, 1280]) {
            await owner.setViewportSize({ width, height: 844 });
            expect(
              await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth),
            ).toBeLessThanOrEqual(0);
            await expectAccessible(owner, `new record, ${colorScheme}, ${width} px`);
          }
        }
        await field(owner, "Titolo").fill("Scala");
        await field(owner, "Altezza").fill("2,5");
        await field(owner, "Altezza").press("ControlOrMeta+Enter");
        await expect(owner.getByRole("heading", { name: "Scala", level: 1 })).toBeVisible();
        await expect(owner.getByText("Rilievo · Milano · Versione 2")).toBeVisible();
        await expect(field(owner, "Altezza")).toHaveValue("2,5");
      });

      await test.step("a withdrawn version is not replaced, and what it alone had stays to copy", async () => {
        const other = await writeRecordContract(business, company, actor, {
          operation: "define",
          name: "Collaudo",
          schema: schema({}),
        });
        const first = (await readRecordTypes(business, company, actor, other))?.selected
          ?.versions[0];
        if (!first) throw new Error("Missing version");
        await writeRecordContract(business, company, actor, {
          operation: "publish",
          target: other,
          expectedVersion: first.id,
          schema: schema({
            dettaglio: { type: "string", title: "Dettaglio" },
            righe: { type: "array", title: "Righe", items: { type: "integer", minimum: 1 } },
          }),
        });
        await owner.goto(`/records?type=${other}`);
        await field(owner, "Sede").selectOption({ label: "Milano" });
        await field(owner, "Titolo").fill("Caldaia");
        await field(owner, "Dettaglio").fill("Solo nella seconda");
        await form(owner).getByText("Modifica Righe", { exact: true }).click();
        const lines = field(owner, "Valore JSON di Righe");
        await lines.fill("[3,0]");
        await save(owner, "Crea record").click();
        await expect(lines).toBeFocused();
        await expect(lines).toHaveAttribute("aria-invalid", "true");
        await expect(lines).toHaveAccessibleDescription(/elemento 2: Il minimo è 1\./);
        await expect(lines).toHaveValue("[3,0]");
        await lines.fill("[3,1]");

        const past = await readRecordHistory(business, company, actor, "record_type", other);
        const published = past?.rows.find(({ canUndo }) => canUndo);
        await undoHistory(business, company, actor, "record_type", other, published?.id ?? "");
        // The page reads the type again while the draft is open.
        await owner.getByRole("searchbox", { name: "Cerca nei record" }).fill("niente");
        await owner.getByRole("searchbox", { name: "Cerca nei record" }).press("Enter");
        const version = field(owner, "Versione");
        await expect(version).toHaveAttribute("aria-invalid", "true");
        await expect(version).toHaveAccessibleDescription(/non è più disponibile/);
        await expect(field(owner, "Dettaglio")).toHaveValue("Solo nella seconda");
        await save(owner, "Crea record").click();
        await expect(version).toBeFocused();
        await expect(field(owner, "Titolo")).toHaveValue("Caldaia");

        await version.selectOption({ label: "Versione 1" });
        const left = form(owner).getByRole("status").filter({ hasText: "non verrà salvato" });
        await expect(left).toContainText("Dettaglio: Solo nella seconda");
        await expect(left).toContainText("[3,1]");
        for (const width of [320, 1280]) {
          await owner.setViewportSize({ width, height: 844 });
          expect(
            await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          ).toBeLessThanOrEqual(0);
          await expectAccessible(owner, `version withdrawn, ${width} px`);
        }
        await save(owner, "Crea record").click();
        await expect(owner.getByText("Collaudo · Milano · Versione 1")).toBeVisible();
      });

      // The colleague reads and corrects only their own records.
      const milano = await create(giulia, "Scala", at("Milano"));

      await test.step("the second of two saves overwrites nothing and says so", async () => {
        await page.goto(`/records?record=${milano}`);
        await expect(field(page, "Titolo")).toBeEnabled();
        // Version 1 has no height, and saving leaves the record in it.
        await expect(page.getByText("Rilievo · Milano · Versione 1")).toBeVisible();
        await expect(field(page, "Altezza")).toHaveCount(0);
        await owner.goto(`/records?record=${milano}`);
        await field(owner, "Titolo").fill("Scala interna");
        await save(owner).click();
        await expect(owner.getByRole("heading", { name: "Scala interna" })).toBeVisible();
        await field(page, "Titolo").fill("Scala esterna");
        await save(page).click();
        await expect(form(page).getByRole("alert").first()).toContainText(
          "qualcuno lo ha cambiato mentre scrivevi",
        );
        await expect(field(page, "Titolo")).toHaveValue("Scala esterna");
        await owner.reload();
        await expect(field(owner, "Titolo")).toHaveValue("Scala interna");
        // Their text is still there beside the new one, and they choose.
        await expect(form(page).getByText("Scala interna")).toBeVisible();
        await form(page).getByRole("button", { name: "Usa il valore salvato" }).click();
        await expect(field(page, "Titolo")).toHaveValue("Scala interna");
      });

      await test.step("a link shows only to who may read both records", async () => {
        await create(actor, "Cantina riservata", at("Torino"));
        await owner.goto(`/records?record=${milano}`);
        await owner.getByRole("searchbox", { name: "Cerca nei record" }).fill("cantina");
        await owner.getByRole("searchbox", { name: "Cerca nei record" }).press("Enter");
        await expectAt(owner, /&q=cantina$/);
        await owner.getByRole("button", { name: "Collega Cantina riservata" }).click();
        const link = owner
          .getByTestId("record-links")
          .getByRole("link", { name: /Cantina riservata/ });
        await expect(link).toBeVisible();
        await expect(owner.getByRole("searchbox", { name: "Cerca nei record" })).toHaveValue("");
        for (const colorScheme of ["light", "dark"] as const) {
          await owner.emulateMedia({ colorScheme });
          for (const width of [320, 390, 1280]) {
            await owner.setViewportSize({ width, height: 844 });
            expect(
              await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth),
            ).toBeLessThanOrEqual(0);
            await expectAccessible(owner, `record, ${colorScheme}, ${width} px`);
          }
        }
        const answer = await page.goto(`/records?record=${milano}`);
        expect(await answer?.text()).not.toContain("Cantina");
        await expect(page.getByRole("heading", { name: "Scala interna" })).toBeVisible();
        await expect(page.getByTestId("record-links")).toHaveCount(0);
        await expect(page.getByText("Collegamento creato")).toHaveCount(0);
        await page.goto(`/records?type=${type}&q=cantina`);
        await expect(page.getByText("Nessun record trovato per «cantina».")).toBeVisible();
      });

      await test.step("a search goes past the first page", async () => {
        for (let n = 1; n <= 51; n++) await create(giulia, `Bagno ${n}`, at("Milano"));
        await page.goto(`/records?type=${type}`);
        await page.getByRole("searchbox", { name: "Cerca nei record" }).fill("bagno");
        await page.getByRole("button", { name: "Cerca", exact: true }).click();
        await expect(page.getByRole("link", { name: "Mostra tutti" })).toBeVisible();
        const rows = page.locator("[data-row]");
        await expect(rows).toHaveCount(50);
        await page.getByRole("link", { name: "Altri record" }).click();
        await expect(rows).toHaveCount(1);
      });

      await test.step("access taken away while the form is open refuses the save", async () => {
        await page.goto(`/records?record=${milano}`);
        await field(page, "Titolo").fill("Troppo tardi");
        await setPersonSites(business, company, actor, giulia.id, []);
        try {
          await save(page).click();
          await expect(form(page).getByRole("alert").first()).toContainText(
            "non puoi fare questa modifica",
          );
          await expect(field(page, "Titolo")).toHaveValue("Troppo tardi");
        } finally {
          await setPersonSites(business, company, actor, giulia.id, [at("Milano")]);
        }
        await owner.reload();
        await expect(field(owner, "Titolo")).toHaveValue("Scala interna");
      });

      await test.step("the form speaks English", async () => {
        const context = await browser.newContext({
          ...(baseURL !== undefined && { baseURL }),
          locale: "en-US",
        });
        try {
          await context.addCookies(
            (await marco.cookies()).filter((cookie) => cookie.name !== "weft_locale"),
          );
          const english = await context.newPage();
          await english.goto(`/records?type=${type}`);
          await form(english).getByLabel("Site", { exact: true }).selectOption("");
          await form(english).getByRole("button", { name: "Create record" }).click();
          await expect(form(english).getByRole("alert").first()).toContainText("not saved");
        } finally {
          await context.close();
        }
      });
    } finally {
      await marco.close();
      await Promise.all([business.end(), runtime.end()]);
    }
  });

  test("demo: Marco adds Compleanno and Giulia restores its prior value from history", async ({
    page,
    browser,
    baseURL,
  }) => {
    const marco = await ownerContext(browser, baseURL);
    try {
      const settings = await marco.newPage();
      await settings.goto("/settings");
      const custom = settings.getByRole("region", { name: "Campi personalizzati dei contatti" });
      await custom.getByRole("button", { name: /Modifica JSON/ }).click();
      const textarea = custom.getByLabel("Schema dei campi dei contatti");
      const base = JSON.parse(await textarea.inputValue());
      const schema = {
        ...base,
        properties: { birthday: { type: "string", title: "Compleanno", maxLength: 10 } },
      };
      await textarea.fill(JSON.stringify(schema));
      await custom.getByRole("button", { name: "Pubblica campi dei contatti" }).click();
      await expect(custom.getByRole("status").filter({ hasText: "Salvato." })).toBeVisible();

      await custom.getByRole("button", { name: /Modifica JSON/ }).click();
      await textarea.fill(
        JSON.stringify({
          ...schema,
          properties: { birthday: { ...schema.properties.birthday, maxLength: 9 } },
        }),
      );
      await custom.getByRole("button", { name: "Pubblica campi dei contatti" }).click();
      await expect(custom.getByRole("alert")).toHaveText(
        "Aggiungi campi facoltativi e mantieni invariate le definizioni esistenti.",
      );

      if (giuliaState === undefined) throw new Error("Missing salesperson session fixture");
      await page.context().addCookies(giuliaState.cookies);
      await page.goto("/contacts");
      await page.getByRole("link", { name: "Anna", exact: true }).click();
      const fields = page.getByRole("region", { name: "Campi personalizzati" });
      const input = fields.getByLabel("Compleanno", { exact: true });
      const save = fields.getByRole("button", { name: "Salva campi" });
      for (const value of ["2000-05-08", "2001-06-09"]) {
        await input.fill(value);
        await save.click();
        await expect(fields.getByRole("status")).toHaveText("Salvato.");
        await expect(input).toHaveValue(value);
      }
      await page.getByRole("tab", { name: "Storico" }).click();
      const changed = page
        .getByTestId("history-entries")
        .locator("li")
        .filter({ hasText: "Compleanno" })
        .filter({ hasText: "2001-06-09" });
      await changed.getByRole("button", { name: "Annulla", exact: true }).click();
      await expect(page.getByText("Modifica annullata.", { exact: true })).toBeVisible();
      await page.getByRole("tab", { name: "Panoramica" }).click();
      await expect(input).toHaveValue("2000-05-08");
    } finally {
      await marco.close();
    }
  });

  test("publishes four private contact fields together and keeps a conflicting draft", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    try {
      const owner = await marco.newPage();
      const other = await marco.newPage();
      const refreshed = await marco.newPage();
      await owner.setViewportSize({ width: 390, height: 844 });
      for (const tab of [owner, other, refreshed])
        await tab.goto("/settings#contact-custom-settings");
      const kept = refreshed.getByLabel("Nome del campo", { exact: true });

      const editor = owner.locator("#contact-custom-settings");
      const preview = editor.getByRole("region", { name: "Anteprima del contatto" });
      const name = editor.getByLabel("Nome del campo", { exact: true });
      const publish = editor.getByRole("button", { name: "Pubblica campi dei contatti" });
      await expectAccessible(other, "the contact field editor on desktop");
      await kept.fill("Da conservare");
      await expect(refreshed.getByRole("region", { name: "Anteprima del contatto" })).toContainText(
        "Da conservare",
      );
      await other.getByLabel("Nome del campo", { exact: true }).fill("Bozza concorrente");
      const ownersOnly = editor.getByLabel("Solo titolari", { exact: true });
      await test.step("Back keeps the selected audience consistent with the preview", async () => {
        await ownersOnly.check();
        await expect(editor).toContainText("I colleghi non vedranno");
        await owner.goto("/contacts");
        await owner.goBack();
        await expect(editor).toContainText(
          (await ownersOnly.isChecked()) ? "I colleghi non vedranno" : "Tutti i nuovi campi",
        );
        await ownersOnly.check();
        await expect(editor).toContainText("I colleghi non vedranno");
      });
      await name.fill("Email");
      await expect(name).toHaveAttribute("aria-invalid", "true");
      await expect(publish).toBeDisabled();
      await name.fill("Misura privata");
      await preview.getByLabel("Misura privata").fill("Solo una prova");
      await preview.getByLabel("Misura privata").press("Enter");
      await expect(name).toHaveValue("Misura privata");
      await editor.getByRole("button", { name: "Vai all’anteprima" }).press("Enter");
      await expect(preview).toBeFocused();
      const menu = await owner.locator(".settings-index").boundingBox();
      const sample = await preview.boundingBox();
      if (!menu || !sample) throw new Error("Missing settings or preview");
      expect(sample.y).toBeGreaterThanOrEqual(menu.y + menu.height - 1);
      await preview.getByText("Collega", { exact: true }).click();
      await expect(preview).not.toContainText("Misura privata");
      await expect(preview.locator("input:not([type=radio]),select")).toHaveCount(0);
      await preview.getByText("Titolare", { exact: true }).click();
      for (const [label, kind] of [
        ["Quantità privata", "Numero"],
        ["Priorità privata", "Sì/no"],
        ["Tessuto privato", "Scelta"],
      ] as const) {
        await editor.getByRole("button", { name: "Aggiungi campo", exact: true }).press("Enter");
        await expect(name).toBeFocused();
        await name.fill(label);
        await editor.locator(".segmented").getByText(kind, { exact: true }).click();
      }
      const choices = editor.getByLabel("Voci, una per riga");
      await choices.fill("Lino\nlino");
      await expect(publish).toBeDisabled();
      await choices.fill("Lino\nCotone");
      await preview.getByLabel("Tessuto privato").selectOption("Lino");
      await expectAccessible(owner, "the four draft fields on a phone");
      if (!giuliaState) throw new Error("Missing salesperson session fixture");
      await page.context().addCookies(giuliaState.cookies);
      await page.goto("/contacts");
      const anna = await page.getByRole("link", { name: "Anna", exact: true }).getAttribute("href");
      if (!anna) throw new Error("Missing contact");
      const contact = await marco.newPage();
      await contact.goto(anna);
      const fields = contact.locator("#contact-custom-fields");
      await expect(fields).toContainText("Compleanno");
      await expect(fields).not.toContainText("Misura privata");
      const alert = editor.getByRole("alert");
      await test.step("a lost connection keeps the draft and its access", async () => {
        await owner.route("**/settings", (route) => route.abort(), { times: 1 });
        await publish.click();
        await expect(alert).toContainText("Prima di riprovare");
        await expect(alert).toBeFocused();
        await expect(choices).toHaveValue("Lino\nCotone");
        await expect(ownersOnly).toBeChecked();
      });
      await test.step("the server refuses a missing or inconsistent audience", async () => {
        for (const value of ["team", null]) {
          await editor.locator("form").evaluate((form, value) => {
            form.addEventListener(
              "formdata",
              (event) => {
                if (!(event instanceof FormDataEvent)) throw new Error("Missing form data");
                if (value === null) event.formData.delete("access");
                else event.formData.set("access", value);
              },
              { once: true },
            );
          }, value);
          const response = owner.waitForResponse(
            (response) => response.request().method() === "POST",
          );
          await publish.click();
          await response;
          await expect(alert).toContainText("Controlla chi");
          await expect(ownersOnly).toBeChecked();
        }
      });
      await test.step("a rejected edit and a second submission keep owner access", async () => {
        await editor.getByRole("button", { name: /Modifica JSON/ }).click();
        const raw = editor.getByLabel("Schema dei campi dei contatti");
        const valid = await raw.inputValue();
        await raw.fill(valid.replace("Misura privata", "Email"));
        await publish.click();
        await expect(alert).toContainText("Weft usa già questo nome");
        await expect(alert).toBeFocused();
        await expect(ownersOnly).toBeChecked();
        await raw.fill(valid);
        await editor.getByRole("button", { name: "Torna al modulo" }).click();
        await choices.press("ControlOrMeta+Enter");
        await expect(editor.getByText("Salvato.", { exact: true })).toBeFocused();
        await expect(name).toHaveValue("");
      });
      await other.getByRole("button", { name: "Pubblica campi dei contatti" }).click();
      await expect(other.locator("#contact-custom-settings").getByRole("alert")).toContainText(
        "bozza è ancora qui",
      );
      await expect(other.getByLabel("Nome del campo", { exact: true })).toHaveValue(
        "Bozza concorrente",
      );
      await other.getByRole("button", { name: "Svuota bozza" }).click();
      await expect(other.locator("#contact-custom-settings").getByRole("alert")).toHaveCount(0);
      const nextName = other.getByLabel("Nome del campo", { exact: true });
      await nextName.fill("Misura privata");
      await expect(nextName).toHaveAttribute("aria-invalid", "true");
      await nextName.fill("Altra bozza");
      await expect(
        other.getByRole("button", { name: "Pubblica campi dei contatti" }),
      ).toBeEnabled();

      // An unrelated settings action refreshes the schema without submitting the draft.
      await expect(kept).toHaveValue("Da conservare");
      const indexes = refreshed.locator("#contact-index-settings");
      await indexes
        .locator("select")
        .first()
        .evaluate((element) => element.setAttribute("disabled", ""));
      await indexes.getByRole("button", { name: "Crea indice per Compleanno" }).click();
      await expect(indexes.getByRole("alert")).toBeVisible();
      await expect(kept).toHaveValue("Da conservare");
      await expect(refreshed.locator("#contact-custom-settings").getByRole("alert")).toContainText(
        "bozza è ancora qui",
      );
      await contact.reload();
      for (const title of [
        "Misura privata",
        "Quantità privata",
        "Priorità privata",
        "Tessuto privato",
      ])
        await expect(fields).toContainText(title);
      await expect(fields).not.toContainText(/Solo una prova|Bozza concorrente/);
      // The preview's answers were never saved.
      await expect(fields.getByLabel("Misura privata", { exact: true })).toHaveValue("");
      await expect(fields.getByLabel("Tessuto privato", { exact: true })).toHaveValue("");
      await fields.getByLabel("Misura privata", { exact: true }).fill("Risposta privata");
      await fields.getByRole("button", { name: "Salva campi" }).click();
      await expect(fields.getByRole("status")).toHaveText("Salvato.");
      for (const path of [anna, "/settings", "/contacts"]) {
        const response = await page.goto(path);
        if (!response?.ok()) throw new Error("Missing colleague response");
        expect(/Misura privata|Risposta privata|Tessuto privato/.test(await response.text())).toBe(
          false,
        );
      }
    } finally {
      await marco.close();
    }
  });

  test("fills in, clears and discards the four kinds of field, and warns the second of two people", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    try {
      if (!giuliaState) throw new Error("Missing salesperson session fixture");
      await page.context().addCookies(giuliaState.cookies);
      await page.goto("/contacts");
      const anna = await page.getByRole("link", { name: "Anna", exact: true }).getAttribute("href");
      if (!anna) throw new Error("Missing contact");
      const owner = await marco.newPage();
      await owner.setViewportSize({ width: 390, height: 844 });
      await owner.goto(anna);
      const fields = owner.locator("#contact-custom-fields");
      const control = (label: string) => fields.getByLabel(label, { exact: true });
      const save = fields.getByRole("button", { name: "Salva campi" });
      const status = fields.getByRole("status");
      const text = control("Misura privata");
      const number = control("Quantità privata");
      const yesNo = control("Priorità privata");
      const choice = control("Tessuto privato");
      const birthday = control("Compleanno");

      await test.step("the keyboard saves zero, no and a choice, and they stay after a reload", async () => {
        await text.fill("Prova");
        await text.press("ControlOrMeta+Enter");
        await expect(status).toHaveText("Salvato.");
        await text.focus();
        await owner.keyboard.press("ControlOrMeta+A");
        await owner.keyboard.press("Delete");
        const blank = fields.getByRole("group", { name: "Misura privata senza caratteri" });
        await expect(blank.getByLabel("Testo vuoto", { exact: true })).toBeChecked();
        await number.fill("0");
        await yesNo.selectOption({ label: "No" });
        await choice.selectOption("Lino");
        await number.press("Enter");
        await expect(status).toHaveText("Salvato.");
        await expect(status).toBeFocused();
        await owner.reload();
        await expect(text).toHaveValue("");
        await expect(text).not.toHaveAttribute("placeholder");
        await expect(blank.getByLabel("Testo vuoto", { exact: true })).toBeChecked();
        await expect(number).toHaveValue("0");
        await expect(yesNo).toHaveValue("false");
        await expect(choice).toHaveValue('"Lino"');
        const history = owner.getByTestId("history-entries").locator("li");
        await owner.getByRole("tab", { name: "Storico" }).click();
        await expect(history.filter({ hasText: "Misura privata" }).first()).toContainText(
          "Testo vuoto",
        );
        await expect(history.filter({ hasText: "Quantità privata" }).first()).toContainText("0");
        await expect(history.filter({ hasText: "Priorità privata" }).first()).toContainText("No");
        await owner.getByRole("tab", { name: "Panoramica" }).click();
      });

      await test.step("a wrong number is explained next to it and keeps the other changes", async () => {
        await number.fill("1.000");
        await text.fill("Mano morbida");
        await yesNo.selectOption({ label: "Sì" });
        await save.click();
        await expect(number).toBeFocused();
        await expect(number).toHaveAttribute("aria-invalid", "true");
        await expect(fields).toContainText("Scrivi un numero senza separatore delle migliaia");
        await expect(text).toHaveValue("Mano morbida");
        await expect(yesNo).toHaveValue("true");
        await expectAccessible(owner, "a refused custom field on a phone");
        await fields.getByRole("button", { name: "Annulla modifiche" }).click();
        await expect(number).toHaveValue("0");
        await expect(text).toHaveValue("");
        await expect(yesNo).toHaveValue("false");
        await expect(save).toBeDisabled();
      });

      await test.step("clearing leaves no value, which is not an empty text", async () => {
        await number.fill("1000,50");
        await fields
          .getByRole("group", { name: "Misura privata senza caratteri" })
          .getByText("Non indicato", { exact: true })
          .click();
        await choice.selectOption("");
        await save.click();
        await expect(status).toHaveText("Salvato.");
        await owner.reload();
        await expect(number).toHaveValue("1000,5");
        await expect(text).toHaveAttribute("placeholder", "Non indicato");
        await expect(choice).toHaveValue("");
        await number.fill("");
        await yesNo.selectOption("");
        await save.click();
        await expect(status).toHaveText("Salvato.");
        await owner.reload();
        await expect(number).toHaveAttribute("placeholder", "Non indicato");
        await expect(yesNo).toHaveValue("");
      });

      await test.step("a lost connection keeps what was typed", async () => {
        await owner.route(`**${anna}`, (route) => route.abort(), { times: 1 });
        await text.fill("Mano morbida");
        await save.click();
        await expect(fields).toContainText("Non abbiamo ricevuto conferma");
        await expect(text).toHaveValue("Mano morbida");
        await save.click();
        await expect(status).toHaveText("Salvato.");
      });

      const theirs = page.locator("#contact-custom-fields");
      const shared = theirs.getByLabel("Compleanno", { exact: true });
      await test.step("the second of two people is warned before replacing a value", async () => {
        await page.goto(anna);
        await birthday.fill("2003-03-03");
        await shared.fill("2002-02-02");
        await theirs.getByRole("button", { name: "Salva campi" }).click();
        await expect(theirs.getByRole("status")).toHaveText("Salvato.");
        await save.click();
        await expect(fields).toContainText("Valore salvato: 2002-02-02");
        await expect(birthday).toHaveValue("2003-03-03");
        await expect(birthday).toBeFocused();
        await expectAccessible(owner, "a custom field changed by a colleague, on a phone");
        await page.reload();
        await expect(shared).toHaveValue("2002-02-02");
        await fields.getByRole("button", { name: "Tieni il mio" }).click();
        await save.click();
        await expect(status).toHaveText("Salvato.");
        await page.reload();
        await expect(shared).toHaveValue("2003-03-03");
        expect(await page.content()).not.toMatch(/Misura privata|Mano morbida|Tessuto privato/);
      });

      await test.step("the fields fit a zoomed page in both themes", async () => {
        await text.fill("Mano morbida e un testo lungo senza alcuna fine ".repeat(3));
        await number.fill("x");
        await number.press("Tab");
        await expect(number).toHaveAttribute("aria-invalid", "true");
        for (const colorScheme of ["light", "dark"] as const) {
          await owner.emulateMedia({ colorScheme });
          // 1280 pixels at a zoom of 400%.
          for (const width of [320, 1280]) {
            await owner.setViewportSize({ width, height: 844 });
            expect(
              await owner.evaluate(() => document.documentElement.scrollWidth - innerWidth),
            ).toBeLessThanOrEqual(0);
            await expectAccessible(owner, `custom fields, ${colorScheme}, ${width} px`);
          }
        }
      });
    } finally {
      await marco.close();
    }
  });

  test("demo: Marco builds a Codice cliente index, searches it and recovers from duplicates", async ({
    page,
    browser,
    baseURL,
  }) => {
    const marco = await ownerContext(browser, baseURL);
    const url = process.env.WEFT_DATABASE_URL;
    const company = process.env.WEFT_COMPANY_ID;
    if (!url || !company) throw new Error("Missing browser database settings");
    const roleUrl = new URL(url);
    roleUrl.password = "";
    roleUrl.username = JOBS_ROLE;
    const jobs = createPool(roleUrl.href, { role: JOBS_ROLE });
    roleUrl.username = INDEXER_ROLE;
    const indexer = createPool(roleUrl.href, { role: INDEXER_ROLE });
    try {
      const settings = await marco.newPage();
      await settings.goto("/settings");
      const custom = settings.getByRole("region", { name: "Campi personalizzati dei contatti" });
      const textarea = custom.getByLabel("Schema dei campi dei contatti");
      await settings.setViewportSize({ width: 390, height: 844 });
      await settings.getByRole("button", { name: /Vai a un.impostazione/ }).press("Enter");
      await settings
        .getByRole("link", { name: "Campi personalizzati dei contatti" })
        .press("Enter");
      await expect(custom).toBeFocused();
      await custom.getByRole("button", { name: /Modifica JSON/ }).press("Enter");
      await expect(textarea).toBeFocused();
      const base = JSON.parse(await textarea.inputValue());
      const bounds = await textarea.boundingBox();
      const navigation = await settings.locator(".shell__nav").boundingBox();
      if (!bounds || !navigation) throw new Error("Missing editor or navigation");
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(navigation.y);
      await textarea.fill("{");
      await expect(textarea).toHaveAttribute("aria-invalid", "true");
      await settings.setViewportSize({ width: 1280, height: 900 });
      await textarea.fill(
        JSON.stringify({
          ...base,
          properties: {
            ...base.properties,
            customer_code: { type: "string", title: "Codice cliente" },
          },
        }),
      );
      await expect(textarea).not.toHaveAttribute("aria-invalid", "true");
      await custom.getByRole("button", { name: "Pubblica campi dei contatti" }).click();
      await expect(custom.getByRole("status").filter({ hasText: "Salvato." })).toBeVisible();

      if (giuliaState === undefined) throw new Error("Missing salesperson session fixture");
      await page.context().addCookies(giuliaState.cookies);
      await page.goto("/contacts");
      const annaPath = await page
        .getByRole("link", { name: "Anna", exact: true })
        .getAttribute("href");
      if (annaPath === null) throw new Error("Missing contact path");

      const contacts = await marco.newPage();
      await contacts.goto("/contacts");
      const paoloPath = await contacts
        .getByRole("link", { name: "Paolo Bianchi", exact: true })
        .getAttribute("href");
      if (paoloPath === null) throw new Error("Missing contact path");

      const setCode = async (path: string, value: string, result = "Salvato.") => {
        await contacts.goto(path);
        const fields = contacts.getByRole("region", { name: "Campi personalizzati" });
        await fields.getByLabel("Codice cliente", { exact: true }).fill(value);
        await fields.getByRole("button", { name: "Salva campi" }).click();
        await expect(fields.getByText(result, { exact: true })).toBeVisible();
      };
      await setCode(annaPath, "C-01");
      await setCode(paoloPath, "C-01");

      const indexes = settings.getByRole("region", { name: "Indici dei campi personalizzati" });
      const code = indexes.getByRole("listitem").filter({ hasText: "Codice cliente" });
      const build = async (mode: string, result: string) => {
        await code.getByLabel("Tipo di indice per Codice cliente").selectOption(mode);
        await code.getByRole("button", { name: "Crea indice per Codice cliente" }).click();
        await expect(code.getByText(/In coda/)).toBeVisible();
        const pass = await runOnce(jobs, company, { indexer });
        expect(pass.finished).toBe(pass.claimed);
        await indexes.getByRole("link", { name: "Aggiorna lo stato degli indici" }).click();
        await expect(code.getByText(result, { exact: true })).toBeVisible();
      };

      await build("search", "Indice di ricerca attivo.");
      await build("unique", "Il campo contiene valori duplicati.");
      await expect(code.getByText("Indice di ricerca attivo.", { exact: true })).toBeVisible();

      const matches = async (value: string, expected: string[]) => {
        await contacts.goto("/contacts");
        await contacts.locator(".contacts__indexed > summary").click();
        const search = contacts.getByRole("region", { name: "Cerca in un campo indicizzato" });
        await search.getByLabel("Valore JSON esatto").fill(JSON.stringify(value));
        await search.getByRole("button", { name: "Cerca nel campo" }).click();
        const names = search.getByRole("list").getByRole("link");
        await expect(names).toHaveCount(expected.length);
        expect((await names.allTextContents()).sort()).toEqual(expected);
      };
      await matches("C-01", ["Anna", "Paolo Bianchi"]);
      await setCode(paoloPath, "C-02");
      await build("unique", "Indice univoco attivo.");
      await setCode(paoloPath, "C-01", "Questo valore è già riservato da un altro contatto.");
      await matches("C-02", ["Paolo Bianchi"]);
      await page.goto("/contacts");
      await expect(page.getByRole("region", { name: "Cerca in un campo indicizzato" })).toHaveCount(
        0,
      );
    } finally {
      await Promise.all([marco.close(), jobs.end(), indexer.end()]);
    }
  });

  test("saves the fields it can, and says what a lost access, a merge or an erasure took", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const runtimeUrl = process.env.WEFT_DATABASE_URL;
    const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    const company = process.env.WEFT_COMPANY_ID;
    if (!runtimeUrl || !businessUrl || !company || !giuliaState)
      throw new Error("Missing browser database settings");
    const marco = await ownerContext(browser, baseURL);
    const runtime = createPool(runtimeUrl);
    const business = createPool(businessUrl, { role: BUSINESS_ROLE });
    try {
      await page.context().addCookies(giuliaState.cookies);
      await page.goto("/contacts");
      const anna = await page.getByRole("link", { name: "Anna", exact: true }).getAttribute("href");
      const own = await marco.newPage();
      await own.goto("/contacts/new");
      const siteId = await own
        .locator('select[name="site"] option', { hasText: "Milano" })
        .first()
        .getAttribute("value");
      if (!anna || !siteId) throw new Error("Missing contact or site");
      const owner = await actorOf(runtime, company, own, EMAIL);
      const add = (name: string) =>
        createContact(business, company, owner, { kind: "person", name, siteId });
      const closed = await add("Scheda Chiusa");
      const kept = await add("Scheda Rimasta");
      const erased = await add("Scheda Cancellata");
      const write = async (contact: string, title: string, value: string) => {
        const field = (
          await readContactCustomFields(business, company, owner, contact)
        )?.fields.find(({ label }) => label === title);
        if (!field) throw new Error("Missing field");
        await setContactCustomValue(
          business,
          company,
          owner,
          contact,
          field.id,
          field.access,
          value,
        );
      };
      const on = (tab: Page) => {
        const fields = tab.locator("#contact-custom-fields");
        return {
          fields,
          control: (label: string) => fields.getByLabel(label, { exact: true }),
          save: fields.getByRole("button", { name: "Salva campi" }),
          status: fields.getByRole("status"),
        };
      };
      const { fields, control, save, status } = on(own);
      const text = control("Misura privata");
      const number = control("Quantità privata");
      const LEFT = "Alcune modifiche non sono state salvate: guarda gli avvisi accanto ai campi.";

      await test.step("an empty text is saved at once in a field without a value", async () => {
        await own.setViewportSize({ width: 390, height: 844 });
        await own.goto(`/contacts/${closed}`);
        const blank = fields.getByRole("group", { name: "Misura privata senza caratteri" });
        await expect(blank.getByLabel("Non indicato", { exact: true })).toBeChecked();
        await blank.getByLabel("Non indicato", { exact: true }).focus();
        await own.keyboard.press("ArrowRight");
        await expect(blank.getByLabel("Testo vuoto", { exact: true })).toBeChecked();
        await expectAccessible(own, "an empty text chosen on a phone");
        await save.click();
        await expect(status).toHaveText("Salvato.");
        await own.reload();
        await expect(blank.getByLabel("Testo vuoto", { exact: true })).toBeChecked();
      });

      await test.step("a conflict stays while the other fields are saved, and its spaces are visible", async () => {
        await text.fill("mia");
        await write(closed, "Misura privata", '"   "');
        await number.fill("4");
        await save.click();
        await expect(fields).toContainText("Valore salvato: ␣␣␣");
        await expect(fields).toContainText(LEFT);
        await number.fill("5");
        await save.click();
        await expect(text).toBeFocused();
        await expect(text).toHaveValue("mia");
        await expect(fields).toContainText("Valore salvato: ␣␣␣");
        await expectAccessible(own, "a conflict beside a saved field");
        await own.reload();
        await expect(number).toHaveValue("5");
        await expect(text).toHaveValue("   ");
        await own.getByRole("tab", { name: "Storico" }).click();
        await expect(
          own
            .getByTestId("history-entries")
            .locator("li")
            .filter({ hasText: "Misura privata" })
            .first()
            .getByRole("img", { name: "Spazi: 3" }),
        ).toBeVisible();
      });

      await test.step("more than one save can carry is split, never an error of the server", async () => {
        const settings = await readContactCustomSettings(business, company, owner);
        if (!settings) throw new Error("Missing field settings");
        const schema = JSON.parse(settings.schema);
        const titles = Array.from({ length: 5 }, (_, n) => `Lista ${n + 1}`);
        for (const [n, title] of titles.entries())
          schema.properties[`list_${n}`] = { type: "array", title, items: { type: "number" } };
        await publishContactFields(business, company, owner, JSON.stringify(schema), "owner");
        await own.goto(`/contacts/${closed}`);
        // Valid as one value each. A tab takes two bytes in the request.
        const raw = `[${"\t".repeat(125_000)}7]`;
        for (const title of titles) {
          await fields.getByText(`Modifica ${title}`, { exact: true }).click();
          await control(`Valore JSON di ${title}`).fill(raw);
        }
        const answers: number[] = [];
        own.on("response", (response) => {
          if (response.request().method() === "POST") answers.push(response.status());
        });
        await save.click();
        await expect(fields).toContainText(LEFT);
        await expect(fields.getByText("troppo grandi per un solo salvataggio")).toHaveCount(1);
        await save.click();
        await expect(status).toHaveText("Salvato.");
        expect(answers).toEqual([200, 200]);
        const saved = (await readContactCustomFields(business, company, owner, closed))?.fields;
        expect(
          saved?.filter(({ label }) => titles.includes(label)).map(({ value }) => value),
        ).toEqual(titles.map(() => "[7]"));
      });

      await test.step("a merge leads to the contact that is left, without the draft", async () => {
        // The document of the merged contact holds its saved value in a script.
        await write(closed, "Misura privata", '"Valore della scheda chiusa"');
        await own.reload();
        const held = () =>
          own.evaluate(() =>
            [...document.scripts].some((item) => item.text.includes("Valore della scheda chiusa")),
          );
        expect(await held()).toBe(true);
        await write(kept, "Misura privata", '"sua"');
        await text.fill("Bozza della scheda chiusa");
        await control("Compleanno").fill("2004-04-04");
        await mergeContacts(business, company, owner, kept, closed);
        await save.click();
        await expectAt(own, new RegExp(`/contacts/${kept}\\?done=joined$`));
        const notice = own.getByRole("status").filter({ hasText: "è stato unito a questo" });
        await expect(notice).toContainText("Scrivi di nuovo le modifiche che non avevi salvato");
        await expect(notice).toBeFocused();
        await expect(text).toHaveValue("sua");
        await expect(control("Compleanno")).toHaveValue("");
        await expect(save).toBeDisabled();
        await expect(fields.getByRole("alert")).toHaveCount(0);
        expect(await own.content()).not.toContain("Bozza della scheda chiusa");
        expect(await held()).toBe(false);
        await expectAccessible(own, "the contact that is left of a merge on a phone");
        await control("Compleanno").fill("2004-04-04");
        await save.click();
        await expect(status).toHaveText("Salvato.");
      });

      await test.step("an erased contact takes the draft with it, and the page says so", async () => {
        await own.goto(`/contacts/${erased}`);
        await text.fill("Bozza segreta");
        const other = await marco.newPage();
        await other.goto(`/contacts/${erased}`);
        await other.getByText("Dati personali", { exact: true }).click();
        await other.getByLabel("Confermo la cancellazione irreversibile", { exact: false }).check();
        await other.getByRole("button", { name: "Cancella i dati personali" }).click();
        await expectAt(other, /\/records\?erased=[\w.-]+#privacy$/);
        await other.close();
        await save.click();
        await expect(own.getByRole("main").getByRole("alert")).toHaveText(
          "Le tue modifiche non sono state salvate. Questo contatto non è più disponibile.",
        );
        await expectAccessible(own, "the page of an erased contact with a lost draft");
        expect(await own.content()).not.toContain("Bozza segreta");
      });

      await test.step("a lost access takes the field, its name and what was typed in it", async () => {
        const roles = await readRoles(business, company, owner);
        const giulia = await actorOf(runtime, company, page, GIULIA);
        const give = (...keys: string[]) =>
          setPersonRoles(
            business,
            company,
            owner,
            giulia.id,
            roles.filter(({ readyKey }) => keys.includes(readyKey ?? "")).map(({ id }) => id),
          );
        await write(anna.split("/").at(-1) ?? "", "Misura privata", '"Base riservata"');
        await give("sales", "owner");
        try {
          await page.goto(anna);
          const theirs = on(page);
          await theirs.control("Misura privata").press("End");
          await page.keyboard.type("!");
          await expect(theirs.control("Misura privata")).toHaveValue("Base riservata!");
          await theirs.control("Compleanno").fill("2005-05-05");
          await give("sales");
          await theirs.save.click();
          const lost = page.getByRole("alert").filter({ hasText: "il tuo accesso è cambiato" });
          await expect(lost).toBeFocused();
          await expect(theirs.control("Compleanno")).toHaveValue("2005-05-05");
          await expectAccessible(page, "a lost field");
          // The document that was opened with access still holds its first data in a script.
          await expect(page.getByRole("main")).not.toContainText(/Misura privata|Base riservata/);
          for (const input of await page.getByRole("main").getByRole("textbox").all())
            expect(await input.inputValue()).not.toContain("Base riservata");
          // It is about that save only.
          await theirs.control("Compleanno").fill("2006-06-06");
          await theirs.save.click();
          await expect(theirs.status).toHaveText("Salvato.");
          await expect(lost).toHaveCount(0);
        } finally {
          await give("sales");
        }
      });
    } finally {
      await Promise.allSettled([business.end(), runtime.end(), marco.close()]);
    }
  });

  test("demo: Giulia attaches a PDF to Anna, downloads it, and an oversized upload is refused", async ({
    browser,
    page,
  }) => {
    test.setTimeout(180_000);
    if (giuliaState === undefined) throw new Error("Missing salesperson session fixture");
    await page.context().addCookies(giuliaState.cookies);
    await page.goto("/contacts");
    await page.getByRole("link", { name: "Anna", exact: true }).click();
    await page.getByRole("tab", { name: /^File/ }).click();
    const files = page.getByRole("region", { name: "File" });
    const pdf = Buffer.from("%PDF-1.4\n% weft browser\n");
    await files.locator("#contact-file").setInputFiles({
      name: "scheda città.pdf",
      mimeType: "application/pdf",
      buffer: pdf,
    });
    await files.getByRole("button", { name: "Allega il file" }).click();
    await expect(files.getByText("Il file è stato allegato.", { exact: true })).toBeVisible();
    await files.getByRole("button", { name: "Crea un link di download" }).click();
    await expect(
      files.getByText("Il link di download è pronto. Copialo ora: non verrà mostrato di nuovo.", {
        exact: true,
      }),
    ).toBeVisible();
    // The link is shown once: its code does not come back into the address with a refresh.
    expect(await fragmentAfterRefresh(page)).toBe(false);
    await expect(files.getByRole("link", { name: "Link di download", exact: true })).toBeVisible();

    const contactUrl = page.url();
    const contactId = new URL(contactUrl).pathname.split("/").at(-1) ?? "";
    if (!/^[0-9a-f-]{36}$/.test(contactId)) throw new Error("the contact page has no id");
    const saved = await page.evaluate(() => {
      const link = document.querySelector("#files a");
      if (!(link instanceof HTMLAnchorElement) || link.href === "") return false;
      sessionStorage.setItem("weft-file-href", link.href);
      return true;
    });
    expect(saved).toBe(true);
    const readyForm = async () => {
      try {
        await page.waitForFunction(() => location.pathname === "/files/c");
        await expect(page.getByRole("button", { name: "Scarica", exact: true })).toBeEnabled();
      } catch {
        throw new Error("the download form did not become ready");
      }
    };
    const postedDownload = () =>
      page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/files/c/download" &&
          response.request().method() === "POST",
      );
    await page.getByRole("link", { name: "Link di download", exact: true }).click();
    await readyForm();
    expect(await fragmentAfterRefresh(page)).toBe(false);
    await readyForm();
    // The page of a supplier link opens without a session, and does not say if the file exists.
    const supplier = await browser.newContext({
      baseURL: new URL(contactUrl).origin,
      locale: "it-IT",
    });
    try {
      const shared = await supplier.newPage();
      await shared.goto(`/files/s?file=${contactId}#${"A".repeat(43)}`);
      await expect(shared.locator("[data-share-unavailable]")).toBeVisible();
      expect(await shared.evaluate(() => location.hash === "")).toBe(true);
      expect(await fragmentAfterRefresh(shared)).toBe(false);
      // The page of this download link needs a session. The page of sign-in, where it leads, takes
      // the code out of the address and says to open the link again.
      await shared.goto(`/files/c?contact=${contactId}&file=${contactId}#${"A".repeat(43)}`);
      expect(new URL(shared.url()).pathname).toBe("/sign-in");
      await expect
        .soft(shared.getByText("Accedi, poi apri di nuovo il link: Weft non lo conserva."))
        .toBeVisible();
      expect.soft(await shared.evaluate(() => location.hash === "")).toBe(true);
      expect(await fragmentAfterRefresh(shared)).toBe(false);
    } finally {
      await supplier.close();
    }
    const pendingDownload = postedDownload();
    const pendingFile = page.waitForEvent("download", { timeout: 15_000 }).catch(() => null);
    await page.getByRole("button", { name: "Scarica", exact: true }).click();
    const downloaded = await pendingDownload;
    if (downloaded.status() !== 200) {
      const type = downloaded.headers()["content-type"] ?? "";
      const kind = type.includes("pdf") ? "pdf" : type.startsWith("text/") ? "text" : "other";
      const posted = new URLSearchParams(downloaded.request().postData() ?? "");
      const lengthOf = (name: string) => String((posted.get(name) ?? "").length);
      throw new Error(
        `download status ${downloaded.status()} ${kind} fields ${lengthOf("contact")}.${lengthOf("file")}.${lengthOf("token")}`,
      );
    }
    const file = await pendingFile;
    if (file === null) throw new Error("download status 200 pdf missing");
    const stream = await file.createReadStream();
    if (stream === null) throw new Error("download status 200 pdf missing");
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(pdf);
    expect(downloaded.headers()["content-type"]).toBe("application/pdf");
    expect(downloaded.headers()["content-disposition"]).toBe(
      `attachment; filename="scheda citt_.pdf"; filename*=UTF-8''scheda%20citt%C3%A0.pdf`,
    );
    expect(downloaded.headers()["x-content-type-options"]).toBe("nosniff");

    if (marcoState === undefined) throw new Error("Missing owner session fixture");
    await page.context().clearCookies();
    await page.context().addCookies(marcoState.cookies);
    await page.goto(contactUrl);
    const ownerFiles = page.getByRole("region", { name: "File" });
    await ownerFiles.getByRole("button", { name: "Revoca il link" }).click();
    await expect(
      ownerFiles.getByText("Il link di download è stato revocato.", { exact: true }),
    ).toBeVisible();
    const opened = await page.evaluate(() => {
      const stored = sessionStorage.getItem("weft-file-href");
      if (stored === null || stored === "") return false;
      window.location.assign(stored);
      return true;
    });
    if (!opened) throw new Error("the download form did not become ready");
    await readyForm();
    const pendingRevoked = postedDownload();
    await page.getByRole("button", { name: "Scarica", exact: true }).click();
    const refused = await pendingRevoked;
    const absent = await page.request.post("/files/c/download", {
      headers: { origin: new URL(contactUrl).origin },
      form: {
        contact: contactId,
        file: "22222222-2222-4222-8222-222222222222",
        token: "A".repeat(43),
      },
    });
    const representation = async (response: {
      status(): number;
      headers(): Record<string, string>;
      body(): Promise<Buffer>;
    }) => {
      const headers = { ...response.headers() };
      for (const header of ["date", "connection", "keep-alive", "transfer-encoding"]) {
        delete headers[header];
      }
      return { status: response.status(), headers, body: await response.body() };
    };
    const missing = await representation(absent);
    expect(missing.status).toBe(404);
    expect(missing.body.toString("utf8")).toBe("Not found.");
    expect(await representation(refused)).toEqual(missing);

    const openedAgain = await page.evaluate(() => {
      const stored = sessionStorage.getItem("weft-file-href");
      if (stored === null || stored === "") return false;
      window.location.assign(stored);
      return true;
    });
    if (!openedAgain) throw new Error("the download form did not become ready");
    await readyForm();
    await page.context().clearCookies();
    const pendingSignedOut = postedDownload();
    await page.getByRole("button", { name: "Scarica", exact: true }).click();
    const signedOut = await pendingSignedOut;
    expect(await representation(signedOut)).toEqual(missing);

    await page.context().addCookies(giuliaState.cookies);
    await page.goto(contactUrl);
    const again = page.getByRole("region", { name: "File" });
    const big = Buffer.alloc(8_388_609);
    Buffer.from("%PDF-1.4\n").copy(big);
    await again.locator("#contact-file").setInputFiles({
      name: "grande.pdf",
      mimeType: "application/pdf",
      buffer: big,
    });
    await again.getByRole("button", { name: "Allega il file" }).click();
    await expect(
      again.getByText("Questo file è più grande di 8 MB.", { exact: true }),
    ).toBeVisible();

    const jar = await page.context().cookies();
    const cookie = jar.map((item) => `${item.name}=${item.value}`).join("; ");
    const paused = await pausedOversizedUpload(contactId, cookie);
    expect(paused.status).toBe(303);
    expect(paused.location.includes("fileError=file_big")).toBe(true);
  });

  test("demo: Marco assigns Luca a task on Paolo: Luca sees it in the bell, and gets one email only while email is on", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    await mailTextsFromWorker(LUCA);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    const marco = await ownerContext(browser, baseURL);
    try {
      const lucaPage = await luca.newPage();
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      await expect(
        lucaPage.getByRole("link", { name: "Notifiche, nessuna da leggere", exact: true }),
      ).toBeVisible();
      await lucaPage.goto("/notifications");
      const preferences = lucaPage.getByRole("region", { name: "Le tue preferenze" });
      const choices = preferences.locator("form").filter({ hasText: "Mi viene affidato" });
      await expect(choices.getByLabel("Mostra nella campanella")).toBeChecked();
      await expect(choices.getByLabel("Inviami un'email")).not.toBeChecked();

      // An empty bell distinguishes silence from a disabled channel. The
      // link to choices moves focus, without changing either preference.
      const list = lucaPage.getByRole("region", { name: "Le tue notifiche" });
      await expect(list.getByRole("link", { name: "Apri l’agenda" })).toBeVisible();
      await choices.getByLabel("Mostra nella campanella").uncheck();
      await choices.getByRole("button", { name: "Salva le preferenze" }).click();
      await expect(list).toContainText("La campanella è disattivata");
      await list.getByRole("link", { name: "Modifica preferenze" }).click();
      await expect(
        preferences.getByRole("heading", { name: "Le tue preferenze", exact: true }),
      ).toBeFocused();
      await choices.getByLabel("Mostra nella campanella").check();
      await choices.getByRole("button", { name: "Salva le preferenze" }).click();
      await expect(list.getByRole("link", { name: "Apri l’agenda" })).toBeVisible();

      const page = await marco.newPage();
      const assign = async (title: string) => {
        await page.goto("/contacts");
        await page.getByRole("link", { name: "Paolo Bianchi", exact: true }).click();
        await expectAt(page, CONTACT_PAGE);
        await page.getByRole("tab", { name: /^Attività/ }).click();
        await page.locator("summary").filter({ hasText: "Assegna compito" }).click();
        await page.getByLabel("Cerca per nome dell’assegnatario").fill("Luca");
        await page.getByRole("button", { name: "Cerca assegnatari" }).click();
        await expectAt(page, /\?assigneePrefix=Luca#activities$/);
        const task = page.getByRole("form", { name: "Assegna compito" });
        await task.getByLabel("Titolo").fill(title);
        await task.getByLabel("Assegnatario").selectOption({ label: "Luca" });
        await task.getByLabel("Scadenza").fill("2030-06-03T09:30");
        await task.getByRole("button", { name: "Assegna compito" }).click();
        await expectAt(page, /\?done=activity#activities$/);
      };

      // Email is off until Luca turns it on: the bell shows the task, no email is queued.
      await assign("Portare il listino");
      await lucaPage.goto("/");
      const bell = lucaPage.getByRole("link", { name: "Notifiche, 1 da leggere", exact: true });
      await expect(bell).toBeVisible();
      await bell.click();
      await expectAt(lucaPage, /\/notifications$/);
      await expect(list.locator("li")).toHaveCount(1);
      await expect(list).toContainText("Marco ti ha assegnato un compito.");
      await expect(list).not.toContainText("Paolo Bianchi");
      await expect(list).not.toContainText("Portare il listino");
      // Each action of a row is named with its text, its contact and its time,
      // for a screen reader.
      await expect(
        list.getByRole("button", {
          name: /^Segna come letta – Marco ti ha assegnato un compito. – \S/,
        }),
      ).toBeVisible();
      expect(await mailTextsFromWorker(LUCA), "no email while email is off").toEqual([]);

      // With email on, one email through the outbox: a link back, no value of the task.
      await choices.getByLabel("Inviami un'email").check();
      await choices.getByLabel("Lingua delle email").selectOption("it");
      await choices.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(lucaPage, /\/notifications\?done=saved$/);
      await expect(lucaPage.getByRole("status")).toHaveText("Preferenze salvate.");
      await assign("Chiamare il fornitore");
      const mails = await mailTextsFromWorker(LUCA);
      expect(mails.length, "one email through the outbox").toBe(1);
      const text = mails[0] ?? "";
      expect(text).toContain("In Weft ti è stato affidato un compito o un appuntamento.");
      for (const value of ["Chiamare", "fornitore", "Paolo", "Marco"]) {
        expect(text.includes(value), `the email holds no ${value}`).toBe(false);
      }
      const link = /https?:\/\/\S+\/notifications\/[0-9a-f-]{36}/.exec(text)?.[0];
      expect(link, "the email links to the notification").toBeDefined();
      const target = new URL(link ?? "/", ORIGIN).pathname;

      // Luca opens the link on another device, signed out: sign-in takes him
      // back to the notification, which opening (a POST) takes to the task.
      const away = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
      try {
        const awayPage = await away.newPage();
        await awayPage.goto(link ?? "/");
        await expectAt(awayPage, /\/sign-in$/);
        await awayPage.getByLabel("Email").fill(LUCA);
        await typeQuietly(awayPage.getByLabel("Password", { exact: true }), people.Luca);
        await awayPage.getByRole("button", { name: "Accedi" }).click();
        await expectAt(awayPage, new RegExp(`${target}$`));
        // The page of the link changes nothing: the notification is still unread.
        await expect(
          awayPage.getByRole("link", { name: "Notifiche, 2 da leggere", exact: true }),
        ).toBeVisible();
        // The same Open form, posted from another origin with Luca's cookies:
        // refused, and the notification stays unread.
        const openForm = awayPage
          .getByRole("button", { name: /^Apri – Marco ti ha assegnato un compito./ })
          .locator("xpath=ancestor::form");
        const fields = await openForm.evaluate((form) =>
          Object.fromEntries(
            [...new FormData(form as HTMLFormElement).entries()].map(([name, value]) => [
              name,
              String(value),
            ]),
          ),
        );
        expect(Object.keys(fields)).toContain("id");
        const forged = await away.request.post(target, {
          headers: { origin: "https://elsewhere.example" },
          multipart: fields,
          maxRedirects: 0,
        });
        expect(forged.status(), "a cross-origin Open is not followed").not.toBe(303);
        expect(forged.headers().location ?? "").not.toMatch(/\/contacts\//);
        await awayPage.reload();
        await expect(
          awayPage.getByRole("link", { name: "Notifiche, 2 da leggere", exact: true }),
        ).toBeVisible();
        await awayPage
          .getByRole("button", {
            name: /^Apri – Marco ti ha assegnato un compito. – \S/,
          })
          .click();
        await expectAt(awayPage, CONTACT_PAGE);
        await expect(
          awayPage.getByRole("heading", { name: "Paolo Bianchi", level: 1 }),
        ).toBeVisible();
        await expect(awayPage.getByText("Chiamare il fornitore").first()).toBeVisible();
        await expect(
          awayPage.getByRole("link", { name: "Notifiche, 1 da leggere", exact: true }),
        ).toBeVisible();
        // The destination was used up: the next sign-in goes home.
        expect(
          (await away.cookies()).some((cookie) => cookie.name === "weft-next"),
          "the destination is kept no longer",
        ).toBe(false);
      } finally {
        await away.close();
      }

      // With email off again, the bell still shows it and no email is queued.
      await lucaPage.goto("/notifications");
      await choices.getByLabel("Inviami un'email").uncheck();
      await choices.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(lucaPage, /\/notifications\?done=saved$/);
      await assign("Rivedere il preventivo");
      expect(await mailTextsFromWorker(LUCA), "no email once email is off").toEqual([]);
      await lucaPage.goto("/notifications");
      await expect(list.locator("li")).toHaveCount(3);
      await expect(list.locator("li").first()).not.toContainText("Rivedere il preventivo");
      await expect(
        lucaPage.getByRole("link", { name: "Notifiche, 2 da leggere", exact: true }),
      ).toBeVisible();
      await list.getByRole("button", { name: "Segna tutte come lette", exact: true }).click();
      await expectAt(lucaPage, /\/notifications\?done=all_read$/);
      await expect(
        lucaPage.getByRole("link", { name: "Notifiche, nessuna da leggere", exact: true }),
      ).toBeVisible();
    } finally {
      await marco.close();
      await luca.close();
    }
  });

  test("S60: record history distinguishes an imported contact from interactive edits", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const runtimeUrl = process.env.WEFT_DATABASE_URL;
    const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    const company = process.env.WEFT_COMPANY_ID;
    if (!runtimeUrl || !businessUrl || !company) {
      throw new Error(
        "WEFT_DATABASE_URL, WEFT_BUSINESS_DATABASE_URL and WEFT_COMPANY_ID must be set",
      );
    }

    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await marco.newPage();
      const errors = pageErrors(page);
      await page.goto("/contacts/new");
      const siteId = await page
        .locator('select[name="site"] option', { hasText: "Milano" })
        .first()
        .getAttribute("value");
      if (!siteId) throw new Error("missing Milano fixture site for S60");
      const rawCookie = await sessionToken(page);
      const token = rawCookie ? decodeURIComponent(rawCookie).split(".")[0] : undefined;
      if (!token) throw new Error("missing Marco session token for S60");

      const runtimePool = createPool(runtimeUrl);
      const businessPool = createPool(businessUrl, { role: BUSINESS_ROLE });
      let importedContactId = "";
      try {
        const fixture = await withCompany(runtimePool, company, async (client) => {
          const marcoRes = await client.query<{ id: string }>(
            "select id from weft_auth.users where email = $1 limit 1",
            [EMAIL],
          );
          const giuliaRes = await client.query<{ id: string }>(
            "select id from weft_auth.users where email = $1 limit 1",
            [GIULIA],
          );
          const marcoId = marcoRes.rows[0]?.id;
          const giuliaId = giuliaRes.rows[0]?.id;
          if (!marcoId || !giuliaId) return undefined;
          return { marcoId, giuliaId, siteId };
        });
        if (!fixture) throw new Error("missing fixture users for S60");

        const actor: PersonActor = {
          kind: "user",
          id: fixture.marcoId,
          credential: { kind: "web", session: token },
        };
        const session = await openImportSession(businessPool, company, actor, {
          source: "legacy_browser",
          adapterKind: "contacts",
          batchKey: "batch-browser-s60",
        });
        try {
          const customer = (await readContactStatuses(businessPool, company, actor)).find(
            (s) => s.type === "customer",
          );
          if (!customer) throw new Error("Missing customer status");
          const applied = await importContact(businessPool, company, actor, session, {
            statusId: customer.id,
            sourceTable: "contacts",
            sourceKey: "s60-browser-1",
            kind: "person",
            name: "Chiara Importata",
            source: "website",
            siteId: fixture.siteId,
            assigneeId: fixture.giuliaId,
            createdById: fixture.giuliaId,
            createdAt: "2024-03-15T10:30:00.000Z",
            email: "chiara.importata@example.test",
          });
          expect(applied.outcome).toBe("applied");
          importedContactId = applied.targetId;
        } finally {
          await closeImportSession(businessPool, company, actor, session, "completed");
        }

        const salesSession = await openImportSession(businessPool, company, actor, {
          source: "legacy_browser",
          adapterKind: "sales",
          batchKey: "revisions",
        });
        const sale = sampleSalesRevision(fixture.giuliaId, [importedContactId]);
        const first = await importSalesRevision(businessPool, company, actor, salesSession, {
          ...sale,
          sourceTable: "orders",
          sourceKey: "1",
        });
        if (first.outcome !== "applied") throw new Error("Missing first revision");
        await importSalesRevision(businessPool, company, actor, salesSession, {
          ...sale,
          previousId: first.targetId,
          sourceTable: "orders",
          sourceKey: "2",
          document: { ...sale.document, revision: 2, title: "Second shelf" },
        });
        await closeImportSession(businessPool, company, actor, salesSession, "completed");

        // The assignee downloads the historical bytes through the real form.
        const assets = await openImportSession(businessPool, company, actor, {
          source: "legacy_browser",
          adapterKind: "private_assets",
          batchKey: "originals",
        });
        const bytes = Buffer.alloc(8_650_752, 0x20);
        bytes.write("%PDF-1.4\n% historical original\n");
        const original = await importAsset(businessPool, company, actor, assets, {
          sourceTable: "originals",
          sourceKey: "sample",
          authorId: fixture.giuliaId,
          createdAt: "2024-03-15T10:30:00Z",
          subjects: [importedContactId],
          purpose: "operational",
          displayName: "original.pdf",
          bytes,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        await closeImportSession(businessPool, company, actor, assets, "completed");
        if (original.outcome !== "applied" || !giuliaState)
          throw new Error("Missing original fixture");
        for (const phone of [false, true]) {
          const context = await browser.newContext({
            baseURL: baseURL ?? ORIGIN,
            storageState: giuliaState,
            locale: phone ? "en-US" : "it-IT",
            hasTouch: phone,
            viewport: { width: phone ? 390 : 1440, height: 900 },
          });
          try {
            const downloadPage = await context.newPage();
            await downloadPage.goto("/vendite/quotes");
            const revisions = downloadPage
              .locator('a[href*="?history="]')
              .filter({ hasText: "ORD-2019/0031" });
            await expect(revisions).toHaveCount(2);
            if (phone) await revisions.first().tap();
            else await revisions.first().press("Enter");
            const preview = downloadPage.locator("[data-sales-preview]");
            await expect(preview).toContainText("Second shelf");
            if (phone) {
              await downloadPage.setViewportSize({ width: 820, height: 1100 });
              await downloadPage.locator('input[name="number"]').fill("ORD-2019/0031");
              await downloadPage.locator('input[name="number"]').press("Enter");
              await downloadPage.waitForURL(/number=ORD-2019%2F0031/);
              await expect(revisions).toHaveCount(2);
            }
            await revisions.last().click();
            await expect(preview).not.toContainText("Second shelf");
            await expect(preview).toContainText("A · Oak");
            await expect(preview).toContainText(/11[.,]02 EUR/);
            const copy = downloadPage.waitForEvent("download");
            await preview.locator("button").click();
            expect((await copy).suggestedFilename()).toBe("order-copy-r1.pdf");
            if (phone) await downloadPage.setViewportSize({ width: 390, height: 900 });
            const cookie = await sessionToken(downloadPage);
            const sessionKey = cookie ? decodeURIComponent(cookie).split(".")[0] : undefined;
            if (!sessionKey) throw new Error("Missing session");
            const assignee: PersonActor = {
              kind: "user",
              id: fixture.giuliaId,
              credential: { kind: "web", session: sessionKey },
            };
            const visit = async (seconds: number) => {
              const href = await issueAssetLink(
                businessPool,
                company,
                assignee,
                original.targetId,
                seconds,
              );
              if (!href) throw new Error("Missing link");
              await downloadPage.goto(href);
              const button = downloadPage.locator('form[action="/files/c/download"] button');
              await expect(button).toBeEnabled();
              expect(await downloadPage.evaluate(() => location.hash === "")).toBe(true);
              return button;
            };
            const button = await visit(300);
            const pending = downloadPage.waitForEvent("download");
            if (phone) await button.tap();
            else await button.press("Enter");
            const downloaded = await pending;
            expect((await readFile(await downloaded.path())).equals(bytes)).toBe(true);
            await downloadPage.reload();
            await expect(button).toBeDisabled();
            await downloadPage.goto("/contacts");
            const expired = await visit(1);
            await new Promise((resolve) => setTimeout(resolve, 1100));
            const response = downloadPage.waitForResponse(
              (r) => new URL(r.url()).pathname === "/files/c/download",
            );
            await expired.click();
            expect((await response).status()).toBe(404);
            // Response headers can arrive before Chromium commits the error page.
            await downloadPage.waitForURL("**/files/c/download", { waitUntil: "domcontentloaded" });
            await downloadPage.goBack({ waitUntil: "domcontentloaded" });
            await expect(button).toBeDisabled();
          } finally {
            await context.close();
          }
        }
      } finally {
        await businessPool.end();
        await runtimePool.end();
      }

      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(viewport);
        await page.goto(`/contacts/${importedContactId}`);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText("Chiara Importata");
        await expect(page.locator("#open-status .badge")).toHaveText("Cliente");
        await page.getByRole("tab", { name: "Storico" }).click();
        const history = page.getByTestId("history-entries");
        const importedRow = history.locator('li[data-imported="true"]');
        await expect(importedRow).toHaveCount(1);
        await expect(importedRow).toContainText("Contatto importato");
        await expect(importedRow).toContainText("Importato");
        await expect(importedRow).toContainText("Importazione storica (legacy_browser)");
        await expect(importedRow).toContainText("Autore originale: Giulia");
        await expect(importedRow).toContainText("2024");
        await expect(importedRow.getByRole("button", { name: "Annulla" })).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      }

      // Add an interactive note and confirm history shows both entries distinctly.
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole("tab", { name: "Panoramica" }).click();
      await page.getByLabel("Nuova nota").fill("Controllo post importazione");
      await page.getByRole("button", { name: "Aggiungi la nota" }).click();
      await expect(page.getByText("La nota è stata aggiunta.")).toBeVisible();
      await page.getByRole("tab", { name: "Storico" }).click();
      const history = page.getByTestId("history-entries");
      await expect(history.locator('li[data-imported="true"]')).toHaveCount(1);
      const noteRow = history.locator("li:not([data-imported])").filter({
        hasText: "Nota aggiunta",
      });
      await expect(noteRow).toHaveCount(1);
      await expect(noteRow).toContainText("Marco");

      // Verify English import labels in a separate English browser context.
      const enContext = await browser.newContext({
        ...(baseURL !== undefined ? { baseURL } : {}),
        locale: "en-US",
      });
      try {
        await enContext.addCookies(
          (await marco.cookies()).filter((cookie) => cookie.name !== "weft_locale"),
        );
        const enPage = await enContext.newPage();
        const enErrors = pageErrors(enPage);
        await enPage.goto(`/contacts/${importedContactId}`);
        await expect(enPage.locator("#open-status .badge")).toHaveText("Customer");
        await enPage.getByRole("tab", { name: "History" }).click();
        const enImported = enPage
          .getByTestId("history-entries")
          .locator('li[data-imported="true"]');
        await expect(enImported).toContainText("Contact imported");
        await expect(enImported).toContainText("Imported");
        await expect(enImported).toContainText("Historical import (legacy_browser)");
        await expect(enImported).toContainText("Original author: Giulia");
        await expect(enImported).toContainText("2024");
        expectNoPageErrors(enErrors);
      } finally {
        await enContext.close();
      }
      expectNoPageErrors(errors);
    } finally {
      await marco.close();
    }
  });

  test("S64: imported bcrypt credential signs in, enrols TOTP, locks out, and resets password", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const runtimeUrl = process.env.WEFT_DATABASE_URL;
    const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    const company = process.env.WEFT_COMPANY_ID;
    const authSecret = process.env.WEFT_AUTH_SECRET;
    if (!runtimeUrl || !businessUrl || !company || !authSecret) {
      throw new Error(
        "WEFT_DATABASE_URL, WEFT_BUSINESS_DATABASE_URL, WEFT_COMPANY_ID and WEFT_AUTH_SECRET must be set",
      );
    }

    const legacyEmail = "elena.s64@example.test";
    const legacyPassword = `LegacyS64-${randomBytes(8).toString("hex")}`;
    const resetNewPassword = `ResetS64-${randomBytes(8).toString("hex")}`;

    const marco = await ownerContext(browser, baseURL);
    const elenaContext = await browser.newContext({
      ...(baseURL !== undefined ? { baseURL } : {}),
      locale: "it-IT",
    });
    const stub = await startSmtpStub();
    try {
      const ownerPage = await marco.newPage();
      const ownerErrors = pageErrors(ownerPage);
      await ownerPage.goto("/contacts/new");
      const siteId = await ownerPage
        .locator('select[name="site"] option', { hasText: "Milano" })
        .first()
        .getAttribute("value");
      if (!siteId) throw new Error("missing Milano fixture site for S64");
      const rawCookie = await sessionToken(ownerPage);
      const token = rawCookie ? decodeURIComponent(rawCookie).split(".")[0] : undefined;
      if (!token) throw new Error("missing Marco session token for S64");

      const runtimePool = createPool(runtimeUrl);
      const businessPool = createPool(businessUrl, { role: BUSINESS_ROLE });
      const jobsUrlObj = new URL(runtimeUrl);
      jobsUrlObj.username = JOBS_ROLE;
      jobsUrlObj.password = "";
      const jobsPool = createPool(jobsUrlObj.href, { role: JOBS_ROLE });

      let elenaId = "";
      try {
        const marcoRes = await runtimePool.query<{ id: string }>(
          "select id from weft_auth.users where email = $1 limit 1",
          [EMAIL],
        );
        const marcoId = marcoRes.rows[0]?.id;
        if (!marcoId) throw new Error("missing Marco fixture user for S64");
        const actor: PersonActor = {
          kind: "user",
          id: marcoId,
          credential: { kind: "web", session: token },
        };
        const roles = await readRoles(businessPool, company, actor);
        const siteManagerRole = roles.find((r) => r.readyKey === "site_manager");
        if (!siteManagerRole) throw new Error("missing site_manager role for S64");

        elenaId = await createPerson(
          businessPool,
          company,
          actor,
          { name: "Elena S64", email: legacyEmail },
          async () => "placeholder-pending-import",
        );
        await setPersonRoles(businessPool, company, actor, elenaId, [siteManagerRole.id]);
        await setPersonSites(businessPool, company, actor, elenaId, [siteId]);

        const bcryptHash = await hashBcryptForTest(legacyPassword);
        const session = await openImportSession(businessPool, company, actor, {
          source: "legacy_browser_s64",
          adapterKind: "credentials",
          batchKey: "batch-browser-s64",
        });
        try {
          const imported = await importUserPasswordHash(businessPool, company, actor, session, {
            sourceTable: "users",
            sourceKey: "s64-elena",
            userId: elenaId,
            passwordHash: bcryptHash,
          });
          expect(imported.outcome).toBe("applied");
        } finally {
          await closeImportSession(businessPool, company, actor, session, "completed");
        }

        // 1. Sign in with the imported bcrypt password -> upgrades atomically to scrypt & lands on TOTP enrolment.
        const page = await elenaContext.newPage();
        const errors = pageErrors(page);
        const masked = nothingMasked();
        await maskSecrets(page, masked);

        await signInAs(page, legacyEmail, legacyPassword);
        await expectAt(page, /\/two-factor$/);
        await expect(page.getByRole("heading", { level: 2, name: /Aggiungi Weft/ })).toBeVisible();
        expect(masked.keys.length, "keys masked").toBe(1);
        expect(await secretsInBrowser(page, masked), "secrets in browser").toBe(0);

        const upgradedRow = await runtimePool.query<{ password: string }>(
          "select password from weft_auth.accounts where user_id = $1 and provider_id = 'credential'",
          [elenaId],
        );
        expect(isNativeScryptHash(upgradedRow.rows[0]?.password)).toBe(true);

        // 2. Enrol TOTP code and reach the home page.
        const totpSecret = secretOfKey(masked.keys[0] ?? "");
        let step = totpStep(Date.now());
        await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(totpSecret, step));
        await page.getByRole("button", { name: "Attiva l'accesso in due passaggi" }).click();
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(
          "I tuoi codici di riserva",
        );
        expect(masked.codes.length, "recovery codes masked").toBe(10);
        await page.getByRole("link", { name: "Li ho conservati: continua su Weft" }).click();
        await expectAt(page, /\/$/);

        // 3. Lockout: 5 wrong passwords lock Elena; even the right password is refused until Marco unlocks her.
        await elenaContext.clearCookies();
        for (let i = 0; i < 5; i++) {
          await signInAs(page, legacyEmail, `wrong-password-${i}`);
          await expectAt(page, /\/sign-in\?error=credentials$/);
        }
        await signInAs(page, legacyEmail, legacyPassword);
        await expectAt(page, /\/sign-in\?error=credentials$/);

        // Marco unlocks Elena from Settings.
        await ownerPage.goto("/settings");
        const unlockRow = ownerPage.locator("li").filter({ hasText: legacyEmail });
        await unlockRow.getByRole("button", { name: "Sblocca" }).click();
        await expectAt(ownerPage, /\/settings\?lockout=unlocked(#lockout)?$/);

        // 4. Password reset via /forgot-password -> worker + local SMTP stub -> /reset-password -> sign in + TOTP.
        await page.goto("/forgot-password");
        await page.getByLabel("Email").fill(legacyEmail);
        await page.getByRole("button", { name: "Manda il link" }).click();
        await expect(page.getByRole("status")).toContainText("il link sta arrivando");

        const worker = mailSetup(
          {
            host: stub.host,
            port: stub.port,
            user: stub.user,
            password: stub.password,
            from: "noreply@example.test",
            allowList: [legacyEmail],
            security: "local",
          },
          authSecret,
        );
        for (;;) {
          const pass = await runOnce(jobsPool, company, {
            handlers: worker.handlers,
            owner: "browser-s64-worker",
          });
          if (pass.claimed === null) break;
        }
        await deliverPendingEffects(jobsPool, company, worker.deliver);
        const resetBody = stub.received
          .map((m) => mailText(m))
          .find((text) => text.includes("#token=wpr_"));
        const linkMatch = /https?:\/\/[^\s]+#token=wpr_[A-Za-z0-9_-]{43}/.exec(resetBody ?? "");
        expect(linkMatch !== null).toBe(true);
        const resetUrl = linkMatch?.[0] as string;

        await page.evaluate((url) => {
          window.location.href = url;
        }, resetUrl);
        await page.waitForFunction(
          () => window.location.pathname === "/reset-password" && window.location.hash === "",
        );
        await typeQuietly(page.getByLabel("Nuova password", { exact: true }), resetNewPassword);
        await typeQuietly(page.getByLabel("Ripeti la nuova password"), resetNewPassword);
        await page.getByRole("button", { name: "Cambia la password" }).click();
        await expectAt(page, /\/sign-in\?reset=done$/);

        // Old password is refused; new password + TOTP succeeds.
        await signInAs(page, legacyEmail, legacyPassword);
        await expectAt(page, /\/sign-in\?error=credentials$/);

        await signInAs(page, legacyEmail, resetNewPassword);
        await expectAt(page, /\/two-factor$/);
        step = await nextAppStep(page, step);
        await typeQuietly(page.getByLabel("Codice dell'app"), totpCode(totpSecret, step));
        await page.getByRole("button", { name: "Continua" }).click();
        await expectAt(page, /\/$/);

        expectNoPageErrors(errors);
        expectNoPageErrors(ownerErrors);
      } finally {
        await jobsPool.end();
        await businessPool.end();
        await runtimePool.end();
      }
    } finally {
      await stub.stop();
      await elenaContext.close();
      await marco.close();
    }
  });
});

// The demo of S24b, after the demos above: Marco, Giulia (sales, Milano, with
// the code of an app) and Luca (sales, Torino) exist, and Anna is on Giulia's
// list. Only a role that updates the company theme changes it: the ready owner
// role. Marco gives Giulia that role too; she applies the ready theme "Caldo"
// from Settings → Company appearance, and Luca, in his own session, sees it at
// his next page. A colour that fails the contrast check cannot be applied: the
// editor keeps Apply off, and the server refuses it when the form is sent
// anyway. Luca switches his own colours to dark; nobody else's change.
test.describe("appearance in a real browser", () => {
  test.use({ locale: "it-IT" });

  /** The value of a token on the root element, as the browser computes it. */
  const token = (page: Page, name: string) =>
    page.evaluate(
      (property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(),
      name,
    );

  test("demo: Giulia applies Caldo and Luca's session sees it; a colour that fails the contrast check cannot be applied", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const marco = await ownerContext(browser, baseURL);
    const giulia = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      // Before: Weft's default, Indigo, for everyone; Luca may not change it.
      const lucaPage = await luca.newPage();
      const lucaErrors = pageErrors(lucaPage);
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      expect(await token(lucaPage, "--accent-default")).toBe("#4f5bd5");
      await lucaPage.setViewportSize({ width: 1280, height: 900 });
      const rail = lucaPage.locator(".shell__header");
      const initialInk = await rail.evaluate((item) => getComputedStyle(item).backgroundColor);
      const warp = rail.locator(".loom__core");
      await expect(warp).toBeVisible();
      const initialWarp = await warp.evaluate((item) => getComputedStyle(item).backgroundColor);
      await lucaPage.goto("/settings/appearance");
      await expect(
        lucaPage.getByText("L'aspetto dell'azienda lo sceglie una persona il cui ruolo"),
      ).toBeVisible();
      await expect(lucaPage.getByRole("button", { name: "Applica…" })).toHaveCount(0);

      // Marco gives Giulia the owner role as well.
      const marcoPage = await marco.newPage();
      await marcoPage.goto("/settings");
      const team = marcoPage.locator("section", {
        has: marcoPage.getByRole("heading", { name: "Squadra" }),
      });
      const person = team.locator("li[data-person]").filter({ hasText: "Giulia" });
      await person.getByLabel("Titolare", { exact: true }).check();
      await person.getByRole("button", { name: "Salva i ruoli" }).click();
      await expectAt(marcoPage, /\/settings\?done=roles(#team)?$/);

      const page = await giulia.newPage();
      const errors = pageErrors(page);
      await signInGiulia(page);
      await page.goto("/settings");
      await page.getByRole("link", { name: "Aspetto dell'azienda" }).click();
      await expectAt(page, /\/settings\/appearance$/);
      await expect(
        page.getByRole("heading", { name: "Aspetto dell'azienda", level: 1 }),
      ).toBeVisible();
      await expectAccessible(page, "the theme editor, light");

      // The ready theme Caldo, previewed only on the editor's own element.
      const previewRail = page.locator('[data-theme="preview"] .preview__side');
      const savedInk = await previewRail.evaluate((node) => getComputedStyle(node).backgroundColor);
      const liveRail = page.locator(".shell__header");
      await expect(liveRail).toHaveCSS("background-color", savedInk);
      const modeChoice = page.getByRole("group", { name: "Colori dell'anteprima" });
      await modeChoice.getByText("Scuro", { exact: true }).click();
      await expect(previewRail).not.toHaveCSS("background-color", savedInk);
      await expect(liveRail).toHaveCSS("background-color", savedInk);
      await modeChoice.getByText("Chiaro", { exact: true }).click();
      await expect(previewRail).toHaveCSS("background-color", savedInk);
      await page.getByRole("button", { name: "Caldo" }).click();
      await expect(page.getByRole("button", { name: "Caldo" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      const preview = page.locator('[data-theme="preview"]');
      await expect(preview).toHaveAttribute("style", /--radius-base:\s*10px/);
      await expect(previewRail).not.toHaveCSS("background-color", savedInk);
      await expect(previewRail.locator(".preview__nav--on")).toHaveCSS("border-radius", "10px");
      await expect(previewRail).toHaveCSS("font-family", /Nunito/);
      await expect(liveRail).toHaveCSS("background-color", savedInk);
      const compare = page.getByRole("button", { name: "Vedi tema salvato" });
      const knob = page.locator(".theme__compare .switch-track");
      const position = () => knob.evaluate((el) => getComputedStyle(el, "::before").transform);
      await expect(knob).toHaveCSS("width", "38px");
      await expect(knob).toHaveCSS("height", "22px");
      expect(await position()).toBe("none");
      await compare.click();
      await expect.poll(position).toBe("matrix(1, 0, 0, 1, 16, 0)");
      await expect(previewRail).toHaveCSS("background-color", savedInk);
      await expect(preview).toHaveAttribute("style", /--radius-base:\s*6px/);
      await page.keyboard.press("v");
      await expect(preview).toHaveAttribute("style", /--radius-base:\s*10px/);
      await expect(compare).toHaveAttribute("aria-pressed", "false");
      await expect.poll(position).toBe("none");
      expect(await token(page, "--accent-default")).toBe("#4f5bd5");
      await expect(
        page.getByRole("status").filter({ hasText: "Modifiche non applicate: 4" }),
      ).toBeVisible();

      // The confirmation: old → new, the check, who sees it.
      await page.getByRole("button", { name: "Applica…" }).click();
      const confirm = page.getByRole("dialog", { name: "Applicare il nuovo aspetto?" });
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText(
        "Colore delle azioni: #4F5BD5 · Automatico → #B4532A · Automatico",
      );
      await expect(confirm).toContainText("Carattere: Inter → Nunito");
      await expect(confirm).toContainText("Angoli: 6 px → 10 px");
      await expect(confirm).toContainText("ogni coppia passa");
      await confirm.getByRole("button", { name: "Applica a tutti" }).click();
      await expectAt(page, /\/settings\/appearance\?theme=applied$/);
      await expect(
        page.getByRole("status").filter({ hasText: "Il nuovo aspetto è applicato per tutti." }),
      ).toBeVisible();
      const warm = themeVariables(PRESETS.warm);
      expect(await token(page, "--accent-default")).toBe(warm["--theme-default-light"]);
      // The change is in the history, with Giulia's name, and can be undone there.
      const history = page.getByRole("region", { name: "Cronologia della scheda" });
      await expect(history.getByTestId("history-entries").locator("li").first()).toContainText(
        "Aspetto dell'azienda cambiato · Giulia",
      );

      // Luca's own session sees it at his next page: colour, corners, font.
      await lucaPage.goto("/contacts");
      expect(await token(lucaPage, "--accent-default")).toBe(warm["--theme-default-light"]);
      expect(await token(lucaPage, "--radius-sm")).toBe("10px");
      await expect(rail).not.toHaveCSS("background-color", initialInk);
      await expect(warp).toBeVisible();
      await expect(warp).not.toHaveCSS("background-color", initialWarp);
      await expect(warp).toHaveCSS(
        "background-color",
        await rail.locator(".logo__mark").evaluate((mark) => getComputedStyle(mark).fill),
      );
      const current = rail.locator('.shell__link[aria-current="page"]');
      await expect(current).toHaveCSS("border-radius", "10px");
      await expect(current).toHaveCSS("font-size", "15.5px");
      await expect(current).toHaveCSS("font-family", /Nunito/);
      expect(await lucaPage.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain(
        "Nunito",
      );

      // The public swatches and the native picker use the same draft and validator.
      await page.locator("summary", { hasText: "Colore delle azioni" }).click();
      const hex = page.getByLabel("Codice del colore");
      const picker = page.getByLabel("Colore personalizzato");
      await page.getByRole("button", { name: "Arancione #FF9558" }).press("Space");
      await expect(hex).toHaveValue("#FF9558");
      await expect(picker).toHaveValue("#ff9558");
      await expect(page.getByTestId("contrast-warning")).toBeVisible();
      await expect(page.getByRole("button", { name: "Applica…" })).toBeDisabled();
      await picker.fill("#10786a");
      await expect(hex).toHaveValue("#10786A");
      await expect(page.getByRole("button", { name: "Verde petrolio #10786A" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(page.getByRole("button", { name: "Applica…" })).toBeEnabled();

      // A yellow that fails the contrast check: the warning and its proposals; Apply stays off.
      await hex.fill("#FFD60A");
      const warning = page.getByTestId("contrast-warning");
      await expect(warning).toBeVisible();
      await expect(warning).toContainText("Questo colore non è abbastanza leggibile.");
      await expect(warning.getByRole("button", { name: /^Usa #/ }).first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Applica…" })).toBeDisabled();
      await page.keyboard.press("ControlOrMeta+Enter");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      // Sent anyway, the server refuses it with the same rule, and nothing changes.
      await page.evaluate(() => {
        const accent = document.querySelector<HTMLInputElement>('dialog form input[name="accent"]');
        const dialog = accent?.closest("dialog");
        for (const button of dialog?.querySelectorAll("button") ?? []) button.disabled = false;
        dialog?.showModal();
      });
      await page.getByRole("dialog").getByRole("button", { name: "Applica a tutti" }).click();
      await expectAt(page, /\/settings\/appearance\?theme=contrast$/);
      await expect(
        page.getByRole("alert").filter({ hasText: "non passa il controllo del contrasto" }),
      ).toBeVisible();
      await lucaPage.reload();
      expect(await token(lucaPage, "--accent-default")).toBe(warm["--theme-default-light"]);

      // A proposal passes: the editor offers Apply again.
      await page.locator("summary", { hasText: "Colore delle azioni" }).click();
      await page.getByLabel("Codice del colore").fill("#FFD60A");
      await page
        .getByTestId("contrast-warning")
        .getByRole("button", { name: /^Usa #/ })
        .first()
        .click();
      await expect(page.getByTestId("contrast-warning")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Applica…" })).toBeEnabled();

      expectNoPageErrors(errors);
      expectNoPageErrors(lucaErrors);
    } finally {
      await giulia.close();
      await luca.close();
      await marco.close();
    }
  });

  test("demo: Luca switches to dark: his pages are dark from the first paint, the others' are not", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await luca.newPage();
      const errors = pageErrors(page);
      await signInAs(page, LUCA, people.Luca);
      await expectAt(page, /\/$/);
      // System by default: the browser's light scheme, then its dark one, at once.
      await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      await page.emulateMedia({ colorScheme: "light" });

      await page.goto("/settings");
      const preferences = page.getByRole("region", { name: "Colori e tastiera" });
      await preferences.getByLabel("Scuro").check();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(page, /\/settings\?preferences=saved#settings-preferences$/);
      await expect(
        page.getByRole("status").filter({ hasText: "Preferenze salvate." }),
      ).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      // The server writes it: dark before any script runs, so no light flash.
      const html = await (await page.request.get("/contacts")).text();
      expect(html).toMatch(/<html[^>]* data-mode="dark"/);
      // His choice wins over the system's.
      await page.goto("/contacts");
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      expect(await token(page, "--bg-surface")).toBe("#191b2f");

      // Marco's pages keep his own choice (the system's, light here).
      const marcoPage = await marco.newPage();
      await marcoPage.goto("/contacts");
      await expect(marcoPage.locator("html")).toHaveAttribute("data-mode", "light");
      expectNoPageErrors(errors);
    } finally {
      await luca.close();
      await marco.close();
    }
  });

  test("single-key shortcuts work outside text fields and only while on; ⌘K stays on", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      const page = await luca.newPage();
      const errors = pageErrors(page);
      await signInAs(page, LUCA, people.Luca);
      await expectAt(page, /\/$/);
      await page.waitForLoadState("networkidle");
      const compact = page.getByRole("button", { name: "Navigazione compatta" });
      const menu = page.getByRole("navigation", { name: "Menu principale" });
      await compact.press("Space");
      await expect(compact).toHaveAttribute("aria-pressed", "true");
      await expect(menu.getByRole("link", { name: "Contatti" })).toBeVisible();
      const contactsLink = menu.getByRole("link", { name: "Contatti" });
      await contactsLink.focus();
      const label = () =>
        contactsLink.evaluate((item) => getComputedStyle(item, "::after").content);
      await expect.poll(label).toBe('"Contatti"');
      expect(
        await contactsLink.evaluate((item) => {
          const box = item.getBoundingClientRect();
          return document.elementFromPoint(box.right + 75, box.top + box.height / 2) === item;
        }),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect.poll(label).toBe("none");
      await expect(contactsLink).toBeFocused();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await expect.poll(label).toBe('"Contatti"');
      await expectAccessible(page, "compact navigation");
      await page.keyboard.press("g");
      await page.keyboard.press("c");
      await expectAt(page, /\/contacts$/);
      await expect(compact).toHaveAttribute("aria-pressed", "true");
      await expect(menu.getByRole("link", { name: "Contatti" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await page.reload();
      await expect(compact).toHaveAttribute("aria-pressed", "true");
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(compact).toBeHidden();
      await expect(menu).toBeInViewport();
      await expect(menu.getByRole("link", { name: "Home", exact: true })).toBeVisible();
      await expect(page.locator(".shell__help")).toBeHidden();
      const create = page.locator('.room__header a[href="/contacts/new"]');
      await expect(create).toBeInViewport();
      await expect(create).not.toHaveCSS("position", "fixed");
      await page.setViewportSize({ width: 1280, height: 900 });
      await compact.press("Enter");
      await expect(compact).toHaveAttribute("aria-pressed", "false");
      await page.reload();
      await page.waitForLoadState("networkidle");
      await expect(compact).toHaveAttribute("aria-pressed", "false");
      // In a text field the keys are typed, not shortcuts.
      const search = page.locator("form.contacts__filters input").first();
      await search.focus();
      await page.keyboard.type("gc");
      await expect(search).toHaveValue("gc");
      await expectAt(page, /\/contacts$/);
      await search.fill("");
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await page.keyboard.press("?");
      const help = page.getByRole("dialog", { name: "Scorciatoie da tastiera" });
      await expect(help).toBeVisible();
      const originalViewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 480 });
      const closeHelp = help.getByRole("button", { name: "Chiudi" });
      await expect(closeHelp).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Tab");
      const keys = help.locator("dl");
      await expect(keys).toBeFocused();
      await page.keyboard.press("End");
      await expect(keys.locator("dd").last()).toBeInViewport({ ratio: 1 });
      await expect(closeHelp).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(help).toBeHidden();
      if (originalViewport) await page.setViewportSize(originalViewport);

      // Off in his preferences: letters do nothing, the command bar still opens.
      await page.goto("/settings");
      const preferences = page.getByRole("region", { name: "Colori e tastiera" });
      await preferences.getByLabel("Scorciatoie a un tasto").uncheck();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(page, /\/settings\?preferences=saved#settings-preferences$/);
      await expect(page.locator("html")).toHaveAttribute("data-shortcuts", "off");
      await page.locator("body").click({ position: { x: 1, y: 1 } });
      await page.keyboard.press("g");
      await page.keyboard.press("a");
      await expect(preferences).toBeVisible();
      await expect(preferences.getByLabel("Scorciatoie a un tasto")).not.toBeChecked();
      await expectAt(page, /\/settings\?preferences=saved#settings-preferences$/);
      await page.keyboard.press("ControlOrMeta+k");
      const bar = page.getByRole("dialog", { name: "Cerca o salta" });
      await expect(bar).toBeVisible();
      await bar.getByRole("combobox").fill("agenda");
      await page.keyboard.press("Enter");
      await expectAt(page, /\/agenda$/);

      // Escape dismisses a selection even when X and the other letters are off.
      await page.goto("/contacts");
      await expect(page.locator("html")).toHaveAttribute("data-shortcuts", "off");
      await expect(page.getByRole("button", { name: "Filtri", exact: true })).toBeEnabled();
      const selection = page.getByRole("checkbox", { name: "Seleziona Anna", exact: true });
      await selection.check();
      const cancel = page.getByRole("button", { name: "Annulla la selezione" });
      await expect(cancel).toBeVisible();
      await selection.press("x");
      await expect(selection).toBeChecked();
      await selection.press("Escape");
      await expect(cancel).toBeHidden();
      await expect(selection).not.toBeChecked();

      // On again, for the people after him.
      await page.goto("/settings");
      await preferences.getByLabel("Scorciatoie a un tasto").check();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(page, /\/settings\?preferences=saved#settings-preferences$/);
      expectNoPageErrors(errors);
    } finally {
      await luca.close();
    }
  });

  test("an open session takes a theme applied meanwhile at its next click in the menu", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      // Luca has Home open with the theme of before.
      const lucaPage = await luca.newPage();
      const errors = pageErrors(lucaPage);
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      const before = await token(lucaPage, "--accent-default");
      const sober = themeVariables(PRESETS.sober);
      expect(before).not.toBe(sober["--theme-default-dark"]);
      // A mark that only a full page load would remove.
      await lucaPage.evaluate(() => {
        (window as unknown as { weftMark?: number }).weftMark = 1;
      });

      // Marco, in his own browser, applies Sobrio from the editor.
      const page = await marco.newPage();
      await page.goto("/settings/appearance");
      await page.getByRole("button", { name: "Sobrio" }).click();
      await page.getByRole("button", { name: "Applica…" }).click();
      await page
        .getByRole("dialog", { name: "Applicare il nuovo aspetto?" })
        .getByRole("button", { name: "Applica a tutti" })
        .click();
      await expectAt(page, /\/settings\/appearance\?theme=applied$/);

      // Luca clicks Contatti in the menu: a navigation inside the app.
      await lucaPage.locator(".shell__menu").getByRole("link", { name: "Contatti" }).click();
      await expectAt(lucaPage, /\/contacts$/);
      expect(
        await lucaPage.evaluate(() => (window as unknown as { weftMark?: number }).weftMark),
        "the page was not loaded again",
      ).toBe(1);
      // Luca's mode is dark (his choice): the dark value of Sobrio.
      await expect
        .poll(() => token(lucaPage, "--accent-default"))
        .toBe(sober["--theme-default-dark"]);
      expect(await token(lucaPage, "--radius-base")).toBe(sober["--radius-base"]);
      expectNoPageErrors(errors);
    } finally {
      await luca.close();
      await marco.close();
    }
  });

  test("refuses a change made from a theme another owner applied meanwhile, and shows the theme in use", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(150_000);
    const marco = await ownerContext(browser, baseURL);
    const giulia = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      // Both open the editor on the same theme.
      const page = await giulia.newPage();
      await signInGiulia(page);
      await page.goto("/settings/appearance");
      const marcoPage = await marco.newPage();
      await marcoPage.goto("/settings/appearance");

      // Marco applies text size Normal; Giulia, in her open editor, changes
      // only the corners.
      await marcoPage.locator("summary", { hasText: "Dimensione del testo" }).click();
      await marcoPage.getByRole("radio", { name: "Grande" }).check({ force: true });
      await marcoPage.getByRole("button", { name: "Applica…" }).click();
      await marcoPage.getByRole("dialog").getByRole("button", { name: "Applica a tutti" }).click();
      await expectAt(marcoPage, /\/settings\/appearance\?theme=applied$/);

      await page.locator("summary", { hasText: "Angoli" }).click();
      await page.getByLabel("Angoli", { exact: true }).fill("14");
      await page.getByRole("button", { name: "Applica…" }).click();
      const confirm = page.getByRole("dialog", { name: "Applicare il nuovo aspetto?" });
      await expect(confirm).toContainText("Angoli:");
      await confirm.getByRole("button", { name: "Applica a tutti" }).click();
      await expectAt(page, /\/settings\/appearance\?theme=stale$/);
      await expect(
        page.getByRole("alert").filter({ hasText: "Qualcun altro ha cambiato l'aspetto" }),
      ).toBeVisible();
      // Nothing of hers was written: Marco's size stays, and so do the corners.
      await expect(page.locator("summary", { hasText: "Dimensione del testo" })).toContainText(
        "Grande",
      );
      expect(await token(page, "--text-scale")).toBe("1.12");
      expect(await token(page, "--radius-base")).not.toBe("14px");
    } finally {
      await giulia.close();
      await marco.close();
    }
  });

  test("keeps Apply off while the colour code is not a colour, cuts the ratios it shows, and previews two screens with the check's summary", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await marco.newPage();
      const errors = pageErrors(page);
      await page.goto("/settings/appearance");
      const summary = page.getByTestId("contrast-summary");
      const flag = page.getByTestId("preview-flag");
      await expect(summary).toHaveText("Contrasto verificato su 96 coppie di colori");
      await expect(flag).toHaveClass(/preview__flag--pass/);

      // A ready theme, then a colour code that is not a colour: the draft
      // keeps the last colour, and nothing may be applied.
      await page.getByRole("button", { name: "Caldo" }).click();
      await page.locator("summary", { hasText: "Colore delle azioni" }).click();
      const hex = page.getByLabel("Codice del colore");
      await hex.fill("#G");
      await expect(hex).toHaveAttribute("aria-invalid", "true");
      const apply = page.getByRole("button", { name: "Applica…" });
      await expect(apply).toBeDisabled();
      await page.keyboard.press("ControlOrMeta+Enter");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await hex.press("ControlOrMeta+Enter");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // Opened anyway, the confirmation's button is off too.
      await page.evaluate(() =>
        document.querySelector('dialog form input[name="accent"]')?.closest("dialog")?.showModal(),
      );
      await expect(
        page.getByRole("dialog").getByRole("button", { name: "Applica a tutti" }),
      ).toBeDisabled();
      await page.keyboard.press("Escape");

      // White text on #76767F measures 4.4986:1: shown cut, as 4.4:1.
      await hex.fill("#76767F");
      await page.getByRole("radio", { name: "Bianco" }).check({ force: true });
      const warning = page.getByTestId("contrast-warning");
      await expect(warning).toBeVisible();
      await expect(warning).toContainText("4.4:1");
      expect(await warning.textContent()).not.toMatch(/\d\.\d\d:1/);
      await expect(flag).toHaveClass(/preview__flag--fail/);
      await expect(summary).toHaveText(/^\d+ verifiche sotto la soglia · \d+ su 96 superate$/);
      await expect(apply).toBeDisabled();

      // The preview draws the agenda as well as the contacts.
      const preview = page.locator('[data-theme="preview"]');
      await expect(preview).toHaveAttribute("data-screen", "contacts");
      await page
        .getByRole("group", { name: "Schermata dell'anteprima" })
        .getByText("Agenda")
        .click();
      await expect(preview).toHaveAttribute("data-screen", "agenda");
      await expect(preview).toContainText("09:30 · Anna Ferrari");
      expectNoPageErrors(errors);
    } finally {
      await marco.close();
    }
  });

  test("follows the system's dark scheme without JavaScript for the system choice, and keeps a light or dark choice", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      const lucaPage = await luca.newPage();
      await signInAs(lucaPage, LUCA, people.Luca);
      await expectAt(lucaPage, /\/$/);
      // Giulia chooses light.
      const giulia = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
      const giuliaPage = await giulia.newPage();
      await signInGiulia(giuliaPage);
      await giuliaPage.goto("/settings");
      const preferences = giuliaPage.getByRole("region", { name: "Colori e tastiera" });
      await preferences.getByLabel("Chiaro").check();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(giuliaPage, /\/settings\?preferences=saved#settings-preferences$/);
      const sessions = {
        marco: await marco.storageState(),
        luca: await luca.storageState(),
        giulia: await giulia.storageState(),
      };
      const surface = async (
        who: keyof typeof sessions,
        colorScheme: "light" | "dark",
      ): Promise<{ mode: string | null; choice: string | null; background: string }> => {
        const context = await browser.newContext({
          baseURL: baseURL ?? ORIGIN,
          locale: "it-IT",
          storageState: sessions[who],
          javaScriptEnabled: false,
          colorScheme,
        });
        try {
          const page = await context.newPage();
          await page.goto("/contacts");
          return {
            mode: await page.locator("html").getAttribute("data-mode"),
            choice: await page.locator("html").getAttribute("data-mode-choice"),
            background: await page.evaluate(
              () => getComputedStyle(document.documentElement).backgroundColor,
            ),
          };
        } finally {
          await context.close();
        }
      };
      // Marco keeps the system choice: no script writes data-mode, CSS follows the system.
      expect(await surface("marco", "dark")).toEqual({
        mode: null,
        choice: "system",
        background: "rgb(25, 27, 47)",
      });
      expect(await surface("marco", "light")).toEqual({
        mode: null,
        choice: "system",
        background: "rgb(255, 255, 255)",
      });
      // Luca chose dark: dark whatever the system says.
      expect(await surface("luca", "light")).toEqual({
        mode: "dark",
        choice: "dark",
        background: "rgb(25, 27, 47)",
      });
      // Giulia chose light: light whatever the system says.
      expect(await surface("giulia", "dark")).toEqual({
        mode: "light",
        choice: "light",
        background: "rgb(255, 255, 255)",
      });
      // Back to the system's, for the tests after this one.
      await preferences.getByLabel("Sistema").check();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(giuliaPage, /\/settings\?preferences=saved#settings-preferences$/);
      await giulia.close();
    } finally {
      await luca.close();
      await marco.close();
    }
  });

  test("the command bar passes the ARIA checks open and empty, and a chosen option is visible in light, dark and forced colours", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      // The checker finds what it checks: an empty listbox, a listbox owning a
      // paragraph, a name from hidden text only, faded enabled text.
      const page = await marco.newPage();
      await page.goto("/contacts");
      await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.id = "a11y-probe";
        probe.innerHTML =
          '<div role="listbox" aria-label="a"></div>' +
          '<div role="listbox" aria-label="b"><p>x</p></div>' +
          '<button type="button"><span aria-hidden="true">x</span></button>' +
          '<p style="opacity:0.3">faded</p>' +
          '<input role="combobox" aria-label="c" aria-expanded="true" aria-controls="missing">';
        document.body.append(probe);
      });
      const caught = (await accessibilityFindings(page)).map((finding) => finding.rule);
      for (const rule of ["aria-children", "name", "contrast", "aria-reference", "aria-combobox"]) {
        expect(caught, rule).toContain(rule);
      }
      await page.reload();

      for (const [current, mode] of [
        [page, "light"],
        [await luca.newPage(), "dark"],
      ] as const) {
        if (mode === "dark") {
          await signInAs(current, LUCA, people.Luca);
          await expectAt(current, /\/$/);
        }
        await current.goto("/settings");
        // The chosen mode: a frame of 3:1 at least against what is beside it.
        const chosen = current
          .getByRole("region", { name: "Colori e tastiera" })
          .locator(".segmented__option:has(input:checked)")
          .first();
        const drawn = await chosen.evaluate((el) => ({
          frame: getComputedStyle(el).boxShadow,
          inside: getComputedStyle(el).backgroundColor,
          outside: getComputedStyle(el.parentElement as Element).backgroundColor,
        }));
        const frame = /rgba?\([^)]+\)/.exec(drawn.frame)?.[0] ?? "";
        expect(frame, `the frame of the chosen mode (${mode})`).not.toBe("");
        expect(contrast(frame, drawn.inside), `inside (${mode})`).toBeGreaterThanOrEqual(3);
        expect(contrast(frame, drawn.outside), `outside (${mode})`).toBeGreaterThanOrEqual(3);

        // The command bar, open and then with nothing found.
        await current.keyboard.press("ControlOrMeta+k");
        const bar = current.getByRole("dialog", { name: "Cerca o salta" });
        await expect(bar).toBeVisible();
        expect(await bar.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
        await expect(bar.getByRole("option").first()).toHaveCSS("min-height", "44px");
        await expectAccessible(current, `the open command bar (${mode})`);
        const input = bar.getByRole("combobox");
        await input.fill("zzzzzz");
        await expect(bar.getByRole("status")).toHaveText("Nessun risultato.");
        await expect(input).toHaveAttribute("aria-expanded", "false");
        await expect(bar.getByRole("listbox")).toHaveCount(0);
        await expectAccessible(current, `the empty command bar (${mode})`);
        await input.fill("");
        await expect(input).toHaveAttribute("aria-expanded", "true");

        // In forced colours the chosen command and the chosen mode take the
        // system's selection colours; their neighbours do not.
        await current.emulateMedia({ forcedColors: "active" });
        await current.keyboard.press("ArrowDown");
        const highlight = await current.evaluate(() => {
          const probe = document.createElement("div");
          probe.style.cssText = "forced-color-adjust:none;background:Highlight";
          document.body.append(probe);
          const colour = getComputedStyle(probe).backgroundColor;
          probe.remove();
          return colour;
        });
        const selected = bar.locator('[role="option"][aria-selected="true"]');
        await expect(selected).toHaveCount(1);
        expect(await selected.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
          highlight,
        );
        const neighbour = bar.locator('[role="option"][aria-selected="false"]').first();
        expect(await neighbour.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(
          highlight,
        );
        await current.keyboard.press("Escape");
        expect(await chosen.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(highlight);
        await current.emulateMedia({ forcedColors: "none" });
      }
    } finally {
      await luca.close();
      await marco.close();
    }
  });

  test("the main pages pass the accessibility checks in light and dark, with visible focus in forced colours too", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(180_000);
    const giulia = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      const light = await giulia.newPage();
      await signInGiulia(light);
      const dark = await luca.newPage();
      await signInAs(dark, LUCA, people.Luca);
      await expectAt(dark, /\/$/);
      await expect(dark.locator("html")).toHaveAttribute("data-mode", "dark");
      for (const [page, mode] of [
        [light, "light"],
        [dark, "dark"],
      ] as const) {
        for (const path of ["/", "/contacts", "/agenda", "/settings", "/notifications"]) {
          await page.goto(path);
          await expectAccessible(page, `${path} (${mode})`);
        }
        await page.goto("/contacts");
        const anna = page.getByRole("link", { name: /^Anna/ }).first();
        if ((await anna.count()) > 0) {
          await anna.click();
          await expectAt(page, CONTACT_PAGE);
          await expectAccessible(page, `a contact's page (${mode})`);
        }
        await page.goto("/contacts");
        await expectVisibleFocus(page, `contacts (${mode})`);
        await page.emulateMedia({ forcedColors: "active" });
        await expectVisibleFocus(page, `contacts in forced colours (${mode})`);
        await page.emulateMedia({ forcedColors: "none" });
        // The phone layout: one column at 390 px, nothing wider than the screen.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto("/contacts");
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
          `contacts at 390 px (${mode})`,
        ).toBeLessThanOrEqual(390);
        await expectAccessible(page, `contacts at 390 px (${mode})`);
        const filters = page.getByRole("button", { name: "Filtri", exact: true });
        await expect(filters).toHaveAttribute("aria-expanded", "false");
        await filters.click();
        await expect(page.locator("#contact-filters")).toBeVisible();
        await expectAccessible(page, `expanded filters (${mode})`);
        // The translated defaults should fit alongside the native arrow.
        for (const width of [360, 768]) {
          await page.setViewportSize({ width, height: 844 });
          const fit = await page.locator("#contact-filters select").evaluateAll(async (selects) => {
            await document.fonts.ready;
            const context = document.createElement("canvas").getContext("2d");
            if (!context || selects.length === 0) return false;
            return selects.every((select) => {
              const style = getComputedStyle(select);
              context.font = style.font;
              const text = select.querySelector("option:checked")?.textContent ?? "";
              const padding =
                Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
              return context.measureText(text).width + padding + 20 <= select.clientWidth;
            });
          });
          expect(fit, `contact filters at ${width} px (${mode})`).toBe(true);
        }
        await page.setViewportSize({ width: 360, height: 800 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        for (const path of [
          "/",
          "/contacts",
          "/agenda",
          "/settings",
          "/notifications",
          "/settings/appearance",
          "/vendite",
        ]) {
          await page.goto(path);
          await expectAccessible(page, `${path} at 360 px (${mode})`);
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth),
            `${path} at 360 px (${mode})`,
          ).toBeLessThanOrEqual(360);
        }
        await page.setViewportSize({ width: 1280, height: 800 });
      }
    } finally {
      await giulia.close();
      await luca.close();
    }
  });

  test("a read of the appearance still on its way does not draw over a theme saved after it", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await marco.newPage();
      const errors = pageErrors(page);
      await page.goto("/contacts");
      await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
      // The theme to apply differs from the one in use.
      const current = await token(page, "--accent-default");
      const [name, next] =
        current === themeVariables(PRESETS.warm)["--theme-default-light"]
          ? (["Sobrio", themeVariables(PRESETS.sober)] as const)
          : (["Caldo", themeVariables(PRESETS.warm)] as const);
      // The read of /appearance that the next navigation makes is held once
      // the server has answered it, with the theme in use.
      let held: { route: Route; response: APIResponse } | undefined;
      const answered = new Promise<void>((resolve) => {
        void page.route(
          (url) => url.pathname === "/appearance",
          async (route) => {
            if (held !== undefined) return route.continue();
            held = { route, response: await route.fetch() };
            resolve();
          },
        );
      });
      // Marco opens the editor from the command bar: a navigation inside the app.
      await page.keyboard.press("ControlOrMeta+k");
      const bar = page.getByRole("dialog", { name: "Cerca o salta" });
      await bar.getByRole("combobox").fill("Aspetto dell'azienda");
      await page.keyboard.press("Enter");
      await expectAt(page, /\/settings\/appearance$/);
      await answered;
      // He applies the other theme while that read is still on its way.
      await page.getByRole("button", { name }).click();
      await page.getByRole("button", { name: "Applica…" }).click();
      await page
        .getByRole("dialog", { name: "Applicare il nuovo aspetto?" })
        .getByRole("button", { name: "Applica a tutti" })
        .click();
      await expectAt(page, /\/settings\/appearance\?theme=applied$/);
      await expect.poll(() => token(page, "--accent-default")).toBe(next["--theme-default-light"]);
      // The older answer arrives now: the page keeps the theme just saved.
      const late = held as unknown as { route: Route; response: APIResponse };
      await late.route.fulfill({ response: late.response }).catch(() => undefined);
      await page.waitForTimeout(500);
      expect(await token(page, "--accent-default")).toBe(next["--theme-default-light"]);
      expect(await token(page, "--radius-base")).toBe(next["--radius-base"]);
      await page.unroute((url) => url.pathname === "/appearance");
      expectNoPageErrors(errors);
    } finally {
      await marco.close();
    }
  });

  test("a read of the appearance still on its way does not draw over a save that returns to the page's first theme", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await marco.newPage();
      const errors = pageErrors(page);
      await page.goto("/contacts");
      await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
      // The page's first theme, and another one.
      const first = await token(page, "--accent-default");
      const isWarm = first === themeVariables(PRESETS.warm)["--theme-default-light"];
      const initial = isWarm ? themeVariables(PRESETS.warm) : themeVariables(PRESETS.sober);
      const [initialName, otherName] = isWarm ? ["Caldo", "Sobrio"] : ["Sobrio", "Caldo"];
      expect(first).toBe(initial["--theme-default-light"]);
      // In another tab, the other theme is applied.
      const other = await marco.newPage();
      await other.goto("/settings/appearance");
      await other.getByRole("button", { name: otherName }).click();
      await other.getByRole("button", { name: "Applica…" }).click();
      await other
        .getByRole("dialog", { name: "Applicare il nuovo aspetto?" })
        .getByRole("button", { name: "Applica a tutti" })
        .click();
      await expectAt(other, /\/settings\/appearance\?theme=applied$/);
      await other.close();
      // The first tab opens the editor from the command bar; the read of
      // /appearance this starts is held once the server answered it with the
      // other theme.
      let held: { route: Route; response: APIResponse } | undefined;
      const answered = new Promise<void>((resolve) => {
        void page.route(
          (url) => url.pathname === "/appearance",
          async (route) => {
            if (held !== undefined) return route.continue();
            held = { route, response: await route.fetch() };
            resolve();
          },
        );
      });
      await page.keyboard.press("ControlOrMeta+k");
      const bar = page.getByRole("dialog", { name: "Cerca o salta" });
      await bar.getByRole("combobox").fill("Aspetto dell'azienda");
      await page.keyboard.press("Enter");
      await expectAt(page, /\/settings\/appearance$/);
      await answered;
      // Marco applies the first theme again: the layout renders the very
      // attributes it rendered first.
      await page.getByRole("button", { name: initialName }).click();
      await page.getByRole("button", { name: "Applica…" }).click();
      await page
        .getByRole("dialog", { name: "Applicare il nuovo aspetto?" })
        .getByRole("button", { name: "Applica a tutti" })
        .click();
      await expectAt(page, /\/settings\/appearance\?theme=applied$/);
      await expect
        .poll(() => token(page, "--accent-default"))
        .toBe(initial["--theme-default-light"]);
      // The older answer, with the other theme, arrives now: the page keeps
      // the theme just saved.
      const late = held as unknown as { route: Route; response: APIResponse };
      await late.route.fulfill({ response: late.response }).catch(() => undefined);
      await page.waitForTimeout(500);
      expect(await token(page, "--accent-default")).toBe(initial["--theme-default-light"]);
      expect(await token(page, "--radius-base")).toBe(initial["--radius-base"]);
      await page.unroute((url) => url.pathname === "/appearance");
      expectNoPageErrors(errors);
    } finally {
      await marco.close();
    }
  });

  test("keeps the appearance it drew when the appearance cannot be read: shortcuts stay off", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const luca = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
    try {
      const page = await luca.newPage();
      await signInAs(page, LUCA, people.Luca);
      await expectAt(page, /\/$/);
      await page.goto("/settings");
      const preferences = page.getByRole("region", { name: "Colori e tastiera" });
      await preferences.getByLabel("Scorciatoie a un tasto").uncheck();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(page, /\/settings\?preferences=saved#settings-preferences$/);
      await expect(page.locator("html")).toHaveAttribute("data-shortcuts", "off");
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      // The appearance read stops answering, as /appearance says when it does.
      await page.route(
        (url) => url.pathname === "/appearance",
        (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ unavailable: true }),
          }),
      );
      const read = page.waitForResponse(
        (answer) => new URL(answer.url()).pathname === "/appearance",
      );
      await page.locator(".shell__menu").getByRole("link", { name: "Contatti" }).click();
      await expectAt(page, /\/contacts$/);
      expect((await read).status()).toBe(503);
      await page.waitForTimeout(300);
      await expect(page.locator("html")).toHaveAttribute("data-shortcuts", "off");
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      await page.unroute((url) => url.pathname === "/appearance");

      // On again, for the tests after this one.
      await page.goto("/settings");
      await preferences.getByLabel("Scorciatoie a un tasto").check();
      await preferences.getByRole("button", { name: "Salva le preferenze" }).click();
      await expectAt(page, /\/settings\?preferences=saved#settings-preferences$/);
    } finally {
      await luca.close();
    }
  });

  test("keeps following the device for the system choice when only the script in the head is blocked", async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const marco = await ownerContext(browser, baseURL);
    try {
      const page = await marco.newPage();
      const errors = pageErrors(page);
      await page.emulateMedia({ colorScheme: "dark" });
      // Every page arrives without the script of the head; the app's scripts run.
      let blocked = 0;
      await page.route(
        (url) => url.pathname === "/contacts",
        async (route) => {
          if (route.request().resourceType() !== "document") return route.continue();
          const response = await route.fetch();
          const body = (await response.text()).replace(
            /<script[^>]*>\(function\(\)\{var d=document\.documentElement[\s\S]*?<\/script>/,
            () => {
              blocked += 1;
              return "";
            },
          );
          await route.fulfill({ response, body });
        },
      );
      await page.goto("/contacts");
      expect(blocked, "the head script was removed").toBe(1);
      await expect(page.locator("html")).toHaveAttribute("data-mode-choice", "system");
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      const rail = page.locator(".shell__header");
      const night = await rail.evaluate((node) => getComputedStyle(node).backgroundColor);
      // The device switches to light, then back to dark: the page follows.
      await page.emulateMedia({ colorScheme: "light" });
      await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
      expect(await token(page, "--bg-surface")).toBe("#fff");
      await expect(rail).not.toHaveCSS("background-color", night);
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
      await expect(rail).toHaveCSS("background-color", night);
      expectNoPageErrors(errors);
    } finally {
      await marco.close();
    }
  });
});

test("renders bilingual contact tabs with keyboard access and drops Saluti on cached return after disable", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const context = await ownerContext(browser, baseURL, true);
  try {
    const manager = await context.newPage();
    await manager.goto("/settings/appearance");
    await manager.locator("summary", { hasText: "Colore delle azioni" }).click();
    await manager.getByLabel("Codice del colore").fill("#553A83");
    await manager.getByRole("button", { name: "Applica…" }).click();
    await manager.getByRole("dialog").getByRole("button", { name: "Applica a tutti" }).click();
    await expectAt(manager, /\/settings\/appearance\?theme=applied$/);

    await manager.goto("/settings");
    const plugins = manager.getByRole("region", { name: "Plugin", exact: true });
    const barrier = await targetBarrierStatus(
      fileURLToPath(new URL("../../../../", import.meta.url)),
    );
    if (barrier === "barrier_report_missing") {
      await expect(plugins.locator('[data-code="barrier_report_missing"]')).toHaveText(
        "I plugin con codice sono disattivati. Manca un rapporto di isolamento approvato per questo server.",
      );
    }
    await plugins.getByRole("button", { name: "Installa Saluti" }).click();
    await expectAt(manager, /pluginAnswer=installed/);
    const text = `<b>${"x".repeat(249)}</b>`;
    const tallText = "a\u030D\u030D\u030D";
    const previewTitle = "Anteprima بِسْمِ སྒྱུ";
    const [view] = saluti.ui;
    if (!view) throw new Error("Missing Saluti view fixture");
    const extra = {
      ...saluti,
      id: "com.example.static-preview",
      connectors: [
        {
          id: "orders",
          secretRef: "provider_token",
          inbound: ["receive"],
          baseUrl: "configured-at-install",
          paths: ["/orders"],
          methods: ["POST"],
          maxBodyKb: 1,
        },
      ],
      ui: [
        {
          ...view,
          content: {
            ...view.content,
            title: { en: "Preview", it: previewTitle },
            blocks: [
              {
                ...view.content.blocks[0],
                items: [
                  { id: "long", title: text },
                  { id: "tall", title: tallText },
                ],
              },
            ],
          },
        },
      ],
    };
    await plugins.locator("input[name=manifest]").setInputFiles({
      name: "preview.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(extra)),
    });
    await plugins.getByRole("button", { name: "Installa plugin" }).click();
    await expectAt(manager, /pluginAnswer=installed/);
    // This card has no words of its own, so its technical name stands for it.
    await expect(
      plugins.getByRole("heading", { name: "com.example.static-preview", exact: true }),
    ).toBeVisible();
    await manager.setViewportSize({ width: 390, height: 844 });
    const vault = manager.getByRole("region", { name: "Connettori" });
    const token = vault.getByLabel("Token Bearer");
    const simulated = randomBytes(16).toString("hex");
    await vault.getByLabel("Origine HTTPS").fill("https://service.example");
    await typeQuietly(token, simulated);
    await context.setOffline(true);
    try {
      await vault.getByRole("button", { name: "Collega" }).tap();
      await expect(vault.getByText(/Modifica non confermata/)).toBeVisible();
    } finally {
      await context.setOffline(false);
    }
    await typeQuietly(token, simulated);
    await token.press("Enter");
    await expect(vault.getByRole("button", { name: "Ruota token" })).toBeVisible();
    expect((await manager.content()).includes(simulated)).toBe(false);
    const previous = await vault.locator("[name=reference]").inputValue();
    const companyId = process.env.WEFT_COMPANY_ID;
    const runtimeUrl = process.env.WEFT_DATABASE_URL;
    const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    const session = decodeURIComponent((await sessionToken(manager)) ?? "").split(".")[0];
    if (!companyId || !runtimeUrl || !businessUrl || !session)
      throw new Error("Missing browser fixture");
    const runtime = createPool(runtimeUrl);
    const business = createPool(businessUrl, { role: BUSINESS_ROLE });
    try {
      const id = await withCompany(
        runtime,
        companyId,
        async (client) =>
          (await client.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
      );
      const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
      const effect = randomUUID();
      let sends = 0;
      const attempt = () =>
        simulateConnectorEffect({ business, companyId, actor }, previous, effect, async () => {
          sends++;
          return false;
        });
      await attempt();
      await manager.reload();
      await expect(vault.getByText(/Invio incerto/)).toBeVisible();
      await context.setOffline(true);
      try {
        await vault.getByRole("button", { name: "Ho verificato" }).tap();
        await expect(vault.getByText(/Modifica non confermata/)).toBeVisible();
      } finally {
        await context.setOffline(false);
      }
      await manager.reload();
      await expect(vault.getByText(/Invio incerto/)).toBeVisible();
      await attempt();
      expect(sends).toBe(1);
      const hooks = manager.getByRole("region", { name: "Webhook in ingresso" });
      await expect(hooks.getByLabel(/Segreto HMAC/)).toHaveCount(0);
      await hooks.getByRole("button", { name: "Collega" }).click();
      const generated = hooks.getByLabel(/Segreto HMAC/);
      await expect(generated).toBeVisible();
      const key = Buffer.from(await generated.inputValue(), "hex");
      expect(key.length).toBe(32);
      await hooks.getByRole("button", { name: "Ho copiato il segreto" }).click();
      await expect(generated).toHaveCount(0);
      await expect(hooks.getByRole("button", { name: "Scollega" })).toBeVisible();
      const ref = await hooks.locator("[name=reference]").inputValue();
      const stamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", key)
        .update([ref, "receive", stamp, "one", "{}"].join("\n"))
        .digest("hex");
      const webhook = () =>
        context.request.post("/api/connectors", {
          data: "{}",
          headers: {
            "x-weft-reference": ref,
            "x-weft-action": "receive",
            "x-weft-event": "one",
            "x-weft-timestamp": stamp,
            "x-weft-signature": signature,
          },
        });
      const accepted = await webhook();
      expect(accepted.status()).toBe(202);
      expect((await accepted.body()).length).toBe(0);
      expect((await webhook()).status()).toBe(202);
      await manager.reload();
      await expect(generated).toHaveCount(0);
      // Leave the chunked body open. Proxy buffering would block this refusal.
      const early = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          new URL("/api/connectors", ORIGIN),
          {
            method: "POST",
            headers: { "x-weft-reference": randomUUID(), "x-weft-action": "receive" },
            signal: AbortSignal.timeout(10000),
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
            req.destroy();
          },
        );
        req.on("error", reject);
        req.write("x");
      });
      expect(early).toBe(403);
      expect((await manager.content()).includes(key.toString("hex"))).toBe(false);
      await hooks.getByRole("button", { name: "Scollega" }).click();
      await expect(hooks.getByRole("button", { name: "Collega" })).toBeVisible();
    } finally {
      await business.end();
      await runtime.end();
    }
    await typeQuietly(token, randomBytes(16).toString("hex"));
    await vault.getByRole("button", { name: "Ruota token" }).click();
    await expect(vault.locator("[name=reference]")).not.toHaveValue(previous);
    await vault.getByRole("button", { name: "Scollega" }).click();
    await expect(vault.getByRole("button", { name: "Collega" })).toBeVisible();
    await manager.setViewportSize({ width: 1440, height: 900 });

    const page = await context.newPage();
    const errors = pageErrors(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Contatto Saluti");
    const phone = "+390200000018";
    await page.getByLabel("Telefono").fill(phone);
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
    const contact = new URL(page.url()).pathname;
    const tab = page.getByRole("tab", { name: "Saluti", exact: true });
    const panel = page.getByRole("tabpanel", { name: "Saluti", exact: true });
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(tab).toHaveAccessibleDescription("Plugin: Saluti");
    await expect(panel.getByText("Ciao da Saluti!", { exact: true })).toBeVisible();
    await expect(
      panel.getByText("Nome del contatto: Contatto Saluti", { exact: true }),
    ).toBeVisible();
    await expect(panel.getByText("Accesso al telefono negato.", { exact: true })).toBeVisible();
    const pluginRead = await context.request.get(`${contact}/plugin-tabs`);
    expect(pluginRead.status()).toBe(200);
    expect(pluginRead.headers()["cache-control"]).toBe("private, no-store");
    const [salutiTab] = await pluginRead.json();
    expect(
      isDeepStrictEqual(salutiTab, {
        pluginId: saluti.id,
        content: view.content,
        editors: [{ resource: "saluti.greeting", recordKey: "greeting" }],
        saluti: { name: "Contatto Saluti", phoneDenied: true },
      }),
      "Saluti's slot contains exactly the name and phone refusal",
    ).toBe(true);
    expect((await pluginRead.text()).includes(phone)).toBe(false);

    // Foreign pluginId, foreign resource, or nested object value are refused on the demo route.
    const foreignGet = await context.request.get(
      `${contact}/plugin-records?plugin=com.example.other&resource=other.secret`,
    );
    expect(foreignGet.status()).toBe(403);
    const foreignPost = await context.request.post(`${contact}/plugin-records`, {
      data: {
        op: "create",
        pluginId: "com.example.other",
        resource: "other.secret",
        recordKey: "greeting",
        label: "Bad",
        value: "Bad",
      },
    });
    expect(foreignPost.status()).toBe(403);
    const nestedPost = await context.request.post(`${contact}/plugin-records`, {
      data: {
        op: "create",
        recordKey: "greeting",
        pluginId: saluti.id,
        resource: "saluti.greeting",
        label: "Nested",
        value: { nested: true },
      },
    });
    expect(nestedPost.status()).toBe(400);

    // S62: create, update, conflict-check and undo a versioned demo plugin record.
    const greetingInput = panel.getByLabel("Nota di saluto", { exact: true });
    await greetingInput.fill("Benvenuto iniziale");
    await panel.getByRole("button", { name: "Salva saluto", exact: true }).click();
    await expect(panel.getByText("Saluto salvato (versione 1).", { exact: true })).toBeVisible();
    await greetingInput.fill("Benvenuto aggiornato");
    await panel.getByRole("button", { name: "Salva saluto", exact: true }).click();
    await expect(panel.getByText("Saluto salvato (versione 2).", { exact: true })).toBeVisible();

    const concurrent = await context.request.post(`${contact}/plugin-records`, {
      data: {
        op: "update",
        recordKey: "greeting",
        pluginId: saluti.id,
        resource: "saluti.greeting",
        label: "Modifica concorrente",
        value: "Modifica concorrente",
        expectedVersion: 2,
      },
    });
    expect(concurrent.status()).toBe(200);
    await greetingInput.fill("Modifica obsoleta");
    await panel.getByRole("button", { name: "Salva saluto", exact: true }).click();
    await expect(
      panel.getByText("Un'altra modifica ha salvato la versione 3. Ricarica e riprova.", {
        exact: true,
      }),
    ).toBeVisible();

    // A reload reads the installed format-2 cards again, including the static upload and saved version 3.
    await page.reload();
    await expect(tab).toBeVisible();
    await expect(panel.getByText("Ciao da Saluti!", { exact: true })).toBeVisible();
    await expect(panel.getByLabel("Nota di saluto", { exact: true })).toHaveValue(
      "Modifica concorrente",
    );
    await panel.getByLabel("Nota di saluto", { exact: true }).fill("Quarta versione");
    await panel.getByRole("button", { name: "Salva saluto", exact: true }).click();
    await expect(panel.getByText("Saluto salvato (versione 4).", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "Annulla ultima modifica", exact: true }).click();
    await expect(
      panel.getByText("Saluto ripristinato (versione 5).", { exact: true }),
    ).toBeVisible();
    await expect(panel.getByLabel("Nota di saluto", { exact: true })).toHaveValue(
      "Modifica concorrente",
    );
    const preview = page.getByRole("tab", { name: previewTitle, exact: true });
    await preview.tap();
    await expect(preview).toHaveAttribute("aria-selected", "true");
    await tab.tap();
    await expect(panel.getByText("Ciao da Saluti!", { exact: true })).toBeVisible();

    async function checkContendedTab(tabPanel: Locator, message: string, refusal: string) {
      await page.route(
        `**${contact}/plugin-tabs`,
        (route) =>
          route.fulfill({
            json: [{ ...salutiTab, saluti: { status: "plugin_context_contended" } }],
          }),
        { times: 1 },
      );
      await page.reload();
      await expect(tabPanel.getByText(message, { exact: true })).toBeVisible();
      await expect(tabPanel.getByText(refusal, { exact: true })).toHaveCount(0);
      await page.reload();
      await expect(tabPanel).toBeVisible();
      await expect(tabPanel.getByText(message, { exact: true })).toHaveCount(0);
    }
    await checkContendedTab(panel, "Riprova tra poco.", "Accesso al nome del contatto negato.");
    await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
    expect(
      await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--accent-default").trim(),
      ),
    ).toBe("#553a83");
    await expectAccessible(page, "contact plugin tabs under the custom light theme");

    await tab.focus();
    await tab.press("ArrowRight");
    await expect(preview).toBeFocused();
    await expect(preview).toHaveAttribute("aria-selected", "true");
    expect(await preview.evaluate((button) => getComputedStyle(button).boxShadow !== "none")).toBe(
      true,
    );
    const label = preview.locator("bdi");
    await expect(label).toHaveText(previewTitle);
    await expect(label).toHaveCSS("overflow-clip-margin", "4px");
    const labelClip = await label.evaluate(async (element) => {
      await document.fonts.ready;
      const marker = document.createElement("span");
      marker.setAttribute("aria-hidden", "true");
      marker.dataset.clipProbe = "";
      // The marker needs the clip margin even if the device's fallback
      // font happens to fit both scripts in the original line box.
      marker.style.cssText =
        "position:absolute;top:100%;left:2px;width:2px;height:2px;background:magenta";
      element.style.position = "relative";
      element.append(marker);
      const rect = element.getBoundingClientRect();
      return {
        x: Math.floor(rect.left),
        y: Math.floor(rect.top) - 6,
        width: Math.ceil(rect.width),
        height: Math.ceil(rect.height) + 12,
      };
    });
    try {
      const withMargin = await page.screenshot({ clip: labelClip, scale: "css" });
      await label.evaluate((element) => {
        element.style.overflow = "visible";
      });
      const unclipped = await page.screenshot({ clip: labelClip, scale: "css" });
      expect(withMargin.equals(unclipped)).toBe(true);

      await label.evaluate((element) => {
        element.style.removeProperty("overflow");
        element.style.overflowClipMargin = "0px";
      });
      const withoutMargin = await page.screenshot({ clip: labelClip, scale: "css" });
      expect(withoutMargin.equals(unclipped)).toBe(false);
    } finally {
      await label.evaluate((element) => {
        element.querySelector("[data-clip-probe]")?.remove();
        element.style.removeProperty("position");
        element.style.removeProperty("overflow");
        element.style.removeProperty("overflow-clip-margin");
      });
    }

    const sample = page.getByRole("tabpanel", { name: previewTitle, exact: true });
    await expect(sample.getByText(text, { exact: true })).toBeVisible();
    await expect(sample.locator("b")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    const italianSlot = page.getByRole("region", { name: "Dai plugin", exact: true });
    const tall = sample.getByText(tallText, { exact: true });
    await expect(tall).toBeVisible();
    // Put the rendered glyph at the edge to exercise ink clipping even
    // though the default slot has padding around the content.
    await italianSlot.scrollIntoViewIfNeeded();
    const clip = await tall.evaluate((label) => {
      const slot = label.closest<HTMLElement>(".slot");
      if (!slot) throw new Error("Missing plugin slot");
      const glyph = document.createElement("bdi");
      glyph.textContent = label.textContent;
      glyph.dataset.inkProbe = "";
      glyph.style.cssText = "position:absolute;top:-16px;left:12px;color:magenta;font:32px/1 serif";
      slot.style.position = "relative";
      slot.append(glyph);
      const rect = slot.getBoundingClientRect();
      return {
        x: Math.ceil(rect.left),
        y: Math.floor(rect.top) - 24,
        width: 80,
        height: 56,
      };
    });
    const paint = async () => {
      const png = (await page.screenshot({ clip, scale: "css" })).toString("base64");
      return page.evaluate(async (source) => {
        const image = new Image();
        image.src = `data:image/png;base64,${source}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Missing screenshot canvas");
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
        let above = false;
        let inside = false;
        for (let i = 0; i < pixels.length; i += 4) {
          if ((pixels[i] ?? 0) < 200 || (pixels[i + 1] ?? 255) > 50 || (pixels[i + 2] ?? 0) < 200)
            continue;
          if (i / 4 < canvas.width * 24) above = true;
          else inside = true;
        }
        return { above, inside };
      }, png);
    };
    try {
      expect(await paint()).toEqual({ above: false, inside: true });
      await italianSlot.evaluate((slot) => {
        slot.style.overflow = "visible";
      });
      expect(await paint()).toEqual({ above: true, inside: true });
    } finally {
      await italianSlot.evaluate((slot) => {
        slot.querySelector("[data-ink-probe]")?.remove();
        slot.style.removeProperty("position");
        slot.style.removeProperty("overflow");
      });
    }

    // Simulate switching away and back without another navigation or history event.
    await preview.press("Tab");
    await expect(sample).toBeFocused();
    let releaseVisibility: () => void = () => undefined;
    const heldVisibility = new Promise<void>((resolve) => {
      releaseVisibility = resolve;
    });
    await page.route(
      `**${contact}/plugin-tabs`,
      async (route) => {
        await heldVisibility;
        await route.continue();
      },
      { times: 1 },
    );
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(sample).toBeVisible();
    const visibilityRequest = page.waitForRequest(`**${contact}/plugin-tabs`);
    const visibilityRead = page.waitForResponse(`**${contact}/plugin-tabs`);
    try {
      await page.evaluate(() => {
        Reflect.deleteProperty(document, "visibilityState");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await visibilityRequest;
      await expect(sample).toBeVisible();
      await expect(sample).toBeFocused();
      await expect(italianSlot.getByRole("status")).toHaveText("");
    } finally {
      releaseVisibility();
    }
    expect((await visibilityRead).status()).toBe(200);
    await expect(preview).toHaveAttribute("aria-selected", "true");
    await expect(sample).toBeFocused();

    // A changed result updates the existing panel and the live region.
    const [previewView] = extra.ui;
    if (!previewView) throw new Error("Missing preview view fixture");
    await page.route(
      `**${contact}/plugin-tabs`,
      (route) =>
        route.fulfill({
          json: [
            salutiTab,
            {
              pluginId: extra.id,
              content: {
                ...previewView.content,
                blocks: [
                  {
                    ...view.content.blocks[0],
                    items: [{ id: "update", title: "Anteprima aggiornata" }],
                  },
                ],
              },
            },
          ],
        }),
      { times: 1 },
    );
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(sample.getByText("Anteprima aggiornata", { exact: true })).toBeVisible();
    await expect(sample).toBeFocused();
    await expect(italianSlot.getByRole("status")).toHaveText(
      "Le schede dei plugin sono state aggiornate.",
    );

    // A persisted history snapshot must hide old content and read again before
    // restoring the selected tab. Hold that read to check its loading message.
    await sample.press("Shift+Tab");
    await expect(preview).toBeFocused();
    let releaseRead: () => void = () => undefined;
    const heldRead = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    await page.route(
      `**${contact}/plugin-tabs`,
      async (route) => {
        await heldRead;
        await route.continue();
      },
      { times: 1 },
    );
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
    );
    await expect(preview).toHaveCount(0);
    const historyRead = page.waitForResponse(`**${contact}/plugin-tabs`);
    try {
      await page.evaluate(() =>
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
      );
      const slot = page.getByRole("region", { name: "Dai plugin", exact: true });
      await expect(slot.getByRole("status")).toHaveText("Caricamento delle schede dei plugin…");
      await expect(preview).toHaveCount(0);
    } finally {
      releaseRead();
    }
    expect((await historyRead).status()).toBe(200);
    await expect(preview).toHaveAttribute("aria-selected", "true");
    await expect(preview).toBeFocused();

    await preview.press("Home");
    await expect(tab).toBeFocused();
    await tab.press("Tab");
    await expect(panel).toBeFocused();

    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
    await expectAccessible(page, "contact plugin tabs under the custom dark theme");
    await page.emulateMedia({ forcedColors: "active" });
    await panel.press("Shift+Tab");
    await expect(tab).toBeFocused();
    expect(
      await tab.evaluate((button) => {
        const css = getComputedStyle(button);
        return `${css.outlineStyle} ${css.outlineWidth}`;
      }),
    ).toBe("solid 2px");

    await page.evaluate(() => {
      document.documentElement.dataset.slotNavigation = "kept";
    });
    await page.locator(".shell__menu").getByRole("link", { name: "Impostazioni" }).click();
    await expectAt(page, /\/settings$/);
    const salutiRow = plugins.locator("li").filter({ hasText: saluti.id });
    await salutiRow.getByRole("button", { name: "Disattiva", exact: true }).click();
    await expectAt(manager, /pluginAnswer=disabled/);
    const afterDisable = await context.request.get(`${contact}/plugin-tabs`);
    expect(afterDisable.status()).toBe(200);
    const recordsAfterDisable = await context.request.get(
      `${contact}/plugin-records?plugin=${encodeURIComponent(saluti.id)}&resource=saluti.greeting`,
    );
    expect(recordsAfterDisable.status()).toBe(403);
    expect(
      isDeepStrictEqual(await afterDisable.json(), [
        { pluginId: extra.id, content: previewView.content },
      ]),
      "the fresh slot contains only the preview after disable",
    ).toBe(true);
    await page.goBack();
    await expect(page.locator("html")).toHaveAttribute("data-slot-navigation", "kept");
    await expect(preview).toBeVisible();
    await expect(tab).toHaveCount(0);
    await expect(page.getByText("Ciao da Saluti!", { exact: true })).toHaveCount(0);

    await pluginDetails(salutiRow);
    await salutiRow.getByRole("button", { name: "Rimuovi", exact: true }).click();
    await expectAt(manager, /pluginAnswer=uninstalled/);
    await page.reload();
    await expect(preview).toBeVisible();
    await expect(tab).toHaveCount(0);

    await plugins.getByRole("button", { name: "Ripristina Saluti" }).click();
    await expectAt(manager, /pluginAnswer=restored/);
    const language = manager.getByRole("region", { name: "Lingua", exact: true });
    await language.getByLabel("Lingua dell'interfaccia").selectOption("en");
    await language.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(manager.locator("html")).toHaveAttribute("lang", "en");
    await expect(
      manager.getByRole("region", { name: "Connectors" }).getByLabel("HTTPS origin"),
    ).toBeVisible();
    await expect(manager.getByText(/Delivery uncertain/)).toBeVisible();
    await manager.getByRole("button", { name: "I have verified" }).click();
    await expect(manager.getByText(/Delivery uncertain/)).toHaveCount(0);
    if (barrier === "barrier_report_missing") {
      await expect(manager.locator('[data-code="barrier_report_missing"]')).toHaveText(
        "Plugins with code are off. This server has no approved barrier report.",
      );
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(contact);
    await expect(page.getByRole("tab", { name: "Greetings", exact: true })).toBeVisible();
    const english = page.getByRole("tabpanel", { name: "Greetings", exact: true });
    await expect(english.getByText("Hello from Saluti!", { exact: true })).toBeVisible();
    await expect(english.getByText("Contact name: Contatto Saluti", { exact: true })).toBeVisible();
    await expect(english.getByText("Phone access denied.", { exact: true })).toBeVisible();
    await checkContendedTab(english, "Please try again.", "Contact name access denied.");
    await page.route(`**${contact}/plugin-tabs`, (route) => route.fulfill({ status: 503 }), {
      times: 1,
    });
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
    const slot = page.getByRole("region", { name: "From plugins", exact: true });
    await expect(slot.getByRole("status")).toHaveText("Plugin tabs are unavailable.");
    await expect(slot.getByRole("tab")).toHaveCount(0);
    expectNoPageErrors(errors);

    const release = new URL("../../../../plugins/saluti/release/", import.meta.url);
    const source = new URL("manifest.json", release);
    const added = new URL(".extra", release);
    const original = await readFile(source, "utf8");
    const altered = original.replace("Ciao da Saluti!", "Ciao da saluti!");
    expect(altered).not.toBe(original);
    try {
      await writeFile(added, "unexpected", { flag: "wx" });
      const afterAddition = await context.request.get(`${contact}/plugin-tabs`);
      expect(afterAddition.status()).toBe(200);
      expect(await afterAddition.json()).toEqual([
        { pluginId: extra.id, content: previewView.content },
      ]);
      await manager.goto("/settings");
      const englishPlugins = manager.getByRole("region", { name: "Plugins", exact: true });
      const englishRow = englishPlugins.locator("li").filter({ hasText: saluti.id });
      await expect(englishRow.getByText("Disabled", { exact: true })).toBeVisible();
      // The fault is the first thing of the list, with what stops and one action.
      const toFix = englishPlugins.getByRole("region", { name: "To fix", exact: true });
      await expect(toFix.getByRole("heading", { name: "Saluti has stopped" })).toBeVisible();
      await expect(toFix.getByText("The greeting does not appear on contacts.")).toBeVisible();
      await expect(toFix.getByRole("button", { name: "Check and turn on again" })).toBeVisible();
      await expectAccessible(manager, "plugins with a fault in English");
    } finally {
      await rm(added, { force: true });
    }

    const englishLanguage = manager.getByRole("region", { name: "Language", exact: true });
    await englishLanguage.getByLabel("Interface language").selectOption("it");
    await englishLanguage.getByRole("button", { name: "Save", exact: true }).click();
    await expect(manager.locator("html")).toHaveAttribute("lang", "it");
    try {
      await writeFile(source, altered);
      await salutiRow.getByRole("button", { name: "Controlla e riattiva", exact: true }).click();
      await expectAt(manager, /pluginAnswer=integrity_mismatch/);
      await expect(
        plugins.getByText(
          "I file del plugin ufficiale non corrispondono a questa versione di Weft. Il plugin è disattivato. I tuoi dati sono al sicuro.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(salutiRow.getByText("Disattivato", { exact: true })).toBeVisible();
    } finally {
      await writeFile(source, original);
    }
    await salutiRow.getByRole("button", { name: "Controlla e riattiva", exact: true }).click();
    await expectAt(manager, /pluginAnswer=enabled/);
    await page.goto(contact);
    await expect(page.getByRole("tab", { name: "Saluti", exact: true })).toBeVisible();

    await manager.goto("/settings");
    // Vendite stays uninstalled until a tax regime pack is present, whatever
    // the barrier says. This company has no pack.
    const vendite = plugins.locator("li").filter({ hasText: "com.weft.vendite" });
    const known = await manager.request.post("/vendite/action", {
      data: { operation: "sales.products.list@1" },
    });
    const atLimit = await manager.request.post("/vendite/action", {
      data: { operation: "a".repeat(120) },
    });
    const pastLimit = await manager.request.post("/vendite/action", {
      data: { operation: "a".repeat(121) },
    });
    expect(atLimit.status()).toBe(400);
    expect(pastLimit.status()).toBe(400);
    expect(atLimit.headers()["cache-control"]).toBe("private, no-store");
    expect(pastLimit.headers()["cache-control"]).toBe("private, no-store");
    expect(await atLimit.json()).toEqual({ code: "invalid" });
    expect(await pastLimit.json()).toEqual({ code: "invalid" });
    await expect(vendite).toHaveCount(0);
    await expect(manager.locator('a[href="/vendite"]')).toHaveCount(0);
    expect(known.status()).toBe(403);
    expect(known.headers()["cache-control"]).toBe("private, no-store");
    expect(await known.json()).toEqual({ code: "plugin_disabled" });
    await manager.goto("/vendite");
    await expect(manager.getByRole("button", { name: "Prova Vendite", exact: true })).toHaveCount(
      0,
    );
    await expect(manager.locator("[data-code='plugin_disabled']")).toHaveText(
      "Vendite è spento. I dati restano salvati.",
    );
  } finally {
    await context.close();
  }
});

test("submits interactive plugin forms and menu views with keyboard, error handling, bilingual labels and disable checks", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const pluginId = "com.example.bottega";
  const viewContent = {
    title: { en: "Shelf", it: "Scaffale" },
    messages: {
      en: {
        note: "Shelf note",
        priority: "Priority",
        normal: "Normal",
        high: "High",
        save: "Save shelf",
      },
      it: {
        note: "Nota scaffale",
        priority: "Priorità",
        normal: "Normale",
        high: "Alta",
        save: "Salva scaffale",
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
        action: "bottega.shelf.save@1",
      },
    ],
  };
  const card = {
    format: 2,
    id: pluginId,
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <2.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: { adds: { recordTypes: [], lineKinds: [] }, grants: [], export: false, search: [] },
    actions: [
      { id: "bottega.shelf.save", version: 1, risk: "internal_write", effects: ["records.write"] },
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

  const context = await ownerContext(browser, baseURL);
  const manager = await context.newPage();
  const page = await context.newPage();
  const errors = pageErrors(page);
  let bodyFailed = false;
  let cleanupError: unknown;
  try {
    await manager.goto("/settings");
    const plugins = manager.getByRole("region", { name: "Plugin", exact: true });
    await plugins.locator('input[type="file"][name="manifest"]').setInputFiles({
      name: "manifest.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(card)),
    });
    await plugins.getByRole("button", { name: "Installa plugin" }).click();
    await expectAt(manager, /pluginAnswer=installed/);

    // Open a contact and submit the interactive plugin tab via keyboard in Italian.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Contatto Scaffale");
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
    const contactPath = new URL(page.url()).pathname;

    const shelfTab = page.getByRole("tab", { name: "Scaffale", exact: true });
    await expect(shelfTab).toBeVisible();
    await shelfTab.click();
    const panel = page.getByRole("tabpanel", { name: "Scaffale", exact: true });
    const noteInput = panel.getByLabel("Nota scaffale");
    const prioritySelect = panel.getByLabel("Priorità");
    const submitButton = panel.getByRole("button", { name: "Salva scaffale", exact: true });

    // Full keyboard navigation across controls and focus preservation across submit.
    await noteInput.focus();
    await noteInput.fill("Ripiano A");
    await page.keyboard.press("Tab");
    await expect(prioritySelect).toBeFocused();
    await prioritySelect.selectOption("high");
    await page.keyboard.press("Tab");
    await expect(submitButton).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("alert")).toHaveText(
      "Azione non disponibile. Il plugin non contiene codice per eseguirla.",
    );
    await expect(submitButton).toBeFocused();

    // Server field validation links aria-invalid + aria-describedby and moves focus to the field.
    await noteInput.fill("   ");
    await submitButton.focus();
    await page.keyboard.press("Enter");
    const invalidAlert = panel.getByRole("alert");
    await expect(invalidAlert).toHaveText("Controlla i valori inseriti e riprova.");
    await expect(noteInput).toHaveAttribute("aria-invalid", "true");
    const alertId = await invalidAlert.getAttribute("id");
    expect(alertId).toBeTruthy();
    await expect(noteInput).toHaveAttribute("aria-describedby", String(alertId));
    await expect(noteInput).toBeFocused();

    // Restore valid text; server error shows localized alert and preserves entered text.
    await noteInput.fill("Ripiano A");
    await page.route(`**/plugins/${pluginId}/actions`, (route) => route.fulfill({ status: 503 }), {
      times: 1,
    });
    await submitButton.focus();
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("alert")).toHaveText("Impossibile completare l'azione. Riprova.");
    await expect(noteInput).toHaveValue("Ripiano A");
    await expect(submitButton).toBeFocused();

    // Open the plugin's app.menu entry from the sidebar and verify a11y and missing code feedback.
    const menuLink = page
      .locator(".shell__menu")
      .getByRole("link", { name: "Scaffale", exact: true });
    await expect(menuLink).toBeVisible();
    await menuLink.click();
    await expectAt(page, new RegExp(`/plugins/${pluginId.replaceAll(".", "\\.")}$`));
    await expectAccessible(page, "interactive plugin menu page in Italian");
    await page.getByLabel("Nota scaffale").fill("Voce menu");
    await page.getByRole("button", { name: "Salva scaffale", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      "Azione non disponibile. Il plugin non contiene codice per eseguirla.",
    );

    // Disable the plugin while the page is open, then submit: refuses cleanly.
    const pluginRow = plugins.locator("li").filter({ hasText: pluginId });
    await pluginRow.getByRole("button", { name: "Disattiva", exact: true }).click();
    await expectAt(manager, /pluginAnswer=disabled/);
    await page.getByRole("button", { name: "Salva scaffale", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      "Questo plugin non è più attivo.",
    );
    await expect(page.getByLabel("Nota scaffale")).toBeDisabled();

    // Navigating back to the contact drops the disabled plugin tab and menu entry.
    await page.goto(contactPath);
    await expect(page.getByRole("tab", { name: "Scaffale", exact: true })).toHaveCount(0);
    await expect(
      page.locator(".shell__menu").getByRole("link", { name: "Scaffale", exact: true }),
    ).toHaveCount(0);

    // Re-enable and verify English labels at phone width (390 px).
    await pluginRow.getByRole("button", { name: "Attiva", exact: true }).click();
    await expectAt(manager, /pluginAnswer=enabled/);
    const language = manager.getByRole("region", { name: "Lingua", exact: true });
    await language.getByLabel("Lingua dell'interfaccia").selectOption("en");
    await language.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(manager.locator("html")).toHaveAttribute("lang", "en");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/plugins/${pluginId}`);
    await expect(page.getByRole("heading", { name: "Shelf", exact: true })).toBeVisible();
    await expectAccessible(page, "interactive plugin menu page in English at 390 px");
    await page.getByLabel("Shelf note").fill("Phone entry");
    await page.getByRole("button", { name: "Save shelf", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      "Action unavailable. This plugin has no code to run it.",
    );

    const englishPlugins = manager.getByRole("region", { name: "Plugins", exact: true });
    const englishRow = englishPlugins.locator("li").filter({ hasText: pluginId });
    await englishRow.getByRole("button", { name: "Disable", exact: true }).click();
    await expectAt(manager, /pluginAnswer=disabled/);
    await page.getByRole("button", { name: "Save shelf", exact: true }).click();
    await expect(page.locator("main").getByRole("alert")).toHaveText(
      "This plugin is no longer enabled.",
    );
    expectNoPageErrors(errors);
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    // Restore Italian locale and remove the test plugin so later tests start clean.
    // Surface cleanup failures when the test body itself succeeded.
    try {
      await manager.goto("/settings");
      const langSelect = manager.locator('select[name="locale"]');
      if ((await langSelect.count()) > 0 && (await langSelect.inputValue()) !== "it") {
        await langSelect.selectOption("it");
        await langSelect.locator("xpath=ancestor::form").locator('button[type="submit"]').click();
        await expect(manager.locator("html")).toHaveAttribute("lang", "it");
      }
      const row = manager.locator("li").filter({ hasText: pluginId });
      if ((await row.locator("button[value=uninstall]").count()) > 0) {
        await pluginDetails(row);
        await row.getByRole("button", { name: /Rimuovi|Remove/ }).click();
        await expectAt(manager, /pluginAnswer=uninstalled/);
      }
    } catch (error) {
      cleanupError = error;
    } finally {
      await context.close();
    }
  }
  if (!bodyFailed && cleanupError !== undefined) throw cleanupError;
});

test("lists signed and recovered Meta requests once after reconnecting", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120000);
  const context = await ownerContext(browser, baseURL, true);
  const page = await context.newPage();
  const companyId = process.env.WEFT_COMPANY_ID;
  if (!companyId) throw new Error("Missing test company");
  const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
  const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
    role: BUSINESS_ROLE,
  });
  const jobs = createPool(acceptanceDatabase("WEFT_JOBS_DATABASE_URL", ""), { role: JOBS_ROLE });
  try {
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Meta Lead Ads" }).press("Enter");
    await expectAt(page, /pluginAnswer=installed/);
    const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0] ?? "";
    const id = await withCompany(
      runtime,
      companyId,
      async (c) =>
        (await c.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
    );
    const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
    const scope = { companyId, actor, business };
    const { metaAction, metaTick } = await import("../../../../packages/core/src/meta.ts");
    const site = await createSite(business, companyId, actor, "Meta example");
    const sites =
      (await readTeam(business, companyId, actor)).find((x) => x.id === actor.id)?.siteIds ?? [];
    await setPersonSites(business, companyId, actor, id, [...sites, site]);
    await changePlugin(business, companyId, actor, "enable", "com.weft.meta");
    const config = {
      page: "100",
      form: "101",
      account: "102",
      label: "Example",
      site,
      agent: "",
      token: "synthetic",
      mapping: '{"full_name":"name"}',
    };
    await metaAction(scope, "app", { secret: "sample", verify: "challenge" });
    await metaAction(scope, "save", config);
    const body = JSON.stringify({
      object: "page",
      entry: [
        {
          id: "100",
          changes: [
            { field: "leadgen", value: { page_id: "100", form_id: "101", leadgen_id: "103" } },
          ],
        },
      ],
    });
    const response = await context.request.post("/api/connectors/meta", {
      data: body,
      headers: {
        "x-hub-signature-256":
          "sha256=" + createHmac("sha256", "sample").update(body).digest("hex"),
      },
    });
    expect(response.status()).toBe(200);
    expect(await response.text()).toBe("");
    const send: typeof fetch = async (input) => {
      const key = new URL(String(input)).pathname.split("/").pop();
      return Response.json(
        key === "leads"
          ? { data: [{ id: "103" }, { id: "104" }] }
          : {
              id: key,
              form_id: "101",
              created_time: "2026-01-01",
              field_data: [
                {
                  name: "full_name",
                  values: [key === "103" ? "Sample Arrival" : "Sample Recovery"],
                },
              ],
            },
      );
    };
    for (let i = 0; i < 4; i++) await metaTick(jobs, companyId, send);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/settings");
    await context.setOffline(true);
    await expect(page.locator("#meta")).toContainText("Sample Arrival");
    await context.setOffline(false);
    const queued = page.locator('#meta [id^="queue-"]').filter({ hasText: "Sample Arrival" });
    await queued.getByRole("link", { name: "Sample Arrival" }).tap();
    await page.getByRole("link", { name: "Da assegnare", exact: true }).tap();
    await queued
      .getByRole("button", { name: /^Assegna a / })
      .first()
      .tap();
    await expect(queued).toHaveCount(0);
    await page.getByRole("button", { name: "Recupera ora", exact: true }).tap();
    await expectAt(page, /meta=done/);
    await metaTick(jobs, companyId, send);
    await page.setViewportSize({ width: 1440, height: 900 });
    const language = page.getByRole("region", { name: "Lingua", exact: true });
    await language.getByLabel("Lingua dell'interfaccia").selectOption("en");
    await language.getByRole("button", { name: "Salva", exact: true }).press("Enter");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("#meta").getByRole("button", { name: "Recover now" })).toBeVisible();
    const english = page.getByRole("region", { name: "Language", exact: true });
    await english.getByLabel("Interface language").selectOption("it");
    await english.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "it");
    await page.goto("/contacts?q=Sample");
    for (const name of ["Sample Arrival", "Sample Recovery"])
      await expect(page.getByRole("link", { name, exact: true })).toHaveCount(1);
    await metaAction(scope, "remove", config);
    await changePlugin(business, companyId, actor, "disable", "com.weft.meta");
    await setPersonSites(business, companyId, actor, id, sites);
  } finally {
    await Promise.all([context.close(), runtime.end(), business.end(), jobs.end()]);
  }
});

test("keeps the Meta site and assignee after a refusal", async ({ browser, baseURL }) => {
  await checkMetaRefusal(browser, baseURL, true);
});

test("shows the Meta error and requires a site without JavaScript after a refusal", async ({
  browser,
  baseURL,
}) => {
  await checkMetaRefusal(browser, baseURL, false);
});

async function checkMetaRefusal(browser: Browser, baseURL: string | undefined, scripts: boolean) {
  const context = await ownerContext(browser, baseURL, false, scripts);
  const company = process.env.WEFT_COMPANY_ID;
  if (!company) throw new Error("Missing test company");
  const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
  const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
    role: BUSINESS_ROLE,
  });
  try {
    const page = await context.newPage();
    const actor = await actorOf(runtime, company, page, EMAIL);
    await changePlugin(business, company, actor, "enable", "com.weft.meta");
    try {
      const form = page.locator("#meta form:has([name=mapping])");
      const choose = async () => {
        await page
          .locator("#meta summary")
          .filter({ hasText: "Aggiungi o aggiorna modulo" })
          .click();
        await form.locator("select[name=site]").selectOption({ label: "Torino" });
        await form.locator("select[name=agent]").selectOption(actor.id);
      };
      if (scripts) await beforeScripts(page, "/settings", choose);
      else {
        await page.goto("/settings");
        await choose();
      }
      for (const field of ["account", "page", "form", "label"])
        await form.locator(`input[name=${field}]`).fill("123");
      await typeQuietly(form.locator("input[name=token]"), "synthetic");
      await form.locator("[name=mapping]").fill("{");
      await form.getByRole("button").click();
      await expect(page.getByText("Controlla i dati del modulo.")).toBeVisible();
      if (!scripts) {
        await expect(form.locator("select[name=site]")).toHaveValue("");
        await expect(form.locator("select[name=site]")).toHaveAttribute("required", "");
        return;
      }
      await expect(form.locator("select[name=site] option:checked")).toHaveText("Torino");
      await expect(form.locator("select[name=agent]")).toHaveValue(actor.id);
      await expect(form.locator("[name=mapping]")).toHaveValue("{");
      await expectAt(page, /\/settings$/);
      expect(
        await form
          .locator("input[name=token]")
          .evaluate((input) => (input as HTMLInputElement).value === ""),
      ).toBe(true);
      await page.goto("/records");
      await page.goBack();
      await expect(form.locator("select[name=site]")).toHaveValue("");
      await expect(form.locator("select[name=agent]")).toHaveValue("");
    } finally {
      await changePlugin(business, company, actor, "disable", "com.weft.meta");
    }
  } finally {
    await Promise.all([context.close(), runtime.end(), business.end()]);
  }
}

test("reconnects a personal calendar and displays an external move once", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120000);
  const context = await ownerContext(browser, baseURL, true);
  const page = await context.newPage();
  const companyId = process.env.WEFT_COMPANY_ID;
  if (!companyId) throw new Error("Missing test company");
  const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
  const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
    role: BUSINESS_ROLE,
  });
  const jobs = createPool(acceptanceDatabase("WEFT_JOBS_DATABASE_URL", ""), { role: JOBS_ROLE });
  const previous = [process.env.WEFT_CALENDAR_CLIENT_ID, process.env.WEFT_CALENDAR_CLIENT_SECRET];
  try {
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Google Calendar" }).press("Enter");
    await expectAt(page, /pluginAnswer=installed/);
    const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0] ?? "";
    const id = await withCompany(
      runtime,
      companyId,
      async (c) =>
        (await c.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
    );
    const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
    const scope = { companyId, actor, business };
    const { calendarConsent, calendarComplete, calendarTick, calendarView } = await import(
      "../../../../packages/core/src/calendar.ts"
    );
    process.env.WEFT_CALENDAR_CLIENT_ID = "fixture";
    process.env.WEFT_CALENDAR_CLIENT_SECRET = "fixture";
    const remote = new Map<string, Record<string, unknown>>();
    const send: typeof fetch = async (url, init) => {
      const path = new URL(String(url));
      if (path.hostname === "oauth2.googleapis.com")
        return Response.json({
          access_token: "fixture",
          refresh_token: "fixture",
          scope: "https://www.googleapis.com/auth/calendar.events.owned",
        });
      if (path.hostname === "openidconnect.googleapis.com")
        return Response.json({ sub: "example" });
      if (init?.method === "POST") {
        const row = JSON.parse(String(init.body));
        if (remote.has(row.id)) throw new Error("Duplicate insert");
        remote.set(row.id, { ...row, etag: "1" });
        return Response.json(remote.get(row.id));
      }
      if (path.search) return Response.json({ items: [], nextSyncToken: "next" });
      return Response.json(remote.get(path.pathname.split("/").at(-1) ?? ""));
    };
    const connect = async () => {
      const { url, ticket } = await calendarConsent(scope);
      if (
        !(await calendarComplete(
          scope,
          ticket,
          new URL(url).searchParams.get("state") ?? "",
          "fixture",
          send,
        ))
      )
        throw new Error("Missing connection");
      await calendarTick(jobs, companyId, send);
      await page.goto("/settings");
      await expect(page.locator("#calendar")).toContainText("Calendario collegato");
    };
    const siteId = await createSite(business, companyId, actor, "Calendar example");
    const sites =
      (await readTeam(business, companyId, actor)).find((x) => x.id === actor.id)?.siteIds ?? [];
    await setPersonSites(business, companyId, actor, id, [...sites, siteId]);
    const contact = await createContact(business, companyId, actor, {
      name: "Calendar example",
      kind: "person",
      siteId,
    });
    await addContactActivity(business, companyId, actor, contact, {
      kind: "meeting",
      title: "Example",
      assignee: null,
      localTime: "2036-02-01T10:00",
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await connect();
    const view = await calendarView(scope);
    const pair = Object.entries(view?.links ?? {}).find(
      ([, link]) => view?.items[link.item]?.site === "Calendar example",
    );
    if (!pair) throw new Error("Missing linked appointment");
    const key = pair[0];
    await page.getByRole("button", { name: "Scollega", exact: true }).tap();
    await expectAt(page, /calendar=done/);
    await expect(page.locator("#calendar")).not.toContainText("Calendario collegato");
    await context.setOffline(true);
    await expect(page.locator("#calendar")).toBeVisible();
    await context.setOffline(false);
    remote.set(key, {
      id: key,
      etag: "2",
      start: { dateTime: "2036-02-02T15:15:00Z" },
      end: { dateTime: "2036-02-02T16:15:00Z" },
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await connect();
    await expect(page.locator("#calendar")).toContainText("15:15");
    await page.goto(`/contacts/${contact}`);
    await page.getByText("Dati personali", { exact: true }).tap();
    const warning =
      /Google Calendar secondo l’ultima sincronizzazione: 1\. Weft non le cancella\. Eliminale manualmente/;
    const confirm = page.getByLabel("Confermo la cancellazione irreversibile", { exact: false });
    await expect(confirm.locator("xpath=ancestor::form")).toContainText(warning);
    await confirm.check();
    await page.getByRole("button", { name: "Cancella i dati personali" }).press("Enter");
    await expectAt(page, /\/records\?erased=[\w.-]+#privacy$/);
    await expect(
      page
        .locator("#privacy")
        .getByRole("status")
        .filter({ hasText: "Dati personali cancellati." }),
    ).toContainText(warning);
    expect(remote.has(key)).toBe(true);
    await setPersonSites(business, companyId, actor, id, sites);
  } finally {
    for (const [i, key] of ["WEFT_CALENDAR_CLIENT_ID", "WEFT_CALENDAR_CLIENT_SECRET"].entries()) {
      const value = previous[i];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([context.close(), runtime.end(), business.end(), jobs.end()]);
  }
});

test("assigns, schedules and resolves an after-sales ticket", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  const context = await ownerContext(browser, baseURL, true);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Post-vendita" }).click();
    await expectAt(page, /pluginAnswer=installed/);
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Esempio Supporto");
    await page.getByLabel("Telefono").fill("+390200000097");
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
    await expectAt(page, /done=created/);
    const path = "/plugins/com.weft.after-sales";
    await page.goto(path);
    await page.getByLabel("Nome del contatto o numero ordine").fill("Esempio Supporto");
    await page.getByRole("button", { name: "Cerca", exact: true }).click();
    await page.locator("summary").filter({ hasText: "Ticket di assistenza" }).click();
    const create = page.getByRole("form", { name: "Ticket di assistenza" });
    await create.getByLabel("Contatto").selectOption({ label: "Esempio Supporto · Milano" });
    await create.locator('[name="detail"]').fill("Verifica esempio");
    await create.getByRole("button", { name: "Apri pratica" }).press("Enter");
    const correct = page.getByRole("form", { name: "Correggi", exact: true });
    await correct.getByLabel("Descrizione della pratica").fill("Verifica aggiornata");
    await correct.getByRole("button").click();
    await expect(page.locator("main bdi", { hasText: "Verifica aggiornata" })).toBeVisible();
    await expect(page.getByLabel("Incaricato")).toBeVisible();
    await page.getByLabel("Incaricato").selectOption({ label: "Marco" });
    await page.getByRole("button", { name: "Assegna", exact: true }).click();
    await page.getByLabel("Appuntamento").fill("2028-04-04T10:30");
    await page.getByRole("button", { name: "Programma", exact: true }).click();
    await expect(page.locator("main")).toContainText("10:30");
    await page.goto("/contacts");
    await page.goBack();
    await expect(page.getByRole("form", { name: "Risolvi" })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const resolve = page.getByRole("form", { name: "Risolvi" });
    await resolve.getByLabel("Motivo o soluzione").fill("Verificato");
    await resolve.getByRole("button").tap();
    await expect(page.locator("main")).toContainText("Risolto");
    await page.locator("summary").filter({ hasText: "Cronologia" }).click();
    const history = page.locator("main details ol");
    await expect(correct).toHaveCount(0);
    await expect(history).toContainText("Dati corretti");
    await expect(history).toContainText("Marco");
    await expect(history.locator("li").last()).toContainText(/Marco.*Marco/);
    await expect(history).not.toContainText(/[a-f0-9]{8}-[a-f0-9]{4}-/);
    const english = await browser.newContext({
      baseURL: baseURL ?? ORIGIN,
      extraHTTPHeaders: { "Accept-Language": "en-US" },
      locale: "en-US",
      viewport: { width: 390, height: 844 },
    });
    try {
      await english.addCookies(
        (await context.cookies()).filter((cookie) => cookie.name !== "weft_locale"),
      );
      const phone = await english.newPage();
      await phone.goto(`${path}?closed=1`);
      await expect(phone.locator("main")).toContainText("Resolved");
    } finally {
      await english.close();
    }
    await page.goto("/settings");
    await page
      .locator("li")
      .filter({ hasText: "com.weft.after-sales" })
      .getByRole("button", { name: "Disattiva", exact: true })
      .click();
    await expectAt(page, /pluginAnswer=disabled/);
    await page.goto(path);

    await expect(page.locator("main")).not.toContainText("Esempio Supporto");
  } finally {
    await context.close();
  }
});

test("opens today's callback form without dialing and drops the queue on disable", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const context = await ownerContext(browser, baseURL, true);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Clienti attivi" }).click();
    await expectAt(page, /pluginAnswer=installed/);
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Esempio Richiamo");
    await page.getByLabel("Telefono").fill("+390200000098");
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
    await expectAt(page, /done=created/);
    const contact = new URL(page.url()).pathname;
    await page.locator("#open-status").click();
    const status = page.locator("#status");
    await status.getByLabel("Nuovo stato").selectOption({ label: "In contatto" });
    await status.getByRole("button", { name: "Cambia lo stato" }).click();
    await expectAt(page, /done=status/);
    const path = "/plugins/com.weft.active-customers";
    await page.goto("/contacts");
    await page
      .locator(".shell__menu")
      .getByRole("link", { name: "Chiamate di oggi", exact: true })
      .click();
    const link = page.getByRole("link", { name: "Richiama Esempio Richiamo" });
    await expect(link.locator("..")).toContainText("In contatto, nessuna chiamata pianificata");
    await link.press("Enter");
    await expect(page).toHaveURL(new URL(contact + "?callback=1#register-call", page.url()).href);
    const kind = page.getByRole("form", { name: "Programma attività" }).locator('[name="kind"]');
    await expect(kind).toBeVisible();
    await expect(kind).toHaveValue("call");
    await page.goBack();
    await expect(link).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await link.tap();
    await expect(kind).toBeVisible();
    const english = await browser.newContext({
      baseURL: baseURL ?? ORIGIN,
      locale: "en-US",
      viewport: { width: 390, height: 844 },
    });
    try {
      await english.addCookies(
        (await context.cookies()).filter((cookie) => cookie.name !== "weft_locale"),
      );
      const phone = await english.newPage();
      await phone.goto(path);
      await expect(
        phone.getByRole("link", { name: "Call back Esempio Richiamo" }).locator(".."),
      ).toContainText("In contact, no call scheduled");
    } finally {
      await english.close();
    }
    await page.goto("/settings");
    await page
      .locator("li")
      .filter({ hasText: "com.weft.active-customers" })
      .getByRole("button", { name: "Disattiva", exact: true })
      .click();
    await expectAt(page, /pluginAnswer=disabled/);
    await page.goto(path);
    await expect(link).toHaveCount(0);
    await expect(page.locator("main")).not.toContainText("Esempio Richiamo");
  } finally {
    await context.close();
  }
});

test("runs simulated email and two messaging lines with text-free alerts in Conversations", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const context = await ownerContext(browser, baseURL, true);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Conversazioni" }).click();
    await expectAt(page, /pluginAnswer=installed/);

    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Elena Verdi");
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
    await expectAt(page, /done=created/);
    const contact = new URL(page.url()).pathname;
    const path = "/plugins/com.weft.conversations";
    // The set-up of the channels has its own page. The inbox holds conversations only.
    const setup = "/settings/channels";
    // A form of the set-up sits in a disclosure: open it unless it is open already.
    const open = async (form: Locator, summary: string | RegExp) => {
      if (await form.isVisible()) return;
      await page.locator("summary").filter({ hasText: summary }).first().click();
      await expect(form).toBeVisible();
    };
    await page.goto(path);
    await expect(page.getByTestId("conversations-inbox")).toBeVisible();
    await expect(page.getByTestId("conversations-inbox").locator("details")).toHaveCount(0);
    await expect(page.getByText("Plugin: ", { exact: false })).toHaveCount(0);
    await page.getByRole("link", { name: "Canali", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Canali" })).toBeVisible();

    const simForm = page.getByTestId("conversations-simulate-form");
    // 1) Simulated Email message
    await open(simForm, "Simula messaggio in arrivo");
    await simForm.getByLabel("ID contatto").fill(contact.slice("/contacts/".length));
    await simForm.getByLabel("Canale e linea").selectOption("email:default");
    await simForm.getByLabel("Nome mittente").fill("Elena Verdi");
    await simForm.getByLabel("Email mittente").fill("elena.verdi@example.test");
    await simForm.getByLabel("Oggetto").fill("Ordine 101");
    await simForm
      .getByLabel("Messaggio")
      .fill("Segreto cliente email non deve apparire negli avvisi.");
    await simForm.getByRole("button", { name: "Ricevi messaggio simulato" }).click();
    await expectAt(page, /notice=received/);

    await page.goto(path);
    // The list never sends a text that nobody asked for.
    const list = page.getByTestId("conversations-thread-list");
    const fresh = list.getByRole("listitem").filter({ hasText: "Nuovo" });
    await expect(fresh).toHaveCount(1);
    await expect(list).not.toContainText("Segreto cliente email");
    await fresh.getByRole("link").click();
    await expectAt(page, /thread=/);
    const thread = new URL(page.url()).searchParams.get("thread");
    await expect(page.getByTestId("conversations-messages")).toContainText("Riservato");
    await page.goto(`${contact}#contact-plugins`);
    await page.getByRole("tab", { name: "Conversazioni", exact: true }).click();
    const history = page.getByRole("tabpanel", { name: "Conversazioni", exact: true });
    await history.locator(`a[href="${path}?thread=${thread}"]`).click();
    await expect(page.getByTestId("conversations-messages")).toContainText("Segreto cliente email");

    // 2) Simulated Sales line message
    await page.goto(setup);
    await open(simForm, "Simula messaggio in arrivo");
    await simForm.getByLabel("Canale e linea").selectOption("simulated:sales");
    await simForm.getByLabel("Nome mittente").fill("Paolo Rossi");
    await simForm.getByLabel("Messaggio").fill("Richiesta su linea Vendite.");
    await simForm.getByRole("button", { name: "Ricevi messaggio simulato" }).click();
    await expectAt(page, /notice=received/);

    await page.goto(path);
    await expect(fresh).toHaveCount(1);
    // 3) Simulated Support line message
    await page.goto(setup);
    await open(simForm, "Simula messaggio in arrivo");
    await simForm.getByLabel("Canale e linea").selectOption("simulated:support");
    await simForm.getByLabel("Nome mittente").fill("Sara Neri");
    await simForm.getByLabel("Messaggio").fill("Richiesta su linea Assistenza.");
    await simForm.getByRole("button", { name: "Ricevi messaggio simulato" }).click();
    await expectAt(page, /notice=received/);

    // Who has waited longest is first. The text arrives when this person asks for it, and goes again.
    await page.goto(path);
    await expect(fresh).toHaveCount(2);
    const names = page.getByTestId("conversations-waiting").locator(".queue__name");
    await expect(names).toHaveText([/./, /^Paolo Rossi/, /^Sara Neri/]);
    expect(await page.content()).not.toContain("Richiesta su linea");
    await page.getByRole("button", { name: "Mostra il testo dell’ultimo messaggio" }).click();
    await expect(list).toContainText("Richiesta su linea Vendite.");
    await page.reload();
    await expect(list).toContainText("Richiesta su linea Assistenza.");
    await page.getByRole("button", { name: "Nascondi il testo dell’ultimo messaggio" }).click();
    await expect(list).not.toContainText("Richiesta su linea");
    // By the person who writes, never by what they write.
    const search = page.getByTestId("conversations-search");
    await search.getByLabel("Cerca una persona").fill("paolo");
    await search.getByRole("button", { name: "Cerca" }).click();
    await expect(names).toHaveText([/^Paolo Rossi/]);
    await page.getByRole("link", { name: "Togli i filtri" }).click();
    await expect(names).toHaveCount(3);

    // Filter by Sales line and Support line separately.
    await search.getByLabel("Canale").selectOption("simulated:sales");
    await search.getByRole("button", { name: "Cerca" }).click();
    await expect(page.getByTestId("conversations-thread-list")).toContainText("Paolo Rossi");
    await expect(page.getByTestId("conversations-thread-list")).not.toContainText("Sara Neri");

    await search.getByLabel("Canale").selectOption("simulated:support");
    await search.getByRole("button", { name: "Cerca" }).click();
    await expect(page.getByTestId("conversations-thread-list")).toContainText("Sara Neri");
    await expect(page.getByTestId("conversations-thread-list")).not.toContainText("Paolo Rossi");

    // Open thread and send a reply.
    await page.getByTestId("conversations-thread-list").getByRole("link").first().click();
    // "No reply needed" takes it out of the queue, says who did it, and goes back.
    const clear = page.getByTestId("conversations-clear");
    await clear.getByRole("button", { name: "Non serve risposta" }).click();
    await expectAt(page, /notice=cleared/);
    await expect(clear).toContainText("Marco");
    await clear.getByRole("button", { name: "Rimetti fra chi aspetta" }).click();
    await expectAt(page, /notice=restored/);
    const replyForm = page.getByTestId("conversations-reply-form");
    await replyForm.getByLabel("Risposta").fill("Grazie, ti ricontattiamo subito.");
    await replyForm.getByRole("button", { name: "Invia risposta" }).click();
    await expectAt(page, /notice=sent/);
    await expect(page.getByTestId("conversations-messages")).toContainText(
      "Grazie, ti ricontattiamo subito.",
    );

    // Save a shared quick reply template.
    await page.goto(setup);
    const tplForm = page.getByTestId("conversations-template-form");
    await open(tplForm, "Aggiungi o cambia un testo");
    await tplForm.getByLabel("Identificativo").fill("conferma_base");
    await tplForm.getByLabel("Titolo").fill("Conferma rapida");
    await tplForm.getByLabel("Testo").fill("Ciao {{contact_name}}, confermato.");
    await tplForm.getByRole("button", { name: "Salva modello" }).click();
    await expectAt(page, /notice=template_saved/);
    await expect(page.getByTestId("conversations-templates-list")).toContainText("Conferma rapida");

    // Every line is simulated: nobody sees the sequences, and the other parts stay.
    await expect(page.getByTestId("conversations-channels-list")).toBeVisible();
    await expect(page.getByTestId("conversations-wait-rule-form")).toBeVisible();
    await expect(page.getByTestId("conversations-sequences")).toHaveCount(0);

    // The first real line brings them back.
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Email del negozio" }).tap();
    await expectAt(page, /pluginAnswer=installed/);
    await page.goto(setup);
    await page.getByText("Configura casella", { exact: true }).tap();
    const config = page.getByTestId("mail-config");
    await config.locator('[name="address"]').fill("inbox@example.test");
    await config.locator('[name="operator"]').selectOption({ label: "Marco" });
    await config.locator('[name="site"]').selectOption({ label: "Milano" });
    await config.locator('[name="purpose"]').fill("archive");
    await config.getByRole("checkbox").check();
    await config.getByRole("button").tap();
    await expectAt(page, /notice=mail_saved/);

    // Commit the first POST, drop its response, then replay the identical request.
    const contactId = contact.slice("/contacts/".length);
    const seqForm = page.getByTestId("conversations-sequence-form");
    await open(seqForm, "Aggiungi o cambia una sequenza");
    await seqForm.getByLabel("Identificativo sequenza").fill("promemoria_browser");
    await seqForm.getByLabel("Nome sequenza").fill("Promemoria visita");
    await seqForm.getByLabel("Canale e linea").selectOption("simulated:sales");
    await seqForm.locator('[name="step1Body"]').fill("Promemoria automatico passo 1.");
    await seqForm.locator('[name="step2Body"]').fill("Promemoria automatico passo 2.");
    await seqForm.locator('[name="step2Delay"]').fill("0");
    await seqForm.getByRole("button", { name: "Salva sequenza" }).press("Enter");
    await expectAt(page, /notice=sequence_saved/);
    const enrollForm = page.getByTestId("conversations-enroll-form");
    await enrollForm.getByLabel("ID contatto").fill(contactId);
    let replayed = false;
    await page.route("**/settings/channels**", async (route) => {
      if (route.request().method() !== "POST" || replayed) return route.continue();
      const committed = await route.fetch({ maxRedirects: 0 });
      expect(committed.status()).toBeLessThan(400);
      await context.setOffline(true);
      await committed.dispose();
      await context.setOffline(false);
      replayed = true;
      await route.continue();
    });
    await enrollForm.getByRole("button", { name: "Iscrivi contatto" }).tap();
    await expectAt(page, /notice=sequence_enrolled/);
    expect(replayed).toBe(true);
    const enrollmentsList = page.getByTestId("conversations-enrollments-list");
    await expect(enrollmentsList.locator("li")).toHaveCount(1);
    const run = page.getByTestId("conversations-run-sequences").getByRole("button");
    await run.tap();
    await expectAt(page, /notice=sequence_sent/);
    await expect(enrollmentsList).toContainText("Passo 2 di 2");
    await enrollmentsList.getByRole("button", { name: "Metti in pausa" }).press("Enter");
    await expectAt(page, /notice=sequence_paused/);
    await run.tap();
    await expectAt(page, /notice=sequence_idle/);
    await page.goto("/settings");
    const language = page.getByRole("region", { name: "Lingua", exact: true });
    await language.getByLabel("Lingua dell'interfaccia").selectOption("en");
    await language.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(setup);
    await expect(enrollmentsList).toContainText("Step 2 of 2");
    await enrollmentsList.getByRole("button", { name: "Resume" }).tap();
    await expectAt(page, /notice=sequence_resumed/);
    await run.press("Enter");
    await expectAt(page, /notice=sequence_sent/);
    await expect(enrollmentsList).toContainText("Completed");
    await page.goto("/settings/automation");
    const entry = page.getByRole("region", { name: /^Sequence · .*Promemoria visita/i });
    await entry.getByRole("button", { name: /Pause sequence · Promemoria visita/ }).press("Enter");
    await expect(entry.getByText("Paused", { exact: true })).toBeVisible();
    await page.goto(setup);
    await expect(page.getByTestId("conversations-sequences-list")).toContainText("Paused");
    await expect(enrollForm.locator("option", { hasText: "Promemoria visita" })).toHaveCount(0);
    await open(seqForm, "Add or change a sequence");
    await seqForm.locator('[name="slug"]').fill("promemoria_browser");
    await seqForm.locator('[name="name"]').fill("Promemoria visita");
    await seqForm.locator('[name="step1Body"]').fill("A new step");
    await seqForm.getByRole("button", { name: "Save sequence" }).press("Enter");
    const notice = page.getByTestId("conversations-notice");
    await expect(notice).toContainText("Sending remains paused.");
    await notice.getByRole("link", { name: "Automation rules" }).click();
    await entry
      .getByRole("button", { name: /Assign and keep paused · Promemoria visita/ })
      .press("Enter");
    await expect(entry.getByText("Revision 4", { exact: true })).toBeVisible();
    await entry
      .getByRole("button", { name: /Assign and resume · Promemoria visita/ })
      .press("Enter");
    await expect(entry.getByText("Restart requested", { exact: true })).toBeVisible();
    await entry.getByRole("link", { name: /View enrollment results · Promemoria visita/ }).click();
    await expect(page.getByRole("heading", { name: /Promemoria visita/ })).toBeVisible();
    await expect(page.locator("main time")).toBeVisible();
    await expect(page.getByRole("main")).toContainText("Completed");
    await page.goto(path);
    await page
      .getByTestId("conversations-thread-list")
      .getByRole("link")
      .filter({ hasText: "Elena Verdi" })
      .filter({ hasText: "Sales line" })
      .tap();
    const messages = page.getByTestId("conversations-messages").locator("li");
    await expect(messages).toHaveCount(2);
    await expect(messages.nth(0)).toContainText("Promemoria automatico passo 1.");
    await expect(messages.nth(1)).toContainText("Promemoria automatico passo 2.");
    await page.goto("/settings");
    const english = page.getByRole("region", { name: "Language", exact: true });
    await english.getByLabel("Interface language").selectOption("it");
    await english.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "it");
    await page.goto(setup);

    // Running due steps with missing channel sends nothing and reports channel unavailable.
    await open(seqForm, "Aggiungi o cambia una sequenza");
    await seqForm.getByLabel("Identificativo sequenza").fill("absent_browser");
    await seqForm.getByLabel("Nome sequenza").fill("Linea assente");
    await seqForm.getByLabel("Canale e linea").selectOption("whatsapp_web:sales");
    await seqForm.locator('[name="step1Body"]').fill("Nessuna consegna");
    await seqForm.getByRole("button", { name: "Salva sequenza" }).tap();
    await expectAt(page, /notice=sequence_saved/);
    const missingSequence = page
      .getByTestId("conversations-sequences-list")
      .getByRole("listitem")
      .filter({ hasText: "absent_browser" });
    const code = await missingSequence.locator("code").last().innerText();
    expect(code).toMatch(/^[a-f0-9]{8}$/);
    const label = `Linea assente · ${code}`;
    await expect(enrollForm.getByRole("option", { name: label, exact: true })).toHaveCount(1);
    await enrollForm.locator("select").selectOption({ label });
    await enrollForm.getByLabel("ID contatto").fill(contactId);
    await enrollForm.getByRole("button", { name: "Iscrivi contatto" }).tap();
    await expectAt(page, /notice=sequence_enrolled/);
    await run.tap();
    await expectAt(page, /notice=channel_missing/);
    await expect(page.getByTestId("enrollment-channel-missing")).toBeVisible();

    // Phone width check in Italian.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId("conversations-sequences")).toBeVisible();
    const sideways = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
    expect(await sideways()).toBe(0);
    await page.goto(path);
    await expect(page.getByTestId("conversations-inbox")).toBeVisible();

    const company = process.env.WEFT_COMPANY_ID;
    const runtimeUrl = process.env.WEFT_DATABASE_URL;
    const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    const cookie = await sessionToken(page);
    const token = cookie ? decodeURIComponent(cookie).split(".")[0] : undefined;
    if (!company || !runtimeUrl || !businessUrl || !token)
      throw new Error("Missing browser import fixture");
    const runtime = createPool(runtimeUrl);
    const business = createPool(businessUrl, { role: BUSINESS_ROLE });
    try {
      const id = await withCompany(
        runtime,
        company,
        async (client) =>
          (
            await client.query<{ id: string }>("select id from weft_auth.users where email=$1", [
              EMAIL,
            ])
          ).rows[0]?.id,
      );
      if (!id) throw new Error("Missing owner");
      const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session: token } };
      const session = await openImportSession(business, company, actor, {
        source: "browser_mail",
        adapterKind: "conversations",
        batchKey: "archive",
      });
      const bytes = Buffer.from("%PDF-1.4 archive sample");
      const sentAt = "2024-01-01T10:00:00Z";
      const receipt = await importConversation(business, company, actor, session, {
        sourceTable: "mail",
        sourceKey: "1",
        channelKind: "email",
        lineKey: "default",
        direction: "inbound",
        contactId,
        body: "",
        sentAt,
        attachments: [
          {
            sourceTable: "originals",
            sourceKey: "1",
            authorId: id,
            createdAt: sentAt,
            subjects: [contactId],
            purpose: "operational",
            displayName: "archive.pdf",
            bytes,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ],
      });
      await closeImportSession(business, company, actor, session, "completed");
      if (receipt.outcome !== "applied") throw new Error("Missing archived message");
      await page.goto(`${path}?thread=${receipt.threadId}`);
      await page
        .getByTestId("conversations-messages")
        .getByRole("button", { name: /archive\.pdf/ })
        .tap();
      const pending = page.waitForEvent("download");
      await page.locator('form[action="/files/c/download"] button').tap();
      const downloaded = await pending;
      expect(downloaded.suggestedFilename()).toBe("archive.pdf");
      expect(await readFile(await downloaded.path())).toEqual(bytes);
    } finally {
      await Promise.all([runtime.end(), business.end()]);
    }

    // Same sender and subject, independent roots. Respond to the older one.
    for (const id of ["one", "two"]) {
      // A fresh page: the notice of the first message must not answer for the second.
      await page.goto(setup);
      const simulate = page.getByTestId("mail-simulate");
      if (!(await simulate.isVisible()))
        await page.locator("summary").filter({ hasText: "Simula posta .test" }).tap();
      await simulate.locator('[name="address"]').fill("inbox@example.test");
      await simulate.getByRole("checkbox").check();
      await simulate.locator('[name="sender"]').fill("buyer@example.test");
      await simulate.locator('[name="subject"]').fill("Order");
      await simulate.locator('[name="messageId"]').fill(`<${id}@example.test>`);
      await simulate.locator('[name="body"]').fill(`Request ${id}`);
      await simulate.getByRole("button").tap();
      await expectAt(page, /notice=received/);
    }
    await page.goto(path);
    const mailThreads = page
      .getByTestId("conversations-thread-list")
      .getByRole("link")
      .filter({ hasText: "buyer@example.test" });
    await expect(mailThreads).toHaveCount(2);
    // The first message has waited longer than the second.
    await mailThreads.first().tap();
    await expect(messages).toHaveCount(1);
    await expect(messages.first()).toContainText("Request one");
    await context.setOffline(true);
    await replyForm.locator("textarea").fill("Answer one");
    await context.setOffline(false);
    await replyForm.getByRole("button", { name: "Invia risposta", exact: true }).press("Enter");
    await expectAt(page, /notice=sent/);
    await page.reload();
    await expect(messages).toHaveCount(2);
    await expect(messages.last()).toContainText("Answer one");
    // On a phone the conversation takes the place of the list.
    await expect(mailThreads.first()).toBeHidden();
    await page.getByRole("link", { name: "Torna all’elenco" }).tap();
    await mailThreads.first().tap();
    await expect(messages).toHaveCount(1);
    await expect(messages.first()).toContainText("Request two");
    await page.goto(setup);
    const existing = page.getByTestId("mail-existing");
    await open(existing, "inbox@example.test");
    await expect(existing.locator('[name="address"]')).toHaveValue("inbox@example.test");
    await expect(existing.locator('[name="purpose"]')).toHaveValue("archive");
    await expect(existing.getByRole("checkbox")).toBeChecked();
    await page.getByRole("button", { name: /Revoca delega per inbox/ }).tap();
    await expectAt(page, /notice=mail_saved/);
    await page.reload();
    await open(existing, "inbox@example.test");
    await expect(existing.getByRole("checkbox")).not.toBeChecked();

    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa WhatsApp Business" }).tap();
    await expectAt(page, /pluginAnswer=installed/);
    await page.goto(setup);
    const wa = page.getByTestId("wa-new").locator("form");
    await page.getByTestId("wa-new").locator("summary").tap();
    const secret = randomUUID();
    await wa.locator('[name="account"]').fill("101");
    await wa.locator('[name="line"]').fill("202");
    await wa.locator('[name="site"]').selectOption({ label: "Milano" });
    await wa.getByLabel("Marco", { exact: true }).check();
    await wa.locator('[name="purpose"]').fill("archive");
    await wa.locator('[name="delegated"]').check();
    await wa.locator('[name="app"]').fill(secret);
    await wa.locator('[name="verify"]').fill(randomUUID());
    await wa.locator('[name="token"]').fill(randomUUID());
    await wa.getByRole("button").tap();
    await expect(page.locator('input[name="line"][readonly][value="202"]')).toHaveCount(1);
    {
      const body = JSON.stringify({
        entry: [
          {
            id: "101",
            changes: [
              {
                field: "messages",
                value: {
                  metadata: { phone_number_id: "202" },
                  messages: [
                    {
                      from: "1234567",
                      id: "wamid.example",
                      type: "text",
                      text: { body: "Synthetic question" },
                      timestamp: String(Math.floor(Date.now() / 1000)),
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const incoming = await context.request.post("/api/connectors/whatsapp?account=101", {
        data: body,
        headers: {
          "x-hub-signature-256":
            "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
        },
      });
      expect(incoming.status()).toBe(200);
      await page.goto(path);
      await page
        .getByTestId("conversations-thread-list")
        .getByRole("link", { name: /WhatsApp 202/ })
        .tap({ timeout: 10000 });
      await expect(messages).toContainText("Synthetic question");
      await page
        .getByRole("button", { name: "Prendi in carico", exact: true })
        .tap({ timeout: 10000 });
      const reply = page.getByTestId("conversations-reply-form");
      await expect(reply).toBeVisible();
      await context.setOffline(true);
      await reply.locator("textarea").fill("Synthetic answer");
      await context.setOffline(false);
      await reply
        .getByRole("button", { name: "Invia risposta", exact: true })
        .tap({ timeout: 10000 });
      await expectAt(page, /notice=sent/);
      await expect(messages.last()).toContainText("Synthetic answer");
      const upload = page.getByTestId("wa-upload");
      const sample = Buffer.alloc(5000000);
      sample.write("%PDF-1.4 sample");
      await upload
        .locator('input[type="file"]')
        .setInputFiles({ name: "sample.pdf", mimeType: "text/plain", buffer: sample });
      await upload.locator('button[type="submit"]').tap({ timeout: 10000 });
      await expect(messages.last()).toContainText("sample.pdf", { timeout: 15000 });
      await expectAt(page, /notice=sent/);
      const old = JSON.parse(body);
      Object.assign(old.entry[0].changes[0].value.messages[0], {
        from: "111222333",
        id: "wamid.old",
        timestamp: "1700000000",
      });
      const older = JSON.stringify(old);
      expect(
        (
          await context.request.post("/api/connectors/whatsapp?account=101", {
            data: older,
            headers: {
              "x-hub-signature-256":
                "sha256=" + createHmac("sha256", secret).update(older).digest("hex"),
            },
          })
        ).status(),
      ).toBe(200);
      await page.goto(path);
      await page
        .getByTestId("conversations-thread-list")
        .getByRole("link", { name: /111222333/ })
        .tap({ timeout: 10000 });
      await page
        .getByRole("button", { name: "Prendi in carico", exact: true })
        .tap({ timeout: 10000 });
      await expect(reply.locator('input[name="waValue.0.nome"]')).toBeVisible();
      // Start on a fresh page so no scripts from the claim navigation are running.
      const slow = await context.newPage();
      const editor = slow.getByTestId("conversations-reply-form");
      const parameter = editor.locator('input[name="waValue.0.nome"]');
      await beforeScripts(slow, page.url(), async () => {
        await parameter.fill("Ada");
        await parameter.blur();
        await expect(editor.getByText("Ciao Ada")).toHaveCount(0);
      });
      await expect(parameter).toHaveValue("Ada");
      await expect(editor.getByText("Ciao Ada")).toBeVisible();
      await parameter.fill("Eva");
      await expect(editor.getByText("Ciao Eva")).toBeVisible();
      // History restoration can race hydration. Compare the displayed choice with
      // the fields sendReplyAction receives, including the approved revision.
      const menu = editor.locator("select");
      const templateFields = () =>
        editor.evaluate((form) => {
          const data = new FormData(form as HTMLFormElement);
          return [data.get("waTemplate"), data.get("waLanguage"), data.get("waRevision")];
        });
      const visit = await templateFields();
      expect(visit).toEqual(["visit", "it", expect.any(String)]);
      for (let i = 0; i < 5; i++) {
        await menu.selectOption({ label: "welcome (it)" });
        await parameter.fill("Ada");
        await expect(editor.getByText("Benvenuto Ada")).toBeVisible();
        const welcome = await templateFields();
        expect(welcome).toEqual(["welcome", "it", expect.any(String)]);
        expect(welcome[2]).not.toBe(visit[2]);
        await slow.goto("/settings");
        await slow.goBack();
        await expect(menu.locator("option:checked")).toHaveText("visit (it)");
        expect(await templateFields()).toEqual(visit);
        await expect(parameter).toHaveValue("111222333");
        await expect(editor.getByText("Ciao 111222333")).toBeVisible();
      }
      // Check the actual server action POST too. This unlinked thread cannot
      // deliver a template to a contact.
      const posting = slow.waitForRequest(
        (request) => request.method() === "POST" && new URL(request.url()).pathname === path,
      );
      await editor.getByRole("button", { name: "Invia risposta", exact: true }).click();
      const request = await posting;
      const posted = await new Response(request.postData(), {
        headers: { "content-type": request.headers()["content-type"] ?? "" },
      }).formData();
      // React prefixes the field names in the multipart request.
      const sent = ["waTemplate", "waLanguage", "waRevision"].map(
        (field) => [...posted].find(([key]) => key.endsWith(field))?.[1],
      );
      expect(sent).toEqual(visit);
      await slow.close();
    }

    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa WhatsApp Web" }).tap();
    await expectAt(page, /pluginAnswer=installed/);
    await page.goto(setup);
    const lines = page.getByTestId("web-lines");
    await lines.getByText("Aggiungi linea").tap();
    const form = lines.locator("details").filter({ hasText: "Aggiungi linea" }).locator("form");
    const hook = randomUUID();
    await form.locator('[name="session"]').fill("sales");
    await form.locator('[name="label"]').fill("Web sales");
    await form.locator('[name="phone"]').fill("12025550100");
    await form.locator('[name="site"]').selectOption({ label: "Milano" });
    await form.getByLabel("Marco", { exact: true }).check();
    await form.locator('[name="delegated"]').check();
    await form.locator('[name="purpose"]').fill("archive");
    await form.locator('[name="apiKey"]').fill(randomUUID());
    await form.locator('[name="secret"]').fill(hook);
    await form.locator('[name="ack"]').check();
    await form.getByRole("button").press("Enter");
    await expect(lines.locator('[name="session"][readonly]')).toHaveCount(1);
    await page.reload();
    await lines.locator("summary").filter({ hasText: "Web sales" }).tap();
    await lines.getByRole("button", { name: "Collega o riconnetti" }).tap();
    await expect(lines.locator("output")).toHaveText("Collegata");
    const envelope = JSON.stringify({
      event: "message.received",
      sessionId: "sales",
      idempotencyKey: "browser-in",
      timestamp: new Date().toISOString(),
      data: {
        id: "web-in",
        from: "123@lid",
        chatId: "123@lid",
        to: "12025550100@c.us",
        fromMe: false,
        isGroup: false,
        type: "chat",
        body: "Question",
        timestamp: Math.floor(Date.now() / 1000),
      },
    });
    for (let i = 0; i < 2; i++) {
      const response = await context.request.post("/api/connectors/openwa?session=sales", {
        data: envelope,
        headers: {
          "X-OpenWA-Signature":
            "sha256=" + createHmac("sha256", hook).update(envelope).digest("hex"),
        },
      });
      expect(response.status()).toBe(204);
    }
    await page.goto(path);
    await page
      .getByTestId("conversations-thread-list")
      .getByRole("link", { name: /Web sales/ })
      .tap();
    await expect(messages).toHaveCount(1);
    await page.getByRole("button", { name: "Prendi in carico", exact: true }).tap();
    await expect(page.getByText("Numero di telefono non verificato.")).toBeVisible();
    await context.setOffline(true);
    await replyForm.locator("textarea").fill("Web reply");
    await context.setOffline(false);
    await replyForm.getByRole("button", { name: "Invia risposta", exact: true }).press("Enter");
    await expectAt(page, /notice=sent/);
    await page.reload();
    await expect(messages).toHaveCount(2);
    await expect(messages.last()).toContainText("Web reply");

    await test.step("says that the duplicate check did not run once Luca has used them all", () =>
      checkDuplicateLimit(browser, page));

    // Disable plugin and verify inbox is no longer served.
    await page.goto("/settings");
    await page
      .locator("li")
      .filter({ hasText: "com.weft.conversations" })
      .getByRole("button", { name: "Disattiva", exact: true })
      .click();
    await expectAt(page, /pluginAnswer=disabled/);
    await page.goto(path);
    await expect(page.getByTestId("conversations-inbox")).toHaveCount(0);
    expect((await page.goto(setup))?.status()).toBe(404);
  } finally {
    await context.close();
  }
});

/**
 * Luca, who does not see every contact, opens conversations before and at the limit of his checks.
 * To enter messages he is also a site manager for the time of this step, without the second factor
 * that role asks for.
 */
async function checkDuplicateLimit(browser: Browser, ownerPage: Page) {
  const company = process.env.WEFT_COMPANY_ID;
  const runtimeUrl = process.env.WEFT_DATABASE_URL;
  const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
  if (!company || !runtimeUrl || !businessUrl) throw new Error("Missing test database");
  const context = await browser.newContext({ baseURL: ORIGIN, locale: "it-IT" });
  const runtime = createPool(runtimeUrl);
  const business = createPool(businessUrl, { role: BUSINESS_ROLE });
  const owner = await actorOf(runtime, company, ownerPage, EMAIL);
  const all = await readRoles(business, company, owner);
  const manager = all.find(({ readyKey }) => readyKey === "site_manager")?.id;
  if (!manager) throw new Error("Missing site manager role");
  const give = async (...keys: string[]) => {
    const { id } = await actorOf(runtime, company, ownerPage, LUCA);
    const roles = all.filter(({ readyKey }) => readyKey && keys.includes(readyKey));
    expect(roles).toHaveLength(keys.length);
    await setPersonRoles(
      business,
      company,
      owner,
      id,
      roles.map((role) => role.id),
    );
  };
  try {
    await setRoleSecondFactor(business, company, owner, manager, false);
    await give("sales", "site_manager");
    const page = await context.newPage();
    const errors = pageErrors(page);
    await signInAs(page, LUCA, people.Luca);
    await expectAt(page, /\/$/);
    const luca = await actorOf(runtime, company, page, LUCA);
    const receive = async (n: number) =>
      (
        await receiveConversationMessage(business, company, luca, {
          kind: "simulated",
          lineKey: "support",
          externalId: `duplicate-limit-${n}`,
          peerPhone: `+39011555060${n}`,
          body: `Domanda ${n}`,
          label: "operational",
        })
      ).threadId;
    const [paid, waiting] = [await receive(1), await receive(2)];
    const open = async (thread: string, text: string) => {
      await page.goto(`/plugins/com.weft.conversations?thread=${thread}`);
      await expect(page.getByTestId("conversations-messages")).toContainText(text);
    };
    const limited = page.getByTestId("conversations-duplicate-limited");
    await open(paid, "Domanda 1");
    await expect(limited).toHaveCount(0);

    let state = "checked";
    for (let n = 0; n < DUPLICATE_CHECK_BUDGET.checks && state === "checked"; n++)
      state = (await checkContactDuplicates(business, company, luca, { name: `Prova ${n}` })).state;
    expect(state).toBe("limited");

    await open(waiting, "Domanda 2");
    await expect(limited).toBeVisible();
    await expect(limited).toHaveRole("status");
    await expect(limited).toHaveText(
      "Troppi controlli dei doppioni in poco tempo, quindi questo non è stato fatto. Riprova tra qualche minuto.",
    );
    // What was already checked stays as it was.
    await open(paid, "Domanda 1");
    await expect(limited).toHaveCount(0);
    expectNoPageErrors(errors);
  } finally {
    await give("sales");
    await setRoleSecondFactor(business, company, owner, manager, true);
    await Promise.all([context.close(), runtime.end(), business.end()]);
  }
}

async function checkPersonalAi(browser: Browser) {
  const key = randomUUID();
  const root = await mkdtemp(join(tmpdir(), "personal-ai-"));
  let busy = true;
  let pending = "";
  let device = "";
  let polls = 0;
  let asks = 0;
  let closed = false;
  const fixture = createFixture(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + key) {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { version, directory, operation, generation, prompt, provider, code, company } =
      JSON.parse(body);
    if (version !== (operation === "ask" ? 2 : 1) || !/^[a-f0-9]{64}$/.test(directory)) {
      res.writeHead(400).end();
      return;
    }
    const profile = join(root, directory);
    const file = join(profile, "generation");
    if (operation === "connect") {
      if (!/^[a-f0-9]{64}$/.test(company)) {
        res.writeHead(400).end();
        return;
      }
      if (busy) {
        busy = false;
        res.end(JSON.stringify({ state: "busy" }));
        return;
      }
      if (provider === "Grok") {
        res.setHeader("content-type", "application/json");
        if (req.url === "/") {
          device = directory;
          res.end(
            JSON.stringify({ login: "http://" + req.headers.host + "/login/" + "c".repeat(32) }),
          );
          return;
        }
        if (req.url !== "/login/" + "c".repeat(32) || code !== "") {
          res.writeHead(400).end();
          return;
        }
        res.end(
          JSON.stringify({
            address: "https://accounts.x.ai/device",
            manual: false,
            device: "ABCD-EFGH",
            confirm: true,
          }),
        );
        return;
      }
      if (provider === "Claude") {
        res.setHeader("content-type", "application/json");
        if (req.url === "/") {
          pending = directory;
          res.end(
            JSON.stringify({ login: "http://" + req.headers.host + "/login/" + "a".repeat(32) }),
          );
          return;
        }
        if (req.url === "/login/" + "a".repeat(32) && code === "") {
          res.end(
            JSON.stringify({
              address: "https://claude.ai/oauth/authorize",
              manual: true,
              next: "b".repeat(32),
            }),
          );
          return;
        }
        if (req.url !== "/login/" + "b".repeat(32) || code !== "synthetic") {
          res.writeHead(400).end();
          return;
        }
      }
      await mkdir(profile, { recursive: true, mode: 0o700 });
      await writeFile(file, randomUUID().replaceAll("-", ""));
    }
    // The device flow finishes after two status reads, as if confirmed elsewhere.
    if (operation === "status" && device === directory && ++polls >= 2) {
      device = "";
      await mkdir(profile, { recursive: true, mode: 0o700 });
      await writeFile(file, randomUUID().replaceAll("-", ""));
    }
    if (operation === "status" && device === directory) {
      res.end(JSON.stringify({ state: "pending" }));
      return;
    }
    if (operation === "disconnect" && device === directory) device = "";
    if (operation === "status" && pending === directory) {
      res.end(JSON.stringify({ state: "pending" }));
      return;
    }
    if (operation !== "status" && pending === directory) pending = "";
    if (operation === "disconnect") await rm(profile, { recursive: true, force: true });
    const current = await readFile(file, "utf8").catch(() => undefined);
    if (operation === "ask") {
      asks++;
      if (JSON.parse(prompt).question === "Attendi") {
        res.on("close", () => {
          closed = true;
        });
        return;
      }
      if (JSON.parse(prompt).question === "Filtrata") {
        res.end(JSON.stringify({ state: "unanswered", reason: "usage" }));
        return;
      }
      if (JSON.parse(prompt).question === "Scadenza") {
        res.end(JSON.stringify({ state: "uncertain" }));
        return;
      }
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        state: current && !code ? "connected" : "available",
        questions: provider === "Claude" || provider === "Gemini",
        generation: current,
        ...(operation === "ask" && { state: "answered" }),
        answer:
          operation === "ask" &&
          generation === current &&
          JSON.parse(prompt).question === "Riga sintetica?"
            ? "<em>Risposta privata</em>"
            : operation === "probe" && generation === current && prompt === "Reply with exactly OK."
              ? "OK"
              : null,
      }),
    );
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const address = fixture.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture");
  const origin = "http://127.0.0.1:3197";
  let app: ChildProcess | undefined;
  const context = await ownerContext(browser, origin, true);
  try {
    app = await startApp(3197, {
      WEFT_BASE_URL: origin,
      WEFT_AI_EXECUTOR_URL: "http://127.0.0.1:" + address.port,
      WEFT_AI_EXECUTOR_KEY: key,
    });
    const page = await context.newPage();
    // A stand-in clipboard counts reads and records writes in sessionStorage, so the
    // counts survive navigations. No real clipboard.
    await page.addInitScript(() => {
      const count = (name: string, value: string) =>
        sessionStorage.setItem(name, (sessionStorage.getItem(name) ?? "") + value);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => {
            count("reads", "r");
            return "synthetic";
          },
          writeText: async (text: string) => {
            count("writes", text);
          },
        },
      });
    });
    const addresses: string[] = [];
    const statusBodies: string[] = [];
    // Server action posts, to count how many times one press really submits.
    let actionPosts = 0;
    page.on("request", (request) => {
      if (!request.url().startsWith(origin)) return;
      addresses.push(request.url());
      if (request.method() === "POST" && request.headers()["next-action"]) actionPosts++;
      if (new URL(request.url()).pathname === "/settings/ai/personal/status")
        statusBodies.push(request.postData() ?? "");
    });
    const clipboard = (name: string) =>
      page.evaluate((key) => sessionStorage.getItem(key) ?? "", name);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/settings");
    await page.getByRole("link", { name: "Abbonamenti AI personali" }).press("Enter");
    const card = page.getByRole("region", { name: "Claude", exact: true });
    await card.getByRole("button", { name: "Collega Claude" }).press("Enter");
    await expect(card.getByText(/Troppi accessi in corso/)).toBeVisible();
    await card.getByRole("button", { name: "Collega Claude" }).click();
    await expect(card.getByRole("button", { name: "Annulla accesso" })).toBeVisible();
    await page.reload();
    await expect(card.getByText(/Completa l’accesso dal fornitore/)).toBeVisible();
    await card.getByRole("button", { name: "Annulla accesso" }).click();
    await expect(card.getByRole("button", { name: "Collega Claude" })).toBeVisible();
    // The cancel stopped the polling: no further status read for Claude.
    const claudeReads = () => statusBodies.filter((body) => body.includes("Claude")).length;
    const readsAfterCancel = claudeReads();
    await page.waitForTimeout(3500);
    expect(claudeReads()).toBe(readsAfterCancel);
    await card.getByRole("button", { name: "Collega Claude" }).click();
    await expect(card.getByRole("link", { name: /^Apri Claude/ })).toHaveAttribute(
      "href",
      "https://claude.ai/oauth/authorize",
    );
    await expect(card.getByLabel("Codice di Claude")).toBeVisible();
    // The clipboard is read only by the click, once, and the valid code submits itself.
    expect(await clipboard("reads")).toBe("");
    // A double click reads the clipboard once and submits the code once.
    const beforePaste = actionPosts;
    await card.getByRole("button", { name: "Incolla e verifica" }).dblclick();
    await expect(card.getByText("Collegato.")).toBeVisible();
    expect(actionPosts - beforePaste).toBe(1);
    // The button outside its hidden form is held while the test runs, so a double
    // click sends one test.
    const beforeProbe = actionPosts;
    await card.getByRole("button", { name: "Prova connessione" }).dblclick();
    await expect(card.getByText("Il fornitore ha risposto correttamente.")).toBeVisible();
    expect(actionPosts - beforeProbe).toBe(1);
    expect(await clipboard("reads")).toBe("r");
    await page.setViewportSize({ width: 390, height: 844 });
    await card.getByLabel("Domanda di prova").fill("Riga sintetica?");
    await card.getByRole("button", { name: "Chiedi", exact: true }).tap();
    await expect(card.getByText("<em>Risposta privata</em>")).toBeVisible();
    expect(page.url()).not.toContain("sintetica");
    await expectAccessible(page, "Personal AI on phone");
    const marked = await context.request.post("/settings/ai/personal/ask", {
      headers: { origin },
      data: { provider: "Claude", question: "Riga sintetica?", health: true },
    });
    expect(marked.status()).toBe(403);
    expect(asks).toBe(1);
    await card.getByLabel("Domanda di prova").fill("Attendi");
    await card.getByRole("button", { name: "Chiedi", exact: true }).tap();
    await expect.poll(() => asks).toBe(2);
    await card.getByRole("button", { name: "Annulla domanda" }).tap();
    await expect.poll(() => closed).toBe(true);
    await expect(card.getByText(/Esito incerto/)).toBeVisible();
    await card.getByLabel("Domanda di prova").fill("Scadenza");
    await card.getByRole("button", { name: "Chiedi", exact: true }).tap();
    await expect.poll(() => asks).toBe(3);
    await expect(card.getByText(/Esito incerto/)).toBeVisible();
    expect(asks).toBe(3);
    await card.getByLabel("Domanda di prova").fill("Filtrata");
    await card.getByRole("button", { name: "Chiedi", exact: true }).tap();
    await expect(
      card.getByText(/il programma di Claude ha segnalato un limite di utilizzo/),
    ).toBeVisible();
    await expectAccessible(page, "Personal AI reason on phone");
    expect(asks).toBe(4);
    // A bare 502 from a reverse proxy is not the app's own "unanswered" marker.
    await page.route("**/settings/ai/personal/ask", (route) => route.fulfill({ status: 502 }));
    await card.getByLabel("Domanda di prova").fill("Proxy");
    await card.getByRole("button", { name: "Chiedi", exact: true }).tap();
    await expect(card.getByText(/Esito incerto/)).toBeVisible();
    await page.unroute("**/settings/ai/personal/ask");
    expect(asks).toBe(4);
    // On a record, the subscription answers its holder. At 390 px and with the
    // keyboard alone, the preview names who answers, who pays and what is sent.
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Anteprima Esempio");
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
    await page.getByRole("button", { name: "Aggiungi il contatto" }).press("Enter");
    await expectAt(page, new RegExp(`${CONTACT_PAGE.source}\\?done=created$`));
    await page.getByRole("tab", { name: "Panoramica" }).press("Enter");
    const assistant = page.getByRole("region", { name: "Assistente scheda" });
    await assistant.locator("summary").first().press("Enter");
    await expect(assistant).toContainText("Risponde: Il tuo abbonamento · Claude");
    await assistant.getByLabel("Domanda o richiesta di bozza").focus();
    await page.keyboard.type("Riga sintetica?");
    await page.keyboard.press("Tab");
    const review = assistant.getByRole("button", { name: "Controlla prima di inviare" });
    await expect(review).toBeFocused();
    await page.keyboard.press("Enter");
    const preview = assistant.getByRole("region", { name: "Anteprima dell'invio" });
    await expect(preview).toContainText("Risponde: Il tuo abbonamento · Claude");
    await expect(preview).toContainText("Chi paga: Usa il tuo abbonamento personale.");
    await expect(preview.locator("pre")).toContainText("Riga sintetica?");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await expectAccessible(page, "Record assistant preview on phone");
    // Nothing left Weft before the person sends.
    expect(asks).toBe(4);
    await preview.getByRole("button", { name: "Invia una volta" }).press("Enter");
    await expect(assistant.getByText("<em>Risposta privata</em>")).toBeVisible();
    await expect(assistant).toContainText("Usa il tuo abbonamento personale.");
    expect(asks).toBe(5);
    await page.goto("/settings/ai/personal");
    await card.getByRole("button", { name: "Scollega" }).tap();
    await expect(card.getByRole("button", { name: "Collega Claude" })).toBeVisible();
    for (const name of ["Gemini", "ChatGPT"]) {
      const linked = page.getByRole("region", { name, exact: true });
      await linked.getByRole("button", { name: `Collega ${name}` }).tap();
      await expect(linked.getByText("Collegato, domande non ancora attive")).toBeVisible();
      await expect(linked.getByRole("button", { name: "Prova connessione" })).toHaveCount(0);
      await linked.getByRole("button", { name: "Scollega" }).tap();
      await expect(linked.getByRole("button", { name: `Collega ${name}` })).toBeVisible();
    }
    // Grok prints that the person only confirms the code. One button copies it and
    // opens the checked address; Weft then waits on the status, never with the code.
    await context.route("https://accounts.x.ai/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/plain", body: "fixture" }),
    );
    const grok = page.getByRole("region", { name: "Grok", exact: true });
    await grok.getByRole("button", { name: "Collega Grok" }).tap();
    await expect(grok.getByText("ABCD-EFGH")).toBeVisible();
    const open = grok.getByRole("link", { name: /^Apri Grok e conferma il codice/ });
    await expect(open).toHaveAttribute("href", "https://accounts.x.ai/device");
    await expectAccessible(page, "Personal AI device code on phone");
    const popup = page.waitForEvent("popup");
    await open.tap();
    await (await popup).close();
    expect(await clipboard("writes")).toBe("ABCD-EFGH");
    await expect(grok.getByText("Collegato, domande non ancora attive")).toBeVisible({
      timeout: 15000,
    });
    expect(polls).toBeGreaterThanOrEqual(2);
    // Claude's pending card polled after the reload too. Every body names only a provider.
    expect(statusBodies.filter((body) => body === '{"provider":"Grok"}').length).toBeGreaterThan(1);
    expect(statusBodies.filter((body) => !/^\{"provider":"(Claude|Grok)"\}$/.test(body))).toEqual(
      [],
    );
    expect(addresses.filter((url) => /synthetic|ABCD-EFGH/.test(url))).toEqual([]);
    expect(
      (
        await context.request.post("/settings/ai/personal/status", {
          headers: { origin },
          data: { provider: "Grok", code: "ABCD-EFGH" },
        })
      ).status(),
    ).toBe(403);
    await grok.getByRole("button", { name: "Scollega" }).tap();
    await expect(grok.getByRole("button", { name: "Collega Grok" })).toBeVisible();
    expect(await readdir(root)).toEqual([]);
  } finally {
    await context.close();
    await stopApp(app);
    fixture.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function checkSurplusForm(page: Page) {
  const origin = "http://127.0.0.1:3198";
  const fixture = new URL("./surplus-transport.mjs", import.meta.url);
  const orbioFixture = new URL("./orbio-transport.mjs", import.meta.url);
  const app = await startApp(
    3198,
    {
      WEFT_BASE_URL: origin,
      NODE_OPTIONS: "--import=" + fixture.href + " --import=" + orbioFixture.href,
    },
    { status: 200 },
    PACKAGE,
  );
  try {
    await page.goto(origin + "/settings/ai/personal");
    await page.getByRole("link", { name: "Provider and region" }).tap();
    const direct = page.locator("#direct");
    await direct.locator('[name="secret"]').fill("synthetic-browser-key");
    await direct.getByRole("button", { name: "Save in vault" }).tap();
    await direct.getByRole("link", { name: "Load models and manage access" }).tap();
    await direct.locator('[name="model"]').selectOption("fixture");
    await direct.locator('[name="roles"]').first().check();
    await expect(direct.locator('[name="medical"]')).not.toBeChecked();
    await direct.getByRole("button", { name: "Test with fixed text and activate" }).tap();
    await expect(direct).toContainText("3 / 1");
    await expect(direct).not.toContainText("synthetic-browser-key");
    await direct.getByRole("button", { name: "Remove key" }).tap();
    await expect(direct.locator('[name="secret"]')).toBeVisible();
    const orbio = page.locator("#orbio");
    for (const health of [true, false]) {
      await page.goto(origin + "/settings/ai");
      await orbio.getByRole("button", { name: "Load private models" }).tap();
      await orbio.locator("select").selectOption({ index: 1 });
      await orbio.locator('[name="accept"]').check();
      const consent = orbio.locator('[name="health"]');
      await expect(consent).not.toBeChecked();
      if (health) await consent.check();
      await orbio.getByRole("button", { name: "Authorize selection" }).tap();
      await expect(page).toHaveURL(health ? /refused=1/ : /saved=1/);
      await expect(orbio).toContainText(health ? "No active authorization" : "Health data off");
    }
    await orbio.getByRole("button", { name: "Withdraw authorization" }).tap();
    await expect(orbio).toContainText("No active authorization");
    const panel = page.locator("#surplus");
    for (const invalid of ["budget", "limit", "pair", null]) {
      await page.goto(origin + "/settings/ai");
      await panel.getByRole("button", { name: "Load reference prices" }).tap();
      const pair = panel.locator("select");
      await pair.selectOption({ index: 1 });
      await expect(pair.locator("option:checked")).toContainText("1 / 2 / 3");
      await panel.locator('[name="limit"]').fill(invalid === "limit" ? "0" : "0.004001");
      for (const check of ["budget", "pin", "fallback", "accept"]) {
        if (invalid !== check) await panel.locator('[name="' + check + '"]').check();
      }
      const health = panel.locator('[name="health"]');
      await expect(health).not.toBeChecked();
      if (!invalid) await health.check();
      // Exercise server validation independently of native form validation.
      if (invalid)
        await pair.evaluate((el: HTMLSelectElement, tamper) => {
          if (el.form) el.form.noValidate = true;
          if (tamper)
            el.selectedOptions[0]!.value = JSON.stringify({
              ...JSON.parse(el.value),
              provider: "other",
            });
        }, invalid === "pair");
      await panel.getByRole("button", { name: /Authorize and run/ }).tap();
      await expect(page).toHaveURL(invalid ? /refused=1/ : /saved=1/);
      await expect(panel).toContainText(invalid ? "Surplus is off." : "Verified selection");
    }
    await expect(panel).toContainText("Health data authorized with both consents");
    await expect(panel).toContainText("0.004001");
    await panel.getByRole("button", { name: "Withdraw authorization", exact: true }).tap();
    await expect(panel).toContainText("Surplus is off.");
  } finally {
    await stopApp(app);
  }
}

test("shows AI spend and disables metered requests without a provider", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const company = process.env.WEFT_COMPANY_ID,
    url = process.env.WEFT_JOBS_DATABASE_URL;
  if (!company || !url) throw new Error("Missing browser database");
  const jobs = createPool(url, { role: JOBS_ROLE });
  const context = await ownerContext(browser, baseURL, true);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await checkPersonalAi(browser);
    await page.goto("/settings/ai/personal");
    await expect(page.getByText("Orbio · Plugin non disponibile")).toBeVisible();
    await page.goto("/settings");
    await page.getByRole("button", { name: "Installa Surplus" }).press("Enter");
    await expectAt(page, /pluginAnswer=installed/);
    await page.getByRole("button", { name: "Installa Orbio" }).press("Enter");
    await expect(page.getByRole("button", { name: "Installa Orbio" })).toHaveCount(0);
    await expectAt(page, /pluginAnswer=installed/);
    await page.getByRole("link", { name: "Crediti AI", exact: true }).press("Enter");
    await expect(page.locator("#surplus")).toContainText("Aggiungi la chiave acquirente Surplus");
    await expect(page.locator("#surplus button")).toHaveCount(0);
    await expect(page.getByText(/Aggiungi la chiave Orbio/)).toBeVisible();
    await expect(page.getByText(/Carica modelli privati/)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: /AI a consumo disattivata/ })).toBeVisible();
    await page.getByLabel("Limite mensile di crediti").fill("12");
    await page.getByLabel("Attiva AI a consumo").check();
    await page.getByRole("button", { name: "Salva impostazioni AI" }).press("Enter");
    await expect(page.getByRole("heading", { name: /AI a consumo attiva/ })).toBeVisible();
    const id = randomUUID();
    await withCompany(jobs, company, async (client) => {
      await client.query("select weft.ai_reserve($1,8,'EU',false)", [id]);
      await client.query("select weft.ai_settle($1,5)", [id]);
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByText(/Spesi 5 · Prenotati 0/)).toBeVisible();
    await expectAccessible(page, "AI credits at phone width");
    await page.getByLabel("Attiva AI a consumo").tap();
    await page.getByRole("button", { name: "Salva impostazioni AI" }).tap();
    await expect(page.getByRole("heading", { name: /AI a consumo disattivata/ })).toBeVisible();
    await page.goto("/settings");
    const language = page.getByRole("region", { name: "Lingua", exact: true });
    await language.getByLabel("Lingua dell'interfaccia").selectOption("en");
    await language.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page.goto("/settings/ai");
    await expect(page.getByRole("heading", { name: /Metered AI off/ })).toBeVisible();
    await expect(page.getByText(/Spent 5 · Reserved 0/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator("#surplus")).toContainText("Add the Surplus buyer key");
    await expect(page.getByText(/Add the Orbio key/)).toBeVisible();
    // Seed through the server API in this sealed worker. Only the local
    // simulated transport sees the synthetic key and the fixed probe.
    const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0];
    const runtimeUrl = process.env.WEFT_DATABASE_URL,
      businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
    if (!session || !runtimeUrl || !businessUrl) throw Error("Missing browser fixture");
    const runtime = createPool(runtimeUrl),
      business = createPool(businessUrl, { role: BUSINESS_ROLE });
    const original = globalThis.fetch;
    try {
      const ownerId = await withCompany(
        runtime,
        company,
        async (c) =>
          (await c.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
      );
      const actor: PersonActor = {
        kind: "user",
        id: ownerId,
        credential: { kind: "web", session },
      };
      const scope = { business, companyId: company, actor };
      const orbio = (await listConnectors(scope)).find((c) => c.plugin === "com.weft.orbio");
      if (!orbio) throw Error("Missing Orbio connector");
      expect(await changeConnector(scope, { ...orbio, token: "synthetic" })).toBe(true);
      const card = (await listConnectors(scope)).find((c) => c.plugin === SURPLUS);
      if (!card) throw Error("Missing Surplus connector");
      expect(await changeConnector(scope, { ...card, token: "inf_synthetic" })).toBe(true);
      const ref = (await surplusOptions(scope))?.ref;
      if (!ref) throw Error("Missing Surplus reference");
      let available = false;
      globalThis.fetch = async (url) => {
        if (String(url).endsWith("/prices"))
          return Response.json({
            updated_at: new Date().toISOString(),
            models: [
              {
                model: "example",
                providers: [{ provider: "sample", pricing: { input: 1, output: 2 } }],
              },
            ],
          });
        return available
          ? Response.json(
              { model: "example", choices: [{ message: { content: "OK" } }] },
              { headers: { "x-si-provider-family": "sample", "x-si-served-by": "marketplace" } },
            )
          : new Response(null, { status: 503 });
      };
      const enable = async () =>
        configureSurplus(
          scope,
          ref,
          (await surplusOptions(scope))?.revision ?? null,
          surplusTerms,
          {
            id: "example",
            provider: "sample",
            input: 1,
            output: 2,
            limit: 3000,
            budget: true,
            pin: true,
            fallback: true,
            accept: true,
          },
        );
      expect(await enable()).toBe(false);
      await page.reload();
      await expect(page.locator("#surplus")).toContainText("Prices or test unavailable");
      available = true;
      expect(await enable()).toBe(true);
      await page.reload();
      await expect(page.locator("#surplus")).toContainText("Verified selection");
      await page.getByRole("button", { name: "Withdraw authorization", exact: true }).tap();
      await expect(page.locator("#surplus")).toContainText("Surplus is off.");
      expect((await surplusOptions(scope))?.state?.status).toBe("withdrawn");
    } finally {
      globalThis.fetch = original;
      await Promise.all([runtime.end(), business.end()]);
    }
    await checkSurplusForm(page);
    await page.goto("/settings/ai/personal");
    for (const name of [
      "Claude",
      "Gemini",
      "Grok",
      "ChatGPT",
      "Your API key",
      "Additional providers",
    ])
      await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Orbio", exact: true })).toHaveAttribute(
      "href",
      "/settings/ai#orbio",
    );
    await expect(page.getByRole("link", { name: "Surplus", exact: true })).toHaveAttribute(
      "href",
      "/settings/ai#surplus",
    );
    await expect(page.getByText("Unavailable on this installation.", { exact: true })).toHaveCount(
      4,
    );
    await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
    await page.getByRole("link", { name: "Orbio", exact: true }).press("Enter");
    await expect(page.locator("#orbio")).toBeVisible();
  } finally {
    await Promise.all([context.close(), jobs.end()]);
  }
});

test("lists, pauses and reassigns a contact rule across reload and back navigation", async ({
  browser,
  baseURL,
}) => {
  const company = process.env.WEFT_COMPANY_ID;
  const url = process.env.WEFT_BUSINESS_DATABASE_URL;
  const runtimeUrl = process.env.WEFT_DATABASE_URL;
  if (!company || !url || !runtimeUrl) throw new Error("Missing browser database");
  const context = await ownerContext(browser, baseURL, true);
  const page = await context.newPage();
  const business = createPool(url, { role: BUSINESS_ROLE });
  const runtime = createPool(runtimeUrl);
  const plugin = "com.example.shelf";
  const card = {
    ...saluti,
    id: plugin,
    actions: [
      {
        id: "shelf.add",
        version: 1,
        risk: "internal_write",
        effects: ["records.write"],
        calls: ["core.plugin.record.created@1"],
      },
    ],
    ui: [],
    jobs: [],
  };
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/contacts?q=Anna");
    const href = await page
      .locator(".list__item", { hasText: "Milano" })
      .getByRole("link", { name: "Anna", exact: true })
      .getAttribute("href");
    const contactId = href?.match(CONTACT_PAGE)?.[0].split("/")[2];
    const raw = await sessionToken(page);
    const session = raw ? decodeURIComponent(raw).split(".")[0] : undefined;
    const id = await withCompany(
      runtime,
      company,
      async (c) =>
        (await c.query<{ id: string }>("select id from weft_auth.users where email=$1", [EMAIL]))
          .rows[0]?.id,
    );
    if (!id || !session || !contactId) throw new Error("Missing owner or contact fixture");
    const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
    expect((await installPlugin(business, company, actor, JSON.stringify(card))).answer).toBe(
      "installed",
    );
    const created = await changeAutomation(business, company, actor, {
      op: "create",
      definition: {
        name: "Scaffale",
        plugin,
        contactId,
        action: "shelf.add@1",
        trigger: "08:30Z",
        resource: "saluti.greeting",
        label: "Entry",
        value: true,
      },
    });
    expect(Boolean(created)).toBe(true);
    await page.goto("/settings");
    await page.getByRole("link", { name: "Regole automatiche", exact: true }).click();
    const rule = page.locator(`#rule-${created}`);
    await expect(rule.getByText("Scaffale")).toBeVisible();
    await expect(rule.getByRole("button", { name: /Metti in pausa · Scaffale/ })).toBeVisible();
    await expect(rule.getByRole("combobox", { name: /Responsabile · Scaffale/ })).toBeVisible();
    await expect(rule.getByText(/08:30 UTC/)).toBeVisible();
    await expect(rule.getByText("Revisione 1", { exact: true })).toBeVisible();
    // A structured plugin payload cannot be rewritten as a text value.
    await rule.getByRole("link", { name: /Apri regola/ }).press("Enter");
    await expect(page.getByText(/Questa regola si può solo leggere/)).toBeVisible();
    await expect(page.locator("form.composer")).toHaveCount(0);
    await page.getByRole("link", { name: "Esito e responsabile" }).press("Enter");
    await page.getByRole("link", { name: "Nuova regola" }).press("Enter");
    const composer = page.locator("form.composer");
    const title = composer.getByRole("textbox", { name: "Nome della regola" });
    await expect(title).toBeEnabled();
    await title.fill("Controllo stato");
    await composer.getByText("Cerca altri contatti", { exact: true }).press("Enter");
    await composer.getByRole("searchbox").fill("Anna");
    await composer.getByRole("button", { name: "Cerca", exact: true }).press("Enter");
    await expect(composer.getByRole("searchbox")).toHaveValue("");
    const chooseContact = composer.getByRole("combobox", { name: "Contatto", exact: true });
    await chooseContact.selectOption(contactId);
    await expect(composer.locator("[name=effect] option[value=notify]")).toHaveCount(1);
    await composer.getByRole("combobox", { name: "Che cosa fare" }).selectOption("notify");
    await composer.getByRole("combobox", { name: "Destinatario" }).selectOption({ label: "Marco" });
    await page.reload();
    await expect(title).toHaveValue("Controllo stato");
    await expect(composer.getByText(/Bozza recuperata/)).toBeVisible();
    await expect(title).toBeEnabled();
    const testRule = composer.getByRole("button", { name: "Prova la regola" });
    const activate = composer.getByRole("button", { name: "Attiva regola" });
    await composer.getByRole("button", { name: "Crea in pausa" }).press("Enter");
    await expect(page.getByText(/Regola creata in pausa/)).toBeVisible();
    await expect(activate).toHaveCount(0);
    await testRule.press("Enter");
    await expect(composer.getByText("Prova riuscita")).toBeVisible();
    await expect(composer.getByText(/Weft avviserebbe Marco/)).toBeVisible();
    await expectAccessible(page, "automation composer after a trial");
    await activate.press("Enter");
    await expect(page.getByText(/Regola attiva. Controlla/)).toBeVisible();
    await title.fill("Controllo aggiornato");
    await expect(composer.getByText("Prima · Controllo stato")).toBeVisible();
    await testRule.press("Enter");
    await composer.getByRole("button", { name: "Salva la nuova revisione" }).press("Enter");
    await expect(page.getByText("Revisione salvata.")).toBeVisible();
    await page.getByText("Cronologia delle revisioni").press("Enter");
    await expect(page.locator(".composer-history li")).toHaveCount(3);
    await page.getByRole("link", { name: "Esito e responsabile" }).press("Enter");
    await page
      .getByRole("button", { name: /Metti in pausa · Controllo aggiornato/ })
      .press("Enter");
    await expect(
      page.getByRole("button", { name: /Assegna e riattiva · Controllo aggiornato/ }),
    ).toBeVisible();
    const stale = await context.newPage();
    await stale.goto("/settings/automation");
    await rule.getByRole("button", { name: "Metti in pausa" }).press("Enter");
    await expect(rule.getByText("In pausa", { exact: true })).toBeVisible();
    await stale.locator(`#rule-${created}`).getByRole("button", { name: "Metti in pausa" }).click();
    await expect(
      stale.getByRole("alert").filter({ hasText: "La regola o la sequenza è cambiata" }),
    ).toBeVisible();
    await stale.close();
    await expect(rule.getByText("Revisione 2", { exact: true })).toBeVisible();
    await page.reload();
    await page.setViewportSize({ width: 390, height: 844 });
    const choice = rule.getByLabel("Responsabile");
    await expect(choice.locator("option", { hasText: "Luca" })).toHaveCount(0);
    await choice.selectOption({ label: "Giulia" });
    await rule.getByRole("button", { name: "Assegna e riattiva" }).tap();
    await expect(rule.getByText("Attiva", { exact: true })).toBeVisible();
    await expect(rule.locator(".register__proof")).toContainText("Giulia");
    await expectAccessible(page, "automation rules at phone width");
    await page.getByRole("main").getByRole("link", { name: "Impostazioni" }).click();
    const language = page.getByRole("region", { name: "Lingua", exact: true });
    await language.getByLabel("Lingua dell'interfaccia").selectOption("en");
    await language.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await page.goto("/settings/automation");
    await expect(rule.getByText("Active", { exact: true })).toBeVisible();
    await expect(rule.locator(".register__proof")).toContainText("Giulia");
    await rule.getByText("Assign to a service", { exact: true }).click();
    await rule.getByRole("button", { name: /Confirm permissions and assign/ }).click();
    await expect(rule.locator(".register__proof")).toContainText("Dedicated service");
    await rule.getByText("Service permissions", { exact: true }).click();
    await rule.getByRole("combobox", { name: /Permission to remove/ }).selectOption("notes");
    await rule.getByRole("button", { name: /Remove permission and pause/ }).click();
    await expect(rule.getByText("Paused", { exact: true })).toBeVisible();
    await rule.getByText("Service permissions", { exact: true }).click();
    await expectAccessible(page, "automation service permission review");
    await rule.getByRole("button", { name: /Confirm permissions and resume/ }).click();
    await expect(rule.getByText("Active", { exact: true })).toBeVisible();
    await rule.locator('select[name="author"]').selectOption({ label: "Giulia" });
    await rule.getByRole("button", { name: /Reassign/ }).click();
    await expect(rule.locator(".register__proof")).toContainText("Giulia");
    await page.goto("/settings");
    await changePlugin(business, company, actor, "disable", plugin);
    await page.goBack();
    await expect(rule.getByText("The plugin is unavailable.")).toBeVisible();
    await expect(rule.getByRole("button", { name: "Reassign" })).toHaveCount(0);
    await changePlugin(business, company, actor, "uninstall", plugin);
  } finally {
    await Promise.all([context.close(), business.end(), runtime.end()]);
  }
});

test("shows the tax demo, the unverified mark and keyboard access at 390 px", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/settings");
    const index = page.getByRole("button", { name: /Vai a un.impostazione/ });
    await index.click();
    await expect(index).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Escape");
    await expect(index).toHaveAttribute("aria-expanded", "false");
    await expect(index).toBeFocused();
    await index.press("Enter");
    await expect(page.getByRole("link", { name: "Regime fiscale", exact: true })).toHaveAttribute(
      "href",
      "/vendite/tax",
    );
    await page.goto("/vendite/products");
    await expect(page.locator('select[name="product"]')).toHaveCount(0);
    await page.goto("/vendite/price-lists");
    await expect(page.locator('select[name="list"]')).toHaveCount(0);
    await page.goto("/vendite/tax");
    await page
      .locator("li", { hasText: "com.weft.tax-it" })
      .getByRole("button", { name: "Installa" })
      .click();
    await expectAt(page, /\/vendite\/tax\?code=installed$/);
    await page.getByRole("radio", { name: "it", exact: true }).check();
    await page.getByRole("button", { name: "Scegli questo regime" }).click();
    await expectAt(page, /\/vendite\/tax\?code=selected$/);
    await page
      .locator("li", { hasText: "com.weft.tax-sm" })
      .getByRole("button", { name: "Installa" })
      .click();
    await expectAt(page, /\/vendite\/tax\?code=installed$/);
    await expect(page.getByText("Non verificato")).toBeVisible();
    await expectVisibleFocus(page, "tax at 390 px");
  } finally {
    await context.close();
  }
});

test("edits the catalog with a ready Sales provider", async ({ browser }) => {
  test.setTimeout(120_000);
  const { app, release } = await salesServer(browser, READY_PORT);
  const context = await ownerContext(browser, `http://127.0.0.1:${READY_PORT}`);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/vendite/products");
    await page.getByLabel("Nome del prodotto").fill("Sedia in faggio");
    await page.getByRole("button", { name: "Aggiungi prodotto" }).click();
    await expectAt(page, /\/vendite\/products\?code=created$/);
    await page.getByLabel("Nome della variante").fill("Naturale");
    await page.getByRole("button", { name: "Aggiungi variante" }).click();
    await expectAt(page, /\/vendite\/products\?code=created$/);
    // Two submits can return to the same ?code=created address. Wait for
    // the saved row before leaving or submitting the preview from this page.
    await expect(page.getByText("Naturale", { exact: true })).toBeVisible();
    await page.goto("/vendite/price-lists");
    await page.getByLabel("Nome del listino").fill("Incluso");
    await page.getByRole("button", { name: "Aggiungi listino" }).click();
    await expectAt(page, /\/vendite\/price-lists\?code=created$/);
    await expect(page.getByLabel("Importo in euro")).toHaveAttribute("inputmode", "decimal");
    await page.getByLabel("Importo in euro").fill("120");
    await page.getByRole("button", { name: "Imposta prezzo" }).click();
    await expectAt(page, /\/vendite\/price-lists\?code=created$/);
    // Creating the list and setting the price redirect to the same URL.
    // Wait for the saved row before opening the next form.
    const included = page.getByRole("table", { name: /^Incluso/ });
    await expect(included).toContainText("120,00");
    await page.locator("summary", { hasText: "Anteprima fiscale" }).click();
    await page.getByLabel("Categoria fiscale").fill("standard");
    await page.getByRole("button", { name: "Anteprima della riga" }).click();
    await expect(page.getByText("98,36")).toBeVisible();
    await page.locator("summary", { hasText: "Aggiungi listino" }).click();
    await page.getByLabel("Nome del listino").fill("Escluso");
    await page.getByRole("checkbox", { name: "IVA inclusa" }).uncheck();
    await page.getByRole("button", { name: "Aggiungi listino" }).click();
    await expectAt(page, /\/vendite\/price-lists\?code=created$/);
    await page.locator("summary", { hasText: "Imposta prezzo" }).click();
    await page.locator('select[name="list"]').selectOption({ label: "Escluso" });
    await page.getByLabel("Importo in euro").fill("98,36");
    await page.getByRole("button", { name: "Imposta prezzo" }).click();
    await expectAt(page, /\/vendite\/price-lists\?code=created$/);
    const excluded = page.getByRole("table", { name: /^Escluso/ });
    await expect(excluded).toContainText("98,36");
    await page.locator("summary", { hasText: "Anteprima fiscale" }).click();
    await page.getByLabel("Categoria fiscale").fill("standard");
    await page.getByRole("button", { name: "Anteprima della riga" }).click();
    await expect(excluded).toContainText("21,64");
  } finally {
    await context.close();
    await stopApp(app);
    await release.remove();
  }
});

test("denies tax and price lists to a warehouse person and hides the settings link", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const context = await ownerContext(browser, baseURL);
  const password = randomBytes(16).toString("hex");
  try {
    const page = await context.newPage();
    await page.goto("/settings");
    const team = page.locator("section", { has: page.getByRole("heading", { name: "Squadra" }) });
    await team.getByRole("textbox", { name: "Nome", exact: true }).fill("Nina");
    await team
      .getByRole("textbox", { name: "Email", exact: true })
      .fill("nina@bottega-esempio.example");
    await typeQuietly(team.getByLabel("Prima password"), password);
    await typeQuietly(team.getByLabel("Ripeti la password"), password);
    await team.getByRole("button", { name: "Aggiungi la persona" }).click();
    await expectAt(page, /\/settings\?done=person(#team)?$/);
    const nina = team.locator("li[data-person]").filter({ hasText: "Nina" });
    await expect(nina).toBeVisible();
    const filter = team.getByRole("searchbox", { name: "Cerca nella squadra" });
    await filter.fill("NINA@");
    await expect(team.locator("li[data-person]:visible")).toHaveCount(1);
    await nina.getByLabel("Magazzino").check();
    await filter.fill("xyz-none");
    await expect(nina).toBeHidden();
    await expect(team.getByText("Nessun risultato", { exact: true })).toBeVisible();
    await filter.press("Escape");
    await expect(filter).toHaveValue("");
    await expect(nina.getByLabel("Magazzino")).toBeChecked();
    await nina.getByRole("button", { name: "Salva i ruoli" }).click();
    await expectAt(page, /\/settings\?done=roles(#team)?$/);
    await expect(nina.getByText("Ruoli: Magazzino")).toBeVisible();
  } finally {
    await context.close();
  }
  const warehouse = await browser.newContext({
    baseURL: baseURL ?? ORIGIN,
    locale: "it-IT",
  });
  try {
    const page = await warehouse.newPage();
    await signInAs(page, "nina@bottega-esempio.example", password);
    await expectAt(page, /\/$/);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/settings");
    const index = page.getByRole("button", { name: /Vai a un.impostazione/ });
    await index.click();
    await expect(index).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("link", { name: "Regime fiscale", exact: true })).toHaveCount(0);
    await page.goto("/vendite/products");
    await expect(page.getByText("Il tuo ruolo non può farlo.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Aggiungi prodotto" })).toHaveCount(0);
    const tax = await page.goto("/vendite/tax");
    expect(tax?.status()).toBe(200);
    await expect(page.getByText("Il tuo ruolo non può farlo.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Installa" })).toHaveCount(0);
    const lists = await page.goto("/vendite/price-lists");
    expect(lists?.status()).toBe(200);
    await expect(page.getByText("Il tuo ruolo non può farlo.")).toBeVisible();
    await expect(page.getByText("Aggiungi listino")).toHaveCount(0);
    const deals = await page.goto("/vendite/deals");
    expect(deals?.status()).toBe(200);
    await expect(page.getByText("Il tuo ruolo non include le trattative.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sposta" })).toHaveCount(0);
    const quotes = await page.goto("/vendite/quotes");
    expect(quotes?.status()).toBe(200);
    await expect(page.getByText("Il tuo ruolo non include i preventivi.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Aggiungi preventivo" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Aggiungi riga" })).toHaveCount(0);
  } finally {
    await warehouse.close();
  }
});

test("Giulia wins one deal on the board and Anna becomes a customer once", async ({ browser }) => {
  test.setTimeout(120_000);
  const { app, release } = await salesServer(browser, READY_PORT);
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${READY_PORT}`,
    locale: "it-IT",
  });
  try {
    const page = await context.newPage();
    await signInGiulia(page);
    // The list is one page, so the name alone is not on it. Search still
    // shows Giulia's Anna. The command bar dialog then kept the browser open.
    await page.goto("/contacts?q=Anna");
    await page
      .locator(".list__item", { hasText: "Milano" })
      .getByRole("link", { name: "Anna", exact: true })
      .click();
    await expectAt(page, CONTACT_PAGE);
    await page.getByRole("tab", { name: /^Trattative/ }).click();
    // The activity forms also label a field Titolo. Stay on this panel.
    const dealsPanel = page.locator("#panel-deals");
    await dealsPanel.getByLabel("Titolo").fill("Sedia in faggio");
    await dealsPanel.getByRole("button", { name: "Aggiungi trattativa" }).click();
    await expect(page.getByRole("link", { name: "Sedia in faggio" })).toBeVisible();
    await dealsPanel.getByLabel("Titolo").fill("Tavolo in rovere");
    await dealsPanel.getByRole("button", { name: "Aggiungi trattativa" }).click();
    await expect(page.getByRole("link", { name: "Tavolo in rovere" })).toBeVisible();
    await page.getByRole("link", { name: "Apri la lavagna" }).click();
    const chair = page.locator("article[data-deal]", { hasText: "Sedia in faggio" });
    const newStage = page
      .locator(".deal-column")
      .filter({ has: page.getByRole("heading", { name: /^Nuova/ }) });
    const proposal = page
      .locator(".deal-column")
      .filter({ has: page.getByRole("heading", { name: /^Proposta/ }) });
    const chairLink = chair.getByRole("link", { name: "Sedia in faggio" });
    const grip = chair.locator(".deal-grip");
    await expect(newStage.getByRole("link", { name: "Sedia in faggio" })).toBeVisible();
    const dealId = await chair.getAttribute("data-deal");
    await page.goto(`/vendite/deals?deal=${dealId}`);
    await expect(chair).toHaveAttribute("data-current", "true");
    await page.keyboard.press("Tab");
    await expect(page.locator(".shell__skip")).toBeFocused();
    await grip.dragTo(proposal);
    await expect(proposal.getByRole("link", { name: "Sedia in faggio" })).toBeVisible();
    await expect(page.getByText("Trattativa spostata.")).toBeVisible();
    await expect(page.locator("[data-moving], [data-drop]")).toHaveCount(0);
    await expect(chairLink).toBeFocused();
    // Reloading the result retains the selection but starts at the skip link.
    await page.reload();
    await expect(chair).toHaveAttribute("data-current", "true");
    await page.keyboard.press("Tab");
    await expect(page.locator(".shell__skip")).toBeFocused();

    await page.getByRole("link", { name: "Elenco", exact: true }).click();
    const row = page.locator("tr[data-deal]", { hasText: "Sedia in faggio" });
    await row.getByRole("link").press("m");
    const listStage = row.getByRole("combobox", { name: "Fase" });
    await expect(listStage).toBeFocused();
    await listStage.press("n");
    await expect(listStage.locator("option:checked")).toHaveText("Nuova");
    await row.getByRole("button", { name: "Sposta" }).press("Enter");
    await expect(row.locator(".badge")).toHaveText("Nuova");
    await expect(row.getByRole("link")).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await expectAccessible(page, "deal list on a phone");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await expect(row.locator(".deal-card__title")).toBeVisible();
    await page.getByRole("link", { name: "Lavagna", exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 900 });
    await chairLink.press("m");
    const stage = chair.getByRole("combobox", { name: "Fase" });
    await expect(stage).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(chair.locator("summary")).toBeFocused();
    await expect(stage).toBeHidden();
    await chair.locator("summary").press("Enter");
    await page.keyboard.press("Tab");
    await expect(stage).toBeFocused();
    await expectAccessible(page, "stage chooser on a deal card");
    await stage.press("p");
    await expect(stage.locator("option:checked")).toHaveText("Proposta");
    await page.keyboard.press("Tab");
    await expect(chair.getByRole("button", { name: "Sposta" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(proposal.getByRole("link", { name: "Sedia in faggio" })).toBeVisible();
    await expect(page.getByText("Trattativa spostata.")).toBeVisible();
    await expect(chairLink).toBeFocused();
    const moved = page.locator("article[data-deal]", { hasText: "Sedia in faggio" });
    await moved.getByRole("button", { name: "Segna vinta" }).click();
    await expect(page.getByText("Trattativa vinta. Il contatto è un cliente.")).toBeVisible();
    await expect(chairLink).toBeFocused();
    await expect(
      page
        .locator("article[data-deal]", { hasText: "Sedia in faggio" })
        .getByRole("button", { name: "Segna vinta" }),
    ).toHaveCount(0);
    await page
      .locator("article[data-deal]", { hasText: "Sedia in faggio" })
      .getByRole("link", { name: "Sedia in faggio" })
      .click();
    await expectAt(page, CONTACT_PAGE);
    // The status dialog and the timeline also say Cliente. The header badge is the one on the page.
    await expect(page.locator("#open-status .badge")).toHaveText("Cliente");
  } finally {
    await context.close();
    await stopApp(app);
    await release.remove();
  }
});

const READY_PORT = 3103;
const STALE_PORT = 3104;
const OFFICIAL_PLUGINS = fileURLToPath(new URL("../../../../plugins", import.meta.url));

/**
 * Starts an app process on `port` from a release root of its own, whose signed
 * report is ready, so the test never reads the repository's report. Marco's
 * visit then turns Sales on, as on any server whose barrier becomes ready.
 */
async function salesServer(
  browser: Browser,
  port: number,
  env: Record<string, string> = {},
  freshOwner = false,
): Promise<{ app: ChildProcess; release: ReleaseRoot }> {
  const release = await releaseRoot();
  const origin = `http://127.0.0.1:${port}`;
  let app: ChildProcess | undefined;
  try {
    app = await startApp(
      port,
      { WEFT_BASE_URL: origin, WEFT_OFFICIAL_PLUGIN_ROOT: OFFICIAL_PLUGINS, ...env },
      { status: 200 },
      release.web,
    );
    // Later tests may end the session kept from the start: they sign Marco in again.
    const owner = freshOwner
      ? await browser.newContext({ baseURL: origin, locale: "it-IT" })
      : await ownerContext(browser, origin);
    try {
      const page = await owner.newPage();
      if (freshOwner) await signInMarco(page);
      await page.goto("/");
      await expect(page.locator('a[href="/vendite"]')).not.toHaveCount(0);
    } finally {
      await owner.close();
    }
    return { app, release };
  } catch (error) {
    await stopApp(app);
    await release.remove();
    throw error;
  }
}

/** Opens Anna of Milano on the Quotes tab. */
async function openAnnaQuotes(page: Page): Promise<void> {
  const act = { timeout: 15_000 };
  await page.goto("/contacts?q=Anna", act);
  await page
    .locator(".list__item", { hasText: "Milano" })
    .getByRole("link", { name: "Anna", exact: true })
    .click(act);
  await expectAt(page, CONTACT_PAGE);
  const tab = page.getByRole("tab", { name: /^Preventivi/ });
  await expect(tab).toBeVisible();
  await tab.click(act);
}

/** Saves a still, full-page screenshot when WEFT_QUOTE_SHOT_DIR names a folder. */
async function quoteShot(
  page: Page,
  name: string,
  mode: "light" | "dark",
  phone: boolean,
  fitPage = false,
): Promise<void> {
  const shotDir = process.env.WEFT_QUOTE_SHOT_DIR;
  if (!shotDir) return;
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: mode });
  await page.evaluate((next) => {
    document.documentElement.dataset.mode = next;
    if (!document.getElementById("quote-shot-still")) {
      const hold = document.createElement("style");
      hold.id = "quote-shot-still";
      hold.textContent =
        "*,*::before,*::after{transition:none !important;animation:none !important}";
      document.head.append(hold);
    }
    for (const animation of document.getAnimations()) animation.finish();
  }, mode);
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo({ top: 0, behavior: "instant" });
  });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  // Keep the fixed phone navigation at the end of long pages in the full-page capture.
  if (fitPage && phone) {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width: 390, height });
  }
  await page.screenshot({ path: `${shotDir}/${name}.png`, fullPage: true });
}

test("Giulia drafts a quote for Anna with two chairs while Sales is on", async ({ browser }) => {
  test.setTimeout(240_000);
  const { app, release } = await salesServer(browser, READY_PORT);
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${READY_PORT}`,
    locale: "it-IT",
  });
  const act = { timeout: 15_000 };
  try {
    const page = await context.newPage();
    await test.step("quote-sign-in", async () => {
      await signInGiulia(page);
    });
    await test.step("quote-create", async () => {
      await openAnnaQuotes(page);
      const quotesPanel = page.locator("#panel-quotes");
      await expect(quotesPanel.locator('[data-quotes="read-only"]')).toHaveCount(0);
      await quotesPanel.getByLabel("Titolo").fill("Due sedie", act);
      await quotesPanel.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=created$/);
      await expect(page.getByText("Preventivo creato.")).toBeVisible();
      await expect(
        page.getByText("Aggiungi almeno una riga prima di segnare il preventivo come accettato."),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Segna come accettato" })).toHaveCount(0);
      await expect(page.locator("#signed-sheet")).toHaveCount(0);
    });
    const price = "Sedia in faggio · Naturale · Incluso";
    await test.step("quote-kind", async () => {
      await expect(page.locator('select[name="kind"]')).toBeVisible();
      await expect(page.locator('select[name="kind"] option', { hasText: "Prodotto" })).toHaveCount(
        1,
      );
      await expect(page.locator('select[name="kind"] option', { hasText: "Nota" })).toHaveCount(1);
    });
    await test.step("quote-price", async () => {
      await expect(page.locator('select[name="price"]')).toBeHidden();
      await page.locator('select[name="kind"]').selectOption({ label: "Prodotto" }, act);
      await expect(page.locator('select[name="price"]')).toBeVisible();
      await expect(page.locator('select[name="price"] option', { hasText: price })).toHaveCount(1);
    });
    const form = page.locator("form", { has: page.locator('select[name="kind"]') });
    const add = async () => {
      await page.locator('select[name="kind"]').selectOption({ label: "Prodotto" }, act);
      await page.locator('select[name="price"]').selectOption({ label: price }, act);
      await form.getByLabel("Categoria fiscale").selectOption("standard", act);
      await form.getByLabel("Sconto della riga").fill("10", act);
      await form.getByLabel("Testo").fill("Sedia in faggio", act);
      await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
    };
    await test.step("quote-line", async () => {
      await add();
      await expect(page.getByText("Riga aggiunta.")).toBeVisible();
      await expect(page.locator("tr[data-line]")).toHaveCount(1);
      await expect(
        page.getByText("Aggiungi almeno una riga prima di segnare il preventivo come accettato."),
      ).toHaveCount(0);
      await expect(page.locator("#signed-sheet")).toBeVisible();
      await add();
      await expect(page.locator("tr[data-line]")).toHaveCount(2);
      await expect(page.locator("tr[data-line]").nth(0)).toContainText("Sedia in faggio");
      await expect(page.locator("tr[data-line]").nth(1)).toContainText("Sedia in faggio");
      await expect(page.locator("tr[data-line]").nth(0)).toContainText("Prodotto");
      await expect(page.locator("tr[data-line]").nth(1)).toContainText("Prodotto");
    });
    await test.step("quote-note", async () => {
      await page.locator('select[name="kind"]').selectOption({ label: "Nota" }, act);
      await expect(page.locator('select[name="price"]')).toBeHidden();
      await form.getByLabel("Testo").fill("Nota a mano", act);
      await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
      await expect(page.locator("tr[data-line]")).toHaveCount(3);
      await expect(page.locator("tr[data-line]").nth(2)).toContainText("Nota a mano");
      await expect(page.locator("tr[data-line]").nth(2)).toContainText("Nota");
    });
    await test.step("quote-totals", async () => {
      const totals = page.locator("[data-quote-totals]");
      await expect(totals).toContainText("Imponibile 177,04 EUR");
      await expect(totals).toContainText("IVA 38,96 EUR");
      await expect(totals).toContainText("Totale · 216,00 EUR");
      await expect(totals).toContainText("prima del calcolo IVA");
    });
    await test.step("quote-number", async () => {
      const heading = page.locator("[data-quote-number]");
      await expect(heading).toHaveAttribute("data-quote-number", /^PRV-\d{4}\/\d{4}$/);
      await expect(heading).toContainText("Revisione 1");
      await expect(heading).toContainText("Bozza");
    });
    /** The text a stored print shows, one printed line per line. */
    const printedText = (bytes: Buffer, fonts: Awaited<ReturnType<typeof loadPrintFonts>>) =>
      readPrintedText(bytes, fonts)
        .runs.map((run) => run.text)
        .join("\n");
    /** Downloads the stored print of `item` and returns its bytes. */
    const downloadPrint = async (item: ReturnType<Page["locator"]>) => {
      const posted = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/vendite/quotes/print" &&
          response.request().method() === "POST",
      );
      const pendingFile = page.waitForEvent("download", { timeout: 15_000 });
      await item.getByRole("button", { name: "Scarica" }).click(act);
      const response = await posted;
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toBe("application/pdf");
      expect(response.headers()["content-disposition"]).toMatch(
        /^attachment; filename="PRV-\d{4}-\d{4}-r1\.pdf"/,
      );
      expect(response.headers()["x-content-type-options"]).toBe("nosniff");
      const stream = await (await pendingFile).createReadStream();
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    };
    await test.step("opening print history requires sign-in and never prints", async () => {
      const link = new URL(page.url());
      link.search = "";
      link.hash = "prints";
      const visitor = await browser.newPage();
      try {
        await visitor.goto(link.href);
        expect(new URL(visitor.url()).pathname).toBe("/sign-in");
        await expect(visitor.locator("[data-quote-prints]")).toHaveCount(0);
      } finally {
        await visitor.close();
      }
      const download = await context.request.get("/vendite/quotes/print");
      expect(download.status()).toBe(405);
      expect(download.headers().allow).toBe("POST");
      await page.goto(link.href);
      await page.reload();
      await expect(page.locator("[data-quote-prints]")).toBeVisible();
      await expect(page.locator("[data-quote-print]")).toHaveCount(0);
    });
    await test.step("quote-print", async () => {
      const prints = page.locator("[data-quote-prints]");
      await expect(prints).toContainText("Non ancora stampato.");
      await prints.getByRole("button", { name: "Stampa PDF" }).click(act);
      await expectAt(
        page,
        /\/vendite\/quotes\/[0-9a-f-]{36}\?code=printed&print=[0-9a-f-]{36}#prints$/,
      );
      await expect(page.getByText("PDF stampato. Scaricalo qui sotto.")).toBeVisible();
      const item = prints.locator("[data-quote-print]");
      await expect(item).toHaveCount(1);
      await expect(item).toContainText("Italiano");
      await expect(item.getByRole("radio")).toHaveCount(1);
      const sha = (await item.getAttribute("data-quote-print")) ?? "";
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
      // The same revision printed again is the same file.
      await prints.getByRole("button", { name: "Stampa PDF" }).click(act);
      await expect(page.getByText("PDF stampato. Scaricalo qui sotto.")).toBeVisible();
      await expect(item).toHaveCount(1);
      await expect(item).toHaveAttribute("data-quote-print", sha);
      const bytes = await downloadPrint(item);
      expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(sha);
      // The stored file reads as the quote, with no terms box yet.
      const first = printedText(bytes, await loadPrintFonts());
      expect(first).toContain("Preventivo");
      expect(first).toContain("Totale");
      expect(first).not.toContain("Condizioni di vendita");
      const shotDir = process.env.WEFT_QUOTE_SHOT_DIR;
      if (shotDir) await writeFile(`${shotDir}/quote-print.pdf`, bytes);
    });
    await test.step("print-settings", async () => {
      const owner = await ownerContext(browser, `http://127.0.0.1:${READY_PORT}`);
      try {
        const admin = await owner.newPage();
        await admin.setViewportSize({ width: 1280, height: 800 });
        await admin.goto("/vendite", act);
        await admin.getByRole("link", { name: "Impostazioni di stampa" }).click(act);
        await expectAt(admin, /\/vendite\/print$/);
        const terms = admin.getByLabel("Condizioni di vendita");
        const details = admin.getByLabel("Dati dell'azienda");
        await expect(terms).toHaveValue("");
        await expect(details).toHaveValue("");
        const save = admin.getByRole("button", { name: "Salva le impostazioni di stampa" });
        // A box the PDF font cannot print is refused in the form: the notice
        // names the box and the characters, both drafts stay to be corrected,
        // the address holds none of them, and nothing is saved.
        await details.fill("東京 1", act);
        await terms.fill("Consegna rapida.", act);
        await save.click(act);
        const refused = admin.locator('[data-print-settings-problem="details_font"]');
        await expect(refused).toContainText("I dati dell'azienda non sono stati salvati");
        await expect(refused).toContainText("東 京");
        await expectAt(admin, /\/vendite\/print$/);
        await expect(details).toHaveValue("東京 1");
        await expect(terms).toHaveValue("Consegna rapida.");
        await details.fill("Via Esempio 1", act);
        await terms.fill("Consegna 李", act);
        await save.click(act);
        const refusedTerms = admin.locator('[data-print-settings-problem="terms_font"]');
        await expect(refusedTerms).toContainText("Le condizioni di vendita non sono state salvate");
        await expect(refusedTerms).toContainText("李");
        await expectAt(admin, /\/vendite\/print$/);
        await expect(details).toHaveValue("Via Esempio 1");
        await expect(terms).toHaveValue("Consegna 李");
        await admin.reload(act);
        await expect(terms).toHaveValue("");
        await expect(details).toHaveValue("");
        await details.fill("Via Esempio 1, 20100 Milano\nP. IVA 00000000000", act);
        await terms.fill("Validità dell'offerta: 30 giorni.\nConsegna in 4 settimane.", act);
        await admin.getByRole("button", { name: "Salva le impostazioni di stampa" }).click(act);
        const savedNotice = admin.locator("[data-print-settings-saved]");
        await expect(savedNotice).toContainText("Impostazioni di stampa salvate.");
        await expectAt(admin, /\/vendite\/print$/);
        await expect(terms).toHaveValue(
          "Validità dell'offerta: 30 giorni.\nConsegna in 4 settimane.",
        );
        await quoteShot(admin, "print-settings-light", "light", false);
        await quoteShot(admin, "print-settings-dark", "dark", false);
        await quoteShot(admin, "print-settings-phone", "light", true);
        // A refusal right after that save, on the same page: one notice, of
        // the refusal only, saying neither box was saved; both drafts stay;
        // a reload shows the boxes of the save before.
        await terms.fill("Validità dell'offerta: 90 giorni.", act);
        await details.fill("東京 2", act);
        await save.click(act);
        const after = admin.locator('[data-print-settings-problem="details_font"]');
        await expect(after).toContainText("Le modifiche non sono state salvate");
        await expect(savedNotice).toHaveCount(0);
        await expect(admin.locator("[data-print-settings-problem]")).toHaveCount(1);
        await expect(admin.getByText("Impostazioni di stampa salvate.")).toHaveCount(0);
        await expect(terms).toHaveValue("Validità dell'offerta: 90 giorni.");
        await expect(details).toHaveValue("東京 2");
        await expectAt(admin, /\/vendite\/print$/);
        await admin.reload(act);
        await expect(admin.locator("[data-print-settings-problem]")).toHaveCount(0);
        await expect(savedNotice).toHaveCount(0);
        await expect(terms).toHaveValue(
          "Validità dell'offerta: 30 giorni.\nConsegna in 4 settimane.",
        );
        await expect(details).toHaveValue("Via Esempio 1, 20100 Milano\nP. IVA 00000000000");
        // A save stays on the page, so the keyboard check runs on this fresh load.
        await expectVisibleFocus(admin, "print-settings");
      } finally {
        await owner.close();
      }
      // A print after the change shows the new boxes, so it is a new file.
      await page.setViewportSize({ width: 1280, height: 800 });
      const prints = page.locator("[data-quote-prints]");
      const before =
        (await prints.locator("[data-quote-print]").getAttribute("data-quote-print")) ?? "";
      // A seller may already have the page open when a second print appears.
      const stale = await context.newPage();
      await stale.goto(page.url(), act);
      await expect(stale.locator("#prints").getByRole("radio")).toHaveCount(1);
      await prints.getByRole("button", { name: "Stampa PDF" }).click(act);
      await expect(page.getByText("PDF stampato. Scaricalo qui sotto.")).toBeVisible();
      await expect(prints.locator("[data-quote-print]")).toHaveCount(2);
      await expect(stale.locator("#signed-sheet")).toBeDisabled();
      await expect(stale.getByRole("button", { name: "Segna come accettato" })).toHaveCount(0);
      await stale.close();
      const after = prints.locator("[data-quote-print]").first();
      await expect(after).not.toHaveAttribute("data-quote-print", before);
      const bytes = await downloadPrint(after);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        await after.getAttribute("data-quote-print"),
      );
      // The new file prints both boxes in full, every line of them.
      const fonts = await loadPrintFonts();
      const text = printedText(bytes, fonts);
      expect(text).toContain("Via Esempio 1, 20100 Milano");
      expect(text).toContain("P. IVA 00000000000");
      expect(text).toContain("Condizioni di vendita");
      expect(text).toContain("Validità dell'offerta: 30 giorni.");
      expect(text).toContain("Consegna in 4 settimane.");
      // The first print keeps what it showed.
      const old = prints.locator("[data-quote-print]").nth(1);
      expect(printedText(await downloadPrint(old), fonts)).not.toContain(
        "Consegna in 4 settimane.",
      );
      const shotDir = process.env.WEFT_QUOTE_SHOT_DIR;
      if (shotDir) await writeFile(`${shotDir}/quote-print-terms.pdf`, bytes);
      // Back to the first boxes, the print is the first file again: it leads
      // the list, marked, though it was not the newest, and its download is
      // that file, with no terms.
      const firstSha = (await old.getAttribute("data-quote-print")) ?? "";
      const restore = await ownerContext(browser, `http://127.0.0.1:${READY_PORT}`);
      try {
        const admin = await restore.newPage();
        await admin.goto("/vendite/print", act);
        await admin.getByLabel("Dati dell'azienda").fill("", act);
        await admin.getByLabel("Condizioni di vendita").fill("", act);
        await admin.getByRole("button", { name: "Salva le impostazioni di stampa" }).click(act);
        await expect(admin.locator("[data-print-settings-saved]")).toBeVisible();
        await expect(admin.getByLabel("Condizioni di vendita")).toHaveValue("");
      } finally {
        await restore.close();
      }
      await prints.getByRole("button", { name: "Stampa PDF" }).click(act);
      await expect(page.getByText("PDF stampato. Scaricalo qui sotto.")).toBeVisible();
      await expect(prints.locator("[data-quote-print]")).toHaveCount(2);
      const current = prints.locator("[data-quote-print]").first();
      await expect(current).toHaveAttribute("data-quote-print", firstSha);
      await expect(current).toHaveAttribute("data-quote-print-current", "");
      await expect(current).toContainText("Appena stampato:");
      await expect(prints.locator("[data-quote-print-current]")).toHaveCount(1);
      const reprinted = await downloadPrint(current);
      expect(createHash("sha256").update(reprinted).digest("hex")).toBe(firstSha);
      expect(printedText(reprinted, fonts)).not.toContain("Consegna in 4 settimane.");
    });
    await test.step("quote-editor-shots", async () => {
      await quoteShot(page, "quote-editor-light", "light", false);
      await quoteShot(page, "quote-editor-dark", "dark", false);
      await quoteShot(page, "quote-editor-phone", "light", true);
    });
    await test.step("quote-letter-share", async () => {
      await page
        .getByLabel("Testo della lettera")
        .fill("Gentile fornitore, in allegato il preventivo.", act);
      await page.getByRole("button", { name: "Salva la lettera" }).click(act);
      await expect(page.getByText("Lettera salvata.")).toBeVisible();
      await page.getByRole("button", { name: "Approva la lettera" }).click(act);
      await expect(page.locator("[data-quote-letter-approved]")).toBeVisible();
      const texts = page.locator("[data-share-text]");
      await expect(texts).toHaveCount(3);
      await expect(texts.nth(0)).toContainText("Due sedie");
      await expect(texts.nth(1)).toContainText("Sedia in faggio");
      await expect(texts.nth(2)).toContainText("Nota a mano");
      for (let index = 0; index < 3; index += 1) {
        const form = texts.nth(index);
        await form.getByLabel("Includi").check(act);
        await form.getByRole("button", { name: "Salva la decisione" }).click(act);
        // Each save returns to the same ?code=share_text address. The status
        // from the previous save stays visible, so wait until this form shows
        // the stored choice and no submit is still pending.
        await expect(form.getByText("Incluso")).toBeVisible();
        await expect(page.getByText("Decisione sul testo salvata.")).toBeVisible();
        await expect(page.locator("button[aria-busy='true']")).toHaveCount(0);
      }
      await page.getByRole("button", { name: "Anteprima del documento" }).click(act);
      await expect(page.locator("[data-quote-share-preview]")).toBeVisible();
      await expect(page.getByText("Campi in vigore")).toBeVisible();
      await page.getByRole("button", { name: "Genera il documento" }).click(act);
      const issued = page.locator("[data-quote-share-url] code");
      await expect(issued).toBeVisible();
      const href = (await issued.textContent()) ?? "";
      expect(href).toMatch(/^\/files\/s\?file=[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
      const guest = await browser.newContext({
        baseURL: `http://127.0.0.1:${READY_PORT}`,
        locale: "it-IT",
      });
      try {
        const supplier = await guest.newPage();
        await supplier.goto(href, act);
        await expect(supplier.getByText("Azienda: Bottega Esempio")).toBeVisible();
        await expect(supplier.getByText("File: document.pdf")).toBeVisible();
        await expect(supplier.getByRole("button", { name: "Scarica" })).toBeVisible();
        const pending = supplier.waitForEvent("download");
        await supplier.getByRole("button", { name: "Scarica" }).click(act);
        const file = await pending;
        expect(file.suggestedFilename()).toBe("document.pdf");
      } finally {
        await guest.close();
      }
    });
    await test.step("quote-acceptance", async () => {
      const accept = page.getByRole("button", { name: "Segna come accettato" });
      await expect(accept).toHaveCount(0);
      await expect(page.locator("#signed-sheet")).toBeDisabled();
      const native = await browser.newContext({
        javaScriptEnabled: false,
        locale: "it-IT",
        storageState: await context.storageState(),
      });
      try {
        const plain = await native.newPage();
        await plain.goto(page.url(), act);
        await plain.locator("#prints").getByRole("radio").first().check();
        await expect(plain.locator("#signed-sheet")).toBeDisabled();
        await expect(plain.getByRole("button", { name: "Segna come accettato" })).toHaveCount(0);
      } finally {
        await native.close();
      }
      const prints = page.locator("[data-quote-print]");
      await expect(prints.filter({ hasText: "Nessuna condizione di vendita." })).toHaveCount(1);
      const selected = prints.filter({ hasText: "Consegna in 4 settimane." });
      await expect(prints.getByRole("button", { name: "Apri PDF" })).toHaveCount(2);
      const opened = context.waitForEvent(
        "response",
        (r) =>
          new URL(r.url()).pathname === "/vendite/quotes/print" && r.request().method() === "POST",
      );
      await selected.getByRole("button", { name: "Apri PDF" }).click(act);
      const response = await opened;
      expect(response.headers()["content-type"]).toBe("application/pdf");
      expect(response.headers()["content-disposition"]).toBe("inline");
      const signed = await downloadPrint(selected);
      for (const width of [320, 390]) {
        const phone = await browser.newContext({
          hasTouch: true,
          viewport: { width, height: 844 },
          locale: "it-IT",
          storageState: await context.storageState(),
        });
        try {
          const tab = await phone.newPage();
          await tab.goto(page.url());
          // The first publication can have a different page count.
          await reviewOnPhone(tab, await downloadPrint(prints.first()));
        } finally {
          await phone.close();
        }
      }
      await selected.getByRole("radio").press("Space");
      await scanFile(page, signed);
      const area = page.locator("#accept-sheet");
      const zoom = area.getByRole("button", { name: "Ingrandisci" });
      await expect(zoom).toBeEnabled();
      await zoom.press("Enter");
      await page.keyboard.press("Escape");
      await expect(zoom).toBeFocused();
      await compareAll(page);
      await scanFile(page, Buffer.concat([signed, Buffer.from("\n% second copy\n")]));
      await expect(area.getByText(/^Pagina 1 di /)).toBeVisible();
      await expect(accept).toHaveCount(0);
      await compareAll(page);
      await prints.filter({ hasText: "Nessuna condizione di vendita." }).getByRole("radio").check();
      await expect(accept).toHaveCount(0);
      await selected.getByRole("radio").check();
      await scanFile(page, signed);
      await compareAll(page);
      await accept.press("Enter");
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=accepted$/);
      await expect(page.locator("[data-signed-sheet]")).toHaveAttribute(
        "data-signed-sheet",
        createHash("sha256").update(signed).digest("hex"),
      );
      await expect(accept).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Stampa PDF" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Nuova revisione" })).toHaveCount(0);
      const pending = page.waitForEvent("download");
      await page.getByRole("button", { name: "Scarica documento firmato" }).click(act);
      const stream = await (await pending).createReadStream();
      const parts: Buffer[] = [];
      for await (const part of stream) parts.push(Buffer.from(part));
      expect(Buffer.concat(parts)).toEqual(signed);
    });
    await test.step("quote-list", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto("/vendite/quotes", act);
      await expect(page.getByRole("link", { name: "Due sedie" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Anna", exact: true })).toBeVisible();
      await quoteShot(page, "quote-list-light", "light", false);
      await quoteShot(page, "quote-list-dark", "dark", false);
      await quoteShot(page, "quote-list-phone", "light", true);
    });
    await test.step("quote-contact", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openAnnaQuotes(page);
      await expect(
        page.locator("#panel-quotes").getByRole("link", { name: "Due sedie" }),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "Aggiungi preventivo" })).toBeVisible();
      await quoteShot(page, "quote-contact-light", "light", false);
      await quoteShot(page, "quote-contact-dark", "dark", false);
      await quoteShot(page, "quote-contact-phone", "light", true);
    });
    await test.step("numbering-settings", async () => {
      const owner = await ownerContext(browser, `http://127.0.0.1:${READY_PORT}`);
      try {
        const admin = await owner.newPage();
        await admin.setViewportSize({ width: 1280, height: 800 });
        await admin.goto("/vendite/numbering", act);
        const quote = admin.locator('[data-series="quote"]');
        const order = admin.locator('[data-series="order"]');
        const save = admin.getByRole("button", { name: "Salva numerazione" });
        await expect(quote.getByLabel("Prefisso")).toHaveValue("PRV");
        await expect(quote.getByLabel("Formato")).toHaveValue("{prefix}-{year}/{seq:4}");
        await expect(order.getByLabel("Prefisso")).toHaveValue("ORD");
        await expect(admin.locator('[data-numbering-example="quote"]')).toContainText(
          /PRV-\d{4}\/0001/,
        );
        await expect(admin.locator('[data-numbering-example="order"]')).toContainText(
          /ORD-\d{4}\/0001/,
        );
        await order.getByLabel("Prefisso").fill(" prv ", act);
        await save.click(act);
        await expectAt(admin, /\/vendite\/numbering\?code=prefix_same/);
        await expect(admin.locator("p.form__error")).toHaveText(
          "Preventivi e ordini hanno prefissi diversi, anche ignorando maiuscole e spazi.",
        );
        await expect(order.getByLabel("Prefisso")).toHaveValue(" prv ");
        await quote.getByLabel("Formato").fill("{prefix}-{seq:4}", act);
        await order.getByLabel("Prefisso").fill("ORD", act);
        await save.click(act);
        await expectAt(admin, /\/vendite\/numbering\?code=template_year/);
        await expect(admin.locator("p.form__error")).toHaveText(
          "Un formato contiene il codice dell'anno.",
        );
        await quote.getByLabel("Prefisso").fill("OFF", act);
        await quote.getByLabel("Formato").fill("{prefix}{year}-{seq:3}", act);
        await save.click(act);
        await expectAt(admin, /\/vendite\/numbering\?code=saved$/);
        await expect(quote.getByLabel("Prefisso")).toHaveValue("OFF");
        await expect(admin.locator('[data-numbering-example="quote"]')).toContainText(
          /OFF\d{4}-001/,
        );
        await expectVisibleFocus(admin, "numbering");
        await quoteShot(admin, "numbering-light", "light", false);
        await quoteShot(admin, "numbering-dark", "dark", false);
        await quoteShot(admin, "numbering-phone", "light", true);
      } finally {
        await owner.close();
      }
    });
    await test.step("quote-revision", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openAnnaQuotes(page);
      const quotesPanel = page.locator("#panel-quotes");
      await quotesPanel.getByLabel("Titolo").fill("Tavolo", act);
      await quotesPanel.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=created$/);
      const heading = page.locator("[data-quote-number]");
      await expect(heading).toHaveAttribute("data-quote-number", /^OFF\d{4}-\d{3}$/);
      const number = await heading.getAttribute("data-quote-number");
      await page.getByRole("button", { name: "Nuova revisione" }).click(act);
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=revised$/);
      await expect(heading).toHaveAttribute("data-quote-number", number ?? "");
      await expect(heading).toContainText("Revisione 2");
      await expect(page.getByRole("navigation", { name: "Revisioni" })).toBeVisible();
      // A line outside the price list, at a price that Giulia writes.
      await page.locator('select[name="kind"]').selectOption({ label: "Riga libera" }, act);
      await expect(page.locator('select[name="price"]')).toHaveCount(0);
      await form.getByLabel("Prezzo", { exact: true }).fill("100", act);
      await form.getByLabel("IVA nel prezzo").selectOption("included", act);
      await form.getByLabel("Categoria fiscale").selectOption("standard", act);
      await form.getByLabel("Testo").fill("Montaggio", act);
      await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
      const line = page.locator("tr[data-line]", { hasText: "Montaggio" });
      await expect(line).toContainText("Riga libera");
      const totals = page.locator("[data-quote-totals]");
      await expect(totals).toContainText("Totale · 100,00 EUR");
      // A discount in euros, then the round amount that Anna pays.
      await page.getByText("Cambia lo sconto sul documento o arrotonda").click(act);
      const discount = totals.locator("form");
      await discount.getByLabel("Sconto sul documento").fill("12,50", act);
      await discount.getByLabel("Sconto in").selectOption({ label: "EUR" }, act);
      await discount.getByLabel("Arrotonda a").fill("87", act);
      await discount.getByRole("button", { name: "Salva lo sconto" }).click(act);
      await expect(page.getByText("Sconto cambiato.")).toBeVisible();
      await expect(totals).toContainText("Totale · 87,00 EUR");
      await expect(totals.locator("[data-quote-rounding]")).toContainText("0,50 EUR");
      await quoteShot(page, "quote-revision-light", "light", false);
      await quoteShot(page, "quote-revision-dark", "dark", false);
      await quoteShot(page, "quote-revision-phone", "light", true);
      await test.step("custom size from the price list", () =>
        customSizeSale(browser, page, price));
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.getByRole("button", { name: "Annulla preventivo", exact: true }).click(act);
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=cancelled$/);
      await expect(heading).toHaveAttribute("data-quote-number", number ?? "");
      await expect(heading).toContainText("Annullato");
      await expect(page.getByRole("button", { name: "Nuova revisione" })).toHaveCount(0);
    });
  } finally {
    await context.close();
    await stopApp(app);
    await release.remove();
  }
});

async function customSizeSale(browser: Browser, page: Page, price: string) {
  const origin = `http://127.0.0.1:${READY_PORT}`;
  const owner = await ownerContext(browser, origin);
  const pictures = async (target: Page, view: string) => {
    for (const phone of [false, true])
      for (const mode of ["light", "dark"] as const)
        await quoteShot(
          target,
          `${view}-${phone ? "phone" : "desktop"}-${mode}`,
          mode,
          phone,
          true,
        );
    await target.setViewportSize({ width: 1280, height: 800 });
  };
  try {
    const admin = await owner.newPage();
    const update = async (percent: string) => {
      await admin.goto("/vendite/price-lists");
      await admin.locator("summary", { hasText: "Maggiorazioni fuori serie" }).click();
      await admin.locator('select[name="surchargeList"]').selectOption({ label: "Incluso" });
      await admin.getByLabel("Codice gruppo").fill("wood");
      await admin.getByLabel("Nome maggiorazione").fill("Legno su misura");
      await admin.getByLabel("Maggiorazione (%)", { exact: true }).fill(percent);
      await admin.getByRole("button", { name: "Salva maggiorazione" }).click();
      await expectAt(admin, /code=created$/);
      await admin.goto("/vendite/price-lists");
      await admin.locator("summary", { hasText: "Maggiorazioni fuori serie" }).click();
      await expect(admin.getByText(new RegExp(`Legno su misura.*${percent},00%`))).toBeVisible();
    };
    await update("20");
    await pictures(admin, "listino");
    const quote = page.url();
    // Giulia became an owner in the theme test. Luca still only sells.
    const sales = await browser.newContext({ baseURL: origin, locale: "it-IT" });
    try {
      const seller = await sales.newPage();
      await signInAs(seller, LUCA, people.Luca);
      await expectAt(seller, /\/$/);
      await seller.goto("/vendite/price-lists");
      await seller.locator("summary", { hasText: "Maggiorazioni fuori serie" }).click();
      await expect(seller.getByText(/Legno su misura.*20,00%/)).toBeVisible();
      await expect(seller.getByRole("button", { name: "Salva maggiorazione" })).toHaveCount(0);
    } finally {
      await sales.close();
    }
    await page.goto(quote);
    const form = page.locator("form", { has: page.locator('select[name="kind"]') });
    await form.locator('select[name="kind"]').selectOption({ label: "Prodotto" });
    await form.locator('select[name="price"]').selectOption({ label: price });
    await form.getByLabel("Misura fuori serie").check();
    await form.getByLabel("Maggiorazione di listino").selectOption("wood");
    const size = form.getByLabel("Misura reale con unità");
    await expect(size).toHaveAttribute("required", "");
    await size.fill("48 × 52 cm");
    await form.getByLabel("Categoria fiscale").selectOption("standard");
    await form.getByLabel("Testo").fill("Sedia in faggio");
    await pictures(page, "misura");
    await form.getByRole("button", { name: "Aggiungi riga" }).click();
    const row = page.locator("tr[data-line]", { hasText: "misura fuori serie 48 × 52 cm" });
    await expect(row).toContainText("144,00 EUR");
    await update("30");
    await page.reload();
    await expect(row).toContainText("144,00 EUR");
    await expect(row).toContainText("Oggi il listino indica 30%");
    await pictures(page, "preventivo");
  } finally {
    await owner.close();
  }
}

test("creates an order from the signed quote and adds a cushion in revision two", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { app, release } = await salesServer(browser, READY_PORT);
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${READY_PORT}`,
    locale: "it-IT",
  });
  const act = { timeout: 15000 };
  try {
    const page = await context.newPage();
    await signInGiulia(page);
    await openAnnaQuotes(page);
    await page.locator("#panel-quotes").getByRole("link", { name: "Due sedie" }).click(act);
    await page.getByRole("button", { name: "Crea ordine" }).click(act);
    const heading = page.locator("[data-order-number]");
    await expect(heading).toHaveAttribute("data-order-number", /^ORD-\d{4}\/0001$/);
    const number = await heading.getAttribute("data-order-number");
    // The settings are now empty. Check the order source against the chosen PDF.
    const companyId = process.env.WEFT_COMPANY_ID;
    if (!companyId) throw new Error("Missing test company");
    const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
    const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
      role: BUSINESS_ROLE,
    });
    try {
      const actor = await actorOf(runtime, companyId, page, GIULIA);
      const quote = new URL(page.url()).pathname.split("/").at(-1) ?? "";
      const order = await readPayments(business, companyId, actor, quote);
      expect(order?.number).toBe(number);
      expect(order?.source).toMatchObject({
        terms: "Validità dell'offerta: 30 giorni.\nConsegna in 4 settimane.",
      });
    } finally {
      await Promise.all([runtime.end(), business.end()]);
    }
    await expect(page.locator("[data-quote-totals]")).toContainText("216,00 EUR");
    await page.locator('select[name="kind"]').selectOption({ label: "Nota" }, act);
    await page.locator('input[name="body"]').fill("Cuscino", act);
    const add = page.getByRole("button", { name: "Aggiungi riga in una nuova revisione" });
    await add.click(act);
    await expect(heading).toContainText("Revisione 2");
    await expect(heading).toHaveAttribute("data-order-number", number ?? "");
    await expect(page.getByText("Cuscino", { exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Revisione 1" }).click(act);
    await expect(heading).toContainText("Revisione 1");
    await expect(page.getByText("Cuscino", { exact: true })).toHaveCount(0);
    await expect(add).toHaveCount(0);
  } finally {
    await context.close();
    await stopApp(app);
    await release.remove();
  }
});

test("cancels an order with a deposit and gives the money back", async ({ browser }) => {
  test.setTimeout(240_000);
  const { app, release } = await salesServer(browser, READY_PORT);
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${READY_PORT}`,
    locale: "it-IT",
  });
  const act = { timeout: 15_000 };
  try {
    const page = await context.newPage();
    const heading = page.locator("[data-order-number]");
    const payments = page.locator("#payments");
    const move = async (operation: string, amount: string) => {
      const undo = operation === "Storno";
      const form = payments.locator(undo ? "[data-reverse]" : "[data-movement]");
      if (undo) {
        await form.locator("summary").click(act);
        await form.locator("[name=movement]").check(act);
        await form.getByLabel("Motivo").selectOption("refund", act);
      } else await form.getByLabel(/Importo/).fill(amount, act);
      await form.getByLabel("Mezzo di pagamento").selectOption({ label: "Bonifico" }, act);
      if (undo) {
        await form.getByRole("button", { name: "Rivedi lo storno" }).click(act);
        await expect(form.getByRole("dialog")).toContainText(amount + ",00 EUR");
      }
      await form.getByRole("checkbox").check(act);
      await form
        .getByRole("button", { name: undo ? "Storna un incasso" : "Registra incasso" })
        .click(act);
    };
    let number = "";
    let order = "";
    await test.step("sell with a deposit", async () => {
      await signInGiulia(page);
      await openAnnaQuotes(page);
      const quotes = page.locator("#panel-quotes");
      await quotes.getByLabel("Titolo").fill("Divano", act);
      await quotes.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=created$/);
      const form = page.locator("form", { has: page.locator('select[name="kind"]') });
      await page.locator('select[name="kind"]').selectOption({ label: "Riga libera" }, act);
      await form.getByLabel("Prezzo", { exact: true }).fill("900", act);
      await form.getByLabel("IVA nel prezzo").selectOption("included", act);
      await form.getByLabel("Categoria fiscale").selectOption("standard", act);
      await form.getByLabel("Testo").fill("Divano su misura", act);
      await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
      await expect(page.locator("tr[data-line]")).toHaveCount(1);
      await page.getByRole("button", { name: "Stampa PDF" }).click();
      const printRow = page.locator("[data-quote-print]").first();
      await printRow.getByRole("radio").check();
      await scanFile(page, await downloaded(printRow.getByRole("button", { name: /Scarica/ })));
      await compareAll(page);
      await page.getByRole("button", { name: "Segna come accettato" }).click(act);
      await expectAt(page, /code=accepted$/);
      await page.getByRole("button", { name: "Crea ordine" }).click(act);
      await expect(heading).toHaveAttribute("data-order-number", /^ORD-/);
      number = (await heading.getAttribute("data-order-number")) ?? "";
      const address = new URL(page.url());
      order = `${address.pathname}?order=${address.searchParams.get("order")}`;
      await move("Incasso", "300");
      await expect(payments).toContainText("Residuo 600,00 EUR");
      await page.goto("/vendite/receivables", act);
      await expect(page.locator("[data-receivable]", { hasText: number })).toHaveCount(1);
      await expect(page.locator("[data-refunds]")).toHaveCount(0);
    });
    await test.step("cancel with a reason", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(order, act);
      // The same page, left open: its confirmation is stale once the order is cancelled.
      const stale = await context.newPage();
      await stale.goto(order, act);
      const ask = async (at: Page, reason: string) => {
        const part = at.locator("#cancel-order");
        await part.locator("summary").click(act);
        await part.getByLabel("Motivo").fill(reason, act);
        await part.getByRole("checkbox").check(act);
        return part.getByRole("button", { name: "Annulla ordine" });
      };
      const button = await ask(page, "Il cliente ha cambiato idea");
      const asked = page.locator("[data-order-cancel]");
      await expect(asked).toContainText("300,00 EUR");
      await expect(asked).toContainText("Non si può tornare indietro");
      await quoteShot(page, "order-cancel-ask-light", "light", false);
      await quoteShot(page, "order-cancel-ask-phone", "light", true);
      await page.setViewportSize({ width: 1280, height: 800 });
      const late = await ask(stale, "Un secondo motivo");
      await button.click(act);
      await expectAt(page, /code=cancelled_order/);
      const cancelled = page.locator("[data-order-cancelled]");
      await expect(cancelled).toContainText("Il cliente ha cambiato idea");
      await expect(cancelled).toContainText("Giulia");
      await expect(page.locator("[data-order-refund]")).toContainText("300,00 EUR");
      await expect(page.locator("#cancel-order")).toHaveCount(0);
      await quoteShot(page, "order-cancelled-light", "light", false);
      await quoteShot(page, "order-cancelled-dark", "dark", false);
      await quoteShot(page, "order-cancelled-phone", "light", true);
      await late.click(act);
      await expect(stale.locator("[data-order-cancelled]")).toContainText(
        "Il cliente ha cambiato idea",
      );
      await expect(stale.locator("body")).not.toContainText("Un secondo motivo");
      await stale.close();
    });
    await test.step("give the money back", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/vendite/receivables", act);
      await expect(page.locator("[data-receivable]", { hasText: number })).toHaveCount(0);
      const refund = page.locator("[data-refund]", { hasText: number });
      await expect(refund).toContainText("300,00 EUR");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await quoteShot(page, "order-refunds-phone", "light", true);
      await refund.getByRole("link", { name: number }).click(act);
      await expect(payments).toContainText("Ancora da restituire 300,00 EUR");
      await move("Storno", "300");
      await expect(payments).toContainText("Incassato 0,00 EUR");
      await expect(page.locator("[data-order-refund]")).toHaveCount(0);
      await expect(page.locator("[data-order-cancelled]")).toBeVisible();
      await page.goto("/vendite/receivables", act);
      await expect(page.locator("[data-refund]", { hasText: number })).toHaveCount(0);
      // The quote says what happened, and still gives the paper that the customer signed.
      await page.goto(order.split("?")[0] ?? "", act);
      await expect(page.locator("[data-quote-number]")).toContainText("Ordine annullato");
      await expect(page.locator("[data-signed-sheet]")).toHaveCount(1);
    });
  } finally {
    await context.close();
    await stopApp(app);
    await release.remove();
  }
});

async function importedBalance(
  browser: Browser,
  batch: string,
  run: (data: {
    pool: ReturnType<typeof createPool>;
    company: string;
    actor: PersonActor;
    context: BrowserContext;
    sample: ReturnType<typeof sampleSalesRevision>;
  }) => Promise<void>,
) {
  test.setTimeout(240_000);
  const runtimeUrl = process.env.WEFT_DATABASE_URL;
  const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
  const company = process.env.WEFT_COMPANY_ID;
  if (!runtimeUrl || !businessUrl || !company)
    throw new Error(
      "WEFT_DATABASE_URL, WEFT_BUSINESS_DATABASE_URL and WEFT_COMPANY_ID must be set",
    );
  const { app, release } = await salesServer(browser, READY_PORT);
  const baseURL = `http://127.0.0.1:${READY_PORT}`;
  const marco = await ownerContext(browser, baseURL);
  const context = await browser.newContext({ baseURL, locale: "it-IT" });
  const runtime = createPool(runtimeUrl);
  const pool = createPool(businessUrl, { role: BUSINESS_ROLE });
  try {
    const ownerPage = await marco.newPage();
    await ownerPage.goto("/contacts/new");
    // The site is chosen by name: Giulia works in Milano.
    const siteId = await ownerPage
      .locator('select[name="site"] option', { hasText: "Milano" })
      .first()
      .getAttribute("value");
    const cookie = await sessionToken(ownerPage);
    const token = cookie ? decodeURIComponent(cookie).split(".")[0] : undefined;
    if (!siteId || !token) throw new Error("missing Milano or Marco session token");
    const users = await withCompany(runtime, company, (client) =>
      client.query<{ id: string; email: string }>(
        "select id, email from weft_auth.users where email = any($1)",
        [[EMAIL, GIULIA]],
      ),
    );
    const userId = (email: string) => users.rows.find((user) => user.email === email)?.id ?? "";
    const actor: PersonActor = {
      kind: "user",
      id: userId(EMAIL),
      credential: { kind: "web", session: token },
    };
    const [status] = await readContactStatuses(pool, company, actor);
    if (!status) throw new Error("missing statuses");
    const contacts = await openImportSession(pool, company, actor, {
      source: "archive",
      adapterKind: "contacts",
      batchKey: batch,
    });
    const contact = await importContact(pool, company, actor, contacts, {
      statusId: status.id,
      sourceTable: "people",
      sourceKey: batch,
      kind: "person",
      name: "Saldo Prova",
      siteId,
      assigneeId: userId(GIULIA),
      authorNotRecorded: true,
      createdAt: "2019-10-10T08:00:00Z",
    });
    await closeImportSession(pool, company, actor, contacts, "completed");
    if (contact.outcome !== "applied") throw new Error("missing imported contact");
    const sample = sampleSalesRevision(actor.id, [contact.targetId]);
    await run({ pool, company, actor, context, sample });
  } finally {
    await pool.end();
    await runtime.end();
    await context.close();
    await marco.close();
    await stopApp(app);
    await release.remove();
  }
}

test("confirms what was paid on an imported order, and takes a wrong amount back", async ({
  browser,
}) => {
  await importedBalance(browser, "balances", async ({ pool, company, actor, context, sample }) => {
    const {
      authorId: _author,
      year: _year,
      sequence: _sequence,
      document: { number: _number, ...paper },
      ...sale
    } = sample;
    const again = await openImportSession(pool, company, actor, {
      source: "archive",
      adapterKind: "sales",
      batchKey: "balances",
    });
    const doubtful = async (
      sourceKey: string,
      document: { label: string; title: string; payableMinor: string | null },
    ) => {
      const { payableMinor, ...names } = document;
      const answer = await importSalesRevision(pool, company, actor, again, {
        ...sale,
        authorNotRecorded: true,
        sourceTable: "orders",
        sourceKey,
        balance: "to_verify",
        document: {
          ...paper,
          ...names,
          contact: "Saldo Prova",
          lines: [{ id: "1", text: names.title, quantity: 1, extensions: [], money: null }],
          money: payableMinor ? { currency: "EUR", payableMinor, taxesNotRecorded: true } : null,
        },
      });
      if (answer.outcome !== "applied") throw new Error("missing imported document");
      return answer.targetId;
    };
    const known = await doubtful("known", {
      label: "Archivio 13",
      title: "Credenza",
      payableMinor: "125000",
    });
    const unknown = await doubtful("unknown", {
      label: "Archivio 14",
      title: "Mensola",
      payableMinor: null,
    });
    const accepted = await importSalesRevision(pool, company, actor, again, {
      ...sample,
      kind: "quote",
      sourceTable: "quotes",
      sourceKey: "accepted",
      balance: "to_verify",
      document: { ...sample.document, number: "PRE-2019/0031", contact: "Saldo Prova" },
    });
    await closeImportSession(pool, company, actor, again, "completed");
    if (accepted.outcome !== "applied") throw new Error("missing imported quote");
    const payments = await openImportSession(pool, company, actor, {
      source: "archive",
      adapterKind: "payments",
      batchKey: "balances",
    });
    await importPayment(pool, company, actor, payments, {
      kind: "receipt",
      revision: known,
      amount: "30000",
      means: "transfer",
      authorNotRecorded: true,
      createdAt: "2019-11-10T10:00:00Z",
      sourceTable: "payments",
      sourceKey: "1",
    });
    await closeImportSession(pool, company, actor, payments, "completed");

    const page = await context.newPage();
    const errors = pageErrors(page);
    await signInGiulia(page);
    const fits = async () =>
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    const total = page.locator("[data-receivable-total]");
    const doubts = page.locator("#to-verify");
    const waiting = (id: string) => doubts.locator(`[data-balance="${id}"]`);
    const section = page.locator("#payments");
    const confirm = section.locator("[data-confirm-balance]");
    const say = async (paid: string) => {
      await confirm.getByLabel(/Pagato in tutto fino a oggi/).fill(paid);
      await confirm.getByRole("checkbox").check();
      await confirm.getByRole("button", { name: "Conferma il saldo" }).click();
    };
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/vendite/receivables");
    const before = await total.allTextContents();
    await expect(doubts.locator("[data-to-verify-count]")).toHaveText("Da verificare: 3");
    await expect(page.locator(`[data-receivable="${known}"]`)).toHaveCount(0);
    await expect(waiting(known)).toContainText("300,00 EUR");
    await expect(waiting(unknown)).toContainText("Totale non noto");
    await expect(waiting(accepted.targetId)).toContainText("Preventivo accettato, senza ordine");
    await fits();
    await expectAccessible(page, "balances to verify");
    await page.setViewportSize({ width: 390, height: 900 });
    await fits();

    // Nobody can say what is left, so the page asks for one number and takes no payment.
    await waiting(known)
      .getByRole("link", { name: /Archivio 13/ })
      .click();
    await expect(section).toContainText("Saldo da verificare");
    await expect(section.getByRole("listitem").filter({ hasText: "Incasso" })).toContainText(
      /data non nota .* 300,00 EUR .* Bonifico .* Autore non registrato/,
    );
    await expect(section.getByRole("button", { name: "Registra incasso" })).toHaveCount(0);
    await expect(section).not.toContainText("Residuo");
    await fits();
    await say("299,99");
    await expect(confirm.getByRole("alert")).toBeFocused();
    await expect(confirm.getByLabel(/Pagato in tutto fino a oggi/)).toHaveValue("299,99");
    await fits();
    await say("500,00");
    await expect(section.getByRole("status")).toHaveText("Modifica salvata.");
    await expect(section).toContainText("Residuo 750,00 EUR");
    await expect(section).toContainText(
      "Saldo confermato: pagato in tutto 500,00 EUR · di cui aggiunti qui 200,00 EUR",
    );
    await fits();
    await expectAccessible(page, "a confirmed balance");
    await page.goto("/vendite/receivables");
    await expect(page.locator(`[data-receivable="${known}"]`)).toContainText("750,00 EUR");
    await expect(doubts.locator("[data-to-verify-count]")).toHaveText("Da verificare: 2");
    await fits();

    // The wrong amount is taken back, and both steps stay.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page
      .locator(`[data-receivable="${known}"]`)
      .getByRole("link", { name: /Archivio 13/ })
      .click();
    const reopen = section.locator("[data-reopen-balance]");
    await reopen.locator("summary").press("Enter");
    await fits();
    await reopen.getByRole("checkbox").check();
    await reopen.getByRole("button", { name: "Storna la conferma del saldo" }).click();
    await expect(confirm).toBeVisible();
    await expect(
      section.getByRole("listitem").filter({ hasText: "Conferma del saldo stornata" }),
    ).toHaveCount(1);
    await fits();
    await page.goto("/vendite/receivables");
    expect(await total.allTextContents()).toEqual(before);

    await waiting(unknown)
      .getByRole("link", { name: /Archivio 14/ })
      .click();
    await expect(section).toContainText("Il totale di questo documento non è noto");
    await expect(confirm).toHaveCount(0);
    await fits();

    // Nothing was paid on the quote: that is an answer too.
    await page.goto("/vendite/receivables");
    await waiting(accepted.targetId).getByRole("link", { name: "PRE-2019/0031" }).click();
    await say("0");
    await expect(section).toContainText("Residuo 11,02 EUR");
    await page.goto("/vendite/receivables");
    const quote = page.locator(`[data-receivable="${accepted.targetId}"]`);
    await expect(quote).toContainText("Preventivo accettato, senza ordine");
    await expect(quote).toContainText("11,02 EUR");
    await fits();

    // Two orders of that quote arrive later and share its balance: the word on it can only go.
    const later = await openImportSession(pool, company, actor, {
      source: "archive",
      adapterKind: "sales",
      batchKey: "later orders",
    });
    for (const number of ["ORD-2019/0041", "ORD-2019/0042"]) {
      const answer = await importSalesRevision(pool, company, actor, later, {
        ...sample,
        kind: "order",
        sequence: Number(number.slice(-4)),
        sourceTable: "orders",
        sourceKey: number,
        quoteId: accepted.targetId,
        evidence: "The older system names the quote on the order",
        document: { ...sample.document, number, contact: "Saldo Prova" },
      });
      if (answer.outcome !== "applied") throw new Error("missing later order");
    }
    await closeImportSession(pool, company, actor, later, "completed");
    await page.reload();
    await page
      .getByRole("link", { name: /ORD-2019\/004[12]/ })
      .first()
      .click();
    const shared = section.locator("[data-shared-total]");
    await expect(shared).toContainText("Dopo, il saldo resta da verificare");
    await expect(section.getByRole("button", { name: "Registra incasso" })).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    await reopen.locator("summary").press("Enter");
    await expect(reopen).toContainText("Dopo, nessuno può più confermare il saldo in Weft");
    await fits();
    await expectAccessible(page, "a confirmed balance that two orders share");
    await page.setViewportSize({ width: 390, height: 900 });
    await fits();
    await reopen.getByRole("checkbox").check();
    await reopen.getByRole("button", { name: "Storna la conferma del saldo" }).click();
    await expect(shared).toContainText("Il saldo resta da verificare");
    await expect(section).toContainText("Saldo da verificare");
    await expect(reopen).toHaveCount(0);
    await expect(confirm).toHaveCount(0);
    await fits();
    expectNoPageErrors(errors);
  });
});

test("cancels a doubtful imported order without confirming a payment", async ({ browser }) => {
  await importedBalance(
    browser,
    "never-delivered",
    async ({ pool, company, actor, context, sample }) => {
      const {
        authorId: _author,
        year: _year,
        sequence: _sequence,
        document: { number: _number, ...paper },
        ...sale
      } = sample;
      // One order with no known payments leaves the queue without declaring a zero receipt.
      const extra = await openImportSession(pool, company, actor, {
        source: "archive",
        adapterKind: "sales",
        batchKey: "cancel order",
      });
      const voided = await importSalesRevision(pool, company, actor, extra, {
        ...sale,
        authorNotRecorded: true,
        sourceTable: "orders",
        sourceKey: "never-delivered",
        balance: "to_verify",
        document: {
          ...paper,
          label: "Archivio 15",
          title: "Tavolo in rovere",
          contact: "Saldo Prova",
          lines: [{ id: "1", text: "Tavolo in rovere", quantity: 1, extensions: [], money: null }],
          money: { currency: "EUR", payableMinor: "190000", taxesNotRecorded: true },
        },
      });
      await closeImportSession(pool, company, actor, extra, "completed");
      if (voided.outcome !== "applied") throw new Error("missing imported document");
      const page = await context.newPage();
      const errors = pageErrors(page);
      await signInGiulia(page);
      const fits = async () =>
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      const doubts = page.locator("#to-verify");
      const waiting = (id: string) => doubts.locator(`[data-balance="${id}"]`);
      const section = page.locator("#payments");
      await page.goto("/vendite/receivables");
      await waiting(voided.targetId)
        .getByRole("link", { name: /Archivio 15/ })
        .click();
      const cancel = page.locator("#cancel-order");
      await cancel.locator("summary").click();
      await cancel.locator('[name="reason"]').fill("Ordine mai consegnato");
      await cancel.getByRole("checkbox").check();
      await fits();
      await quoteShot(page, "annulla-ordine", "light", false);
      await quoteShot(page, "annulla-ordine-telefono", "dark", true, true);
      await cancel.getByRole("button", { name: "Annulla ordine" }).click();
      await expect(page.locator("[data-order-cancelled]")).toContainText("Ordine mai consegnato");
      await expect(section).toContainText("L’incassato non è noto.");
      await expect(section.locator("form")).toHaveCount(0);
      await fits();
      await quoteShot(page, "ordine-annullato", "dark", false);
      await quoteShot(page, "ordine-annullato-telefono", "light", true, true);
      await page.goto("/vendite/receivables");
      await expect(waiting(voided.targetId)).toHaveCount(0);
      expectNoPageErrors(errors);
    },
  );
});

test("warns before disabling Sales and prints the saved order with Sales off", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { app, release } = await salesServer(browser, READY_PORT);
  const owner = await ownerContext(browser, `http://127.0.0.1:${READY_PORT}`);
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${READY_PORT}`,
    locale: "it-IT",
  });
  try {
    const admin = await owner.newPage();
    await admin.goto("/settings");
    const plugins = admin.locator("section[aria-labelledby=settings-plugins]");
    const consumer = "com.example.review";
    await plugins.locator("input[name=manifest]").setInputFiles({
      name: "review.json",
      mimeType: "application/json",
      buffer: await readFile(
        new URL(
          "../../../../packages/core/test/fixtures/quote-review.manifest.json",
          import.meta.url,
        ),
      ),
    });
    await plugins.locator("form:has(input[name=manifest]) button").click();
    const sales = plugins.locator("li").filter({ hasText: "com.weft.vendite" });
    await expect(sales.locator(".form__notice")).toContainText(consumer);
    await sales.locator("button[value=disable]").click();
    await expect(
      plugins.locator("li").filter({ hasText: consumer }).locator("button[value=enable]"),
    ).toBeVisible();
    const catalog = await owner.newPage();
    await catalog.goto("/vendite/products");
    await expect(catalog.getByText("Sedia in faggio", { exact: true }).first()).toBeVisible();
    await expect(catalog.getByRole("button", { name: "Aggiungi prodotto" })).toHaveCount(0);
    await catalog.goto("/vendite/price-lists");
    await expect(catalog.getByRole("table", { name: /^Incluso/ })).toContainText("120,00");
    await expect(catalog.getByText("Imposta prezzo")).toHaveCount(0);
    await expect(catalog.getByRole("button", { name: /^(Cambia|Ritira|Collega): / })).toHaveCount(
      0,
    );
    const page = await context.newPage();
    await signInGiulia(page);
    await openAnnaQuotes(page);
    await page.locator("#panel-quotes").getByRole("link", { name: "Due sedie" }).click();
    await page.locator('a[href*="?order="]').first().click();
    await expect(page.getByText("Cuscino", { exact: true })).toBeVisible();
    await expect(page.locator("select[name=kind]")).toHaveCount(0);
    await page.emulateMedia({ media: "print" });
    await expect(page.locator("[data-order-number]")).toContainText("Revisione 2");
    await expect(page.getByText("Cuscino", { exact: true })).toBeVisible();
    await expect(page.locator(".shell__header")).toBeHidden();
    await page.emulateMedia({ media: "screen" });
    await page.evaluate(() => {
      window.print = () => {
        document.body.dataset.printed = "yes";
      };
    });
    await page.getByRole("button", { name: "Stampa questa vista" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-printed", "yes");
    await sales.locator("button[value=enable]").click();
    await expect(sales.locator("button[value=disable]")).toBeVisible();
  } finally {
    await context.close();
    await owner.close();
    await stopApp(app);
    await release.remove();
  }
});

test("refuses Giulia's quote changes once the barrier report is stale, and keeps her quotes readable", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const { app, release } = await salesServer(browser, STALE_PORT);
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${STALE_PORT}`,
    locale: "it-IT",
  });
  const act = { timeout: 15_000 };
  const salesOff = "Vendite è spento, quindi il preventivo non è cambiato.";
  try {
    const page = await context.newPage();
    let editor = "";
    await test.step("stale-draft", async () => {
      await signInGiulia(page);
      await openAnnaQuotes(page);
      const quotesPanel = page.locator("#panel-quotes");
      await quotesPanel.getByLabel("Titolo").fill("Sedie per il bar", act);
      await quotesPanel.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
      await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=created$/);
      editor = new URL(page.url()).pathname;
      await page.locator('select[name="kind"]').selectOption({ label: "Nota" }, act);
      await page
        .locator("form", { has: page.locator('select[name="kind"]') })
        .getByLabel("Testo")
        .fill("Consegna a marzo", act);
      await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
      await expect(page.getByText("Riga aggiunta.")).toBeVisible();
      await expect(page.locator("tr[data-line]")).toHaveCount(1);
    });
    // Each change is opened while the barrier is ready, then sent once it is stale.
    const create = await context.newPage();
    const add = await context.newPage();
    const remove = await context.newPage();
    const undo = await context.newPage();
    await test.step("stale-open", async () => {
      await openAnnaQuotes(create);
      await create.locator("#panel-quotes").getByLabel("Titolo").fill("Tre sedie", act);
      for (const each of [add, remove, undo]) await each.goto(editor, act);
      await add.locator('select[name="kind"]').selectOption({ label: "Nota" }, act);
      await add
        .locator("form", { has: add.locator('select[name="kind"]') })
        .getByLabel("Testo")
        .fill("Seconda nota", act);
      await expect(remove.getByRole("button", { name: "Rimuovi riga" })).toHaveCount(1);
      await expect(
        undo.locator("#record-history").getByRole("button", { name: "Annulla" }),
      ).not.toHaveCount(0);
    });
    await release.stale();
    await test.step("stale-create", async () => {
      await create.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
      await expectAt(create, /\/contacts\/[0-9a-f-]{36}\?quote=sales_off#quotes$/);
      const quotesPanel = create.locator("#panel-quotes");
      await expect(quotesPanel.getByText(salesOff)).toBeVisible();
      await expect(quotesPanel.locator('[data-quotes="read-only"]')).toBeVisible();
      await expect(quotesPanel.getByRole("link", { name: "Sedie per il bar" })).toBeVisible();
      await expect(quotesPanel.getByRole("link", { name: "Tre sedie" })).toHaveCount(0);
      await expect(quotesPanel.getByRole("button", { name: "Aggiungi preventivo" })).toHaveCount(0);
      await quoteShot(create, "quote-contact-read-only-light", "light", false);
    });
    const unchanged = async (each: Page) => {
      await expect(each.locator("tr[data-line]")).toHaveCount(1);
      await expect(each.locator("tr[data-line]").nth(0)).toContainText("Consegna a marzo");
      await expect(each.locator('[data-quotes="read-only"]')).toBeVisible();
      await expect(each.getByRole("button", { name: "Aggiungi riga" })).toHaveCount(0);
      await expect(each.getByRole("button", { name: "Rimuovi riga" })).toHaveCount(0);
      await expect(
        each.locator("#record-history").getByRole("button", { name: "Annulla" }),
      ).toHaveCount(0);
    };
    await test.step("stale-add", async () => {
      await add.getByRole("button", { name: "Aggiungi riga" }).click(act);
      await expectAt(add, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=sales_off$/);
      await expect(add.getByText(salesOff)).toBeVisible();
      await unchanged(add);
    });
    await test.step("stale-remove", async () => {
      await remove.getByRole("button", { name: "Rimuovi riga" }).click(act);
      await expectAt(remove, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=sales_off$/);
      await expect(remove.getByText(salesOff)).toBeVisible();
      await unchanged(remove);
    });
    await test.step("stale-undo", async () => {
      await undo
        .locator("#record-history")
        .getByRole("button", { name: "Annulla" })
        .first()
        .click(act);
      await expect(
        undo.getByText(
          "Vendite è spento, quindi questa modifica del preventivo ora non si può annullare.",
        ),
      ).toBeVisible();
      await unchanged(undo);
      await quoteShot(undo, "quote-editor-read-only-light", "light", false);
    });
    await test.step("stale-list", async () => {
      await page.goto("/vendite/quotes", act);
      await expect(page.locator('[data-quotes="read-only"]')).toBeVisible();
      await expect(page.getByRole("link", { name: "Sedie per il bar" })).toBeVisible();
      await expect(page.getByRole("link", { name: "Tre sedie" })).toHaveCount(0);
      await quoteShot(page, "quote-list-read-only-light", "light", false);
    });
  } finally {
    await context.close();
    await stopApp(app);
    await release.remove();
  }
});

test("suggests addresses in both contact forms with the keyboard, once the owner gave a key and a yes (S98)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const companyId = process.env.WEFT_COMPANY_ID;
  if (!companyId) throw new Error("Missing test company");
  const origin = "http://127.0.0.1:3197";
  // Invented addresses: nothing here reaches the real provider.
  const transport = new URL("./address-transport.mjs", import.meta.url);
  const app = await startApp(
    3197,
    { WEFT_BASE_URL: origin, NODE_OPTIONS: "--import=" + transport.href },
    { status: 200 },
    PACKAGE,
  );
  const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
  const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
    role: BUSINESS_ROLE,
  });
  const owner = await browser.newContext({ baseURL: origin, locale: "it-IT" });
  const context = await browser.newContext({ baseURL: origin, locale: "it-IT" });
  try {
    const settings = await owner.newPage();
    await signInMarco(settings);
    await settings.goto("/settings");
    await expect(settings.locator("#address")).toHaveCount(0);
    const install = settings.getByRole("button", { name: /^Installa Suggerimenti/ });
    if ((await install.count()) > 0) {
      await install.press("Enter");
      await expectAt(settings, /pluginAnswer=installed/);
    }
    const session = decodeURIComponent((await sessionToken(settings)) ?? "").split(".")[0] ?? "";
    const id = await withCompany(
      runtime,
      companyId,
      async (c) =>
        (await c.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
    );
    const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
    await changePlugin(business, companyId, actor, "enable", "com.weft.google-address");

    // On, but without a key and a yes: the field is a plain one, and asks nothing.
    const page = await context.newPage();
    const errors = pageErrors(page);
    let asked = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/contacts/address") asked++;
    });
    await signInGiulia(page);
    await page.goto("/contacts/new");
    const field = page.getByLabel("Indirizzo", { exact: true });
    await field.pressSequentially("Via delle");
    await expect(page.getByRole("combobox", { name: "Indirizzo", exact: true })).toHaveCount(0);

    await settings.goto("/settings#address");
    const part = settings.locator("#address");
    await expect(part).toContainText("va a Google");
    await expectAccessible(settings, "the address suggestions before the owner's yes");
    await part.locator('[name="key"]').fill("synthetic-address-key");
    await part.locator('[name="accept"]').check();
    await part.getByRole("button", { name: "Accendi i suggerimenti" }).press("Enter");
    await expectAt(settings, /address=saved/);
    await expect(part).toContainText("I suggerimenti sono accesi.");
    expect((await settings.content()).includes("synthetic-address-key")).toBe(false);
    expect(asked).toBe(0);

    // A new contact, with the keyboard alone.
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Livia Esempi");
    const list = page.getByRole("listbox", { name: "Indirizzi suggeriti" });
    await field.pressSequentially("Via delle");
    await expect(list.getByRole("option")).toHaveCount(5);
    // The rules of the provider allow only a few colours for its name.
    await expect(page.getByText("Google Maps", { exact: true })).toHaveCSS(
      "color",
      "rgb(94, 94, 94)",
    );
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("option", { selected: true })).toHaveText(
      "Via delle Prove 2, Esempio, Italia",
    );
    await expectAccessible(page, "a new contact with the address list open");
    await page.keyboard.press("Enter");
    await expect(list).toBeHidden();
    await expect(field).toHaveValue("Via delle Prove 2, 00000 Esempio EX, Italia");
    await expect(field).toBeFocused();
    await submitUniqueContact(page);
    const livia = new URL(page.url()).pathname;
    await expect(page.locator("main")).toContainText("Via delle Prove 2, 00000 Esempio EX, Italia");

    // The correction, on a phone: Escape closes the list and not the window.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(livia);
    await page.keyboard.press("e");
    const dialog = page.locator("dialog[open]");
    const corrected = dialog.getByLabel("Indirizzo", { exact: true });
    await corrected.fill("");
    await corrected.pressSequentially("Via delle");
    await expect(list.getByRole("option")).toHaveCount(5);
    await expectAccessible(page, "a correction with the address list open");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(dialog).toBeVisible();
    // What the person wrote is saved as it is, with no choice from the list.
    await corrected.fill("Cascina senza numero, Esempio");
    await dialog.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("main")).toContainText("Cascina senza numero, Esempio");

    // Without the key the field is a plain one again.
    await part.getByRole("button", { name: "Togli la chiave" }).press("Enter");
    await expectAt(settings, /address=saved/);
    await expect(part).toContainText("I suggerimenti sono spenti.");
    await page.goto("/contacts/new");
    await expect(page.getByRole("combobox", { name: "Indirizzo", exact: true })).toHaveCount(0);
    await changePlugin(business, companyId, actor, "disable", "com.weft.google-address");
    expectNoPageErrors(errors);
  } finally {
    await Promise.all([
      owner.close(),
      context.close(),
      runtime.end(),
      business.end(),
      stopApp(app),
    ]);
  }
});

// Scenarios share a rolling duplicate-check budget. A real match must fail the fixture.
async function submitUniqueContact(page: Page) {
  const created = new RegExp(`${CONTACT_PAGE.source}\\?done=created$`);
  const warning = page.getByTestId("duplicate-warning");
  await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
  await expect
    .poll(async () => created.test(page.url()) || (await warning.isVisible()), {
      timeout: 20_000,
      message: "contact created or duplicate check completed",
    })
    .toBe(true);
  if (await warning.isVisible()) {
    await test.step("confirm the duplicate check limit", async () => {
      await expect(warning.filter({ hasText: "Troppi controlli dei doppioni" })).toBeVisible();
      await expect(warning).not.toContainText("potrebbe esistere già");
      await page.getByRole("button", { name: "Crea comunque" }).click();
    });
  }
  await expectAt(page, created);
}

test("opens WhatsApp from the card also when the trace fails, and says in the history that it was opened", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
  try {
    // Nothing here reaches WhatsApp, and the numbers are invented.
    const asked: string[] = [];
    await context.route("https://wa.me/**", (route) => {
      asked.push(`${route.request().url()} ${route.request().headers().referer ?? "no referrer"}`);
      return route.fulfill({ contentType: "text/html", body: "WhatsApp" });
    });
    const page = await context.newPage();
    const errors = pageErrors(page);
    await signInGiulia(page);
    const add = async (name: string, phone: string) => {
      await page.goto("/contacts/new");
      await page.getByLabel("Tipo").selectOption({ label: "Persona" });
      await page.getByLabel("Nome", { exact: true }).fill(name);
      await page.getByLabel("Telefono", { exact: true }).fill(phone);
      await submitUniqueContact(page);
    };
    await add("Olga Prova", "+39 02 0000 0177");
    const link = page.getByRole("link", { name: "WhatsApp", exact: true });
    const open = async () => {
      const [chat] = await Promise.all([context.waitForEvent("page"), link.click()]);
      await chat.waitForLoadState();
      expect(chat.url()).toBe("https://wa.me/390200000177");
      expect(await chat.evaluate(() => window.opener)).toBeNull();
      await chat.close();
    };
    // The trace never arrives, and WhatsApp opens.
    await page.route("**/contacts/*/whatsapp", (route) => route.abort());
    await open();
    await page.unroute("**/contacts/*/whatsapp");
    // Two clicks, one trace.
    for (let click = 0; click < 2; click++) {
      const saved = page.waitForResponse((answer) => answer.url().endsWith("/whatsapp"));
      await open();
      expect((await saved).status()).toBe(204);
    }
    expect(asked).toEqual(Array(3).fill("https://wa.me/390200000177 no referrer"));
    await expectAccessible(page, "a contact with the WhatsApp button");
    await page.reload();
    await page.getByRole("tab", { name: "Storico" }).click();
    await expect(page.getByText("WhatsApp aperto dalla scheda; invio non verificato")).toHaveCount(
      1,
    );

    // Without the international prefix there is no button, and the menu says why.
    await add("Nina Prova", "02 0000 0178");
    await expect(link).toHaveCount(0);
    await page.locator(".record-menu > summary").click();
    await page.getByRole("button", { name: /^Aggiungi il prefisso internazionale/ }).click();
    await expect(page.locator("dialog[open]").getByLabel("Telefono", { exact: true })).toHaveValue(
      "02 0000 0178",
    );
    expectNoPageErrors(errors);
  } finally {
    await context.close();
  }
});

test("says in Italian and in English who is not recorded in the imported history of a contact", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const runtimeUrl = process.env.WEFT_DATABASE_URL;
  const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
  const company = process.env.WEFT_COMPANY_ID;
  if (!runtimeUrl || !businessUrl || !company)
    throw new Error(
      "WEFT_DATABASE_URL, WEFT_BUSINESS_DATABASE_URL and WEFT_COMPANY_ID must be set",
    );
  const context = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
  const marco = await ownerContext(browser, baseURL);
  const runtime = createPool(runtimeUrl);
  const pool = createPool(businessUrl, { role: BUSINESS_ROLE });
  try {
    const page = await context.newPage();
    const errors = pageErrors(page);
    await signInGiulia(page);
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Storia Prova");
    // Giulia may also own the company by now, and then every site is offered. Imported history
    // is read only by who works at the site of the contact, and she works in Milano.
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await submitUniqueContact(page);
    const card = new URL(page.url()).pathname;
    const contactId = card.split("/").at(-1) ?? "";

    const ownerPage = await marco.newPage();
    await ownerPage.goto("/contacts");
    const cookie = await sessionToken(ownerPage);
    const token = cookie ? decodeURIComponent(cookie).split(".")[0] : undefined;
    if (!token) throw new Error("missing Marco session token");
    const owner = await withCompany(runtime, company, (client) =>
      client.query<{ id: string }>("select id from weft_auth.users where email=$1", [EMAIL]),
    );
    const actor: PersonActor = {
      kind: "user",
      id: owner.rows[0]?.id ?? "",
      credential: { kind: "web", session: token },
    };
    const [first, second] = await readContactStatuses(pool, company, actor);
    if (!first || !second) throw new Error("missing statuses");
    const common = {
      sourceTable: "archive",
      contactId,
      createdAt: "2019-10-10T08:00:00Z",
      authorNotRecorded: true,
    } as const;
    const open = (adapterKind: "timeline" | "subject_records") =>
      openImportSession(pool, company, actor, {
        source: "archive",
        adapterKind,
        batchKey: adapterKind,
      });
    const timeline = await open("timeline");
    const activity = {
      ...common,
      kind: "activity",
      assigneeNotRecorded: true,
      startsAt: "2019-10-10T09:00:00Z",
      timeZone: "Europe/Rome",
      policy: { subjects: [contactId] },
    } as const;
    await importAgenda(pool, company, actor, timeline, {
      ...activity,
      sourceKey: "done",
      activityKind: "task",
      title: "Compito archiviato",
      completed: true,
    });
    await importAgenda(pool, company, actor, timeline, {
      ...activity,
      sourceKey: "cancelled",
      activityKind: "meeting",
      title: "Visita archiviata",
      completed: false,
      cancelled: true,
    });
    await importStatusChange(pool, company, actor, timeline, {
      ...common,
      sourceKey: "status",
      kind: "status_change",
      fromStatus: first.id,
      toStatus: second.id,
    });
    await closeImportSession(pool, company, actor, timeline, "completed");
    const records = await open("subject_records");
    await importSubjectRecord(pool, company, actor, records, {
      ...common,
      sourceKey: "note",
      kind: "note",
      body: "Nota archiviata",
      policy: { subjects: [contactId] },
    });
    await closeImportSession(pool, company, actor, records, "completed");

    const english = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "en-US" });
    try {
      await english.addCookies(
        (await context.cookies()).filter(({ name }) => name !== "weft_locale"),
      );
      const words = {
        it: {
          author: "Autore non registrato",
          assignee: "Assegnatario non registrato",
          hidden: "Non visibile per te",
          cancelled: "Annullato",
          activities: /^Attività/,
          notes: /^Note/,
        },
        en: {
          author: "Author not recorded",
          assignee: "Assignee not recorded",
          hidden: "Not visible to you",
          cancelled: "Cancelled",
          activities: /^Activities/,
          notes: /^Notes/,
        },
      };
      for (const locale of ["it", "en"] as const) {
        const say = words[locale];
        const view = locale === "it" ? page : await english.newPage();
        const problems = locale === "it" ? errors : pageErrors(view);
        for (const width of [1440, 390]) {
          await view.setViewportSize({ width, height: 900 });
          await view.goto(card);
          // The overview puts the note, the two activities and the status in one list.
          const main = view.locator("main");
          const feed = main.locator(".contact-feed__entry");
          await expect(feed.filter({ hasText: say.author }).filter({ visible: true })).toHaveCount(
            2,
          );
          await expect(
            feed.filter({ hasText: say.assignee }).filter({ visible: true }),
          ).toHaveCount(2);

          await view.getByRole("tab", { name: say.activities }).click();
          const rows = view.getByTestId("contact-activities").locator("> li");
          await expect(rows).toHaveCount(2);
          for (const row of await rows.all()) {
            await expect(row).toContainText(say.author);
            await expect(row).toContainText(say.assignee);
          }
          await expect(rows.filter({ hasText: "Visita archiviata" })).toContainText(say.cancelled);

          await view.getByRole("tab", { name: say.notes }).click();
          await expect(view.locator(".notes__item")).toContainText(say.author);
          await expect(main).not.toContainText(say.hidden);
          expect(
            await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
        }
        await view.locator("#open-status").click();
        await expect(view.getByTestId("status-history")).toContainText(say.author);
        await expectAccessible(view, `imported history without an author, ${locale}`);
        expectNoPageErrors(problems);
      }
    } finally {
      await english.close();
    }
  } finally {
    await pool.end();
    await runtime.end();
    await marco.close();
    await context.close();
  }
});

test("says in Italian and in English what an imported contact and its order leave out", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const runtimeUrl = process.env.WEFT_DATABASE_URL;
  const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
  const company = process.env.WEFT_COMPANY_ID;
  if (!runtimeUrl || !businessUrl || !company)
    throw new Error(
      "WEFT_DATABASE_URL, WEFT_BUSINESS_DATABASE_URL and WEFT_COMPANY_ID must be set",
    );
  const context = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
  const marco = await ownerContext(browser, baseURL);
  const runtime = createPool(runtimeUrl);
  const pool = createPool(businessUrl, { role: BUSINESS_ROLE });
  try {
    const ownerPage = await marco.newPage();
    // The site is chosen by name: Giulia works in Milano, and reads what happened there.
    await ownerPage.goto("/contacts/new");
    const siteId = await ownerPage
      .locator('select[name="site"] option', { hasText: "Milano" })
      .first()
      .getAttribute("value");
    const cookie = await sessionToken(ownerPage);
    const token = cookie ? decodeURIComponent(cookie).split(".")[0] : undefined;
    if (!siteId || !token) throw new Error("missing Milano or Marco session token");
    const users = await withCompany(runtime, company, (client) =>
      client.query<{ id: string; email: string }>(
        "select id, email from weft_auth.users where email = any($1)",
        [[EMAIL, GIULIA]],
      ),
    );
    const userId = (email: string) => users.rows.find((user) => user.email === email)?.id ?? "";
    const actor: PersonActor = {
      kind: "user",
      id: userId(EMAIL),
      credential: { kind: "web", session: token },
    };
    const [status] = await readContactStatuses(pool, company, actor);
    if (!status) throw new Error("missing statuses");
    const contacts = await openImportSession(pool, company, actor, {
      source: "archive",
      adapterKind: "contacts",
      batchKey: "without-author",
    });
    const contact = await importContact(pool, company, actor, contacts, {
      statusId: status.id,
      sourceTable: "people",
      sourceKey: "without-author",
      kind: "person",
      name: "Ordine Prova",
      siteId,
      assigneeId: userId(GIULIA),
      authorNotRecorded: true,
      createdAt: "2019-10-10T08:00:00Z",
    });
    await closeImportSession(pool, company, actor, contacts, "completed");
    if (contact.outcome !== "applied") throw new Error("missing imported contact");
    const sales = await openImportSession(pool, company, actor, {
      source: "archive",
      adapterKind: "sales",
      batchKey: "without-taxes",
    });
    const {
      authorId: _author,
      year: _year,
      sequence: _sequence,
      document: { number: _number, ...paper },
      ...sale
    } = sampleSalesRevision(actor.id, [contact.targetId]);
    const order = await importSalesRevision(pool, company, actor, sales, {
      ...sale,
      authorNotRecorded: true,
      sourceTable: "orders",
      sourceKey: "without-taxes",
      document: {
        ...paper,
        contact: "Ordine Prova",
        title: "Tavolo e quattro sedie",
        label: "Archivio 12",
        lines: [
          {
            id: "table",
            text: "Tavolo e quattro sedie",
            quantity: 1,
            extensions: [],
            money: null,
          },
        ],
        money: { currency: "EUR", payableMinor: "125000", taxesNotRecorded: true },
      },
    });
    await closeImportSession(pool, company, actor, sales, "completed");
    if (order.outcome !== "applied") throw new Error("missing imported order");

    const page = await context.newPage();
    const errors = pageErrors(page);
    await signInGiulia(page);
    const english = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "en-US" });
    try {
      await english.addCookies(
        (await context.cookies()).filter(({ name }) => name !== "weft_locale"),
      );
      const words = {
        it: {
          author: "Autore non registrato",
          taxes: "Imposte non registrate",
          name: "Archivio 12 (etichetta data all'importazione)",
          total: "1250,00 EUR",
          tax: /IVA|0 ?%/,
          cancel: /annulla/i,
        },
        en: {
          author: "Author not recorded",
          taxes: "Taxes not recorded",
          name: "Archivio 12 (label given at import)",
          total: "1250.00 EUR",
          tax: /VAT|0 ?%/,
          cancel: /cancel/i,
        },
      };
      for (const locale of ["it", "en"] as const) {
        const say = words[locale];
        const view = locale === "it" ? page : await english.newPage();
        const problems = locale === "it" ? errors : pageErrors(view);
        const fits = async () =>
          expect(
            await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          ).toBe(true);
        for (const width of [1440, 390]) {
          await view.setViewportSize({ width, height: 900 });
          await view.goto(`/contacts/${contact.targetId}`);
          await expect(view.locator("main")).toContainText(say.author);
          await fits();

          await view.goto("/vendite/receivables");
          const due = view.locator(`[data-receivable="${order.targetId}"]`);
          await expect(due).toContainText(say.name);
          await expect(due).toContainText(say.taxes);
          await expect(due).toContainText(say.total);
          await fits();

          await due.getByRole("link", { name: say.name }).click();
          await expectAt(view, /\/vendite\/quotes\?.*history=/);
          const link = view.locator(`a[aria-current="page"][href*="${order.targetId}"]`);
          await expect(link).toContainText(say.name);
          await expect(link).toContainText(say.taxes);
          const preview = view.locator("[data-sales-preview]");
          await expect(preview.locator("h3")).toContainText(say.name);
          await expect(preview).toContainText(say.author);
          await expect(preview).toContainText(say.total);
          await expect(preview).toContainText(say.taxes);
          await expect(preview).not.toContainText(say.tax);
          // This app has no ready Sales barrier. The imported order stays read-only.
          await expect(view.locator("#cancel-order, [data-order-cancelled]")).toHaveCount(0);
          await expect(preview).not.toContainText(say.cancel);
          await fits();
        }
        await expectAccessible(view, `imported order without taxes, ${locale}`);
        expectNoPageErrors(problems);
      }
    } finally {
      await english.close();
    }
  } finally {
    await pool.end();
    await runtime.end();
    await marco.close();
    await context.close();
  }
});

test("keeps the last contact on a full page reachable during multiple selection", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const context = await ownerContext(browser, baseURL);
  try {
    const page = await context.newPage();
    const errors = pageErrors(page);
    for (let i = 1; i <= 15; i++) {
      const suffix = String(i).padStart(2, "0");
      await page.goto("/contacts/new");
      await page.getByLabel("Sede").selectOption({ label: "Milano" });
      await page.getByLabel("Nome", { exact: true }).fill(`Vetrina ${suffix}`);
      await page.getByLabel("Email").fill(`vetrina${suffix}@example.test`);
      await submitUniqueContact(page);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto("/contacts?q=Vetrina");
    const rows = page.locator("tbody tr.list__item");
    await expect(rows).toHaveCount(15);
    await rows.nth(1).getByRole("checkbox").check();
    await rows.nth(2).getByRole("checkbox").press("x");
    await expect(rows.nth(2).getByRole("checkbox")).toBeChecked();
    const bar = page.locator(".contacts__bulk");
    const last = rows.last();
    await expect(last).toContainText("Vetrina 15");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      const selection = await rows.nth(1).evaluate((row) => {
        const first = row.querySelector("td");
        const box = row.querySelector("input");
        if (!first || !box) throw new Error("Missing row selection control");
        return {
          stripe: getComputedStyle(first).boxShadow,
          fill: getComputedStyle(box).backgroundColor,
          check: getComputedStyle(box).color,
          row: getComputedStyle(row).backgroundColor,
        };
      });
      expect(selection.stripe).toContain("inset");
      expect(contrast(selection.fill, selection.row)).toBeGreaterThanOrEqual(3);
      expect(contrast(selection.check, selection.fill)).toBeGreaterThanOrEqual(3);
      await expect(bar).toBeInViewport({ ratio: 1 });
      await expect(last).toBeInViewport({ ratio: 1 });
      expect(
        await last.evaluate((row) => {
          const actions = document.querySelector(".contacts__bulk");
          return (
            !!actions && row.getBoundingClientRect().bottom <= actions.getBoundingClientRect().top
          );
        }),
      ).toBe(true);
      // A trial click checks the real hit target without opening an email app.
      await last.locator('a[href^="mailto:"]').click({ trial: true });
    }
    await page.setViewportSize({ width: 1024, height: 600 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(last).toBeInViewport({ ratio: 1 });
    await last.locator('a[href^="mailto:"]').click({ trial: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(bar).toBeInViewport({ ratio: 1 });
    await last.getByRole("checkbox").check();
    await expect(last.getByRole("checkbox")).toBeChecked();
    await expectAccessible(page, "multiple selection on a phone");
    expectNoPageErrors(errors);
  } finally {
    await context.close();
  }
});

async function createSalesTeam(
  page: Page,
  people: Record<"Giulia" | "Luca", string>,
  domain: string,
) {
  await page.goto("/settings");
  const team = page.locator("section", { has: page.getByRole("heading", { name: "Squadra" }) });
  await expect(team.getByText("Ancora nessuna sede.")).toBeVisible();
  for (const site of ["Milano", "Torino"]) {
    await team.getByLabel("Nome della nuova sede").fill(site);
    await team.getByRole("button", { name: "Aggiungi la sede" }).click();
    await expectAt(page, /\/settings\?done=site(#team)?$/);
    // The address is the same for both sites: wait for this one in the list.
    await expect(team.locator('[data-team="sites"] li', { hasText: site })).toBeVisible();
    await expect(page.getByText("La sede è stata aggiunta.")).toBeVisible();
  }
  for (const name of ["Giulia", "Luca"] as const) {
    const password = randomBytes(16).toString("hex");
    people[name] = password;
    await team.getByRole("textbox", { name: "Nome", exact: true }).fill(name);
    await team
      .getByRole("textbox", { name: "Email", exact: true })
      .fill(`${name.toLowerCase()}@${domain}`);
    await typeQuietly(team.getByLabel("Prima password"), password);
    await typeQuietly(team.getByLabel("Ripeti la password"), password);
    await team.getByRole("button", { name: "Aggiungi la persona" }).click();
    await expectAt(page, /\/settings\?done=person(#team)?$/);
    await expect(team.locator("li[data-person]").filter({ hasText: name })).toBeVisible();
  }
  for (const [name, site] of [
    ["Giulia", "Milano"],
    ["Luca", "Torino"],
  ] as const) {
    const person = () => team.locator("li[data-person]").filter({ hasText: name });
    await person().getByLabel("Commerciale").check();
    await person().getByRole("button", { name: "Salva i ruoli" }).click();
    await expectAt(page, /\/settings\?done=roles(#team)?$/);
    await expect(person().getByText("Ruoli: Commerciale")).toBeVisible();
    await person().getByLabel(site).check();
    await person().getByRole("button", { name: "Salva le sedi" }).click();
    await expectAt(page, /\/settings\?done=sites(#team)?$/);
    await expect(person().getByText(`Sedi: ${site}`)).toBeVisible();
  }

  // The demo: each person with the role and the site Marco gave them.
  const giulia = team.locator("li[data-person]").filter({ hasText: "Giulia" });
  const luca = team.locator("li[data-person]").filter({ hasText: "Luca" });
  await expect(giulia.getByText("Ruoli: Commerciale")).toBeVisible();
  await expect(giulia.getByText("Sedi: Milano")).toBeVisible();
  await expect(luca.getByText("Ruoli: Commerciale")).toBeVisible();
  await expect(luca.getByText("Sedi: Torino")).toBeVisible();
  await expect(
    team.locator("li[data-person]").filter({ hasText: "Marco" }).getByText("Ruoli: Titolare"),
  ).toBeVisible();

  const roles = team.locator('[data-team="requirements"] li');
  await expect(roles).toHaveCount(5);
  for (const role of [
    "Titolare",
    "Responsabile di sede",
    "Commerciale",
    "Magazzino",
    "Sola lettura",
  ])
    await expect(roles.filter({ hasText: role })).toHaveCount(1);
}

/** Opens the details of one plugin in Settings: the technical name, the settings and the removal. */
async function pluginDetails(row: Locator) {
  const details = row.locator(".plugin-item__more");
  if ((await details.getAttribute("open")) === null) await details.locator("> summary").click();
  await expect(details.locator("dl")).toBeVisible();
}

async function preparePriceList(page: Page, products: readonly string[]) {
  await page.goto("/vendite/tax");
  await page
    .locator("li", { hasText: "com.weft.tax-it" })
    .getByRole("button", { name: "Installa" })
    .click();
  await expectAt(page, /code=installed$/);
  await page.getByRole("radio", { name: "it", exact: true }).check();
  await page.getByRole("button", { name: "Scegli questo regime" }).click();
  await expectAt(page, /code=selected$/);
  await page.goto("/vendite/products");
  for (const product of products) {
    await page.getByLabel("Nome del prodotto").fill(product);
    await page.getByRole("button", { name: "Aggiungi prodotto" }).click();
    await expect(page.getByRole("heading", { name: product, exact: true })).toBeVisible();
    await page.locator("select[name=product]").selectOption({ label: product });
    await page.getByLabel("Nome della variante").fill(`${product} base`);
    await page.getByRole("button", { name: "Aggiungi variante" }).click();
    await expect(page.locator(".catalog-variants", { hasText: `${product} base` })).toBeVisible();
  }
  await page.goto("/vendite/price-lists");
  await page.getByLabel("Nome del listino").fill("Milano");
  await page.getByRole("button", { name: "Aggiungi listino" }).click();
  await expectAt(page, /code=created$/);
  for (const [index, product] of products.entries()) {
    // The form is open until the first price exists.
    if (index > 0) await page.locator("summary", { hasText: "Imposta prezzo" }).click();
    await page
      .locator("select[name=variant]")
      .selectOption({ label: `${product} · ${product} base` });
    await page.getByLabel("Importo in euro").fill("100");
    await page.getByRole("button", { name: "Imposta prezzo" }).click();
    await expect(page.locator("tr", { hasText: `${product} base` })).toContainText("100,00");
  }
}

async function downloaded(button: Locator) {
  const pending = button.page().waitForEvent("download");
  await button.click();
  const chunks: Buffer[] = [];
  for await (const part of await (await pending).createReadStream()) chunks.push(Buffer.from(part));
  return Buffer.concat(chunks);
}

// Weft allows one company per database. CI provisions the sibling alongside
// the main browser database, using the same restricted roles.
function acceptanceDatabase(key: string, suffix = "_s42") {
  const connection = process.env[key];
  if (!connection) throw new Error(`${key} is required`);
  const url = new URL(connection);
  url.pathname += suffix;
  return url.href;
}

async function addSalesContact(page: Page, name: string, site: string) {
  await page.goto("/contacts/new");
  await page.getByLabel("Tipo").selectOption({ label: "Persona" });
  await page.getByLabel("Nome", { exact: true }).fill(name);
  await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
  await page.getByRole("button", { name: "Aggiungi il contatto" }).click();
  await expectAt(page, CONTACT_PAGE);
  await expect(page.locator("dl.contact__details")).toContainText(site);
  await expect(page.locator("dl.contact__details")).toContainText("Sito web");
}

async function openDealAndQuote(page: Page, deal: string, title: string) {
  await page.getByRole("tab", { name: /^Trattative/ }).click();
  const deals = page.locator("#panel-deals");
  await deals.getByLabel("Titolo").fill(deal);
  await deals.getByRole("button", { name: "Aggiungi trattativa" }).click();
  await expect(deals.getByRole("link", { name: deal })).toBeVisible();
  await page.getByRole("tab", { name: /^Preventivi/ }).click();
  const quotes = page.locator("#panel-quotes");
  await quotes.getByLabel("Titolo").fill(title);
  await quotes.locator("select[name=deal]").selectOption({ label: deal });
  await quotes.getByRole("button", { name: "Aggiungi preventivo" }).click();
  await expectAt(page, /code=created$/);
}

/** Holds the real answer of the next server action of a quote page. */
async function holdAnswer(page: Page) {
  const actions = "**/vendite/quotes/**";
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready = () => {};
  const answered = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let taken = false;
  const late = async (route: Route) => {
    if (taken || !route.request().headers()["next-action"]) return route.fallback();
    taken = true;
    const response = await route.fetch();
    ready();
    await released;
    await route.fulfill({ response });
  };
  await page.route(actions, late);
  return {
    answered,
    release: async () => {
      const arrived = page.waitForResponse((r) => !!r.request().headers()["next-action"]);
      release();
      await (await arrived).finished();
      await page.unroute(actions, late);
    },
  };
}

/**
 * Imports a settings file of the sample with the keyboard, and has a wrong one
 * refused. The import is in the details of the plugin, which start closed.
 */
async function importRates(page: Page): Promise<void> {
  await pluginDetails(page.locator(".plugin-item").filter({ hasText: "Importa un file" }));
  const part = page.getByRole("region", { name: "Importa un file" });
  const explanation = part.getByRole("heading", { name: "2. Spiegazione" });
  const exam = async (rates: object) => {
    await part.getByLabel(/File di impostazioni/).setInputFiles({
      name: "rates.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(rates, null, 2)),
    });
    await part.getByLabel(/File di impostazioni/).focus();
    await page.keyboard.press("Tab");
    await expect(part.getByRole("button", { name: "Esamina il file" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(explanation).toBeFocused();
  };
  await exam({ version: 1, oak: -42.5, ash: 38, hour: 30 });
  await expect(part.getByRole("listitem")).toHaveText([
    "Frassino, al metro, riga 4",
    "Ora di lavoro, riga 5",
    "Rovere, al metro, riga 3: Scrivi un numero maggiore di zero.",
  ]);
  await expect(part.getByRole("button", { name: /Importa la versione/ })).toHaveCount(0);
  await expectAccessible(page, "a refused settings file");

  await exam({ version: 1, oak: 42.5, ash: 38, hour: 30 });
  await expectAccessible(page, "an examined settings file");
  await page.keyboard.press("Tab");
  await expect(part.getByRole("button", { name: "Importa la versione 1" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(part.getByRole("status")).toHaveText("Versione 1 importata.");
  await expect(part.getByRole("heading", { name: "Importa un file" })).toBeFocused();
  await expect(part.getByText(/^Tariffe di laboratorio, versione 1: Marco, /)).toBeVisible();
  expect(new URL(page.url()).search).not.toMatch(/42|rates/);
  expect(await page.content()).not.toContain("42.5");
}

test("S42 accepts a sale across two sites on a fresh install", async ({ browser }) => {
  test.setTimeout(180_000);
  const company = randomUUID();
  const domain = `${company}.example`;
  const ownerEmail = `marco@${domain}`;
  const credentials = { Giulia: "", Luca: "" };
  const products = ["Sedia", "Tavolo"];
  const release = await releaseRoot();
  const baseURL = `http://127.0.0.1:${READY_PORT}`;
  const open = () => browser.newPage({ baseURL, locale: "it-IT" });
  const admin = await open();
  const page = await browser.newPage({ baseURL, locale: "it-IT", hasTouch: true });
  const luca = await open();
  const errors = [admin, page, luca].map(pageErrors);
  const executable = process.platform === "linux";
  const sampleStore = await mkdtemp(join(tmpdir(), "workshop-s42-"));
  let app: ChildProcess | undefined;
  try {
    const database = acceptanceDatabase("WEFT_DATABASE_URL");
    const code = await installAndIssueCode(company, database);
    const publisher = generateKeyPairSync("ed25519"),
      reviewer = generateKeyPairSync("ed25519");
    const trustPath = join(release.web, "workshop-keys.json");
    await writeFile(
      trustPath,
      encodePrivateTrustConfig({
        reviewerActive: reviewer.publicKey,
        publishers: { bottega: [publisher.publicKey] },
      }),
    );
    app = await startApp(
      READY_PORT,
      {
        WEFT_COMPANY_ID: company,
        WEFT_PRIVATE_PLUGIN_KEYS: trustPath,
        WEFT_SALES_ACCEPTANCE: "1",
        // The files of the sample's screen are kept here, also without its program.
        WEFT_PLUGIN_ARTEFACT_STORE: sampleStore,
        ...(executable ? { WORKSHOP_SOCKET: join(sampleStore, "test.sock") } : {}),
        WEFT_DATABASE_URL: database,
        WEFT_BUSINESS_DATABASE_URL: acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL"),
        WEFT_JOBS_DATABASE_URL: acceptanceDatabase("WEFT_JOBS_DATABASE_URL"),
        WEFT_BASE_URL: baseURL,
        WEFT_OFFICIAL_PLUGIN_ROOT: OFFICIAL_PLUGINS,
      },
      { status: 200 },
      release.web,
    );
    await test.step("1. Marco enrols and signs in with his authenticator", async () => {
      const masked = nothingMasked();
      await maskSecrets(admin, masked);
      await admin.goto("/setup");
      await typeQuietly(admin.getByLabel("Codice di installazione"), code);
      await admin.getByLabel("Il tuo nome").fill("Marco");
      await admin.getByLabel("Email").fill(ownerEmail);
      await typeQuietly(admin.getByLabel("Password", { exact: true }), PASSWORD);
      await typeQuietly(admin.getByLabel("Ripeti la password"), PASSWORD);
      await admin.getByRole("button", { name: "Crea il titolare" }).click();
      await expectAt(admin, /\/two-factor$/);
      await expect(admin.getByLabel("Codice dell'app")).toBeVisible();
      const secret = secretOfKey(masked.keys[0] ?? "");
      const step = totpStep(Date.now());
      await typeQuietly(admin.getByLabel("Codice dell'app"), totpCode(secret, step));
      await admin.getByRole("button", { name: "Attiva l'accesso in due passaggi" }).click();
      await expect(admin.getByRole("heading", { name: "I tuoi codici di riserva" })).toBeVisible();
      await admin.context().clearCookies();
      await signInAs(admin, ownerEmail, PASSWORD);
      await expectAt(admin, /\/two-factor$/);
      await typeQuietly(
        admin.getByLabel("Codice dell'app"),
        totpCode(secret, await nextAppStep(admin, step)),
      );
      await admin.getByRole("button", { name: "Continua" }).click();
      await expectAt(admin, /\/$/);
      await admin.unrouteAll({ behavior: "wait" });
    });
    await test.step("2. Marco assigns the salespeople and prepares the catalog", async () => {
      await createSalesTeam(admin, credentials, domain);
      await preparePriceList(admin, products);
      await admin.goto("/vendite/tax");
      const named = admin.locator('input[name="only"]');
      await expect(named).not.toBeChecked();
      await named.check();
      await admin.getByRole("button", { name: "Salva chi può firmare" }).click();
      await expectAt(admin, /signer_saved/);
      await expect(named).toBeChecked();
      const days = admin.getByLabel("Giorni di consegna", { exact: true });
      await expect(days).toHaveValue("");
      await days.fill("10");
      await admin.getByRole("button", { name: "Salva giorni di consegna" }).click();
      await expectAt(admin, /delivery_saved/);
      await expect(days).toHaveValue("10");
    });
    const contact = await test.step("3. Giulia adds Anna from the website", async () => {
      await signInAs(page, `giulia@${domain}`, credentials.Giulia);
      await expectAt(page, /\/$/);
      await addSalesContact(page, "Anna Bianchi", "Milano");
      return new URL(page.url()).pathname;
    });
    const quote =
      await test.step("4. Giulia quotes two discounted products on the deal", async () => {
        await openDealAndQuote(page, "Sala da pranzo", "Arredi per Anna");
        const form = page.locator("form:has(select[name=kind])");
        for (const product of products) {
          await form.locator("select[name=kind]").selectOption({ label: "Prodotto" });
          await form
            .locator("select[name=price]")
            .selectOption({ label: `${product} · ${product} base · Milano` });
          await form.getByLabel("Categoria fiscale").selectOption("standard");
          await form.getByLabel("Sconto della riga").fill("10");
          await form.getByLabel("Testo").fill(product);
          await form.getByRole("button", { name: "Aggiungi riga" }).click();
          await expect(page.locator("tr[data-line]", { hasText: product })).toBeVisible();
        }
        await expect(page.locator("[data-quote-totals]")).toContainText("180,00 EUR");
        return new URL(page.url()).pathname;
      });
    await test.step("interactive workshop in contact, menu and live quote line", async () => {
      const sample = join(PACKAGE, "../../examples/workshop");
      const plain = withShelf(sample, workshopFiles(sample, executable));
      const card = JSON.parse(plain["manifest.json"]);
      card.data.adds.lineKinds[0].check.rows[1].is = "production";
      plain["manifest.json"] = JSON.stringify(card);
      const files = executable ? withImport(plain) : plain;
      if (executable) {
        const manifest = JSON.parse(files["manifest.json"]);
        manifest.actions.push({ id: "workshop.supplier", version: 1, risk: "read", effects: [] });
        manifest.documents = {
          supplierDocument: "workshop.supplier@1",
          purchaseFields: ["layout"],
          supplierRows: ["single", "two"],
        };
        files["manifest.json"] = JSON.stringify(manifest);
      }
      const { "plugin.mjs": _program, ...dataOnly } = files;
      const pkg = createPrivatePluginPackage({
        companyId: company,
        files: executable ? files : dataOnly,
        publisherPrivateKey: publisher.privateKey,
        reviewerPrivateKey: reviewer.privateKey,
      });
      await admin.goto("/settings");
      const install = admin.locator(".private-plugin");
      await install.locator("input[name=privatePackage]").setInputFiles({
        name: "workshop.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(pkg)),
      });
      await install.locator("button[type=submit]").first().click();
      await install.locator("[name=consent]").check();
      await install.getByRole("button", { name: "Installa plugin privato" }).click();
      await expectAt(admin, /pluginAnswer=installed/);
      if (executable) {
        await importRates(admin);
        await admin.goto("/vendite/share");
        const settings = admin.locator("[data-document-settings]");
        await settings.locator("select").selectOption({ index: 1 });
        await settings.locator("textarea").fill("Joinery");
        await settings.getByRole("checkbox").check();
        await settings.getByRole("button").click();
        await expect(settings.getByRole("status")).toContainText("Impostazioni salvate.");
      }
      const dialog = page.getByRole("dialog");
      const button = (name: string) => dialog.getByRole("button", { name, exact: true });
      const run = async (name: string) => {
        await page.getByRole("button", { name, exact: true }).first().press("Enter");
        await dialog.getByLabel(/Larghezza/).fill("90");
      };
      await page.setViewportSize({ width: 1440, height: 940 });
      await page.goto("/plugins/com.example.workshop");
      await run("Simulatore pannelli");
      await dialog.getByLabel("Rovere").check();
      await button("Calcola").click();
      await expect(dialog.getByRole("table")).toBeVisible();
      await expect(button("Conferma e firma")).toHaveCount(0);
      if (executable) await expect(dialog.getByText("900 mm")).toBeVisible();
      expect(
        await page.evaluate(
          () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
        ),
      ).toBe(true);
      let warned = false;
      page.once("dialog", async (d) => {
        warned = true;
        await d.dismiss();
      });
      await button("Chiudi").click();
      expect(warned).toBe(true);
      await expect(dialog).toBeVisible();
      page.once("dialog", (d) => d.accept());
      await button("Chiudi").click();
      await page.setViewportSize({ width: 820, height: 1000 });
      await page.goto(contact);
      // The full page screen of the plugin, from its tab and back.
      await page.getByRole("link", { name: "Guida ai pannelli" }).click();
      await expect(page).toHaveTitle("Guida ai pannelli · Weft");
      await expect(page.locator("#who")).toHaveText("Contatto aperto");
      await page.getByRole("button", { name: "Mostra nome" }).tap();
      await expect(page.locator("#who")).toHaveText("Anna Bianchi");
      await page.getByRole("button", { name: "Schermo condiviso" }).tap();
      await expect(page.locator("#who")).toHaveText("Contatto aperto");
      const screen = page.frameLocator("iframe");
      await screen.getByRole("button", { name: "Più" }).tap();
      await expect(screen.locator("rect")).toHaveCount(3);
      await page.getByRole("banner").getByRole("link").tap();
      await expectAt(page, new RegExp(`${contact}$`));
      const endpoint = "**/plugins/com.example.workshop/flow";
      // Exercise the selector with a two-person response before the real single-contact exchange.
      const first = { id: randomUUID(), name: "First sample" };
      const second = { id: randomUUID(), name: "Second sample" };
      let answered = false;
      const recipients = async (route: import("@playwright/test").Route) => {
        await route.fulfill({
          status: 409,
          json: {
            status: "consent_missing",
            requestable: true,
            recipients: answered ? [second] : [first, second],
          },
        });
      };
      await page.route(endpoint, recipients);
      await page
        .getByRole("button", { name: "Rilievo di laboratorio", exact: true })
        .first()
        .press("Enter");
      const choose = dialog.getByLabel("Persona per il consenso");
      const link = dialog.getByRole("link", { name: "Richiedi consenso" });
      await expect(choose).toHaveValue(first.id);
      await expect(dialog.locator("strong").filter({ hasText: first.name })).toBeVisible();
      await expect(link).toHaveAttribute(
        "href",
        "/contacts/" + first.id + "#consent-com.example.workshop/archive",
      );
      await choose.selectOption(second.id);
      await expect(link).toHaveAttribute(
        "href",
        "/contacts/" + second.id + "#consent-com.example.workshop/archive",
      );
      await choose.selectOption(first.id);
      answered = true;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(choose).toHaveCount(0);
      await expect(dialog.locator("strong").filter({ hasText: second.name })).toBeVisible();
      await expect(link).toHaveAttribute(
        "href",
        "/contacts/" + second.id + "#consent-com.example.workshop/archive",
      );
      await button("Chiudi").click();
      await page.unroute(endpoint, recipients);
      await run("Rilievo di laboratorio");
      await expect(dialog.locator("strong").filter({ hasText: "Anna Bianchi" })).toBeVisible();
      await dialog.getByLabel(/Finitura/).selectOption("oak");
      await button("Continua").click();
      await dialog.getByLabel(/Riferimento/).fill("A42");
      const note = dialog.getByLabel(/Nota per il laboratorio/);
      await expect(note).toHaveCount(0);
      const consent = async (choice: "Sì" | "No") => {
        const tab = page.waitForEvent("popup");
        await dialog.getByRole("link", { name: "Richiedi consenso" }).click();
        const controls = await tab;
        const role = controls.getByLabel("Chi risponde");
        await expect(role).toBeVisible();
        await role.selectOption("self");
        await controls.getByRole("button", { name: "Crea collegamento" }).click();
        const input = controls.getByLabel("Collegamento personale");
        await expect(input).toBeVisible();
        const answer = controls;
        await answer.goto(await input.inputValue());
        await answer.getByRole("button", { name: choice, exact: true }).click();
        await expect(answer.locator("#confirmation")).toBeVisible();
        await page.bringToFront();
        return answer;
      };
      await (await consent("No")).close();
      await expect(dialog.getByText("La persona ha scelto No.")).toBeVisible();
      await expect(note).toHaveCount(0);
      await expect(dialog.getByLabel(/Riferimento/)).toHaveValue("A42");
      const review = await consent("Sì");
      await expect(dialog.getByText("Consenso ricevuto.")).toBeVisible();
      await expect(dialog.getByLabel(/Riferimento/)).toHaveValue("A42");
      await expect(note).toBeVisible();
      await page.route(
        endpoint,
        (route) => route.fulfill({ status: 409, json: { status: "version_changed" } }),
        { times: 1 },
      );
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(button("Confronta versioni")).toBeVisible();
      await expect(button("Calcola")).toBeDisabled();
      await button("Confronta versioni").click();
      await button("Riprendi la mia bozza").click();
      await button("Continua").click();
      await expect(dialog.getByLabel(/Riferimento/)).toHaveValue("A42");
      await note.fill("Private sample");
      await button("Calcola").click();
      await dialog.locator("select[name=note]").selectOption("include");
      await dialog.locator("select[name=code]").selectOption("include");
      await dialog.getByRole("checkbox").check();
      const receipts: string[] = [];
      await page.route(endpoint, async (route) => {
        const body = route.request().postDataJSON();
        if (body.phase !== "confirm") return route.continue();
        receipts.push(body.request);
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        if (receipts.length === 1) return route.abort("connectionreset");
        await route.fulfill({ response });
      });
      await button("Conferma e firma").click();
      await expect(dialog.getByText(/Connessione interrotta/)).toBeVisible();
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(dialog.getByText(/Foglio firmato 1/)).toBeVisible();
      expect(receipts.length === 2 && receipts[0] === receipts[1]).toBe(true);
      await page.unroute(endpoint);
      await button("Chiudi").click();
      // The same line in English, by keyboard only, at a tablet and a desktop width.
      const english = await browser.newPage({
        baseURL,
        locale: "en-US",
        storageState: await page.context().storageState(),
      });
      const englishErrors = pageErrors(english);
      for (const width of [820, 1280]) {
        await english.setViewportSize({ width, height: 900 });
        await english.goto(quote);
        await english
          .getByRole("button", { name: "Configure panels", exact: true })
          .first()
          .focus();
        await english.keyboard.press("Enter");
        const flow = english.getByRole("dialog");
        await flow.getByLabel(/Measurements from/).selectOption("survey");
        const chosen = flow.getByRole("group", { name: /Workshop survey sheet/ });
        // Continuing without a chosen sheet puts the focus on its search field.
        await flow.getByRole("button", { name: "Continue", exact: true }).focus();
        await english.keyboard.press("Enter");
        await expect(chosen.getByLabel("Search")).toBeFocused();
        await english.keyboard.press("Enter");
        await expect(chosen.getByRole("radio").first()).toBeVisible();
        await english.keyboard.press("Tab");
        await english.keyboard.press("Tab");
        await expect(chosen.getByRole("radio").first()).toBeFocused();
        await english.keyboard.press("Space");
        await expect(chosen.getByText(/^Chosen:/)).toBeVisible();
        expect(
          await flow.evaluate(
            (el) => el.scrollWidth <= el.clientWidth && el.clientWidth <= innerWidth,
          ),
        ).toBe(true);
        english.once("dialog", (d) => void d.accept());
        await flow.getByRole("button", { name: "Close", exact: true }).focus();
        await english.keyboard.press("Enter");
        await expect(flow).toHaveCount(0);
      }
      expectNoPageErrors(englishErrors);
      await english.close();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(quote);
      await run("Configura pannelli");
      // Read the confirmed survey: its values arrive as proposals, never as answers.
      await dialog.getByLabel(/Misure da/).selectOption("survey");
      const survey = dialog.getByRole("group", { name: /Foglio del rilievo/ });
      const chooseSurvey = async () => {
        await survey.getByLabel("Cerca").press("Enter");
        await survey.getByRole("radio", { name: /Foglio firmato 1/ }).focus();
        await page.keyboard.press("Space");
        await expect(survey.getByText(/Scelto: Foglio firmato 1/)).toBeVisible();
        await expect(dialog.getByText("Proposto: Rovere")).toBeVisible();
      };
      await chooseSurvey();
      // The open page asks about the chosen sheet too. Without the access to it, what came
      // from the sheet leaves the page and what the person typed stays.
      const asked = async (answer?: { status: number; json: object }) => {
        const body = page
          .waitForRequest((r) => r.url().endsWith("/flow") && r.postDataJSON()?.phase === "check")
          .then((r) => r.postDataJSON());
        if (answer) await page.route(endpoint, (route) => route.fulfill(answer), { times: 1 });
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        expect((await body).values.survey).toMatch(/^[a-f0-9-]{36}$/);
      };
      await asked();
      await expect(survey.getByText(/Scelto: Foglio firmato 1/)).toBeVisible();
      await asked({ status: 409, json: { status: "source_unavailable" } });
      await expect(survey.getByText(/Scelto:/)).toHaveCount(0);
      await expect(survey.getByRole("radio")).toHaveCount(0);
      await expect(dialog.getByText("Proposto: Rovere")).toHaveCount(0);
      await expect(dialog.getByLabel(/Larghezza/)).toHaveValue("90");
      // An answer that was already on its way when the choice changed, or when the server
      // refused, never writes into the page. Each held request gets its real answer first.
      const hold = async (phases: string[]) => {
        const waiting = [...phases];
        const ready: Promise<unknown>[] = [];
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let all = () => {};
        const answered = new Promise<void>((resolve) => {
          all = resolve;
        });
        const late = async (route: Route) => {
          const at = waiting.indexOf(route.request().postDataJSON()?.phase);
          if (at < 0) return route.fallback();
          waiting.splice(at, 1);
          const response = await route.fetch();
          if (!waiting.length) all();
          const done = released.then(() => route.fulfill({ response }));
          ready.push(done);
          await done;
        };
        await page.route(endpoint, late);
        return {
          answered,
          async release() {
            release();
            await Promise.all(ready);
            await page.unroute(endpoint, late);
            await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
          },
        };
      };
      const pickSurvey = async () => {
        await survey.getByLabel("Cerca").press("Enter");
        await survey.getByRole("radio", { name: /Foglio firmato 1/ }).check();
      };
      const early = await hold(["list"]);
      await survey.getByLabel("Cerca").press("Enter");
      await early.answered;
      await dialog.getByLabel(/Finitura/).selectOption("ash");
      await early.release();
      await expect(survey.getByRole("radio")).toHaveCount(0);
      const proposal = await hold(["propose"]);
      await pickSurvey();
      await proposal.answered;
      const renewed = page.waitForResponse(
        (r) => r.url().endsWith("/flow") && r.request().postDataJSON()?.phase === "propose",
      );
      await dialog.getByLabel(/Misure da/).selectOption("typed");
      await renewed;
      await proposal.release();
      await expect(dialog.getByText("Proposto: Rovere")).toHaveCount(0);
      await dialog.getByLabel(/Misure da/).selectOption("survey");
      await asked({ status: 409, json: { status: "source_unavailable" } });
      await expect(survey.getByText(/Scelto:/)).toHaveCount(0);
      const refused = await hold(["propose"]);
      await pickSurvey();
      await refused.answered;
      const listed = await hold(["list"]);
      await survey.getByLabel("Cerca").press("Enter");
      await listed.answered;
      await asked({ status: 409, json: { status: "source_unavailable" } });
      await expect(survey.getByText(/Scelto:/)).toHaveCount(0);
      await refused.release();
      await listed.release();
      await expect(dialog.getByText("Proposto: Rovere")).toHaveCount(0);
      await expect(survey.getByRole("radio")).toHaveCount(0);
      await expect(dialog.getByLabel(/Larghezza/)).toHaveValue("90");
      await chooseSurvey();
      await dialog
        .locator(".flow-proposal")
        .filter({ hasText: "Proposto: 90 cm" })
        .getByRole("button", { name: "Usa la proposta" })
        .tap();
      await expect(dialog.getByText("Valore proposto, confermato solo alla firma.")).toBeVisible();
      await dialog.getByLabel(/Finitura/).selectOption("ash");
      await expect(dialog.getByRole("group", { name: /Persona per il lato A/ })).toHaveCount(0);
      await dialog.getByLabel(/Disposizione/).selectOption("two");
      for (const side of ["A", "B"]) {
        const person = dialog.getByRole("group", {
          name: new RegExp("Persona per il lato " + side),
        });
        await person.getByRole("button", { name: "Trova" }).tap();
        await person.getByRole("radio", { name: "Anna Bianchi" }).check();
      }
      const sent: Record<string, unknown>[] = [];
      await page.route(endpoint, async (route) => {
        sent.push(route.request().postDataJSON());
        await route.continue();
      });
      await button("Continua").tap();
      await expect(dialog.getByLabel(/Riferimento del pezzo/)).toHaveCount(0);
      await dialog.getByLabel(/Riferimento/).fill("B41");
      await dialog.getByLabel(/Nota per il laboratorio/).fill("Campione");
      expect(
        await dialog.evaluate(
          (el) => el.clientWidth >= innerWidth - 2 && el.scrollWidth <= el.clientWidth,
        ),
      ).toBe(true);
      await button("Calcola").tap();
      await dialog.locator("select[name=code]").selectOption("correct");
      await dialog.getByLabel("Testo corretto").fill("B42");
      await dialog.locator("select[name=note]").selectOption("exclude");
      await dialog.getByRole("checkbox").check();
      await button("Conferma e firma").tap();
      await expect(dialog.getByText(/Foglio firmato 2/)).toBeVisible();
      await expect(dialog.getByText("B42", { exact: true })).toBeVisible();
      await page.unroute(endpoint);
      // The page sends only shown answers, the read version and the accepted proposal.
      const signing = sent.find((body) => body.phase === "confirm");
      expect(signing?.basis).toMatch(/^[a-f0-9]{64}$/);
      expect(signing?.origins).toEqual({ width: "proposed" });
      expect(Object.keys(signing?.values ?? {}).sort()).toEqual([
        "code",
        "finish",
        "layout",
        "note",
        "origin",
        "person_a",
        "person_b",
        "survey",
        "width",
      ]);
      await page.evaluate(() => {
        window.print = () => {
          const article = document.querySelector("dialog[data-print] article");
          document.body.dataset.printed = article?.textContent ?? "";
          document.body.dataset.parts = String(article?.querySelectorAll("section").length);
          window.dispatchEvent(new Event("afterprint"));
        };
      });
      await button("Stampa copia verificata").tap();
      await expect(page.locator("body")).toHaveAttribute("data-printed", /B42/);
      await expect(page.locator("body")).not.toHaveAttribute("data-printed", /Campione|B41/);
      await expect(page.locator("body")).toHaveAttribute("data-parts", "2");
      await button("Chiudi").tap();
      await page.reload();
      await expect(page.locator("[data-quote-share]")).toHaveCount(0);
      if (executable) {
        const documents = page.locator("[data-plugin-documents]");
        await documents.getByRole("button", { name: "Anteprima" }).click();
        await expect(documents.locator("a[download]")).toHaveAttribute(
          "href",
          /^data:application\/pdf;base64,JVBER/,
        );
        await expect(documents).toContainText("Campi esclusi");
        await expect(documents).not.toContainText("Campione");
        await expect(documents.getByRole("button", { name: "Conferma emissione" })).toHaveCount(0);
        expect(await documents.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        // While it holds the file, the page asks whether it may still be read.
        const checked = "**/vendite/quotes/document";
        const ask = async () => {
          const answer = page.waitForResponse(checked);
          await page.evaluate(() => window.dispatchEvent(new Event("online")));
          return (await answer).status();
        };
        expect(await ask()).toBe(200);
        await expect(documents.locator("a[download]")).toHaveCount(1);
        // Any refusal closes the block: the file and the list go, and one button is left.
        await page.route(checked, (route) => route.fulfill({ status: 403, body: "" }), {
          times: 1,
        });
        expect(await ask()).toBe(403);
        await expect(documents.locator("a[download]")).toHaveCount(0);
        await expect(documents).not.toContainText("Campi esclusi");
        await expect(documents.locator("form")).toHaveCount(0);
        await expect(documents.getByRole("status")).toHaveText(
          "Il documento non è più in questa pagina. Ricarica la pagina.",
        );
        // The server then decides again what this person may open.
        const again = async () => {
          await documents.getByRole("button", { name: "Ricarica la pagina" }).click();
          await expect(documents.getByRole("button", { name: "Anteprima" }).first()).toBeVisible();
        };
        await again();
        // An opening that was already on its way when the server refused shows nothing. Its real
        // answer is held here.
        const file = documents.locator("a[download]");
        const open = () =>
          documents
            .locator("form")
            .filter({ has: page.locator('input[value="preview"]') })
            .first()
            .evaluate((form: HTMLFormElement) => form.requestSubmit());
        await open();
        await expect(file).toHaveCount(1);
        const refusedOpening = await holdAnswer(page);
        await open();
        await refusedOpening.answered;
        await page.route(checked, (route) => route.fulfill({ status: 403, body: "" }), {
          times: 1,
        });
        expect(await ask()).toBe(403);
        await expect(file).toHaveCount(0);
        await refusedOpening.release();
        await expect(file).toHaveCount(0);
        await expect(documents.locator("form")).toHaveCount(0);
        await again();
        // The second request waits for the first one, so the page shows the first answer, if at
        // all, while the second is still held.
        const first = await holdAnswer(page);
        await open();
        await first.answered;
        await open();
        const second = await holdAnswer(page);
        await first.release();
        await second.answered;
        await expect(file).toHaveCount(0);
        await second.release();
        await expect(file).toHaveCount(1);
      }

      await page.getByRole("button", { name: "Configura pannelli" }).first().tap();
      await expect(dialog.getByText(/Foglio firmato 2/)).toBeVisible();
      await button("Chiudi").tap();
      await expect(page.locator("[data-quote-totals]")).toContainText("180,00 EUR");
      await page.goto(contact);
      await page.getByRole("button", { name: "Rilievo di laboratorio · 1", exact: true }).click();
      await expect(dialog.getByText(/Foglio firmato 1/)).toBeVisible();
      await expect(button("Stampa copia verificata")).toHaveCount(0);
      await expect(button("Stampa copia interna")).toBeVisible();
      await button("Chiudi").click();
      await page.getByRole("button", { name: "Rilievo di laboratorio", exact: true }).click();
      await expect(button("Nuova versione")).toBeVisible();
      await review.getByRole("button", { name: "Rivedi la scelta" }).click();
      await review.getByRole("button", { name: "No", exact: true }).click();
      await expect(review.getByText("Non useremo le note per nuovi rilievi.")).toBeVisible();
      await review.close();
      await page.bringToFront();
      await expect(dialog.getByText(/Consenso non attivo/)).toBeVisible();
      await expect(button("Nuova versione")).toHaveCount(0);
      await page.evaluate(() => {
        window.print = () => {
          document.body.dataset.printed =
            document.querySelector("dialog[data-print] article")?.textContent ?? "";
          window.dispatchEvent(new Event("afterprint"));
        };
      });
      await button("Stampa copia interna").click();
      await expect(page.locator("body")).toHaveAttribute("data-printed", /Private sample/);
      await button("Stampa copia verificata").click();
      await expect(page.locator("body")).toHaveAttribute("data-printed", /A42/);
      await expect(page.locator("body")).not.toHaveAttribute("data-printed", /Private sample/);
      await button("Chiudi").click();
      await page.goto(quote);
    });
    /** The copy for a payment, as downloaded, says these amounts: the last is the one to pay. */
    const copied = async (section: Locator, amounts: [string, string, string]) => {
      const copy = section.locator("[data-bank-copy]");
      await copy.locator("select").selectOption({ label: "Sample Bank 123" });
      const bytes = await downloaded(copy.getByRole("button"));
      const words = readPrintedText(bytes, await loadPrintFonts()).runs.map((run) => run.text);
      expect(words.join("\n")).toContain("Sample Bank 123");
      const labels = ["Totale del documento", "Ricevuto", "Residuo da pagare"];
      expect(labels.map((label) => words[words.indexOf(label) + 1])).toEqual(amounts);
    };
    await test.step("deposit, payment copy and settlement", async () => {
      await admin.setViewportSize({ width: 1440, height: 900 });
      await admin.goto(quote);
      const manage = admin.locator("#payments details");
      await manage.locator("summary").press("Enter");
      await manage.locator('input[name="details"]').fill("Sample Bank 123");
      await manage.getByRole("checkbox").check();
      await manage.getByRole("button").click();
      await expect(admin.locator("[data-bank-copy]")).toBeVisible();
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(quote);
      const section = page.locator("#payments");
      await expect(section.locator("details")).toHaveCount(0);
      const receive = async (amount: string) => {
        const form = section.locator("[data-movement]");
        await form.locator('input[name="amount"]').fill(amount);
        await form.locator('select[name="means"]').selectOption({ label: "Carta" });
        await form.getByRole("checkbox").check();
        await form.getByRole("button").tap();
      };
      await receive("180,01");
      const taken = section.locator("[data-movement]");
      await expect(taken.getByRole("alert")).toBeFocused();
      await expect(taken.locator('input[name="amount"]')).toHaveValue("180,01");
      await expect(taken.locator('select[name="means"]')).toHaveValue("card");
      await receive("16,00");
      await expect(section).toContainText("Residuo 164,00 EUR");
      // Same day, amount, means and revision. Match the second full reference on a phone.
      await receive("16,00");
      await expect(section).toContainText("Residuo 148,00 EUR");
      const refs = section.locator("[data-payment-reference]");
      await expect(refs).toHaveCount(2);
      const second = await refs.nth(1).innerText();
      expect(second).not.toBe(await refs.first().innerText());
      const undo = section.locator("[data-reverse]");
      await undo.locator("summary").tap();
      await expect(undo.locator("[name=movement]:checked")).toHaveCount(0);
      await expect(undo.getByRole("button", { name: "Rivedi lo storno" })).toBeDisabled();
      await undo.getByRole("radio", { name: second }).tap();
      await undo.getByRole("button", { name: "Lascia in sospeso" }).tap();
      await expect(undo.locator("[name=movement]:checked")).toHaveCount(0);
      await undo.getByRole("radio", { name: second }).tap();
      await undo.getByLabel("Mezzo di pagamento").selectOption("card");
      await undo.getByLabel("Motivo").selectOption("mistake");
      await undo.getByRole("button", { name: "Rivedi lo storno" }).tap();
      const review = undo.getByRole("dialog");
      await expect(review).toContainText(second);
      await expect(review).toContainText("Netto incassato dopo lo storno 16,00 EUR");
      expect(await review.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await review.getByRole("checkbox").tap();
      await review.getByRole("button", { name: "Storna un incasso" }).tap();
      await expect(section.locator("[data-reversed-reference]")).toHaveText(second);
      await expect(section).toContainText("Residuo 164,00 EUR");
      await expect(undo.locator("[name=movement]")).toHaveCount(1);
      await expect(undo.locator("[name=movement]")).toHaveValue(await refs.first().innerText());
      // A plan asks for the day of its first instalment, or for the word that there is none.
      const plan = section.locator("form", { has: page.locator('input[name="count"]') });
      await plan.locator('input[name="count"]').fill("3");
      await plan.getByLabel("Data non ancora fissata").check();
      await expect(plan.getByLabel("Data della prima rata")).toBeDisabled();
      await plan.getByLabel("Data non ancora fissata").uncheck();
      await plan.getByLabel("Data della prima rata").fill("2054-01-31");
      await plan.getByLabel("Confermo questa modifica").check();
      await plan.getByRole("button").tap();
      await expect(section).toContainText("prima rata il 31/01/2054");
      await page.setViewportSize({ width: 768, height: 1024 });
      const copy = section.locator("[data-bank-copy]");
      await copied(section, ["180,00 €", "-16,00 €", "164,00 €"]);
      await receive("164");
      await expect(section).toContainText("Residuo 0,00 EUR");
      await expect(copy).toHaveCount(0);
      if (viewport) await page.setViewportSize(viewport);
      await expect(page.locator("[data-quote-print]")).toHaveCount(0);
    });
    await test.step("payment on an imported order and its reversal", async () => {
      const token = decodeURIComponent((await sessionToken(admin)) ?? "").split(".")[0];
      if (!token) throw new Error("Missing session");
      const runtime = createPool(database);
      const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL"), {
        role: BUSINESS_ROLE,
      });
      try {
        const id = await withCompany(runtime, company, async (client) => {
          const found = await client.query<{ id: string }>(
            "select id from weft_auth.users where email=$1",
            [ownerEmail],
          );
          return found.rows[0]?.id ?? "";
        });
        const actor: PersonActor = {
          kind: "user",
          id,
          credential: { kind: "web", session: token },
        };
        const session = await openImportSession(business, company, actor, {
          source: "old_shop",
          adapterKind: "sales",
          batchKey: "orders",
        });
        const subjects = [contact.split("/").at(-1) ?? ""];
        const imported = await importSalesRevision(business, company, actor, session, {
          ...sampleSalesRevision(id, subjects),
          sourceTable: "orders",
          sourceKey: "1",
        });
        await closeImportSession(business, company, actor, session, "completed");
        if (imported.outcome !== "applied") throw new Error("Missing imported order");
        const files = await openImportSession(business, company, actor, {
          source: "old_shop",
          adapterKind: "private_assets",
          batchKey: "files",
        });
        const bytes = Buffer.from("%PDF-1.7\noriginal");
        await importAsset(business, company, actor, files, {
          sourceTable: "files",
          sourceKey: "1",
          salesRevisionId: imported.targetId,
          subjects,
          purpose: "operational",
          createdAt: "2019-10-10T10:00:00Z",
          authorNotRecorded: true,
          displayName: "original.pdf",
          bytes,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
        await closeImportSession(business, company, actor, files, "completed");
      } finally {
        await business.end();
        await runtime.end();
      }
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/vendite/quotes?number=ORD-2019/0031");
      await page.locator('a[href*="history="]').first().tap();
      expect(
        await downloaded(page.getByRole("button", { name: "Scarica · original.pdf" })),
      ).toEqual(Buffer.from("%PDF-1.7\noriginal"));
      const section = page.locator("#payments");
      await expect(section).toContainText("Totale 11,02 EUR · Incassato 0,00 EUR");
      const address = page.url();
      const collect = section.locator("[data-movement]");
      const refs = section.locator("[data-payment-reference]");
      for (const count of [1, 2]) {
        await collect.getByLabel(/Importo/).fill("5,00");
        await collect.getByLabel("Data del pagamento").fill("2024-02-29");
        await collect.getByLabel("Mezzo di pagamento").selectOption({ label: "Assegno" });
        await collect.getByRole("checkbox").check();
        await collect.getByRole("button", { name: "Registra incasso" }).tap();
        await expect(refs).toHaveCount(count);
        await expect(section.getByRole("status")).toHaveText("Modifica salvata.");
        await expect(section.getByRole("listitem").last()).toContainText(
          /29\/02\/2024 .* 5,00 EUR .* Assegno/,
        );
      }
      await expect(section).toContainText("Residuo 1,02 EUR");
      // The reversal, with the keyboard alone on a computer.
      await page.setViewportSize({ width: 1440, height: 900 });
      const undo = section.locator("[data-reverse]");
      await undo.locator("summary").press("Enter");
      const reference = await refs.nth(1).innerText();
      await expect(undo.locator("[name=movement]:checked")).toHaveCount(0);
      await expect(undo.getByRole("radio", { name: await refs.first().innerText() })).toBeVisible();
      await undo.getByRole("radio", { name: reference }).press("Space");
      await undo.getByLabel("Parziale").press("Space");
      await undo.locator("[name=amount]").fill("4");
      await undo.getByLabel("Mezzo di pagamento").selectOption({ label: "Contanti" });
      await undo.getByLabel("Motivo").selectOption({ label: "Denaro restituito al cliente" });
      const review = undo.getByRole("button", { name: "Rivedi lo storno" });
      await review.press("Enter");
      const dialog = undo.getByRole("dialog");
      await expect(dialog).toContainText(reference);
      await expect(dialog).toContainText("Disponibile su questo incasso dopo lo storno 1,00 EUR");
      await dialog.getByRole("checkbox").press("Space");
      await expect(dialog.getByRole("checkbox")).toBeChecked();
      await page.keyboard.press("Escape");
      // Escape hides the native dialog before its close event clears the review.
      // Wait until React removes the old confirmation before opening another.
      await expect(undo.locator("dialog")).toHaveCount(0);
      await review.press("Enter");
      await expect(dialog.getByRole("checkbox")).not.toBeChecked();
      await dialog.getByRole("checkbox").press("Space");
      await dialog.getByRole("button", { name: "Storna un incasso" }).press("Enter");
      await expect(section.locator("[data-reversed-reference]")).toHaveText(reference);
      await expect(section).toContainText("Residuo 5,02 EUR");
      await expect(section).toContainText("storna l'incasso del 29/02/2024, 5,00 EUR");
      await copied(section, ["11,02 €", "-6,00 €", "5,02 €"]);
      // Above the balance nothing is saved, and the order stays open with the reason.
      await collect.getByLabel(/Importo/).fill("5,03");
      await collect.getByLabel("Mezzo di pagamento").selectOption({ label: "Carta" });
      await collect.getByRole("checkbox").check();
      await collect.getByRole("button").click();
      await expect(collect.getByRole("alert")).toContainText("Non è stato registrato nulla.");
      await expect(collect.getByRole("alert")).toBeFocused();
      await expect(collect.getByLabel(/Importo/)).toHaveValue("5,03");
      await expect(collect.getByLabel("Mezzo di pagamento")).toHaveValue("card");
      // A partial amount must be below the individual remainder.
      if (!(await undo.evaluate((part) => (part as HTMLDetailsElement).open)))
        await undo.locator("summary").press("Enter");
      await undo.getByRole("radio", { name: reference }).press("Space");
      await undo.getByLabel("Parziale").press("Space");
      await undo.locator("[name=amount]").fill("1,01");
      await expect(review).toBeDisabled();
      await expect(undo).toContainText("inferiore a 1,00 EUR");
      expect(page.url()).toBe(address);
      await expect(section).toContainText("Residuo 5,02 EUR");
      // On a phone the list of what is still to be paid leads to this form with one tap.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/vendite");
      await page.getByRole("link", { name: "Da incassare" }).tap();
      await expect(page.locator("[data-receivable-total]")).toContainText("Da incassare 5,02 EUR");
      const owed = page.locator("[data-receivable]");
      await expect(owed).toHaveCount(1);
      await expect(owed).toContainText("Nessuna data concordata");
      await expect(owed).toContainText("5,02 EUR");
      await page.goto(`/vendite/receivables?after=${company}&day=2018-01-01`);
      const pages = page.locator(".contacts__pages").first();
      await expect(pages.getByRole("link").first()).toBeVisible();
      await expect(pages).toHaveCSS("margin-top", "12px");
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await owed.getByRole("link", { name: "ORD-2019/0031" }).tap();
      await expect(collect.getByRole("button", { name: "Registra incasso" })).toBeInViewport();
      if (viewport) await page.setViewportSize(viewport);
      await page.goto(quote);
    });
    const { pdf, signed } =
      await test.step("5. Giulia prints and accepts with the signed sheet", async () => {
        await page.getByRole("button", { name: "Stampa PDF" }).click();
        const row = page.locator("[data-quote-print]").first();
        const bytes = await downloaded(row.getByRole("button", { name: /Scarica/ }));
        expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
        const signed = Buffer.concat([bytes, Buffer.from("\n% test copy\n")]);
        await row.getByRole("radio").check();
        await scanFile(page, signed);
        await compareAll(page);
        await page.getByRole("button", { name: "Segna come accettato" }).click();
        await expectAt(page, /code=accepted$/);
        await expect(page.locator("[data-signed-sheet]")).toHaveAttribute(
          "data-signed-sheet",
          createHash("sha256").update(signed).digest("hex"),
        );
        await page.getByRole("button", { name: "Configura pannelli" }).first().click();
        const locked = page.getByRole("dialog");
        await expect(locked.getByText("Sola lettura")).toBeVisible();
        await expect(locked.getByText(/Foglio firmato 2/)).toBeVisible();
        await expect(locked.getByRole("button", { name: "Nuova versione" })).toHaveCount(0);
        await locked.getByRole("button", { name: "Chiudi" }).click();
        if (executable) {
          // Closing is always offered, and the sentence never depends on the links shown.
          const documents = page.locator("[data-plugin-documents]");
          await expect(documents).toContainText(
            "La revoca chiude tutti i link di questo preventivo, anche quello del preventivo intero e quelli che potresti non vedere.",
          );
          // The link of an issue is shown once, after a real yes. A refusal while its answer is on
          // the way hides it: the page says where the document is and how to replace the link.
          const link = documents.locator("code", { hasText: "/files/s?file=" });
          const listed = documents.locator("form span", { hasText: / · [0-9a-f-]{36}$/ });
          const issue = async (refused: boolean) => {
            await documents.getByRole("button", { name: "Anteprima" }).first().click();
            const confirm = documents.getByRole("button", { name: "Conferma emissione" });
            await expect(confirm).toBeVisible();
            const answer = await holdAnswer(page);
            await confirm.click();
            await answer.answered;
            if (refused) {
              const checked = "**/vendite/quotes/document";
              const refusal = page.waitForResponse((r) => r.status() === 403);
              await page.route(checked, (route) => route.fulfill({ status: 403, body: "" }), {
                times: 1,
              });
              await page.evaluate(() => window.dispatchEvent(new Event("online")));
              await refusal;
              await expect(documents.locator("a[download]")).toHaveCount(0);
            }
            await answer.release();
            await expect(documents.locator("button[aria-busy=true]")).toHaveCount(0);
          };
          await issue(true);
          await expect(documents).toContainText("Il documento potrebbe essere stato emesso.");
          await expect(documents).toContainText("che chiude quello precedente");
          await expect(link).toHaveCount(0);
          await page.reload();
          await expect(link).toHaveCount(0);
          await expect(listed).toHaveCount(1);
          const first = (await listed.textContent()) ?? "";
          await issue(false);
          await expect(link).toHaveCount(1);
          await expect(documents).not.toContainText("potrebbe essere stato emesso");
          await expect(listed).toHaveCount(1);
          await expect(listed).not.toHaveText(first);
          await documents.getByRole("button", { name: "Revoca tutti i link" }).click();
          await expect(link).toHaveCount(0);
          await expect(documents.getByRole("status")).toBeVisible();
          await expect(documents).toContainText("quelli che potresti non vedere");
        }
        return { pdf: bytes, signed };
      });
    async function checkCustomerAndDeal(view: Page) {
      await view.goto(contact);
      await expect(view.locator("h1")).toHaveText("Anna Bianchi");
      await expect(view.locator("#open-status .badge")).toHaveText("Cliente");
      await view.goto("/vendite/deals");
      await expect(
        view
          .locator(".deal-column")
          .filter({ has: view.getByRole("heading", { name: /^Vinta/ }) })
          .getByRole("link", { name: "Sala da pranzo" }),
      ).toBeVisible();
    }
    const order =
      await test.step("6. The order wins the deal and makes Anna a customer", async () => {
        await page.getByRole("button", { name: "Crea ordine" }).click();
        await expect(page.locator("[data-order-number]")).toHaveAttribute(
          "data-order-number",
          /^ORD-\d{4}\/0001$/,
        );
        await expect(page.locator("[data-quote-totals]")).toContainText("180,00 EUR");
        await expect(page.locator("[data-delivery] time")).toBeVisible();
        // This installation only provides supplier documents, never a customer PDF.
        const documents = page.locator("[data-plugin-documents]");
        if (executable) await expect(documents).toBeVisible();
        await expect(documents.getByRole("button", { name: "Anteprima", exact: true })).toHaveCount(
          0,
        );
        const url = page.url();
        await checkCustomerAndDeal(page);
        return url;
      });
    await test.step("7. Luca cannot see Anna or the sale. Marco sees all records", async () => {
      await signInAs(luca, `luca@${domain}`, credentials.Luca);
      await expectAt(luca, /\/$/);
      // Positive controls distinguish site isolation from losing all Sales access.
      await addSalesContact(luca, "Paolo Bianchi", "Torino");
      await openDealAndQuote(luca, "Studio a Torino", "Arredi per Paolo");
      await expect(luca.locator("[data-quote-number]")).toBeVisible();
      await luca.goto("/contacts");
      await expect(luca.getByRole("link", { name: "Paolo Bianchi" })).toBeVisible();
      await expect(luca.getByRole("link", { name: "Anna Bianchi" })).toHaveCount(0);
      await luca.goto("/contacts?q=Anna");
      await expect(luca.getByText("Contatti mostrati: 0")).toBeVisible();
      await luca.keyboard.press("ControlOrMeta+k");
      const bar = luca.getByRole("dialog", { name: "Cerca o salta" });
      await bar.getByRole("combobox").fill("@Anna");
      await expect(bar.getByRole("status")).toHaveText("Nessun risultato.");
      expect((await luca.goto(contact))?.status()).toBe(404);
      for (const path of ["/vendite/deals", "/vendite/quotes", quote, order]) {
        expect((await luca.goto(path))?.status()).toBe(200);
        await expect(luca.locator("main")).not.toContainText(
          /Anna|Sala da pranzo|Arredi per Anna|180,00 EUR/,
        );
        if (path === "/vendite/deals") {
          await expect(luca.getByRole("link", { name: "Studio a Torino" })).toBeVisible();
        } else if (path === "/vendite/quotes") {
          await expect(luca.getByRole("link", { name: "Arredi per Paolo" })).toBeVisible();
        } else {
          await expect(luca.locator("main .form__error[role=status]")).toBeVisible();
          await expect(
            luca.locator(
              "[data-deal],[data-quote-number],[data-order-number],[data-signed-sheet],[data-quote-print]",
            ),
          ).toHaveCount(0);
        }
      }
      await admin.goto("/contacts?q=Anna");
      await expect(admin.getByRole("link", { name: "Anna Bianchi" })).toBeVisible();
      await checkCustomerAndDeal(admin);
      await admin.goto(quote);
      const id = await admin.locator("[data-signed-sheet] input[name=quote]").first().inputValue();
      const print = await admin.locator("[data-quote-print] input[name=print]").inputValue();
      for (const form of [
        { quote: id, signed: "1" },
        { quote: id, print },
      ]) {
        const response = await luca.request.post("/vendite/quotes/print", {
          headers: { origin: baseURL },
          form,
        });
        expect(response.status()).toBe(404);
      }
      await expect(admin.locator("[data-quote-number]")).toContainText("Accettato");
      expect(
        await downloaded(admin.getByRole("button", { name: "Scarica documento firmato" })),
      ).toEqual(signed);
      await admin.goto(order);
      await expect(admin.locator("[data-order-number]")).toBeVisible();
      await expect(admin.locator("[data-quote-totals]")).toContainText("180,00 EUR");
    });
    await test.step("the owner changes, links, withdraws and puts back a price by keyboard", async () => {
      await admin.goto("/vendite/products");
      await admin.locator("select[name=product]").selectOption({ label: "Sedia" });
      await admin.getByLabel("Nome della variante").fill("Mensola rovere 80");
      await admin.getByRole("button", { name: "Aggiungi variante" }).click();
      await expect(admin.getByText("Mensola rovere 80", { exact: true })).toBeVisible();
      await admin.goto("/vendite/price-lists");
      await admin.locator("summary", { hasText: "Imposta prezzo" }).click();
      await admin
        .locator("select[name=variant]")
        .selectOption({ label: "Sedia · Mensola rovere 80" });
      await admin.getByLabel("Importo in euro").fill("120");
      await admin.getByRole("button", { name: "Imposta prezzo" }).click();
      await expectAt(admin, /code=created$/);

      // The rest of the price by keyboard: found, changed, linked, withdrawn and put back.
      await admin.getByRole("searchbox", { name: "Cerca un prodotto" }).fill("MENSOLA");
      const row = admin.locator("tr[data-price]");
      await expect(row).toHaveCount(1);
      const action = (name: string) =>
        row.getByRole("button", { name: `${name}: Sedia, Mensola rovere 80` });
      const said = admin.locator("[data-answer]");
      await action("Cambia").press("Enter");
      const amount = admin.getByRole("textbox", { name: "Nuovo prezzo: Sedia, Mensola rovere 80" });
      await expect(amount).toBeFocused();
      await admin.keyboard.type("122,001");
      await admin.keyboard.press("Enter");
      await expect(said).toHaveAttribute("role", "alert");
      await expect(amount).toHaveValue("122,001");
      await admin.keyboard.press("ControlOrMeta+a");
      await admin.keyboard.type("122");
      await admin.keyboard.press("Enter");
      await expect(said).toContainText("Prezzo salvato");
      await expect(row).toContainText("122,00");
      await expect(action("Cambia")).toBeFocused();
      await action("Collega").press("Enter");
      await expect(admin.getByLabel("Articolo di")).toBeFocused();
      await admin.keyboard.press("Escape");
      await expect(admin.getByLabel("Articolo di")).toHaveCount(0);
      await expect(action("Cambia")).toBeFocused();
      await action("Collega").press("Enter");
      await admin.getByLabel("Modello").selectOption({ label: "Rovere" });
      await admin.getByLabel("Larghezza (cm)").fill("80");
      await expectAccessible(admin, "the link of a price");
      for (const width of [1280, 820, 390]) {
        await admin.setViewportSize({ width, height: 900 });
        expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      }
      await admin.setViewportSize({ width: 1280, height: 900 });
      await admin.getByLabel("Larghezza (cm)").press("Enter");
      await expect(said).toContainText("Prezzo collegato");
      await expect(row).toContainText("Modello Rovere · Larghezza (cm) 80");
      await expect(action("Collega")).toHaveCount(0);
      await admin.getByRole("button", { name: /^In vendita/ }).click();
      await action("Ritira").press("Enter");
      await expect(row).toHaveCount(0);
      await expect(said).toBeFocused();
      await admin.getByRole("button", { name: /^Ritirati/ }).click();
      await action("Rimetti in vendita").press("Enter");
      await expect(said).toContainText("di nuovo in vendita");
      await expect(row).toHaveCount(0);
    });
    await test.step("Giulia proposes a shelf from the screen and saves the quote by keyboard", async () => {
      // The owner has just priced this shelf and linked it.
      await page.setViewportSize({ width: 820, height: 1180 });
      const opens = async () => {
        await page.goto(contact);
        await page.getByRole("link", { name: "Scegli una mensola" }).click();
        await expect(page).toHaveTitle("Scegli una mensola · Weft");
        return page.frameLocator("iframe");
      };
      const screen = await opens();
      const propose = screen.getByRole("button", { name: "Proponi per il preventivo" });
      // No price for this width: Weft says so in its bar, and the screen stays.
      await screen.getByLabel("Larghezza").fill("90");
      await propose.tap();
      await expect(page.locator("#note")).toContainText("non ha un prezzo nel listino");
      await expect(screen.getByText("Weft dice il motivo in alto.")).toBeVisible();
      await screen.getByLabel("Larghezza").fill("80");
      await propose.tap();
      await expectAt(page, /\/vendite\/quotes\/new\?/);
      expect(decodeURIComponent(page.url())).not.toMatch(/Anna|Bianchi/);
      const box = page.getByRole("form", { name: "Righe da salvare" });
      await expect(box.getByRole("listitem", { name: "Riga 1: Mensola" })).toBeVisible();
      await expect(box.getByRole("status")).toContainText("Totale 122,00 EUR");
      await expect(box.getByText("Da completare dopo la firma")).toBeVisible();
      await expectAccessible(page, "a proposal before the save");
      for (const width of [1280, 820, 390]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      }
      // Keyboard only: a wrong quantity, a right one, then Enter saves the summary of now.
      const address = page.url();
      const save = box.getByRole("button", { name: "Salva preventivo" });
      await box.getByLabel("Quantità").focus();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("0");
      await expect(box.getByRole("alert")).toContainText("Controlla i numeri");
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await page.keyboard.press("Enter");
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("2");
      await expect(box.getByRole("status")).toContainText("Totale 244,00 EUR");
      await expect(box.getByRole("alert")).toHaveCount(0);
      await expect(save).toHaveAttribute("aria-disabled", "false");
      await page.keyboard.press("Enter");
      await expectAt(page, /\/vendite\/quotes\/[a-f0-9-]{36}\?code=proposed$/);
      await expect(page.getByText("Le righe proposte sono in questo preventivo.")).toBeVisible();
      await expect(page.locator("tr[data-line]")).toHaveCount(1);
      const shelfQuote = new URL(page.url()).pathname;
      // Back goes past the proposal, to the screen.
      await page.goBack();
      await expect(page).toHaveTitle("Scegli una mensola · Weft");

      // The address of a saved proposal says where its lines are, and offers no second save.
      const saved = page.getByRole("status").filter({ hasText: "Si salva una volta sola." });
      await page.goto(address);
      await expect(saved.getByRole("link")).toHaveAttribute(
        "href",
        /\/vendite\/quotes\/[a-f0-9-]{36}$/,
      );
      await expect(box).toHaveCount(0);
      await expectAccessible(page, "a proposal that is saved already");

      // For a draft the total is the one of the whole quote. Another tab saves the same proposal
      // first: this one writes nothing, says where the lines are and moves the focus there.
      const third = await opens();
      await third.getByRole("button", { name: "Proponi per il preventivo" }).tap();
      await expectAt(page, /\/vendite\/quotes\/new\?/);
      const tab = await browser.newContext({
        locale: "it-IT",
        storageState: await page.context().storageState(),
      });
      const other = await tab.newPage();
      await other.goto(page.url());
      await box.getByLabel("Aggiungi a").selectOption({ index: 1 });
      await expect(box.getByRole("status")).toContainText(
        "Totale del preventivo dopo il salvataggio 366,00 EUR",
      );
      await expect(box.getByRole("status")).toContainText("Totale prima: 244,00 EUR");
      await expect(box.getByRole("status")).toContainText("Righe proposte: 122,00 EUR");
      await expectAccessible(page, "a proposal for a draft");
      await other.getByRole("button", { name: "Salva preventivo" }).click();
      await expectAt(other, /\/vendite\/quotes\/[a-f0-9-]{36}\?code=proposed$/);
      await tab.close();
      await box.getByRole("button", { name: "Aggiungi al preventivo" }).press("Enter");
      await expect(saved).toBeFocused();
      await expect(saved.getByRole("link")).toHaveCount(1);

      // A removed line leaves the focus on the heading of the box, and nothing to save.
      const second = await opens();
      await second.getByRole("button", { name: "Proponi per il preventivo" }).tap();
      await expectAt(page, /\/vendite\/quotes\/new\?/);
      await box.getByRole("button", { name: "Rimuovi riga" }).press("Enter");
      await expect(box.getByRole("heading", { level: 2 })).toBeFocused();
      await expect(box.getByText("Non è rimasta nessuna riga.")).toBeVisible();
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await box.getByRole("link", { name: "Non salvare" }).click();
      await expectAt(page, new RegExp(`${contact}$`));
      await page.goto(shelfQuote);
      await page.getByRole("button", { name: "Stampa PDF" }).click();
      const printRow = page.locator("[data-quote-print]").first();
      await printRow.getByRole("radio").check();
      await scanFile(page, await downloaded(printRow.getByRole("button", { name: /Scarica/ })));
      await compareAll(page);
      await page.getByRole("button", { name: "Segna come accettato" }).click();
      await expectAt(page, /code=accepted$/);
      await page.getByRole("button", { name: "Crea ordine" }).click();
      const delivery = page.locator("[data-delivery]");
      await expect(delivery).toContainText("Giorni previsti: 10");
      const part = page.locator("[data-production-part=right]");
      await part.locator('[name="field.finish"]').selectOption("oil");
      await part.locator('[name="confirmedBy"]').fill("Anna");
      await part.locator('[name="via"]').selectOption("phone");
      const due = new Date(await part.locator('[name="on"]').inputValue());
      due.setUTCDate(due.getUTCDate() + 10);
      await part.getByRole("button", { name: "Completa questa parte" }).click();
      await expect(delivery.locator("time")).toHaveAttribute(
        "datetime",
        due.toISOString().slice(0, 10),
      );
      await page.getByRole("link", { name: "Revisione 1", exact: true }).click();
      await expect(delivery).toContainText("Giorni previsti: 10");
      await expect(delivery.locator("time")).toHaveCount(0);
    });
    await test.step("the owner imports a file of prices by keyboard, once", async () => {
      const rows = [
        {
          product: "Sedia",
          variant: "Mensola rovere 90",
          cents: 13_000,
          article: { kind: "workshop.shelf", item: { model: "oak", width: 90 } },
        },
        { product: "Sgabello", variant: "Alto", cents: 4_500 },
      ];
      const list = { name: "Estate", currency: "EUR", vatIncluded: true };
      await admin.goto("/vendite/price-lists");
      await admin.locator("summary", { hasText: "Importa prezzi" }).press("Enter");
      const give = async (cents: number) => {
        const text = JSON.stringify({
          list,
          rows: [...rows, { ...rows[1], variant: "Basso", cents }],
        });
        await admin.getByLabel("File dei prezzi (JSON, fino a 64 KB)").setInputFiles({
          name: "listino.json",
          mimeType: "application/json",
          buffer: Buffer.from(text),
        });
        await admin.getByRole("button", { name: "Esamina il file" }).press("Enter");
        await expect(admin.getByRole("heading", { name: "2. Spiegazione" })).toBeFocused();
      };
      const confirm = admin.getByRole("button", { name: "Importa i prezzi" });
      await give(-1);
      await expect(admin.getByText("Importo, riga 3: il valore non è ammesso")).toBeVisible();
      await expect(confirm).toHaveCount(0);
      await give(3_900);
      await expect(admin.getByText("Importo, righe 1–3")).toBeVisible();
      await expectAccessible(admin, "the explanation of a file of prices");
      for (const width of [820, 390, 1280]) {
        await admin.setViewportSize({ width, height: 900 });
        expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      }
      await admin.keyboard.press("Tab");
      await expect(confirm).toBeFocused();
      await admin.keyboard.press("Enter");
      await expect(admin.getByText("Prezzi importati. Prezzi nel file: 3.")).toBeVisible();
      await expect(admin.getByRole("heading", { name: "Importa prezzi" })).toBeFocused();
      const table = admin.getByRole("table", { name: /^Estate/ });
      await expect(table.locator("tr[data-price]")).toHaveCount(3);
      await expect(table).toContainText("Modello Rovere · Larghezza (cm) 90");
      await give(3_900);
      await expect(admin.getByText("Questi prezzi erano già importati.")).toBeVisible();
      await expect(confirm).toHaveCount(0);
    });
    await test.step("8. Sales off preserves both prints and Sales on restores editing", async () => {
      await admin.goto("/settings");
      const sales = admin.locator("section[aria-labelledby=settings-plugins] li", {
        hasText: "com.weft.vendite",
      });
      await sales.locator("button[value=disable]").click();
      await expect(sales.locator("button[value=enable]")).toBeVisible();
      await page.goto(quote);
      await expect(page.locator("[data-quote-number]")).toContainText("Accettato");
      expect(await downloaded(page.locator("[data-quote-print] button"))).toEqual(pdf);
      await page.goto(order);
      await expect(page.locator("select[name=kind]")).toHaveCount(0);
      await page.emulateMedia({ media: "print" });
      await expect(page.locator("[data-order-number]")).toBeVisible();
      await expect(page.locator("[data-quote-totals]")).toContainText("180,00 EUR");
      await page.emulateMedia({ media: "screen" });
      await page.evaluate(() => {
        window.print = () => {
          document.body.dataset.printed = "yes";
        };
      });
      await page.getByRole("button", { name: "Stampa questa vista" }).click();
      await expect(page.locator("body")).toHaveAttribute("data-printed", "yes");
      await sales.locator("button[value=enable]").click();
      await expect(sales.locator("button[value=disable]")).toBeVisible();
      await page.goto(order);
      await expect(page.locator("select[name=kind]")).toBeVisible();
      await expect(page.locator("[data-quote-totals]")).toContainText("180,00 EUR");
      await checkCustomerAndDeal(page);
    });
    await test.step("Only Marco can record the review on this throwaway company", async () => {
      expect((await luca.goto("/settings/acceptance"))?.status()).toBe(404);
      await admin.goto("/settings");
      await admin.locator('a[href="/settings/acceptance"]').click();
      await expectAt(admin, /\/settings\/acceptance$/);
      await admin.setViewportSize({ width: 390, height: 844 });
      await expectAccessible(admin, "owner acceptance checklist");
      expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      const boxes = admin.locator("fieldset input[type=checkbox]");
      await expect(boxes).toHaveCount(8);
      await expect(admin.locator("fieldset input:checked")).toHaveCount(0);
      for (const box of await boxes.all()) await box.check();
      await admin.getByRole("button", { name: "Salva verifiche" }).click();
      await expect(admin.getByText("Tutti gli otto passaggi sono stati approvati.")).toBeVisible();
      await admin.reload();
      await expect(admin.locator("fieldset input:checked")).toHaveCount(8);
    });
    await test.step("The cancelled order stays beside the won stage", async () => {
      await page.goto(order);
      const part = page.locator("#cancel-order");
      await part.locator("summary").click();
      await part.getByLabel("Motivo").fill("Cambio di progetto");
      await part.getByRole("checkbox").check();
      await part.getByRole("button", { name: "Annulla ordine" }).click();
      await expectAt(page, /code=cancelled_order/);
      for (const path of ["/vendite/deals", "/vendite/deals?view=list", contact]) {
        await page.goto(path);
        if (path === contact) await page.getByRole("tab", { name: /^Trattative/ }).click();
        await expect(page.getByText("Ordine annullato", { exact: true })).toBeVisible();
      }
    });
    await test.step("Only the owner can review the exact saved quote edition", async () => {
      test.setTimeout(180_000);
      await reviewEditions(admin, luca, async () => {
        // The last step of this disposable install is the only one with a scope.
        const runtime = createPool(database);
        const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL"), {
          role: BUSINESS_ROLE,
        });
        const cwd = process.cwd();
        try {
          const owner = await actorOf(runtime, company, admin, ownerEmail);
          // Use the same signed release fixture as the app for this integration call.
          process.chdir(release.web);
          await changeQuoteEditions(business, company, owner, {
            operation: "scope",
            counter: 0,
            kinds: ["vendite.product"],
          });
        } finally {
          process.chdir(cwd);
          await Promise.all([runtime.end(), business.end()]);
        }
      });
    });
    for (const result of errors) expectNoPageErrors(result);
  } finally {
    await Promise.all([admin.close(), page.close(), luca.close()]);
    await stopApp(app);
    await release.remove();
    await rm(sampleStore, { recursive: true, force: true });
  }
});

// Use TLS even on the test machine. Chromium must enforce __Host- cookies
// through the password and two-factor redirects. No public OAuth route is needed.
test("connects an assistant across sign-in and exchanges the code without browser cookies", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const company = randomUUID(),
    edge = randomBytes(32).toString("hex");
  const database = acceptanceDatabase("WEFT_DATABASE_URL", "_consent");
  const code = await installAndIssueCode(company, database);
  const pool = createPool(database);
  const dir = await mkdtemp(join(tmpdir(), "consent-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-keyout",
      join(dir, "key"),
      "-out",
      join(dir, "cert"),
    ],
    { stdio: "ignore" },
  );
  const port = 3105;
  let answer: URLSearchParams | undefined;
  const headers = { [EDGE_HEADER]: edge, [CLIENT_IP_HEADER]: "192.0.2.31" };
  const server = createServer(
    { key: await readFile(join(dir, "key")), cert: await readFile(join(dir, "cert")) },
    (req, res) => {
      if (req.url?.startsWith("/callback?")) {
        answer = new URL(req.url, "https://localhost").searchParams;
        res.writeHead(200, { "content-type": "text/plain" }).end("Done");
        return;
      }
      const upstream = httpRequest(
        {
          hostname: "127.0.0.1",
          port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, ...headers, "x-forwarded-proto": "https" },
        },
        (response) => {
          res.writeHead(response.statusCode ?? 500, response.headers);
          response.pipe(res);
        },
      );
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
    },
  );
  await rm(dir, { recursive: true });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing browser origin");
  const issuer = `https://127.0.0.1:${address.port}`;
  const context = await browser.newContext({
    baseURL: issuer,
    locale: "en",
    ignoreHTTPSErrors: true,
  });
  const page = await context.newPage();
  const email = "owner@example.test";
  let app: ChildProcess | undefined;
  try {
    app = await startApp(
      port,
      {
        WEFT_BASE_URL: issuer,
        WEFT_EDGE_SECRET: edge,
        WEFT_COMPANY_ID: company,
        WEFT_DATABASE_URL: database,
        WEFT_BUSINESS_DATABASE_URL: acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", "_consent"),
        WEFT_JOBS_DATABASE_URL: acceptanceDatabase("WEFT_JOBS_DATABASE_URL", "_consent"),
      },
      { status: 200, headers },
    );
    const masked = nothingMasked();
    await maskSecrets(page, masked);
    await createOwnerWithImportedPasswordHash(
      pool,
      company,
      { code, name: "Owner", email },
      await hashBcryptForTest(PASSWORD),
    );
    expect((await page.goto("/setup"))?.status()).toBe(404);
    await page.goto("/sign-in");
    await page.getByLabel("Email").fill(email);
    await typeQuietly(page.getByLabel("Password", { exact: true }), PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expectAt(page, /\/two-factor$/);
    await expect(page.locator("input[name=code]")).toBeVisible();
    const seed = secretOfKey(masked.keys[0] ?? "");
    // Keep the previous step in the drift window until enrolment commits.
    while (Date.now() % 30000 > 25000) await page.waitForTimeout(500);
    const enrolledAt = totpStep(Date.now()) - 1;
    await typeQuietly(page.locator("input[name=code]"), totpCode(seed, enrolledAt));
    await page.getByRole("button", { name: "Turn on two-step sign-in" }).click();
    await expect.poll(() => masked.codePages).toBe(1);
    await page.goto("/settings");
    await page.unrouteAll({ behavior: "wait" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByText("Create role", { exact: true }).first().click();
    await page.getByLabel("Role name", { exact: true }).fill("Dispatch");
    await page.getByRole("button", { name: "Create role", exact: true }).click();
    await expect(page.getByText("Select at least one permission.")).toBeVisible();
    await page.goto("/settings");
    await page.getByText("Create role", { exact: true }).first().click();
    await page.getByLabel("Role name", { exact: true }).fill("Dispatch");
    await page
      .locator("fieldset")
      .filter({ hasText: "Contacts · Read" })
      .first()
      .locator('input[value="name"]')
      .check();
    await page.getByRole("button", { name: "Create role", exact: true }).click();
    await expect(page.getByText("Role created.")).toBeVisible();
    await expect(page.getByText("Dispatch", { exact: true }).first()).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const name of ["Allow assistants for this company", "Owner"]) {
      const toggle = page.getByRole("switch", { name, exact: true });
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true");
    }
    await page.context().clearCookies();
    const handle = createOAuthBackchannel(pool, company, issuer, edge);
    const uri = `${issuer}/callback`;
    const registered = await handle(
      new Request(issuer + "/oauth/register", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Example",
          token_endpoint_auth_method: "none",
          redirect_uris: [uri],
        }),
      }),
    );
    expect(registered.status).toBe(201);
    const client = ((await registered.json()) as { client_id: string }).client_id;
    const verifier = randomBytes(32).toString("base64url"),
      resource = issuer + "/mcp";
    const params = new URLSearchParams({
      response_type: "code",
      resource,
      client_id: client,
      redirect_uri: uri,
      scope: "read write",
      state: "example",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    await page.goto("/oauth/authorize?" + params);
    await expectAt(page, /\/sign-in\?connect=[\w-]{16}$/);
    const rid = new URL(page.url()).searchParams.get("connect");
    const parallel = await page.context().newPage();
    await parallel.goto("/oauth/authorize?" + params);
    const second = new URL(parallel.url()).searchParams.get("connect");
    expect(Boolean(second && second !== rid)).toBe(true);
    await page.getByLabel("Email").fill(email);
    await typeQuietly(page.getByLabel("Password", { exact: true }), PASSWORD);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expectAt(page, /\/two-factor\?connect=[\w-]{16}$/);
    await expect(page.getByText(/review the app’s request/)).toBeVisible();
    await parallel.goto("/oauth/continue/" + second);
    await expectAt(parallel, /\/two-factor\?connect=[\w-]{16}$/);
    expect(new URL(parallel.url()).searchParams.get("connect") === second).toBe(true);
    const loginStep = await nextAppStep(page, enrolledAt);
    const loginCode = totpCode(seed, loginStep);
    await typeQuietly(page.getByLabel("Code from the app"), loginCode);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expectAt(page, /\/oauth\/consent\/[\w-]{16}$/);
    expect(new URL(page.url()).pathname.endsWith("/" + rid)).toBe(true);
    await parallel.goto("/oauth/continue/" + second);
    await expectAt(parallel, /\/oauth\/consent\/[\w-]{16}$/);
    await parallel.getByRole("button", { name: "Decline" }).click();
    await expect(parallel.getByRole("heading", { name: "Connection declined" })).toBeVisible();
    await expect(parallel.getByRole("link", { name: "Back to Weft" })).toHaveAttribute("href", "/");
    expect(new URL(parallel.url()).origin === issuer).toBe(true);
    await parallel.close();
    expect(
      (await page.context().cookies()).some((c) => c.name.startsWith("__Host-weft-oauth-")),
    ).toBe(false);
    await expect(page.getByText("Example", { exact: true })).toBeVisible();
    await expect(page.getByText(issuer, { exact: true })).toBeVisible();
    await expect(page.getByRole("radio", { name: /Read and edit/ })).toBeChecked();
    await expect(page.getByText("App name (unverified)")).toBeVisible();
    for (const viewport of [
      { width: 1440, height: 1000 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      expect(
        await page.getByRole("radio").evaluateAll((inputs) =>
          inputs.every((input) => {
            const box = input.getBoundingClientRect();
            return (
              box.width === 18 &&
              box.height === 18 &&
              box.x === inputs[0]?.getBoundingClientRect().x
            );
          }),
        ),
      ).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    await page.getByRole("radio", { name: /Read only/ }).check();
    await typeQuietly(page.getByLabel("Authenticator code"), loginCode);
    await page.getByRole("button", { name: "Connect app" }).click();
    await expect(
      page.getByText("The code is incorrect or already used. Try the next code."),
    ).toBeVisible();
    await expect(page.getByRole("radio", { name: /Read only/ })).toBeChecked();
    const consentStep = await nextAppStep(page, loginStep);
    // End the external navigation inside Chromium. Nothing leaves the fixture.
    await typeQuietly(page.getByLabel("Authenticator code"), totpCode(seed, consentStep));
    const sent = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/oauth/consent",
    );
    await page.getByRole("button", { name: "Connect app" }).click();
    expect((await sent).status()).toBe(303);
    await expect.poll(() => answer?.has("code")).toBe(true);
    expect(answer?.get("iss") === issuer && answer?.get("state") === "example").toBe(true);
    const pair = await handle(
      new Request(issuer + "/oauth/token", {
        method: "POST",
        headers,
        credentials: "omit",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: answer?.get("code") ?? "",
          client_id: client,
          code_verifier: verifier,
          resource,
        }),
      }),
    );
    expect(pair.status).toBe(200);
    expect(pair.headers.has("set-cookie")).toBe(false);
    expect(((await pair.json()) as { scope: string }).scope === "read").toBe(true);
    await page.goto("/settings");
    const mine = page.locator('[aria-labelledby="settings-assistants"]');
    await expect(mine.locator("strong bdi")).toBeVisible();
    const people = page.locator('[data-team="people"]');
    await expect(people.locator("strong bdi")).toBeVisible();
    await expect(mine.getByText("Read only · Not used yet")).toBeVisible();
    for (const viewport of [
      { width: 1440, height: 1000 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      expect(
        await people.locator(".team__assistants").evaluate((section) => {
          const style = getComputedStyle(section);
          const identity = section.querySelector(".assistant-identity")?.getBoundingClientRect();
          const detail = section.querySelector(".assistant-detail")?.getBoundingClientRect();
          return (
            parseFloat(style.paddingLeft) > 0 &&
            parseFloat(style.paddingRight) > 0 &&
            !!identity &&
            !!detail &&
            detail.top > identity.bottom &&
            document.documentElement.scrollWidth <= innerWidth
          );
        }),
      ).toBe(true);
    }
    await people.getByRole("button", { name: /Disconnect Example/ }).click();
    await expect(mine.getByText("No apps connected.")).toBeVisible();

    // Key forms and consent share the same per-network one-second window.
    await page.waitForTimeout(1000);
    await mine.getByRole("button", { name: "Create a personal key" }).click();
    await mine.getByLabel("Key name").fill("Notebook");
    await mine.getByLabel("Days until expiry").fill("7");
    await mine.getByRole("radio", { name: /Read only/ }).check();
    await typeQuietly(mine.getByLabel("Authenticator code"), loginCode);
    const create = mine.getByRole("button", { name: "Create key", exact: true });
    await create.click();
    await expect(mine.getByRole("alert")).toBeVisible();
    await expect(mine.getByRole("radio", { name: /Read only/ })).toBeChecked();
    await typeQuietly(
      mine.getByLabel("Authenticator code"),
      totpCode(seed, await nextAppStep(page, consentStep)),
    );
    await create.click();
    const dialog = mine.getByRole("dialog");
    await expect.poll(() => dialog.isVisible()).toBe(true);
    const field = mine.locator("textarea");
    expect(/^wfk_[\w-]{43}$/.test(await field.inputValue())).toBe(true);
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect.poll(async () => (await field.inputValue()).length).toBe(0);
    await expect(mine.getByText(/Personal key · Expires/)).toBeVisible();
    await expect(people.getByText(/Personal key · Expires/)).toBeVisible();
    await expect(mine.getByText("Read only · Not used yet")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.reload();
    expect((await field.inputValue()).length).toBe(0);
    await people.getByRole("button", { name: /Disconnect Notebook/ }).click();
    await expect(mine.getByText("No apps connected.")).toBeVisible();
  } finally {
    await context.close();
    server.close();
    server.closeAllConnections();
    await stopApp(app);
    await pool.end();
  }
});

test("shows publisher and permissions for a signed private package and refuses an altered artefact", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const company = randomUUID();
  const database = acceptanceDatabase("WEFT_DATABASE_URL", "_private");
  const code = await installAndIssueCode(company, database);
  const dir = await mkdtemp(join(tmpdir(), "private-pkg-browser-"));
  const store = await mkdtemp(join(tmpdir(), "private-pkg-store-"));
  const trustPath = join(dir, "trust.json");
  const publisherKeys = generateKeyPairSync("ed25519");
  const reviewerKeys = generateKeyPairSync("ed25519");
  await writeFile(
    trustPath,
    encodePrivateTrustConfig({
      reviewerActive: reviewerKeys.publicKey,
      publishers: { bottega: [publisherKeys.publicKey] },
    }),
  );

  const pluginId = "com.example.bottega.shelf";
  const manifest = JSON.stringify({
    ...saluti,
    id: pluginId,
    version: "1.0.0",
    publisher: "bottega",
    actions: saluti.actions.map((a) =>
      a.record?.op === "create"
        ? { ...a, risk: "pricing", record: { ...a.record, mcp: true } }
        : a.id !== "saluti.greeting.preview"
          ? a
          : {
              ...a,
              mcp: {
                description: "List visible labels.",
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
                read: [{ resource: "saluti.greeting", fields: ["label"] }],
                outputSchema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["references"],
                  properties: {
                    references: {
                      type: "array",
                      maxItems: 16,
                      items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["id", "label"],
                        properties: {
                          id: { type: "string", maxLength: 36 },
                          label: { type: "string", maxLength: 256 },
                        },
                      },
                    },
                  },
                },
              },
            },
    ),
  });
  const codeSource = "export function handle() { return { ok: true }; }\n";
  const validPkg = createPrivatePluginPackage({
    companyId: company,
    files: { "manifest.json": manifest, "plugin.mjs": codeSource },
    publisherPrivateKey: publisherKeys.privateKey,
    reviewerPrivateKey: reviewerKeys.privateKey,
    reviewMode: "manual",
  });
  const alteredPkg = {
    ...validPkg,
    files: {
      ...validPkg.files,
      "plugin.mjs": Buffer.from(codeSource.replace("true", "false")).toString("base64"),
    },
  };
  const validPath = join(dir, "valid-private.json");
  const alteredPath = join(dir, "altered-private.json");
  await writeFile(validPath, JSON.stringify(validPkg));
  await writeFile(alteredPath, JSON.stringify(alteredPkg));

  const port = 3106;
  const origin = `http://127.0.0.1:${port}`;
  const context = await browser.newContext({ baseURL: origin, locale: "en" });
  const page = await context.newPage();
  const errors = pageErrors(page);
  let app: ChildProcess | undefined;
  try {
    app = await startApp(port, {
      WEFT_BASE_URL: origin,
      WEFT_COMPANY_ID: company,
      WEFT_DATABASE_URL: database,
      WEFT_BUSINESS_DATABASE_URL: acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", "_private"),
      WEFT_JOBS_DATABASE_URL: acceptanceDatabase("WEFT_JOBS_DATABASE_URL", "_private"),
      WEFT_PRIVATE_PLUGIN_KEYS: trustPath,
      WEFT_PLUGIN_ARTEFACT_STORE: store,
    });
    const masked = nothingMasked();
    await maskSecrets(page, masked);
    await page.goto("/setup");
    await typeQuietly(page.locator("input[name=code]"), code);
    await page.getByLabel("Your name").fill("Owner");
    await page.getByLabel("Email").fill("owner-private@example.test");
    for (const field of ["password", "confirm"]) {
      await typeQuietly(page.locator(`input[name=${field}]`), PASSWORD);
    }
    await page.getByRole("button", { name: "Create the owner" }).click();
    await expectAt(page, /\/two-factor$/);
    await expect(page.locator("input[name=code]")).toBeVisible();
    const seed = secretOfKey(masked.keys[0] ?? "");
    while (Date.now() % 30000 > 25000) await page.waitForTimeout(500);
    await typeQuietly(page.locator("input[name=code]"), totpCode(seed, totpStep(Date.now()) - 1));
    await page.getByRole("button", { name: "Turn on two-step sign-in" }).click();
    await expect.poll(() => masked.codePages).toBe(1);
    await page.goto("/settings");
    await page.unrouteAll({ behavior: "wait" });

    const plugins = page.locator("section[aria-labelledby=settings-plugins]");
    const privateInput = plugins.getByLabel("Private package file");

    // Altered artefact is refused and installs nothing.
    await privateInput.setInputFiles(alteredPath);
    await plugins.getByRole("button", { name: "Review private package" }).click();
    await expect(
      plugins.getByText(
        "A file in the private plugin package does not match its signed digest. The package was refused.",
      ),
    ).toBeVisible();
    await expect(plugins.locator(`[data-private-preview="${pluginId}"]`)).toHaveCount(0);

    // Valid signed package shows publisher, key fingerprint, review mode and permissions.
    await privateInput.setInputFiles(validPath);
    await plugins.getByRole("button", { name: "Review private package" }).click();
    const preview = plugins.locator(`[data-private-preview="${pluginId}"]`);
    await expect(preview).toBeVisible();
    await expect(
      preview.getByText(`Publisher: bottega (key ${validPkg.publisherSignature.key.slice(0, 16)})`),
    ).toBeVisible();
    await expect(preview.getByText("Company review: manual")).toBeVisible();
    await expect(preview.getByText(/Requested permissions/)).toBeVisible();

    // Confirm consent and install.
    await preview.locator("input[name=consent]").check();
    await preview.getByRole("button", { name: "Install private plugin" }).click();
    await expectAt(page, /pluginAnswer=installed/);

    const row = plugins.locator("li").filter({ hasText: pluginId });
    await expect(row).toBeVisible();
    await pluginDetails(row);
    await expect(row.getByText("Version 1.0.0 · Publisher bottega")).toBeVisible();
    await expect(row.getByText(/Private review \(manual\)/)).toBeVisible();
    await expect(row.getByText("Disabled", { exact: true })).toBeVisible();
    const enable = row.getByRole("button", {
      name: "Allow MCP to read with plugin_saluti_greeting_preview",
    });
    await enable.press("Enter");
    await row
      .getByRole("button", { name: "Turn off MCP access for plugin_saluti_greeting_preview" })
      .click();
    await expect(enable).toBeVisible();

    const allowWrite = row.getByRole("button", {
      name: "Allow MCP writes with plugin_saluti_greeting_create",
    });
    await expect(allowWrite).toBeDisabled();

    const updateId = "com.example.bottega.notes";
    for (const version of ["1.0.0", "1.1.0"]) {
      const pkg = createPrivatePluginPackage({
        companyId: company,
        files: {
          "manifest.json": JSON.stringify({
            ...saluti,
            id: updateId,
            data: {
              ...saluti.data,
              grants: saluti.data.grants.map((grant) =>
                version === "1.0.0" && grant.resource === "core.contact"
                  ? { ...grant, fields: ["name"] }
                  : grant,
              ),
            },
            publisher: "bottega",
            version,
          }),
        },
        publisherPrivateKey: publisherKeys.privateKey,
        reviewerPrivateKey: reviewerKeys.privateKey,
      });
      await privateInput.setInputFiles({
        name: "notes.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(pkg)),
      });
      await plugins.getByRole("button", { name: "Review private package" }).click();
      const review = plugins.locator(`[data-private-preview="${updateId}"]`);
      if (version === "1.1.0") {
        await expect(review.getByText(/This replaces version 1.0.0/)).toBeVisible();
        const changes = review
          .locator("p")
          .filter({ hasText: "New or changed permissions and declarations" });
        await expect(changes).toContainText("name");
        await expect(changes).not.toContainText("saluti.greeting.preview");
      }
      await review.locator("input[name=consent]").check();
      await review.getByRole("button", { name: "Install private plugin" }).click();
      const updated = plugins.locator("li").filter({ hasText: updateId });
      await expect(updated).toContainText(`Version ${version} · Publisher bottega`);
      await pluginDetails(updated);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await plugins.getByRole("button", { name: "Restore version 1.0.0" }).press("Enter");
    await expectAt(page, /pluginAnswer=restored/);
    await expect(plugins.locator("li").filter({ hasText: updateId })).toContainText(
      "Version 1.0.0 · Publisher bottega",
    );

    for (const viewport of [
      { width: 1440, height: 1000 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    }
    // Seed a synthetic connection and device only in CI's isolated package
    // fixture. No launcher is present here. Decline the request in the UI.
    const adminUrl = new URL(database);
    if (
      !["localhost", "127.0.0.1"].includes(adminUrl.hostname) ||
      adminUrl.password ||
      adminUrl.pathname !== "/weft_private"
    )
      throw new Error("Missing isolated browser database");
    adminUrl.username = "postgres";
    const admin = new pg.Client({ connectionString: adminUrl.href });
    const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", "_private"), {
      role: BUSINESS_ROLE,
    });
    await admin.connect();
    try {
      const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0] ?? "";
      const user = (
        await admin.query("select id from weft_auth.users where email=$1", [
          "owner-private@example.test",
        ])
      ).rows[0].id;
      const actor: PersonActor = { kind: "user", id: user, credential: { kind: "web", session } };
      const siteId = await createSite(business, company, actor, "Demo");
      const target = await createContact(business, company, actor, {
        name: "Demo",
        siteId,
        source: "walk_in",
        kind: "person",
      });
      await admin.query("update weft.companies set assistants_enabled=true where id=$1", [company]);
      await admin.query(
        "update weft.roles set assistants_allowed=true where company_id=$1 and ready_key='owner'",
        [company],
      );
      await admin.query(
        "update weft.plugins set state='enabled' where company_id=$1 and plugin_id=$2",
        [company, pluginId],
      );
      await page.reload();
      await pluginDetails(row);
      await allowWrite.press("Enter");
      await expect(
        row.getByRole("button", { name: "Turn off MCP writes for plugin_saluti_greeting_create" }),
      ).toBeVisible();
      await expect(enable).toBeVisible();

      const { token } = await fixtureCredential(admin, company, user);
      await admin.query(
        `insert into weft.push_devices(company_id,person,session_id,label,locale,endpoint,p256dh,auth)
      select $1,$2,id,'Phone','en','https://fcm.googleapis.com/example','B'||repeat('a',86),repeat('a',22) from weft_auth.sessions where token=$3`,
        [company, user, session],
      );
      await admin.query("begin");
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query("set local role weft_assistant");
      await admin.query("select weft.bind_assistant($1)", [token]);
      const confirmation = (
        await admin.query(
          `select weft.assistant_request('plugin.review','core.plugin.record.reviewed',$1,
        jsonb_build_object('installation',installation,'digest',package_digest,'revision',revision,'action',action,'label','Demo','value','New label'),null)->>'confirmation' as id
        from weft.assistant_private_writes()`,
          [target],
        )
      ).rows[0].id;
      await admin.query("commit");
      const pushId = (
        await admin.query("select confirmation from weft.push_queue where confirmation=$1", [
          confirmation,
        ])
      ).rows[0].confirmation;
      const mail = await mailTextsFromWorker(
        "owner-private@example.test",
        database,
        company,
        origin,
      );
      const reviewUrl = origin + "/confirm/" + confirmation;
      expect(mail.some((text) => text.includes(reviewUrl) && !text.includes("New label"))).toBe(
        true,
      );
      await page.setExtraHTTPHeaders({ [CLIENT_IP_HEADER]: "192.0.2.31" });
      await page.goto("/notifications");
      await page
        .locator(`a[href="/confirm/${confirmation}"]:visible`)
        .first()
        .click({ timeout: 5000 });
      await expectAt(page, /\/confirm\//);
      await expect(page.getByText("Confirm this plugin record change")).toBeVisible();
      await expect(page.locator("pre")).toContainText("New label");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto(reviewUrl);
      await page.getByRole("button", { name: "Decline" }).click();
      await expect(page.getByText("Request declined.")).toBeVisible();
      // Exercise the shipped notification click handler without a push service.
      const handler = await readFile(join(process.cwd(), "public/push.js"), "utf8");
      const { runInNewContext } = await import("node:vm");
      let link = "";
      runInNewContext(handler, {
        self: {
          clients: {
            openWindow: (url: string) => {
              link = url;
            },
          },
          addEventListener: (name: string, run: (event: unknown) => void) => {
            if (name === "notificationclick")
              run({ notification: { data: pushId, close() {} }, waitUntil() {} });
          },
        },
      });
      expect(link).toBe("/confirm/" + confirmation);
      await page.goto(link);
      await expect(page.getByRole("button", { name: "Confirm once" })).toHaveCount(0);
    } finally {
      await admin.end();
      await business.end();
    }
    expectNoPageErrors(errors);
  } finally {
    await context.close();
    await stopApp(app);
    await rm(dir, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});

test("renders declarative 3D model viewer with rotation, accessible static view, disable and revocation checks (S109)", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const pluginId = "com.example.modelview";
  const card = () => ({
    format: 2,
    id: pluginId,
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <2.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: { adds: { recordTypes: [], lineKinds: [] }, grants: [], export: false, search: [] },
    actions: [],
    ui: [
      {
        slot: "contact.detail.tab",
        kind: "declarative",
        view: "./views/model.json",
        content: {
          title: { en: "3D Model", it: "Modello 3D" },
          messages: {
            en: {
              title: "Sample 3D object",
              desc: "Static description of the 3D tetrahedron model.",
              empty: "No 3D model is available.",
            },
            it: {
              title: "Oggetto 3D di esempio",
              desc: "Descrizione statica del modello 3D tetraedro.",
              empty: "Nessun modello 3D disponibile.",
            },
          },
          blocks: [
            {
              component: "model",
              label: "title",
              description: "desc",
              empty: "empty",
              format: "obj",
            },
          ],
        },
      },
    ],
  });

  const context = await ownerContext(browser, baseURL, true);
  const manager = await context.newPage();
  const page = await context.newPage();
  const errors = pageErrors(page);
  const runtimeUrl = process.env.WEFT_DATABASE_URL;
  const businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
  const company = process.env.WEFT_COMPANY_ID;
  if (!runtimeUrl || !businessUrl || !company) {
    throw new Error("missing database env for S109 browser test");
  }
  const runtimePool = createPool(runtimeUrl);
  const businessPool = createPool(businessUrl, { role: BUSINESS_ROLE });
  let bodyFailed = false;
  let cleanupError: unknown;
  try {
    // 1. Create a contact for Marco and attach a private 3D OBJ asset via S69 import.
    await page.setViewportSize({ width: 1440, height: 900 });
    const createPersonContact = async (name: string) => {
      await page.goto("/contacts/new");
      await page.getByLabel("Tipo").selectOption({ label: "Persona" });
      await page.getByLabel("Nome", { exact: true }).fill(name);
      await page.getByLabel("Sede").selectOption({ label: "Milano" });
      await page.getByLabel("Provenienza").selectOption({ label: "Sito web" });
      await submitUniqueContact(page);
      const contactPath = new URL(page.url()).pathname;
      return contactPath;
    };
    const otherPath = await createPersonContact("Ada Modello");
    const contactPath = await createPersonContact("Elena Modello");
    const contactId = contactPath.split("/").pop() ?? "";

    const cookies = await context.cookies();
    const sessionCookie = cookies.find((c) => c.name === "weft.session_token")?.value ?? "";
    const token = decodeURIComponent(sessionCookie).split(".")[0] ?? "";
    const marcoId = await withCompany(runtimePool, company, async (client) => {
      const res = await client.query<{ id: string }>(
        "select id from weft_auth.users where email = $1 limit 1",
        [EMAIL],
      );
      return res.rows[0]?.id;
    });
    if (!marcoId || !token) throw new Error("missing owner session for S109");

    const actor: PersonActor = {
      kind: "user",
      id: marcoId,
      credential: { kind: "web", session: token },
    };
    const objBytes = Buffer.from(
      "v 0 0 0\nv 2 0 0\nv 0 2 0\nv 0 0 2\nf 1 2 3\nf 1 2 4\nf 2 3 4\nf 1 3 4\n",
      "utf8",
    );
    const session = await openImportSession(businessPool, company, actor, {
      source: "legacy_models_browser",
      adapterKind: "private_assets",
      batchKey: "browser-s109",
    });
    const imported = await importAsset(businessPool, company, actor, session, {
      sourceTable: "models",
      sourceKey: "tetrahedron-1",
      authorId: marcoId,
      createdAt: "2026-12-20T10:00:00.000Z",
      subjects: [contactId],
      purpose: "operational",
      displayName: "tetrahedron.obj",
      sha256: createHash("sha256").update(objBytes).digest("hex"),
      bytes: objBytes,
    });
    const earlier = await importAsset(businessPool, company, actor, session, {
      sourceTable: "models",
      sourceKey: "previous",
      authorNotRecorded: true,
      createdAt: "2026-12-19T10:00:00.000Z",
      subjects: [contactId],
      purpose: "operational",
      displayName: "previous.obj",
      sha256: createHash("sha256").update(objBytes).digest("hex"),
      bytes: objBytes,
    });
    if (earlier.outcome !== "applied") throw new Error("Missing previous model");
    await closeImportSession(businessPool, company, actor, session, "completed");
    if (imported.outcome !== "applied") throw new Error("expected applied model asset");
    const assetId = imported.targetId;

    // 2. Install the declarative plugin with a 3D model block.
    await manager.goto("/settings");
    const plugins = manager.getByRole("region", { name: "Plugin", exact: true });
    await plugins.locator('input[type="file"][name="manifest"]').setInputFiles({
      name: "manifest.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(card())),
    });
    await plugins.getByRole("button", { name: "Installa plugin" }).click();
    await expectAt(manager, /pluginAnswer=installed/);

    const direct = (payload: Record<string, string>) =>
      page.evaluate(async (body) => {
        const response = await fetch("/files/model", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return response.status;
      }, payload);
    const request = { assetId, contactId, pluginId, format: "obj" };
    await page.goto(otherPath);
    await page.getByRole("tab", { name: "Modello 3D", exact: true }).click();
    await expect(page.locator("[data-model-viewer]")).toContainText(
      "Nessun modello 3D disponibile.",
    );
    expect(await direct({ ...request, contactId: otherPath.split("/").pop() ?? "" })).toBe(404);
    expect(await direct({ ...request, format: "stl" })).toBe(404);
    expect(await direct({ assetId, pluginId, format: "obj" })).toBe(404);
    expect(await direct({ assetId, contactId, format: "obj" })).toBe(404);
    expect(await direct(request)).toBe(200);

    // 3. Reload contact page, open the plugin tab, rotate 3D model and toggle static accessible view.
    await page.goto(contactPath);
    const tab = page.getByRole("tab", { name: "Modello 3D", exact: true });
    await expect(tab).toBeVisible();
    await tab.click();

    const viewer = page.locator("[data-model-viewer]");
    await expect(viewer).toBeVisible();
    await expect(viewer).toHaveAttribute("data-format", "obj");
    await expect(viewer).toHaveAttribute("data-view-mode", "interactive");
    await expect(viewer).toHaveAttribute("data-yaw", "30");
    await expect(viewer).toHaveAttribute("data-pitch", "-18");

    const choices = page.getByRole("combobox", { name: "Oggetto 3D di esempio" });
    await expect(choices).toHaveValue(assetId);
    const loaded = page.waitForResponse(
      (r) =>
        r.url().endsWith("/files/model") && r.request().postDataJSON().assetId === earlier.targetId,
    );
    await choices.selectOption(earlier.targetId);
    expect((await loaded).status()).toBe(200);
    const unsigned = page.getByText("Autore non registrato", { exact: true });
    await expect(unsigned).toBeVisible();
    await choices.selectOption(assetId);
    await expect(unsigned).toHaveCount(0);
    const canvas = viewer.locator("canvas");
    await expect(canvas).toBeVisible();

    // Rotate via toolbar button and keyboard.
    await viewer.getByRole("button", { name: "Ruota a destra" }).click();
    await expect(viewer).toHaveAttribute("data-yaw", "45");
    await canvas.focus();
    await canvas.press("ArrowUp");
    await expect(viewer).toHaveAttribute("data-pitch", "-33");

    // Send touch input through Chromium's hit testing and pointer event pipeline.
    await page.setViewportSize({ width: 390, height: 844 });
    await canvas.scrollIntoViewIfNeeded();
    const box = await canvas.boundingBox();
    if (!box) throw new Error("Missing model canvas");
    const x = Math.round(box.x + box.width / 3);
    const y = Math.round(box.y + box.height / 2);
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: x + 50, y }],
      });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(viewer).toHaveAttribute("data-yaw", "85");
    } finally {
      await cdp.detach();
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // Switch to accessible static view and check SVG + figcaption + axe-core.
    await viewer.getByRole("button", { name: "Vista statica" }).click();
    await expect(viewer).toHaveAttribute("data-view-mode", "static");
    await expect(viewer.locator("figure svg[role='img']")).toBeVisible();
    await expect(viewer.locator("figure figcaption")).toContainText(
      "Descrizione statica del modello 3D tetraedro.",
    );
    await expectAccessible(page, "model-viewer-static");

    // Check 390 px phone viewport.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(viewer.locator("figure svg[role='img']")).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });

    // 4. Disable the plugin and verify the tab disappears and direct POST returns 404.
    await manager.goto("/settings");
    const pluginRow = manager
      .getByRole("region", { name: "Plugin", exact: true })
      .locator("li")
      .filter({ hasText: pluginId });
    await pluginRow.getByRole("button", { name: "Disattiva", exact: true }).click();
    await expectAt(manager, /pluginAnswer=disabled/);

    await page.goto(contactPath);
    await expect(page.getByRole("tab", { name: "Modello 3D", exact: true })).toHaveCount(0);
    expect(await direct(request)).toBe(404);
    expect(await direct({ assetId, contactId, format: "obj" })).toBe(404);
    await pluginRow.getByRole("button", { name: "Attiva", exact: true }).click();
    await expectAt(manager, /pluginAnswer=enabled/);
    expect(await direct(request)).toBe(200);
    await page.goto(contactPath);
    await tab.click();
    await expect(canvas).toBeVisible();

    // 5. Revoke the private asset and verify it never reopens after navigating back or reloading.
    expect(await revokeAsset(businessPool, company, actor, earlier.targetId)).toBe(true);
    expect(await revokeAsset(businessPool, company, actor, assetId)).toBe(true);
    await page.goto("/contacts");
    await page.goBack();
    await expect(page.getByRole("tab", { name: "Modello 3D", exact: true })).toBeVisible();
    await page.getByRole("tab", { name: "Modello 3D", exact: true }).click();
    await expect(page.locator("[data-model-viewer]")).toContainText(
      "Nessun modello 3D disponibile.",
    );

    expect(await direct(request)).toBe(404);
    expectNoPageErrors(errors);
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    try {
      await manager.goto("/settings");
      const pluginRow = manager
        .getByRole("region", { name: "Plugin", exact: true })
        .locator("li")
        .filter({ hasText: pluginId });
      if ((await pluginRow.count()) > 0) {
        await pluginDetails(pluginRow);
        await pluginRow.getByRole("button", { name: /Rimuovi|Remove/ }).click();
        await expectAt(manager, /pluginAnswer=uninstalled/);
      }
    } catch (error) {
      cleanupError = error;
    } finally {
      await runtimePool.end();
      await businessPool.end();
      await context.close();
    }
  }
  if (!bodyFailed && cleanupError) throw cleanupError;
});

test("exports the assigned person in one click and confirms erasure", async ({
  browser,
  baseURL,
}) => {
  const context = await ownerContext(browser, baseURL, true);
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Rights Example");
    await page.getByLabel("Sede").selectOption({ label: "Milano" });
    await submitUniqueContact(page);
    const rights = page.getByText("Dati personali", { exact: true });
    await rights.tap();
    await expect(page.getByText(/Copie degli appuntamenti ancora/)).toHaveCount(0);
    const downloaded = page.waitForEvent("download");
    await page.getByRole("link", { name: "Esporta i dati personali" }).tap();
    const file = await downloaded;
    expect(JSON.parse(await readFile(await file.path(), "utf8")).data.contact.name).toBe(
      "Rights Example",
    );
    await page.setViewportSize({ width: 1440, height: 940 });
    await page.getByLabel("Confermo la cancellazione irreversibile", { exact: false }).check();
    await page.getByRole("button", { name: "Cancella i dati personali" }).press("Enter");
    await expectAt(page, /\/records\?erased=[\w.-]+#privacy$/);
    const confirmation = page.locator("#privacy").getByRole("status");
    await expect(confirmation).toHaveText("Dati personali cancellati.");
    await expect(confirmation).toBeVisible();
  } finally {
    await context.close();
  }
});

test("uses a single consent screen on a phone and hands off a signed-out tablet", async ({
  browser,
  baseURL,
}) => {
  const company = process.env.WEFT_COMPANY_ID,
    runtimeUrl = process.env.WEFT_DATABASE_URL,
    businessUrl = process.env.WEFT_BUSINESS_DATABASE_URL;
  if (!company || !runtimeUrl || !businessUrl) throw Error("Missing browser database");
  const runtime = createPool(runtimeUrl),
    business = createPool(businessUrl, { role: BUSINESS_ROLE });
  const tablet = await ownerContext(browser, baseURL, true);
  const phone = await browser.newContext({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  try {
    const page = await tablet.newPage();
    const mobile = await phone.newPage();
    const card = sampleConsentCard(),
      copy = card.data.consentRequests.suggestions.self;
    const id = await withCompany(
      runtime,
      company,
      async (client) =>
        (await client.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
    );
    const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0];
    if (!session) throw Error("Missing owner session");
    const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
    const siteId = await createSite(business, company, actor, "Courses");
    const subject = await createContact(business, company, actor, {
      kind: "person",
      name: "Private Sample",
      siteId,
    });
    expect(await installPlugin(business, company, actor, JSON.stringify(card))).toEqual({
      answer: "installed",
    });
    const history = await openImportSession(business, company, actor, {
      source: "archived",
      adapterKind: "contacts",
      batchKey: "archive",
    });
    const legacy = (
      await importContact(business, company, actor, history, {
        sourceKey: "1",
        sourceTable: "contacts",
        kind: "person",
        name: "Archived",
        siteId,
        createdById: id,
        assigneeId: id,
      })
    ).targetId;
    if (!legacy) throw Error("missing contact");
    const option = (await consentOptions(business, company, actor, legacy)).find(
      (o) => o.pluginId === card.id,
    );
    if (!option) throw Error("missing purpose");
    const target = { subject: legacy, plugin: option.plugin, purpose: option.purpose };
    expect(
      await declareHistoricalConsent(business, company, actor, target, "Archive", history, {
        subjects: [legacy],
        sha256: createHash("sha256").update(legacy).digest("hex"),
      }),
    ).toBe(createHash("sha256").update(legacy).digest("hex"));
    await closeImportSession(business, company, actor, history, "completed");
    const assets = await openImportSession(business, company, actor, {
      source: "archived",
      adapterKind: "private_assets",
      batchKey: "originals",
    });
    const bytes = Buffer.from("%PDF-1.4\nArchive\n%%EOF");
    const asset = await importAsset(business, company, actor, assets, {
      sourceTable: "originals",
      sourceKey: "1",
      authorNotRecorded: true,
      createdAt: "2026-12-20T10:00:00Z",
      subjects: [legacy],
      purpose: "consent",
      displayName: "original.pdf",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes,
      consent: { purpose: option.purpose, historyPlugin: option.plugin },
    });
    await closeImportSession(business, company, actor, assets, "completed");
    if (asset.outcome !== "applied") throw Error("missing original");
    // Keep the download POST out of the tablet's back stack. The handoff
    // clears the cache and going back must never resubmit a file request.
    const archivePage = await tablet.newPage();
    await archivePage.goto(`/contacts/${legacy}`);
    await archivePage.getByText(copy.question, { exact: true }).click();
    await expect(archivePage.getByText("Autore non registrato", { exact: true })).toBeVisible();
    const pending = archivePage.waitForEvent("download");
    await archivePage.getByRole("button", { name: "Scarica originale · original.pdf" }).click();
    expect((await readFile(await (await pending).path())).equals(bytes)).toBe(true);
    const href = await issueAssetLink(business, company, actor, asset.targetId);
    if (!href) throw Error("missing link");
    await archivePage.goto(href);
    const button = archivePage.locator('form[action="/files/c/download"] button');
    await expect(button).toBeEnabled();
    const issued = await issueConsent(business, company, actor, {
      ...target,
      channel: "link",
      role: "self",
      review: false,
    });
    if (!issued?.token) throw Error("missing decision link");
    expect(await answerConsent(business, company, issued.token, { choice: "no" })).toBeTruthy();
    const rejected = archivePage.waitForResponse(
      (r) => new URL(r.url()).pathname === "/files/c/download",
    );
    await button.click();
    expect((await rejected).status()).toBe(404);
    await archivePage.waitForURL("**/files/c/download", { waitUntil: "domcontentloaded" });
    await archivePage.close();
    const contact = `/contacts/${subject}`;
    await page.setViewportSize({ width: 1024, height: 768 });
    async function controls() {
      await page.goto(contact);
      await page.getByText(copy.question, { exact: true }).click();
      await page.getByLabel("Chi risponde").selectOption("self");
    }
    async function screen(target: Page) {
      await expect(target.getByRole("heading", { name: copy.question })).toBeVisible();
      expect(new URL(target.url()).hash.length).toBe(0);
      await expect(target.locator("body")).not.toContainText("Private Sample");
      await expect(target.locator("a,input,[aria-pressed]")).toHaveCount(0);
      const [yes, no] = await target.locator(".pair button").evaluateAll((buttons) =>
        buttons.map((b) => {
          const style = getComputedStyle(b);
          return [style.width, style.height, style.fontWeight, style.color, style.backgroundColor];
        }),
      );
      expect(yes).toEqual(no);
      await expectAccessible(target, "consent");
    }
    async function checkCrop(target: Page, narrow: boolean) {
      const drawing = target.locator("#drawing");
      await expect(drawing).toHaveAttribute("viewBox", narrow ? "0 0 700 350" : "0 0 1000 293");
      await expect(drawing.locator("path")).toHaveCount(17);
      // A stretched path can still touch both edges. Measure the actual transform
      // against the uniform scale needed to cover the strip, including after rotation.
      const lines = await drawing.locator("path").evaluateAll((paths) =>
        paths.map((node) => {
          const path = node as SVGPathElement;
          const svg = path.ownerSVGElement;
          const matrix = path.getScreenCTM();
          if (!svg || !matrix) throw Error("missing artwork");
          const strip = svg.getBoundingClientRect();
          const view = svg.viewBox.baseVal;
          const scale = Math.max(strip.width / view.width, strip.height / view.height);
          const box = path.getBoundingClientRect();
          return {
            x: matrix.a,
            y: matrix.d,
            scale,
            left: box.left,
            right: box.right - window.innerWidth,
            centerX: matrix.e + (matrix.a * view.width) / 2 - strip.left - strip.width / 2,
            centerY: matrix.f + (matrix.d * view.height) / 2 - strip.top - strip.height / 2,
          };
        }),
      );
      for (const line of lines) {
        expect(line.x).toBeCloseTo(line.scale, 4);
        expect(line.y).toBeCloseTo(line.scale, 4);
        expect(line.centerX).toBeCloseTo(0, 1);
        expect(line.centerY).toBeCloseTo(0, 1);
        expect(line.left).toBeLessThanOrEqual(0.01);
        expect(line.right).toBeGreaterThanOrEqual(-0.01);
      }
    }
    await controls();
    await page.getByRole("button", { name: "Mostra QR" }).click();
    const url = await page.getByLabel("Collegamento personale").inputValue();
    const response = await mobile.goto(url);
    expect(response?.headers()["cache-control"]).toContain("no-store");
    expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
    await screen(mobile);
    for (const [width, height, narrow] of [
      [844, 390, false],
      [820, 1180, true],
      [768, 1024, false],
      [1366, 1024, false],
      [1920, 1080, false],
      [390, 844, true],
    ] as const) {
      await mobile.setViewportSize({ width, height });
      await checkCrop(mobile, narrow);
    }
    await mobile.locator("html").evaluate((root) => {
      root.style.fontSize = "200%";
    });
    expect(
      await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await mobile.locator("html").evaluate((root) => {
      root.style.fontSize = "";
    });
    await mobile.getByRole("button", { name: "Come usiamo i dati" }).tap();
    await expect(mobile.getByText(copy.detail)).toBeVisible();
    await mobile.getByRole("button", { name: "Torna alla domanda" }).tap();
    await mobile.getByRole("button", { name: "Sì", exact: true }).tap();
    await expect(mobile.getByText(copy.yes)).toBeVisible();
    await expect(mobile.locator("#choice-date")).toHaveCount(0);
    await page.goto(contact);
    await page.getByText(copy.question, { exact: true }).click();
    const file = await page.getByRole("link", { name: "Scarica la prova" }).getAttribute("href");
    if (!file) throw Error("missing receipt");
    const downloaded = await page.request.get(file);
    expect(downloaded.headers()["content-disposition"]).toContain("attachment");
    expect(downloaded.headers()["cache-control"]).toContain("no-store");
    expect(await downloaded.json()).toMatchObject({ subject, answer: "yes", text: copy });
    expect((await mobile.request.get(new URL(file, url).href, { maxRedirects: 0 })).ok()).toBe(
      false,
    );
    await mobile.getByRole("button", { name: "Rivedi la scelta" }).tap();
    await mobile.getByRole("button", { name: "No", exact: true }).tap();
    await expect(mobile.getByText(copy.no)).toBeVisible();
    await expect(mobile.locator("#choice-date")).toHaveCount(0);
    await mobile.goto(url);
    await expect(mobile.getByText("Collegamento non disponibile.")).toBeVisible();
    await controls();
    const handoff = page.waitForResponse((r) => new URL(r.url()).pathname === "/consent/issue");
    await page.getByRole("button", { name: "Mostra sul tablet e disconnettimi" }).click();
    expect((await (await handoff).allHeaders())["clear-site-data"]).toContain("cache");
    await screen(page);
    await checkCrop(page, false);
    await page.getByRole("button", { name: "Sì", exact: true }).press("Enter");
    await expect(page.getByText("Grazie, restituisci il tablet")).toBeVisible();
    await expect(page.locator("#choice-date")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Rivedi la scelta" })).toHaveCount(0);
    await expect(page.locator("body")).toBeEmpty({ timeout: 8000 });
    await page.goBack();
    await expect(page.locator("body")).not.toContainText("Private Sample");
    await page.goto(contact);
    await expectAt(page, /\/sign-in/);
  } finally {
    await Promise.all([business.end(), runtime.end(), phone.close(), tablet.close()]);
  }
});

test("SMS service delivery shows error, uncertain waiting, and manual resend without leaking codes (S90)", async ({
  browser,
}) => {
  test.setTimeout(120000);
  const companyId = process.env.WEFT_COMPANY_ID;
  if (!companyId) throw new Error("Missing test company");
  const origin = "http://127.0.0.1:3197";
  const smsTransport = new URL("./sms-transport.mjs", import.meta.url);
  const app = await startApp(
    3197,
    {
      WEFT_BASE_URL: origin,
      WEFT_SMS_TEST_TRANSPORT: "1",
      NODE_OPTIONS: "--import=" + smsTransport.href,
    },
    { status: 200 },
    PACKAGE,
  );
  const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
  const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
    role: BUSINESS_ROLE,
  });
  const context = await browser.newContext({ baseURL: origin, locale: "it-IT" });
  const page = await context.newPage();
  try {
    await signInMarco(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin + "/settings");
    const installSms = page.getByRole("button", { name: /Installa SMS|Install SMS/ });
    if ((await installSms.count()) > 0) {
      await installSms.press("Enter");
      await expectAt(page, /pluginAnswer=installed/);
    }
    const session = decodeURIComponent((await sessionToken(page)) ?? "").split(".")[0] ?? "";
    const id = await withCompany(
      runtime,
      companyId,
      async (c) =>
        (await c.query("select id from weft_auth.users where email=$1", [EMAIL])).rows[0].id,
    );
    const actor: PersonActor = { kind: "user", id, credential: { kind: "web", session } };
    await changePlugin(business, companyId, actor, "enable", "com.weft.sms");

    await page.goto(origin + "/settings#sms");
    const sms = page.locator("#sms");
    await expect(sms).toBeVisible();

    // Configure provider credentials, country allowlist, and spend cap
    await sms.locator('input[name="apiKey"]').fill("browser-test-api-key-1234");
    await sms.locator('input[name="webhookSecret"]').fill("browser-test-webhook-secret-5678");
    await sms.locator('input[name="countries"]').fill("IT,SM");
    const cooldown = sms.locator('input[name="cooldown"]');
    await expect(cooldown).toBeVisible();
    await expect(cooldown).toHaveValue("30");
    await cooldown.fill("0");
    await sms.locator('input[name="dailyCap"]').fill("5.00");
    await sms.locator('button[name="op"][value="settings"]').click();
    await expectAt(page, /sms=saved/);
    // Never echo secrets back in DOM
    await expect(sms).not.toContainText("browser-test-api-key-1234");
    await expect(sms).not.toContainText("browser-test-webhook-secret-5678");

    // Approve fixed verification_code template
    await sms.locator("details").nth(1).locator("summary").click();
    await sms.locator('input[name="key"]').fill("sign_code");
    await sms.locator('input[name="body"]').fill("Verification code: {{code}}.");
    await sms.locator('button[name="op"][value="template"]').click();
    await expectAt(page, /sms=saved/);

    await expect(
      sms.locator('[name="targetRef"],[name="code"],[value="verify"],[value="send"]'),
    ).toHaveCount(0);
    const sendTest = async (number: string) => {
      await sms.locator('[name="testPhone"]').fill(number);
      await expect(sms.locator("[data-preview]")).toContainText(number.replace("0039", "+39"));
      await expect(sms.locator("[data-preview]")).toContainText("0.10 EUR");
      await sms.locator('button[value="test"]').click();
    };
    await sendTest("+393401230000");
    await expectAt(page, /sms=error/);
    await expect(sms.getByRole("alert")).toBeVisible();
    await sendTest("00393401235555");
    await expectAt(page, /sms=waiting/);
    await expect(sms.getByRole("status")).toBeVisible();
    await expect(sms).toContainText(/Esito incerto|Uncertain/);
    await page.setViewportSize({ width: 390, height: 844 });
    await sendTest("+393401235555");
    await expectAt(page, /sms=sent/);
    await expect(sms.locator("li").filter({ hasText: "••••5555" })).toHaveCount(2);
    await expect(sms.locator("li").filter({ hasText: "••••5555" }).first()).toContainText(
      /In coda|Queued/,
    );

    // Clean up: disconnect and disable plugin
    await sms.locator("details").first().locator("summary").click();
    await sms.locator('button[name="op"][value="disconnect"]').click();
    await expectAt(page, /sms=disconnected/);
    await changePlugin(business, companyId, actor, "disable", "com.weft.sms");
  } finally {
    await Promise.all([context.close(), runtime.end(), business.end(), stopApp(app)]);
  }
});

test("signs a quote on a tablet with an SMS code, refuses an expired code and keeps paper (S93)", async ({
  browser,
}) => {
  test.setTimeout(480_000);
  const companyId = process.env.WEFT_COMPANY_ID;
  if (!companyId) throw new Error("Missing test company");
  const port = 3107;
  const origin = `http://127.0.0.1:${port}`;
  const folder = await mkdtemp(join(tmpdir(), "weft-sms-"));
  const outbox = join(folder, "outbox.jsonl");
  await writeFile(outbox, "", { mode: 0o600 });
  const { app, release } = await salesServer(
    browser,
    port,
    {
      WEFT_SMS_TEST_TRANSPORT: "1",
      WEFT_SMS_TEST_OUTBOX: outbox,
      NODE_OPTIONS: `--import=${new URL("./sms-transport.mjs", import.meta.url).href}`,
    },
    true,
  );
  const runtime = createPool(acceptanceDatabase("WEFT_DATABASE_URL", ""));
  const business = createPool(acceptanceDatabase("WEFT_BUSINESS_DATABASE_URL", ""), {
    role: BUSINESS_ROLE,
  });
  const owner = await browser.newContext({ baseURL: origin, locale: "it-IT" });
  const seller = await browser.newContext({ baseURL: origin, locale: "it-IT" });
  const act = { timeout: 15_000 };
  /** The last code the simulated phone ending in 1234 received. */
  const lastCode = async () => {
    const lines = (await readFile(outbox, "utf8")).trim().split("\n").filter(Boolean);
    const last = JSON.parse(lines.at(-1) ?? "{}") as { to?: string; text?: string };
    expect(last.to).toMatch(/1234$/);
    return last.text?.match(/\d{6}/)?.[0] ?? "";
  };
  try {
    const admin = await owner.newPage();
    await signInMarco(admin);
    await admin.goto("/settings");
    const installSms = admin.getByRole("button", { name: /Installa SMS|Install SMS/ });
    if ((await installSms.count()) > 0) {
      await installSms.press("Enter");
      await expectAt(admin, /pluginAnswer=installed/);
    }
    const marcoActor = await actorOf(runtime, companyId, admin, EMAIL);
    await changePlugin(business, companyId, marcoActor, "enable", "com.weft.sms");
    const scope = { business, companyId, actor: marcoActor };
    expect(
      await saveSmsSettings(scope, {
        provider: "seven",
        apiKey: "browser-test-api-key-1234",
        webhookSecret: "browser-test-webhook-secret-5678",
        allowedCountries: ["IT"],
        dailySpendCapCents: 500,
        estimatedCostCents: 10,
        phoneCooldownSeconds: 0,
        codeTtlSeconds: 60,
        maxCodeAttempts: 3,
      }),
    ).toBe(true);

    const page = await seller.newPage();
    await page.setViewportSize({ width: 1024, height: 768 });
    await signInGiulia(page);
    const giuliaActor = await actorOf(runtime, companyId, page, GIULIA);
    const milano = (await readContactSites(business, companyId, giuliaActor)).find(
      (site) => site.name === "Milano",
    )?.id;
    if (!milano) throw new Error("Giulia has no site");
    const contact = await createContact(business, companyId, giuliaActor, {
      kind: "person",
      name: "Bruno Esempio",
      siteId: milano,
      phone: "+39 340 000 1234",
    });
    await page.goto(`/contacts/${contact}`, act);
    await page.getByRole("tab", { name: /^Preventivi/ }).click(act);
    const quotesPanel = page.locator("#panel-quotes");
    await quotesPanel.getByLabel("Titolo").fill("Tavolo", act);
    await quotesPanel.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
    await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=created$/);
    const quoteUrl = page.url().split("?")[0] ?? "";
    const form = page.locator("form", { has: page.locator('select[name="kind"]') });
    await page.locator('select[name="kind"]').selectOption({ label: "Prodotto" }, act);
    await page
      .locator('select[name="price"]')
      .selectOption({ label: "Sedia in faggio · Naturale · Incluso" }, act);
    await form.getByLabel("Categoria fiscale").selectOption("standard", act);
    await form.getByLabel("Testo").fill("Sedia in faggio", act);
    await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
    await expect(page.locator("tr[data-line]")).toHaveCount(1);

    await test.step("paper only without an approved code template", async () => {
      const unavailable = page.locator("[data-quote-sign-unavailable]");
      await expect(unavailable).toContainText("È disponibile solo l’accettazione su carta");
      await expect(unavailable).toContainText("quote_signature");
      // Paper stays: the signed sheet can still be uploaded.
      await expect(page.locator("#signed-sheet")).toBeVisible();
    });

    expect(
      await saveSmsTemplate(scope, {
        key: "quote_signature",
        kind: "verification_code",
        body: "Codice per firmare il preventivo: {{code}}.",
      }),
    ).toBe(true);

    const longTerms =
      "Inizio\n" + "Esempio di stampa. ".repeat(3200).slice(0, 29987) + "." + "\nFine";
    const privacy = "Informativa di esempio. ".repeat(1500).slice(0, 29989) + "\nFine dati.";
    await test.step("check a long paste before saving and reopening it", async () => {
      await admin.goto("/vendite/print", act);
      const terms = admin.getByLabel("Condizioni di vendita");
      const save = admin.getByRole("button", { name: "Salva le impostazioni di stampa" });
      await admin.getByLabel("Informativa sulla privacy", { exact: true }).fill(privacy, act);
      await admin.getByLabel(/Versione delle condizioni/).fill("S1", act);
      await admin.getByLabel(/Versione dell’informativa/).fill("P2", act);
      await terms.fill(longTerms + "!", act);
      await expect(admin.getByText(/60001 \/ 60000 caratteri/)).toBeVisible();
      await save.click(act);
      await expect(admin.locator('[data-print-settings-problem="terms"]')).toBeVisible();
      await expect(terms).toHaveValue(longTerms + "!");
      await terms.fill(longTerms, act);
      await expect(admin.getByText(/60000 \/ 60000 caratteri/)).toBeVisible();
      await save.click(act);
      await expect(admin.locator("[data-print-settings-saved]")).toBeVisible();
      await admin.reload();
      await expect(terms).toHaveValue(longTerms);
    });

    await test.step("hand over the tablet", async () => {
      await page.goto(quoteUrl, act);
      const section = page.locator("[data-quote-sign]");
      await expect(section.getByLabel("Chi firma", { exact: true })).toContainText("Bruno Esempio");
      await expect(section.getByLabel("Numero per il codice")).toContainText("1234");
      await expect(section).not.toContainText("340 000");
      await expect(page.locator("#signed-sheet")).toBeVisible();
      // Earlier tests may change the numbering: read the number the quote has.
      const number = await page.locator("[data-quote-number]").getAttribute("data-quote-number");
      expect(number).toBeTruthy();
      await section.getByLabel("Confermo che chi firma è maggiorenne.").check(act);
      // The page leaves at once: keep the answer of the hand-over as it passes.
      let handOver: { status: number; url: string | undefined } | undefined;
      await page.route(`${quoteUrl}/sign`, async (route) => {
        const response = await route.fetch();
        const body = await response.text();
        handOver = {
          status: response.status(),
          url: (JSON.parse(body || "{}") as { url?: string }).url,
        };
        await route.fulfill({ response, body });
      });
      const opened = page.waitForResponse(
        (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/sign",
      );
      await section
        .getByRole("button", { name: "Mostra su questo dispositivo e disconnettimi" })
        .click(act);
      await expect.poll(() => handOver?.status, act).toBe(200);
      const screenUrl = new URL(handOver?.url ?? "", origin);
      expect(screenUrl.origin).toBe(origin);
      // The capability opens the screen for the customer, and only that.
      const view = await openSignature(business, companyId, screenUrl.hash.slice(1));
      expect(view?.state).toBe("open");
      const openStatus = (await opened).status();
      expect(openStatus).toBe(200);
      await expectAt(page, /\/sign$/);
      await expect(page.locator("h1#heading")).toHaveText("Preventivo");
      await expect(page.locator("#head")).toContainText(number ?? "");
      expect(await page.locator("#terms").textContent()).toBe(longTerms);
      expect(await page.locator("#privacy").textContent()).toBe(privacy);
      await expect(page.locator("#privacyTitle")).toHaveText("Informativa sulla privacy · P2");
      await expect(page.locator("#agree")).toContainText(
        "Ho ricevuto l’informativa sulla privacy.",
      );
      await expect(page.locator("#agree")).not.toContainText(/accetto[^.]*privacy/i);
      await page.setViewportSize({ width: 820, height: 900 });
      expect(
        await page.evaluate(() => {
          const terms = document.querySelector("#terms")!.getBoundingClientRect();
          return (
            terms.height > window.innerHeight &&
            terms.bottom <= document.querySelector("#agree")!.getBoundingClientRect().top &&
            document.documentElement.scrollWidth <= window.innerWidth
          );
        }),
      ).toBe(true);
      await expect(page.locator("#agree")).toContainText("SMS");
      await expect(page.locator("#number")).toContainText("1234");
      // No way into the rest of the CRM while the customer holds the device.
      await expect(page.locator("a")).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText("340 000");
      await expectAccessible(page, "the customer signature screen");
    });

    await test.step("a wrong code, then an expired one", async () => {
      await page.getByRole("button", { name: "Invia il codice" }).click(act);
      await expect(page.locator("#message")).toHaveText("Codice inviato.");
      const first = await lastCode();
      expect(first).toMatch(/^\d{6}$/);
      expect(page.url()).not.toContain(first);
      await page.getByLabel("Codice ricevuto").fill(first === "000000" ? "111111" : "000000");
      await page.getByLabel("Codice ricevuto").press("Enter");
      await expect(page.locator("#message")).toHaveText("Codice errato.");
      // The code lives 60 seconds in this company.
      await page.waitForTimeout(62_000);
      await page.getByLabel("Codice ricevuto").fill(first);
      await page.getByRole("button", { name: "Firmo" }).click(act);
      await expect(page.locator("#message")).toHaveText(
        "Il codice è scaduto. Chiedi un nuovo codice.",
      );
    });

    await test.step("a fresh code signs and accepts the order by itself", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Invia di nuovo" }).click(act);
      await expect(page.locator("#message")).toHaveText("Codice inviato.");
      const code = await lastCode();
      await page.getByLabel("Codice ricevuto").fill(code);
      await page.getByLabel("Codice ricevuto").press("Enter");
      await expect(page.locator("#end")).toHaveText(
        "Firmato. Restituisci il dispositivo al venditore.",
      );
      await expect(page.locator("body")).not.toContainText(code);
      // The salesperson's session ended when the tablet was handed over.
      await page.goto(quoteUrl, act);
      await expectAt(page, /\/sign-in/);
    });

    await test.step("the signed copy and its evidence", async () => {
      await signInGiulia(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(quoteUrl, act);
      const evidence = page.locator("[data-signature]");
      await expect(evidence).toContainText("Firma elettronica con codice inviato via SMS");
      await expect(evidence).toContainText("Bruno Esempio");
      await expect(evidence).toContainText("1234");
      await expect(evidence).not.toContainText(/qualificat/i);
      await expect(page.locator("[data-quote-sign]")).toHaveCount(0);
      const download = page.waitForEvent("download");
      await evidence.getByRole("button", { name: "Scarica la copia firmata" }).click(act);
      const file = await download;
      expect(file.suggestedFilename()).toMatch(/-r1-signed\.pdf$/);
      const bytes = await readFile((await file.path()) ?? "");
      expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
      const words = readPrintedText(bytes, await loadPrintFonts()).runs.map((run) => run.text);
      expect(words).toContain("Fine");
      expect(words.indexOf("Fine dati.")).toBeGreaterThan(words.indexOf("Fine"));
      expect(words.indexOf("Prova della firma")).toBeGreaterThan(words.indexOf("Fine dati."));
      await admin.getByLabel("Informativa sulla privacy", { exact: true }).fill("", act);
      await admin.getByLabel(/Versione delle condizioni/).fill("", act);
      await admin.getByLabel(/Versione dell’informativa/).fill("", act);
      await admin.getByLabel("Condizioni di vendita").fill("", act);
      await admin.getByRole("button", { name: "Salva le impostazioni di stampa" }).click(act);
      await expect(admin.locator("[data-print-settings-saved]")).toBeVisible();
      // One signature, one order: the quote links to it and offers no second one.
      await expect(page.getByRole("link", { name: /^Ordine / })).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Crea ordine" })).toHaveCount(0);
    });

    await test.step("a long document on the screen at 390, 820 and 1280 px, in both languages, by keyboard only", async () => {
      const words = {
        it: {
          send: "Invia il codice",
          sign: "Firmo",
          closed: "Firma annullata. Restituisci il dispositivo al venditore.",
        },
        en: {
          send: "Send the code",
          sign: "I sign",
          closed: "Signature cancelled. Please return the device to the salesperson.",
        },
      } as const;
      for (const locale of ["it", "en"] as const) {
        await page.setViewportSize({ width: 1024, height: 768 });
        await page.goto(`/contacts/${contact}`, act);
        await page.getByRole("tab", { name: /^Preventivi/ }).click(act);
        const panel = page.locator("#panel-quotes");
        await panel.getByLabel("Titolo").fill(`Sala ${locale}`, act);
        await panel.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
        await expectAt(page, /\/vendite\/quotes\/[0-9a-f-]{36}\?code=created$/);
        const lines = page.locator("form", { has: page.locator('select[name="kind"]') });
        for (let n = 1; n <= 8; n += 1) {
          await page.locator('select[name="kind"]').selectOption({ label: "Prodotto" }, act);
          await page
            .locator('select[name="price"]')
            .selectOption({ label: "Sedia in faggio · Naturale · Incluso" }, act);
          await lines.getByLabel("Categoria fiscale").selectOption("standard", act);
          await lines
            .getByLabel("Testo")
            .fill(
              `Sedia in faggio ${n}, schienale alto e seduta imbottita in tessuto lavabile color sabbia`,
              act,
            );
          await page.getByRole("button", { name: "Aggiungi riga" }).click(act);
          await expect(page.locator("tr[data-line]")).toHaveCount(n);
        }
        const section = page.locator("[data-quote-sign]");
        await section.getByLabel("Lingua della schermata del cliente").selectOption(locale, act);
        await section.getByLabel("Confermo che chi firma è maggiorenne.").check(act);
        await section
          .getByRole("button", { name: "Mostra su questo dispositivo e disconnettimi" })
          .click(act);
        await expectAt(page, /\/sign$/);
        await expect(page.locator("#lines tr")).toHaveCount(8);
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        for (const width of [390, 820, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          // Nothing wider than the screen: no sideways scroll at any width.
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
            `${locale} ${width}`,
          ).toBe(true);
          // Quantity and unit price are two cells of each line.
          const cells = page.locator("#lines tr").nth(7).locator("td");
          await expect(cells.nth(1)).toHaveText("1");
          await expect(cells.nth(2)).not.toHaveText(/^1 /);
          await expect(page.locator("#sums tr").last()).toBeVisible();
          // From the document, the keyboard reaches each control in order.
          await page.locator("#heading").focus();
          await page.keyboard.press("Tab");
          await expect(page.getByRole("button", { name: words[locale].send })).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(page.locator("#code")).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(page.getByRole("button", { name: words[locale].sign })).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(page.locator("#cancel")).toBeFocused();
          if (width === 390)
            await expectAccessible(page, `the signature screen, ${locale}, ${width} px`);
        }
        // Cancelled with the keyboard: the screen ends.
        await page.keyboard.press("Enter");
        await expect(page.locator("#end")).toHaveText(words[locale].closed);
        await signInGiulia(page);
      }
    });
    await test.step("a quote signed with taxes included keeps just its final price on the order", async () => {
      const shots = async (
        target: Page,
        name: string,
        modes: readonly ("light" | "dark")[] = ["light", "dark"],
      ) => {
        if (!process.env.WEFT_QUOTE_SHOT_DIR) return;
        for (const phone of [true, false])
          for (const mode of modes)
            await quoteShot(
              target,
              `${name}-${phone ? "phone" : "desktop"}-${mode}`,
              mode,
              phone,
              true,
            );
      };
      await admin.goto("/vendite/tax");
      const pack = admin.locator("li", { hasText: "Prezzi imposte incluse" });
      await pack.getByRole("button", { name: "Installa" }).click(act);
      await expectAt(admin, /code=installed$/);
      await admin.locator('input[name="regime"][value="included"]').check(act);
      const choose = admin.getByRole("button", { name: "Scegli questo regime" });
      await choose.click(act);
      await expectAt(admin, /code=selected$/);
      await expect(admin.locator(".catalog-state")).toContainText("Non verificato");
      await admin
        .getByRole("button", { name: /Registra la verifica.*Prezzi imposte incluse/ })
        .click(act);
      await expectAt(admin, /code=checked$/);
      await admin.goto("/vendite/tax");
      await expect(admin.locator(".catalog-state")).toContainText("Imposte incluse");
      await shots(admin, "impostazioni");
      await admin.goto("/vendite/price-lists");
      await expect(admin.getByText("Anteprima fiscale")).toHaveCount(0);
      await expect(admin.getByText("EUR · Imposte incluse").first()).toBeVisible();
      await shots(admin, "listini");
      await admin.locator("summary", { hasText: "Importa prezzi" }).click(act);
      const upload = admin.locator('form:has(input[type="file"])');
      await upload.locator('input[type="file"]').setInputFiles({
        name: "prezzi.json",
        mimeType: "application/json",
        buffer: Buffer.from(
          JSON.stringify({
            list: { name: "Rivenditori", currency: "EUR", vatIncluded: false },
            rows: [{ product: "Mensola", variant: "Chiara", cents: 1200 }],
          }),
        ),
      });
      await upload.locator('button[type="submit"]').click(act);
      await expect(admin.getByText(/Imposta vatIncluded/)).toBeVisible();
      await page.goto(`/contacts/${contact}`, act);
      await page.getByRole("tab", { name: /^Preventivi/ }).click(act);
      await expect(quotesPanel).toContainText("Sconto documento sulle singole righe");
      await expect(quotesPanel).not.toContainText("prima del calcolo IVA");
      await quotesPanel.getByLabel("Titolo").fill("Sedie per la sala da pranzo", act);
      await quotesPanel.getByRole("button", { name: "Aggiungi preventivo" }).click(act);
      await expectAt(page, /code=created$/);
      const includedQuote = new URL(page.url()).pathname;
      await form.locator('select[name="kind"]').selectOption({ label: "Prodotto" }, act);
      await form
        .locator('select[name="price"]')
        .selectOption({ label: "Sedia in faggio · Naturale · Incluso" }, act);
      await expect(form.locator('select[name="category"]')).toHaveCount(0);
      await expect(form.locator("option", { hasText: "· Escluso" })).toHaveCount(0);
      await form.getByLabel("Testo").fill("Sedia in faggio naturale", act);
      await form.locator('[name="quantity"]').fill("2", act);
      await form.getByRole("button", { name: "Aggiungi riga" }).click(act);
      await expect(page.locator("tr[data-line]")).toHaveCount(1);
      await page.goto(includedQuote);
      const total = page.locator("[data-quote-totals]");
      await expect(total).toContainText("Imposte incluse");
      await expect(total).toContainText("240,00 EUR");
      await expect(total).not.toContainText(/IVA|Imponibile|\d\s*%/);
      await shots(page, "preventivo");
      const section = page.locator("[data-quote-sign]");
      await section.getByLabel("Confermo che chi firma è maggiorenne.").check(act);
      await section
        .getByRole("button", { name: "Mostra su questo dispositivo e disconnettimi" })
        .click(act);
      await expectAt(page, /\/sign$/);
      await expect(page.locator("#sumsTitle")).toHaveText("Imposte incluse");
      await expect(page.locator("#hVat")).toBeHidden();
      await expect(page.locator("#lines tr td")).toHaveCount(5);
      await expect(page.locator("#sums")).not.toContainText(/IVA|Imponibile|%/);
      await shots(page, "preventivo-pubblico", ["light"]);
      await page.getByRole("button", { name: "Invia il codice" }).click(act);
      await expect(page.locator("#message")).toHaveText("Codice inviato.");
      await page.getByLabel("Codice ricevuto").fill(await lastCode());
      await page.getByLabel("Codice ricevuto").press("Enter");
      await expect(page.locator("#end")).toContainText("Firmato.");
      await admin.goto(includedQuote);
      await admin.getByRole("link", { name: /^Ordine / }).click(act);
      await expect(admin.locator("[data-order-number]")).toBeVisible();
      await expect(admin.locator("[data-quote-totals]")).toContainText("Imposte incluse");
      await expect(admin.locator('[name="category"]')).toHaveCount(0);
      await expect(admin.locator("main")).not.toContainText(/\bIVA\b|Imponibile/);
      await shots(admin, "ordine");
      await admin.goto("/vendite/tax");
      await admin.getByRole("radio", { name: "it", exact: true }).check(act);
      await choose.click(act);
      await expectAt(admin, /code=selected$/);
    });
    await changePlugin(business, companyId, marcoActor, "disable", "com.weft.sms");
  } finally {
    await Promise.all([owner.close(), seller.close(), runtime.end(), business.end()]);
    await stopApp(app);
    await release.remove();
    await rm(folder, { recursive: true, force: true });
  }
});

// Last, so that no other journey meets these two contacts.
test("Giulia gives a contact and the whole family to Marco with the keyboard alone, and the focus follows", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const owner = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
  const context = await browser.newContext({ baseURL: baseURL ?? ORIGIN, locale: "it-IT" });
  try {
    // The journey of the appearance made Giulia an owner too. Here she only sells, in Milano:
    // an owner would still see the contact after giving it away.
    const team = await owner.newPage();
    await signInMarco(team);
    await team.goto("/settings");
    const person = team.locator("li[data-person]").filter({ hasText: "Giulia" });
    const owns = person.getByLabel("Titolare", { exact: true });
    if (await owns.isChecked()) {
      await owns.uncheck();
      await person.getByRole("button", { name: "Salva i ruoli" }).click();
      await expectAt(team, /\/settings\?done=roles(#team)?$/);
    }

    const page = await context.newPage();
    const errors = pageErrors(page);
    await signInGiulia(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const name of ["Rosa Passaggio", "Ugo Passaggio"]) {
      await page.goto("/contacts/new");
      await page.getByLabel("Tipo").selectOption({ label: "Persona" });
      await page.getByLabel("Nome", { exact: true }).fill(name);
      if (name.startsWith("Ugo")) await page.getByLabel("Telefono").fill("+39 02 0000 4141");
      await submitUniqueContact(page);
      await expectAt(page, CONTACT_PAGE);
    }
    const ugo = new URL(page.url()).pathname;
    await page.getByRole("tab", { name: /^Relazioni/ }).click();
    const relations = page.locator("#relations");
    await relations.getByLabel("Cerca per nome del contatto").fill("Rosa");
    await relations.getByRole("button", { name: "Cerca contatti", exact: true }).click();
    await relations.getByLabel("Contatto e tipo di relazione").selectOption({
      label: "Rosa Passaggio (Milano) · Famiglia",
    });
    await relations.getByRole("button", { name: "Aggiungi relazione", exact: true }).click();
    await expect(relations.getByRole("status")).toHaveText("La relazione è stata salvata.");

    // The person: the dialog takes the focus, and Escape gives it back.
    await page.goto(ugo);
    const opener = page.locator("#open-give");
    const dialog = page.getByRole("dialog", { name: "Passa a un collega" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const receiver = dialog.getByLabel("Assegnato a");
    await expect(receiver).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(receiver).toBeFocused();
    await page.keyboard.type("Marco");
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Continua" })).toBeFocused();
    await page.keyboard.press("Enter");

    // The confirmation: the box of the family has the focus; Escape changes nothing.
    const family = dialog.getByRole("checkbox", {
      name: "Anche i familiari collegati: Rosa Passaggio",
    });
    await expect(dialog.getByRole("heading", { name: "Passa a Marco" })).toBeVisible();
    await expect(family).toBeFocused();
    await expectAccessible(page, "the confirmation of a hand-over");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(family).toBeFocused();
    await page.keyboard.press("Space");
    await expect(family).toBeChecked();
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Passa", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");

    // Both left Giulia's contacts: the list says so.
    await expectAt(page, /\/contacts\?.*done=handed_over/);
    // The page has the notice twice, for a phone and for a wide screen, and shows one.
    const told = page.getByText("Il contatto è passato alla nuova persona.");
    await expect(told.filter({ visible: true })).toHaveCount(1);
    await page.goto("/contacts?q=Passaggio");
    await expect(page.getByRole("link", { name: /Passaggio/ })).toHaveCount(0);

    // Ugo is back at the counter: Giulia takes him over, and Rosa with him.
    await page.goto("/contacts/new");
    await page.getByLabel("Tipo").selectOption({ label: "Persona" });
    await page.getByLabel("Nome", { exact: true }).fill("Ugo Passaggio");
    await page.getByLabel("Telefono").fill("+39 02 0000 4141");
    await page.keyboard.press("Enter");
    const serve = page.getByRole("button", { name: "Servo io questo cliente" });
    await serve.focus();
    await page.keyboard.press("Enter");
    const confirm = page.getByRole("button", { name: "Prendi in carico" });
    await expect(confirm).toBeFocused();
    await expectAccessible(page, "the confirmation of taking a contact over");
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByLabel("Anche i familiari collegati (1)")).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expectAt(page, /\/contacts\/[0-9a-f-]+\?done=taken/);
    await expect(page.getByText("Ora il contatto è in carico a te.")).toBeVisible();
    await page.goto("/contacts?q=Passaggio");
    await expect(page.getByRole("link", { name: /Passaggio/ })).toHaveCount(2);

    // Giulia leaves: from Team, Marco gives both contacts together and keeps them.
    await team.setViewportSize({ width: 1440, height: 900 });
    await team.goto("/settings");
    await person.getByRole("link", { name: "Assegna i suoi contatti" }).focus();
    await team.keyboard.press("Enter");
    await expectAt(team, /\/contacts\?person=[0-9a-f-]+$/);
    for (const name of ["Rosa Passaggio", "Ugo Passaggio"]) {
      await team.getByRole("checkbox", { name: `Seleziona ${name}` }).focus();
      await team.keyboard.press("Space");
    }
    const several = team.getByRole("button", { name: "Passa a un collega" });
    await several.focus();
    await team.keyboard.press("Enter");
    const group = team.locator("dialog[open]");
    const to = group.getByLabel("Assegnato a");
    await to.focus();
    await team.keyboard.type("Marco");
    await team.keyboard.press("Tab");
    await expect(group.getByRole("button", { name: "Continua" })).toBeFocused();
    await team.keyboard.press("Enter");
    await expect(group.getByRole("heading", { name: "Passa a Marco" })).toBeFocused();
    await expectAccessible(team, "the confirmation of several contacts");
    await group.getByRole("button", { name: "Passa", exact: true }).focus();
    await team.keyboard.press("Enter");
    await expect(group.getByRole("heading", { name: "Contatti passati a Marco: 2" })).toBeFocused();
    await team.keyboard.press("Escape");
    await expectAt(team, /\/contacts\?person=[0-9a-f-]+$/);
    await expect(team.getByRole("link", { name: /Passaggio/ })).toHaveCount(0);
    expectNoPageErrors(errors);
  } finally {
    await Promise.all([owner.close(), context.close()]);
  }
});

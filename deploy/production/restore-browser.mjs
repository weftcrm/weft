// SPDX-License-Identifier: AGPL-3.0-only
// The people of restore-test.sh, in a real browser and through the HTTPS of the
// edge. Nothing here touches the database.
//
//   node restore-browser.mjs setup|refused|enter|home EDGE_ADDRESS SESSION_FILE < secrets.json
//
// Secrets arrive on stdin and never leave this process: a failure is printed
// without them, because the log of the rehearsal is public.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { totpCode } from "../../packages/core/src/two-factor.ts";

const web = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { chromium } = web("@playwright/test");
const [step, address, session] = process.argv.slice(2);
const given = JSON.parse(readFileSync(0, "utf8"));
const secrets = Object.values(given);
const site = "https://weft.example.org";
const must = (condition, what) => {
  if (!condition) throw new Error(what);
};

const browser = await chromium.launch({
  // Only this runner, and only the host of the rehearsal.
  args: ["--no-sandbox", `--host-resolver-rules=MAP weft.example.org ${address}, MAP * ~NOTFOUND`],
});
/** restore-test.sh proves the certificate with curl: this browser does not know its authority. */
const open = async (options) => {
  const context = await browser.newContext({
    baseURL: site,
    ignoreHTTPSErrors: true,
    ...(given.gate ? { httpCredentials: { username: "review", password: given.gate } } : {}),
    ...options,
  });
  context.setDefaultTimeout(30_000);
  return context.newPage();
};
const at = (page, path) => page.waitForURL((url) => url.pathname === path);
const send = async (page, values) => {
  for (const [name, value] of Object.entries(values)) await page.fill(`input[name=${name}]`, value);
  await page.locator("form:has(input:not([type=hidden])) button[type=submit]").first().click();
};
const signIn = async (page, password) => {
  await page.goto("/sign-in");
  await send(page, { email: "operator@example.org", password });
};
/** The authenticator app of the person, then the recovery codes, then Weft. */
const enrol = async (page) => {
  await at(page, "/two-factor");
  const key = (await page.locator("[data-secret=key]").textContent()).replace(/\s/g, "");
  secrets.push(key);
  const bits = [...key].map((letter) =>
    "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0"),
  );
  const bytes = bits
    .join("")
    .match(/.{8}/g)
    .map((byte) => Number.parseInt(byte, 2));
  await send(page, { code: totpCode(Buffer.from(bytes), Math.floor(Date.now() / 30_000)) });
  await page.waitForSelector("[data-secret] li");
  must((await page.locator("[data-secret] li").count()) === 10, "no recovery codes");
  await page.locator("a[href='/']").first().click();
  await at(page, "/");
};
const inside = async (page) => {
  const answer = await page.goto("/contacts");
  must(answer.status() === 200 && new URL(page.url()).pathname === "/contacts", "not inside Weft");
};

const steps = {
  // The first owner of the source.
  async setup() {
    const page = await open();
    await page.goto("/setup");
    const { password, code } = given;
    await send(page, {
      code,
      name: "Operator",
      email: "operator@example.org",
      password,
      confirm: password,
    });
    await enrol(page);
    await inside(page);
    await page.context().storageState({ path: session });
  },
  // What worked on the source before the backup, with the secret of the review.
  async refused() {
    const signedIn = await open({ storageState: session });
    const cookies = await signedIn.context().cookies();
    must(
      cookies.some((cookie) => cookie.name.endsWith("weft.session_token")),
      "no old session to try",
    );
    await signedIn.goto("/contacts");
    must(new URL(signedIn.url()).pathname === "/sign-in", "the old session works");
    const known = await open();
    await signIn(known, given.password);
    await known.waitForSelector("form [role=alert]");
    must(new URL(known.url()).pathname === "/sign-in", "the old password works");
    const linked = await open();
    await linked.goto(given.oldLink);
    const password = randomBytes(18).toString("hex");
    await send(linked, { password, confirm: password });
    await linked.waitForSelector("form [role=alert]");
    must(new URL(linked.url()).pathname === "/reset-password", "the old link works");
  },
  // The new access of the console.
  async enter() {
    const page = await open();
    await page.goto(given.link);
    await send(page, { password: given.newPassword, confirm: given.newPassword });
    await at(page, "/sign-in");
    await signIn(page, given.newPassword);
    await enrol(page);
    await inside(page);
    await page.context().storageState({ path: session });
  },
  // The same person after the second opening, without the secret.
  async home() {
    await inside(await open({ storageState: session }));
  },
};
try {
  await steps[step]();
  console.log(`browser: ${step} passed`);
} catch (error) {
  let text = String(error?.stack ?? error);
  for (const secret of secrets) text = text.replaceAll(secret, "[secret]");
  console.error(`browser: ${step} failed: ${text}`);
  process.exitCode = 1;
} finally {
  await browser.close();
}

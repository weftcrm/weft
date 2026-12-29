// SPDX-License-Identifier: AGPL-3.0-only
// What a browser test leaves in the artefact CI keeps (S07). This test runs
// the real Playwright, through scripts/run-tests.mjs and the central
// configuration, on small packages of its own whose tests open a page that
// shows a key of an authenticator app, its otpauth:// address and recovery
// codes, holds the ticket of an enrolment in a hidden field, sets the cookie of
// the enrolment and a session cookie, and takes a recovery code typed in
// lowercase with spaces (made-up values of the right shape).
// - A sealed test file (every browser test but *.public.browser.test.ts) meets
//   the page unmasked, asks for a trace and screenshots, attaches the page,
//   sends the form, and fails in a matcher or passes: nothing of it is left in
//   the results, pass or fail, and its temporary folder is gone.
// - The mask, the second layer, in a file that publishes: one test fails right
//   after the page opens, with the page still open (a context of its own),
//   where Playwright would write a snapshot of the page into error-context.md:
//   run-tests.mjs turns that off (PLAYWRIGHT_NO_COPY_PROMPT); one masks the
//   page as owner.browser.test.ts does (test/browser/secrets.ts), sends the
//   form with the ticket, the cookies and the typed code (the page's server
//   checks they arrive: the flow works under the mask), follows the redirect
//   that answers it back to the page (a request Playwright does not route,
//   which the mask must still reach) and fails in a matcher, whose error
//   carries its own snapshot of the page: that snapshot shows only the masks.
//   Nothing of the page, its cookies or the form is then anywhere in the
//   results, and the scan CI runs before the upload finds nothing.
// - A control run shows the same matcher failure without the mask does put
//   the key in error-context.md, and that a trace of the same flow holds the
//   ticket, the cookies and the typed code in the forms Playwright writes, and
//   the scan finds each of them there.
// - Forms answered with a 303, a 307 and a 308, each in a fixture of its own:
//   under the mask the 303 goes on to its address with a GET, as the browser
//   would; the 307 and the 308, which keep a POST a POST, fail the test with
//   the mask's fixed message and never reach their address as a GET.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { REDIRECT_KEEPS_METHOD } from "./secrets";

/** Made up for this test: shaped like the real thing, valid nowhere. */
const KEY = "JBSW Y3DP EHPK 3PXP MZXW 6YTB OI2D EMZT";
const CODES = ["7Q3Z-KM4X-PRT8-VW2H", "J6NB-C5DG-F9A2-B4TE"];
const OTPAUTH = `otpauth://totp/Weft:marco%40bottega-esempio.example?secret=${KEY.replaceAll(" ", "")}&issuer=Weft`;
/** The ticket of an enrolment, a session cookie, and a recovery code as a person types it. */
const TICKET = "c2VudGluZWwtdGlja2V0LW9mLWFuLWVucm9sbWVudC1icm93c2Vy";
const SESSION = "SentinelBrowserSessionToken01234.c2lnbmF0dXJlLWJyb3dzZXI";
const TYPED = "c5dg f9a2 b4te j6nb";
const VALUES = [
  KEY,
  KEY.replaceAll(" ", ""),
  ...CODES,
  ...CODES.map((c) => c.replaceAll("-", "")),
  TICKET,
  SESSION,
  SESSION.split(".")[0] as string,
  TYPED,
  TYPED.replaceAll(" ", "+"),
  TYPED.replaceAll(" ", "%20"),
  TYPED.replaceAll(" ", ""),
];

/** The package under test: run-tests.mjs runs Playwright in its folder. */
const WEB = process.cwd();
const SCRIPTS = join(WEB, "../../scripts");

/** The page the fixture serves: the values as the second-factor pages show them. */
const PAGE = [
  "<!doctype html><html><body><h1>Second factor</h1>",
  `<p data-secret="key">${KEY}</p><p><a href="${OTPAUTH}">Open in the app</a></p>`,
  `<ul>${CODES.map((code) => `<li>${code}</li>`).join("")}</ul>`,
  '<form method="post" action="/two-factor/recover">',
  `<input type="hidden" name="ticket" value="${TICKET}">`,
  '<label>Recovery code <input name="code"></label><button type="submit">Use it</button>',
  "</form></body></html>",
].join("");

/**
 * A test file of the fixture package: a server of the page, and tests that fail
 * at once. The page and the values are read from files of their own, as an app
 * reads its data, so the test source (which error-context.md quotes) holds no
 * value. The server sets the cookies with the page, and when the form comes
 * back writes to flow.json whether the ticket, the typed code and both cookies
 * arrived intact (booleans only).
 */
function fixtureTests(tests: string, sealed = false): string {
  return [
    'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
    'import { createServer } from "node:http";',
    'import { expect, test } from "@playwright/test";',
    `import { maskSecrets, nothingMasked } from ${JSON.stringify(join(WEB, "test/browser/secrets.ts"))};`,
    "",
    sealed
      ? "// Sealed: whatever the file asks for, the run keeps nothing of it."
      : "// The mask's tests: no trace and no automatic screenshot.",
    sealed
      ? 'test.use({ trace: "on", screenshot: "on" });'
      : 'test.use({ trace: "off", screenshot: "off" });',
    "",
    'const PAGE = readFileSync("page.html", "utf8");',
    'const VALUES = JSON.parse(readFileSync("values.json", "utf8"));',
    "let address = '';",
    "/** The requests the redirect fixtures saw, method and path only, one per line: a failed test restarts the worker. */",
    "const arrived = (req) => {",
    '  appendFileSync("arrivals.txt", req.method + " " + req.url + "\\n");',
    "};",
    "const server = createServer((req, res) => {",
    '  if (req.url === "/held") return;',
    '  if (req.url.startsWith("/redirect/") || req.url === "/target") {',
    "    arrived(req);",
    "    req.resume();",
    '    req.on("end", () => {',
    '      if (req.url === "/target") {',
    '        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
    '        res.end("<!doctype html><h1>Target</h1>");',
    "      } else {",
    '        res.writeHead(Number(req.url.slice("/redirect/".length)), { location: "/target" });',
    "        res.end();",
    "      }",
    "    });",
    "    return;",
    "  }",
    '  if (req.method === "POST") {',
    '    let body = "";',
    '    req.on("data", (chunk) => { body += chunk; });',
    '    req.on("end", () => {',
    "      const form = new URLSearchParams(body);",
    '      const cookie = req.headers.cookie ?? "";',
    '      writeFileSync("flow.json", JSON.stringify({',
    '        ticket: form.get("ticket") === VALUES.ticket,',
    '        code: form.get("code") === VALUES.typed,',
    "        cookies:",
    '          cookie.includes("weft.enrolment=" + VALUES.ticket) &&',
    '          cookie.includes("weft.session_token=" + VALUES.session),',
    "      }));",
    '      res.writeHead(303, { location: "/two-factor" });',
    "      res.end();",
    "    });",
    "    return;",
    "  }",
    "  res.writeHead(200, {",
    '    "content-type": "text/html; charset=utf-8",',
    '    "set-cookie": [',
    '      "weft.enrolment=" + VALUES.ticket + "; Path=/; HttpOnly; SameSite=Strict",',
    '      "weft.session_token=" + VALUES.session + "; Path=/; HttpOnly; SameSite=Lax",',
    "    ],",
    "  });",
    "  res.end(PAGE);",
    "});",
    "",
    "/** Types the recovery code without naming it in a step title, and sends the form. */",
    "async function sendCode(page) {",
    '  await page.locator("input[name=code]").evaluate((input, typed) => {',
    "    input.value = typed;",
    "  }, VALUES.typed);",
    '  await page.getByRole("button", { name: "Use it" }).click();',
    '  await page.waitForURL("**/two-factor");',
    "}",
    "test.beforeAll(async () => {",
    '  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));',
    "  const where = server.address();",
    '  const port = typeof where === "object" && where ? where.port : 0;',
    '  address = "http://127.0.0.1:" + port + "/two-factor";',
    "});",
    "test.afterAll(() => new Promise((resolve) => server.close(() => resolve(undefined))));",
    "",
    "/** Sends the form of the page to a fixture that answers it with a redirect of `status`. */",
    "async function sendRedirected(page, status) {",
    '  await page.locator("form").evaluate((form, to) => {',
    "    form.action = to;",
    '  }, "/redirect/" + status);',
    '  await page.getByRole("button", { name: "Use it" }).click();',
    '  await page.waitForURL("**/target");',
    "}",
    "",
    "void maskSecrets;",
    "void nothingMasked;",
    "void sendCode;",
    "void sendRedirected;",
    tests,
    "",
  ].join("\n");
}

const FAILS_AT_ONCE = `
// A context the test opens itself is still open when it fails: Playwright
// would write a snapshot of its page into error-context.md.
test("fails as soon as the page opens", async ({ browser }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(address);
  expect(1, "fails before anything is blanked").toBe(2);
});

test("fails in a matcher on the masked page, after sending its form", async ({ page }) => {
  await maskSecrets(page, nothingMasked());
  await page.goto(address);
  await sendCode(page);
  await expect(page.getByText("A text the page never shows")).toBeVisible({ timeout: 1000 });
});
`;

const UNMASKED_MATCHER = `
test("fails in a matcher on the page as it is", async ({ page }) => {
  await page.goto(address);
  await expect(page.getByText("A text the page never shows")).toBeVisible({ timeout: 1000 });
});

// With a trace, which the real tests never record: written where Playwright
// writes its own.
test("sends the form of the page as it is, traced", async ({ page }) => {
  await page.context().tracing.start({ screenshots: false, snapshots: true });
  await page.goto(address);
  await sendCode(page);
  await page.context().tracing.stop({ path: test.info().outputPath("trace.zip") });
});
`;

/** A sealed file: the page unmasked, a trace and screenshots asked for, one failure and one pass. */
const SEALED = `
test("SEALED-FIXTURE fails in a matcher on the page as it is", async ({ page }) => {
  await page.goto(address);
  await test.info().attach("the page", { body: await page.content(), contentType: "text/html" });
  await expect(page.getByText("A text the page never shows")).toBeVisible({ timeout: 1000 });
});

test("SEALED-FIXTURE sends the form of the page as it is", async ({ page }) => {
  await page.goto(address);
  await sendCode(page);
});
`;

/** One fixture per redirect a form can get, each under the mask. */
const REDIRECTS = [303, 307, 308]
  .map(
    (status) => `
test("posts a form answered with a ${status}", async ({ page }) => {
  await maskSecrets(page, nothingMasked());
  await page.goto(address);
  await sendRedirected(page, ${status});
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Target");
});
`,
  )
  .join("");

const roots: string[] = [];

// Hold the upstream socket open while the browser cancels its request.
const PENDING = `
async function hold(page) {
  await maskSecrets(page, nothingMasked());
  await page.goto(address);
  const pending = new Promise(resolve => {
    function received(req, res) {
      if (req.url !== "/held") return;
      server.off("request", received);
      resolve(res);
    }
    server.on("request", received);
  });
  await page.evaluate(() => { void fetch("/held").catch(() => {}); });
  return pending;
}
test("closes with a request pending", async ({ page }) => {
  await hold(page);
  await page.context().close();
});
test("navigates with a request pending", async ({ page }) => {
  const response = await hold(page);
  await page.goto(address);
  response.destroy();
  await expect(page.locator('[data-secret="key"]')).toHaveText("____ ____ ____ ____ ____ ____ ____ ____");
});
test("loses a fetched body before the mask can read it", async ({ page }) => {
  // Reproduce context teardown between fetch and body, before the close event.
  const register = page.route.bind(page);
  page.route = (pattern, handle) => register(pattern, async route => {
    const fetch = route.fetch.bind(route);
    route.fetch = async options => {
      const response = await fetch(options);
      await response.dispose();
      return response;
    };
    await handle(route);
  });
  await maskSecrets(page, nothingMasked());
  await expect(page.goto(address)).rejects.toThrow("net::ERR_ABORTED");
});
test("loses a live response", async ({ page }) => {
  const response = await hold(page);
  response.destroy();
  await page.unrouteAll({ behavior: "wait" });
});
`;

test.afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A package that runs the real Playwright of this package, with `tests` in a
 * file that publishes and `sealed` in a sealed one.
 */
function fixturePackage(tests: string, sealed?: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "weft-artefact-browser-")));
  roots.push(root);
  const playwright = realpathSync(join(WEB, "node_modules/@playwright/test"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write("package.json", JSON.stringify({ name: "fixture", type: "module" }));
  mkdirSync(join(root, "node_modules/@playwright"), { recursive: true });
  symlinkSync(playwright, join(root, "node_modules/@playwright/test"));
  write(
    "node_modules/.bin/playwright",
    `#!/bin/sh\nexec "${process.execPath}" "${join(playwright, "cli.js")}" "$@"\n`,
  );
  chmodSync(join(root, "node_modules/.bin/playwright"), 0o755);
  write("test/secrets.public.browser.test.ts", fixtureTests(tests));
  if (sealed !== undefined) write("test/secrets.browser.test.ts", fixtureTests(sealed, true));
  write("page.html", PAGE);
  write("values.json", JSON.stringify({ ticket: TICKET, session: SESSION, typed: TYPED }));
  return root;
}

/**
 * Runs the browser class in `root` as CI does, with only the basics of the
 * environment: in particular not PLAYWRIGHT_NO_COPY_PROMPT, which run-tests.mjs
 * must set itself.
 */
function runBrowserClass(root: string, required: string, temporary?: string) {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH", "CI"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // Where run-tests.mjs makes the folder of the sealed tests.
  if (temporary !== undefined) env.TMPDIR = temporary;
  const result = spawnSync(
    process.execPath,
    [join(SCRIPTS, "run-tests.mjs"), "--class", "browser", "--require", required],
    { cwd: root, encoding: "utf8", env: env as NodeJS.ProcessEnv, timeout: 180_000 },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** Every file under `folder`, with its path relative to it. */
function filesUnder(folder: string, prefix = ""): { path: string; data: Buffer }[] {
  const found: { path: string; data: Buffer }[] = [];
  for (const entry of readdirSync(join(folder, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(folder, path));
    else found.push({ path, data: readFileSync(join(folder, path)) });
  }
  return found;
}

/** What the page's server saw of the form: booleans only. */
function flowOf(root: string): { ticket: boolean; code: boolean; cookies: boolean } | null {
  try {
    return JSON.parse(readFileSync(join(root, "flow.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Runs the scan CI runs before the upload on `folder`, with nothing of this job's environment. */
function scanArtefact(folder: string) {
  const scan = spawnSync(process.execPath, [join(SCRIPTS, "scan-browser-artefact.mjs"), folder], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv,
  });
  return { status: scan.status, output: `${scan.stdout}${scan.stderr}` };
}

/** The tests of a Playwright JSON report: file, title, status and the messages of their errors. */
function testsOf(
  folder: string,
): { file: string; title: string; status: string; errors: string }[] {
  const report = JSON.parse(readFileSync(join(folder, "report.json"), "utf8"));
  const found: { file: string; title: string; status: string; errors: string }[] = [];
  const visit = (suite: { specs?: unknown[]; suites?: unknown[] }) => {
    for (const spec of (suite.specs ?? []) as {
      file: string;
      title: string;
      tests: { results: { status: string; errors: { message?: string }[] }[] }[];
    }[]) {
      for (const run of spec.tests) {
        for (const result of run.results) {
          found.push({
            file: spec.file,
            title: spec.title,
            status: result.status,
            errors: result.errors.map((error) => error.message ?? "").join("\n"),
          });
        }
      }
    }
    for (const child of (suite.suites ?? []) as { specs?: unknown[]; suites?: unknown[] }[]) {
      visit(child);
    }
  };
  for (const suite of report.suites) visit(suite);
  return found;
}

/** What the redirect fixtures' server saw: method and path of each request. */
function arrivalsOf(root: string): string[] {
  try {
    return readFileSync(join(root, "arrivals.txt"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** How many of the made-up values `text` holds: a count, never the values. */
const valuesIn = (text: string) => VALUES.filter((value) => text.includes(value)).length;

test.describe("the artefact of a failing browser test", () => {
  test("the mask tolerates cancellation but reports a broken live fetch", async () => {
    test.setTimeout(120_000);
    const root = fixturePackage(PENDING);
    const run = runBrowserClass(
      root,
      "test/secrets.public.browser.test.ts::closes with a request pending",
    );
    expect(run.status).toBe(1);
    const outcomes = testsOf(join(root, ".test-results", "browser"));
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "passed",
      "passed",
      "passed",
      "failed",
    ]);
    expect(outcomes[3]?.errors.includes("route.fetch")).toBe(true);
  });

  test("holds nothing of a sealed test, pass or fail, and neither the key, a recovery code, the ticket nor a cookie of a masked page that fails as soon as it opens or after sending its form", async () => {
    test.setTimeout(400_000);
    const root = fixturePackage(FAILS_AT_ONCE, SEALED);
    const temporary = realpathSync(mkdtempSync(join(tmpdir(), "weft-artefact-tmp-")));
    roots.push(temporary);
    const run = runBrowserClass(
      root,
      "test/secrets.public.browser.test.ts::fails as soon as the page opens",
      temporary,
    );
    // Both masked tests failed, and the sealed one in its own run: the run
    // failed with them, and the output names no value.
    expect(run.status, "the run failed").toBe(1);
    expect(/2 failed/.test(run.output), "both masked tests failed").toBe(true);
    expect(/1 failed/.test(run.output), "the sealed test failed").toBe(true);
    expect(/1 passed/.test(run.output), "the other sealed test passed").toBe(true);
    expect(valuesIn(run.output), "values in the runner's output").toBe(0);
    // Under the mask, and sealed, the form went through with everything intact.
    expect(flowOf(root), "what the page's server saw").toEqual({
      ticket: true,
      code: true,
      cookies: true,
    });

    const results = join(root, ".test-results", "browser");
    const files = filesUnder(results);
    // Nothing of the sealed tests: not in the report, not as a file of their
    // own, and their temporary folder is gone.
    expect(
      testsOf(results).every(({ file }) => file === "test/secrets.public.browser.test.ts"),
      "the report holds only the tests that publish",
    ).toBe(true);
    expect(
      files.filter(
        ({ path, data }) => /SEALED|sealed-fixture/i.test(path) || data.includes("SEALED-FIXTURE"),
      ).length,
      "files of the sealed tests",
    ).toBe(0);
    expect(
      readdirSync(temporary).filter((name) => name.startsWith("weft-sealed-browser-")).length,
      "the sealed tests' folder is left",
    ).toBe(0);

    const contexts = files.filter(({ path }) => path.endsWith("error-context.md"));
    expect(contexts.length, "error-context.md files").toBe(2);
    for (const { data } of contexts) {
      expect(data.toString("utf8").includes("# Page snapshot"), "a page snapshot").toBe(false);
    }
    // The matcher's own snapshot of the masked page: there, and showing only masks.
    expect(
      contexts.some(({ data }) => data.toString("utf8").includes("```yaml")),
      "the matcher's snapshot is written",
    ).toBe(true);
    expect(
      files.filter(({ data }) => valuesIn(data.toString("latin1")) > 0).length,
      "files that hold a value",
    ).toBe(0);
    expect(
      files.filter(({ path }) => path.endsWith(".png") || path.endsWith(".zip")).length,
      "screenshots and traces",
    ).toBe(0);

    // The scan CI runs before the upload, which also reads the zip the HTML
    // report embeds, finds nothing.
    const scan = scanArtefact(results);
    expect(scan.status, "the scan found credentials").toBe(0);
  });

  test("would hold the key if a matcher failed on a page that was not masked, and a trace would hold the ticket, the cookies and the typed code: the checks and the scan see them", async () => {
    test.setTimeout(400_000);
    const root = fixturePackage(UNMASKED_MATCHER);
    const run = runBrowserClass(
      root,
      "test/secrets.public.browser.test.ts::fails in a matcher on the page as it is",
    );
    expect(run.status, "the run failed").toBe(1);
    const contexts = filesUnder(join(root, ".test-results", "browser")).filter(({ path }) =>
      path.endsWith("error-context.md"),
    );
    expect(contexts.length, "error-context.md files").toBe(1);
    expect(
      valuesIn(contexts[0]?.data.toString("utf8") ?? "") > 0,
      "the unmasked page shows in the matcher's snapshot",
    ).toBe(true);
    // The traced flow worked, and its trace holds what the page and the form held.
    expect(flowOf(root), "what the page's server saw").toEqual({
      ticket: true,
      code: true,
      cookies: true,
    });
    const results = join(root, ".test-results", "browser");
    const traces = filesUnder(results).filter(({ path }) => path.endsWith("trace.zip"));
    expect(traces.length, "traces").toBe(1);
    const scan = scanArtefact(results);
    expect(scan.status, "the scan fails the artefact").toBe(1);
    for (const kind of [
      "the ticket of an enrolment",
      "an enrolment cookie",
      "a session cookie",
      "a recovery code",
    ]) {
      expect(scan.output.includes(kind), `the scan finds ${kind}`).toBe(true);
    }
    expect(valuesIn(scan.output), "values the scan printed").toBe(0);
    expect(
      filesUnder(results).filter(({ path }) => path.endsWith("trace.zip")).length,
      "traces kept",
    ).toBe(0);
  });
  test("goes on with a GET after a 303 under the mask, and fails with the mask's message after a 307 or a 308, which never reach their address as a GET", async () => {
    test.setTimeout(400_000);
    const root = fixturePackage(REDIRECTS);
    const run = runBrowserClass(
      root,
      "test/secrets.public.browser.test.ts::posts a form answered with a 303",
    );
    expect(run.status, "the run failed").toBe(1);
    const results = join(root, ".test-results", "browser");
    const outcome = (status: number) =>
      testsOf(results).find(({ title }) => title === `posts a form answered with a ${status}`);
    expect(outcome(303)?.status, "the 303").toBe("passed");
    for (const status of [307, 308]) {
      expect(outcome(status)?.status, `the ${status}`).toBe("failed");
      expect(
        outcome(status)?.errors.includes(REDIRECT_KEEPS_METHOD),
        `the ${status} fails with the mask's message`,
      ).toBe(true);
    }
    // The 303 went on with a GET, as the browser would; the 307 and the 308
    // were stopped, instead of turning into a GET.
    expect(arrivalsOf(root), "what the fixtures' server saw").toEqual([
      "POST /redirect/303",
      "GET /target",
      "POST /redirect/307",
      "POST /redirect/308",
    ]);
  });
});

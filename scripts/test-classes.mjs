// SPDX-License-Identifier: AGPL-3.0-only
// The approved test classes: the one place that decides which files a required
// test suite runs. A package script names a class (`run-tests.mjs --class unit`)
// and cannot add, narrow or skip files: scripts/check-test-scripts.mjs rejects
// every other argument, and scripts/run-tests.mjs passes the patterns below to
// Vitest through scripts/vitest.config.mjs, ignoring any package configuration.
// Changes here need the owner's review (see .github/CODEOWNERS).
//
// Patterns are relative to the package folder. Only `**/` (any folders), `*`
// (within one path segment) and literal characters are used, so the guard and
// Vitest read them the same way.

/** Folders no class looks into. */
const IGNORED = ["**/node_modules/**", "**/.git/**", "**/.next/**", "**/dist/**"];

export const TEST_CLASSES = Object.freeze({
  unit: Object.freeze({
    runner: "vitest",
    script: "test",
    include: Object.freeze(["**/*.test.ts", "**/*.test.tsx"]),
    exclude: Object.freeze([
      ...IGNORED,
      "**/*.db.test.ts",
      "**/*.db.test.tsx",
      "**/*.browser.test.ts",
      "**/*.browser.test.tsx",
      "**/*.engines.test.ts",
    ]),
  }),
  db: Object.freeze({
    runner: "vitest",
    script: "test:db",
    include: Object.freeze(["**/*.db.test.ts", "**/*.db.test.tsx"]),
    exclude: Object.freeze([...IGNORED]),
  }),
  // Browser tests run with Playwright in a real Chromium, through
  // scripts/playwright.config.mjs. A package whose tests open its app also
  // declares `server`: the package script that starts the app on 127.0.0.1 at
  // the port in PORT. The script only starts the app; it cannot choose tests.
  //
  // A browser test is sealed unless its file matches `publish`: run-tests.mjs
  // runs sealed tests on their own, with no trace, screenshot, video or HTML
  // report, and deletes their results, error-context.md included, once it has
  // read the outcome, pass or fail. Only the tests of `publish` leave a report,
  // screenshots and traces in .test-results/browser/, which CI keeps; each is
  // approved, with every module it loads, in scripts/public-browser-tests.mjs,
  // and may not handle a credential (scripts/check-test-scripts.mjs refuses
  // one that is not approved or shows signs of it). Every test that signs in, or meets an install code, a
  // key, a recovery code, a ticket or a session cookie, is therefore sealed.
  browser: Object.freeze({
    runner: "playwright",
    script: "test:browser",
    server: "serve:browser",
    include: Object.freeze(["**/*.browser.test.ts", "**/*.browser.test.tsx"]),
    exclude: Object.freeze([...IGNORED]),
    publish: Object.freeze(["**/*.public.browser.test.ts", "**/*.public.browser.test.tsx"]),
  }),
  // Tests of what a browser itself enforces, in Chromium, Firefox and WebKit. Vitest runs
  // them and they open the three browsers through Playwright's library, so they leave no
  // report, screenshot or trace, and the browser suite above stays a Chromium suite.
  engines: Object.freeze({
    runner: "vitest",
    script: "test:engines",
    include: Object.freeze(["**/*.engines.test.ts"]),
    exclude: Object.freeze([...IGNORED]),
  }),
});

/** A file name that looks like a test to Vitest or Playwright, whatever its class. */
export const LOOKS_LIKE_A_TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;

function toRegExp(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    if (glob.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 2;
    } else if (glob.startsWith("/**", i) && i + 3 === glob.length) {
      source += "(?:/.*)?";
      i += 2;
    } else if (glob[i] === "*") {
      source += "[^/]*";
    } else {
      source += glob[i].replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** True when `file` (relative to its package, with "/" separators) belongs to the class. */
export function inClass(testClass, file) {
  const matches = (glob) => toRegExp(glob).test(file);
  return testClass.include.some(matches) && !testClass.exclude.some(matches);
}

/** True when `file`, a browser test, publishes its artefacts; every other browser test is sealed. */
export function publishes(file) {
  const publish = TEST_CLASSES.browser.publish;
  return inClass(TEST_CLASSES.browser, file) && publish.some((glob) => toRegExp(glob).test(file));
}

/** Names of the classes that include `file`. */
export function classesOf(file) {
  return Object.entries(TEST_CLASSES)
    .filter(([, testClass]) => inClass(testClass, file))
    .map(([name]) => name);
}

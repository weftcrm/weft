// SPDX-License-Identifier: AGPL-3.0-only
// The browser tests whose artefacts CI publishes, approved one by one, each with
// every module it may load. A browser test publishes its report, screenshots
// and traces only when its file is named *.public.browser.test.ts (`publish` in
// scripts/test-classes.mjs); scripts/check-test-scripts.mjs refuses such a file
// unless it is listed here, and refuses any module it loads, directly or
// through another module, that is not listed with it: a package by its name, a
// file of the repository by its path from the root. Every local module listed
// is checked in turn, for what it loads and for signs of handling a credential.
// A test that may meet a credential is sealed instead: drop ".public" from its
// name. Changes here need the owner's review (see .github/CODEOWNERS).
export const PUBLIC_BROWSER_TESTS = Object.freeze({
  // The S05 smoke test: the home page in Italian, with no sign-in.
  "apps/web/test/browser/home.public.browser.test.ts": Object.freeze(["@playwright/test"]),
});

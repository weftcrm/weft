// SPDX-License-Identifier: AGPL-3.0-only
// The terminal reporter of a sealed browser run (scripts/playwright.config.mjs):
// it prints nothing. Playwright adds a terminal reporter of its own when none
// is configured, and that one prints a failed test's text attachments, its
// output and its source into the log. This one says it owns the terminal, so
// Playwright adds none; scripts/run-tests.mjs prints each sealed test's title,
// outcome and error messages from the JSON report instead.
export default class SilentReporter {
  printsToStdio() {
    return true;
  }
}

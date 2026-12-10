// SPDX-License-Identifier: AGPL-3.0-only
// Browser assertions that print no credential when they fail. Playwright's own
// `expect(page).toHaveURL()` prints the address the page is at, query included,
// and `expect(errors).toEqual([])` prints every error the page threw: either
// can carry a ticket, a code or a token a faulty page put there. These hand the
// matcher only a boolean or a count, with a label made of the expectation
// alone. diagnostics.browser.test.ts fails each of them on purpose with
// sentinel values and checks what the error would print.
import { expect, type Page } from "@playwright/test";

/**
 * Waits until the page's address matches `pattern` (by default up to the
 * timeout of expect), comparing it here: on failure the matcher prints the
 * pattern and "false", never the address.
 */
export async function expectAt(
  page: Page,
  pattern: RegExp,
  options: { timeout?: number } = {},
): Promise<void> {
  await expect
    .poll(() => pattern.test(page.url()), { message: `the page is at ${pattern}`, ...options })
    .toBe(true);
}

/** The errors a page throws, counted: their messages are never kept. */
export function pageErrors(page: Page): { count: number } {
  const errors = { count: 0 };
  page.on("pageerror", () => {
    errors.count++;
  });
  return errors;
}

/** Asserts that the page threw no error: the matcher sees the count only. */
export function expectNoPageErrors(errors: { count: number }): void {
  expect(errors.count, "errors the page threw").toBe(0);
}

// SPDX-License-Identifier: AGPL-3.0-only
import type { Page } from "@playwright/test";

/**
 * Refreshes the page from the server as Next.js does, waits until its router has written the address
 * again, and says whether that address has a fragment. It never gives the fragment, which can be a
 * private code.
 */
export async function fragmentAfterRefresh(page: Page): Promise<boolean> {
  await page.evaluate(() => {
    // The router replaces the whole state when it writes, so the mark goes away with it.
    History.prototype.replaceState.call(history, { ...history.state, seen: true }, "");
    (window as unknown as { next: { router: { refresh(): void } } }).next.router.refresh();
  });
  await page.waitForFunction(() => history.state?.seen !== true);
  return page.evaluate(() => location.hash !== "");
}

// SPDX-License-Identifier: AGPL-3.0-only
// The browser assertions of safe-expect.ts print neither the address a page is
// at nor what the page threw when they fail: checked on a page at an
// unexpected address whose query holds sentinel credentials, and that throws an
// error whose message holds them. The same checks in Playwright's own form
// (`expect(page).toHaveURL()`, `expect(errors).toEqual([])`) print the
// sentinels: the form the browser tests avoid. A sealed test (it meets
// credential-shaped values), so run-tests.mjs keeps nothing of it.
import { expect, type Page, test } from "@playwright/test";
import { expectAt, expectNoPageErrors, pageErrors } from "./safe-expect";

/** Made up for this test: shaped like the real thing, valid nowhere. */
const SENTINEL = Object.freeze({
  ticket: "c2VudGluZWwtZGlhZ25vc3RpY3MtdGlja2V0LXZhbHVl",
  code: "SNTL-DIAG-QUER-YCOD",
  thrown: "SentinelThrownTokenAbcdefghijklmnop",
});
const ALL = Object.values(SENTINEL);

/** A page at an address of its own, with sentinels in the query, that throws one. */
async function strayPage(page: Page): Promise<void> {
  await page.route("http://weft.invalid/**", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><h1>Elsewhere</h1><script>throw new Error(${JSON.stringify(SENTINEL.thrown)})</script>`,
    }),
  );
  await page.goto(
    `http://weft.invalid/two-factor/elsewhere?ticket=${SENTINEL.ticket}&code=${SENTINEL.code}`,
  );
}

/** Everything a failed assertion carries that a reporter may print, or throws when it passes. */
async function printedBy(run: () => Promise<void> | void): Promise<string> {
  try {
    await run();
  } catch (error) {
    const fields = error as { stack?: string; matcherResult?: unknown };
    return [String(error), fields.stack ?? "", JSON.stringify(fields.matcherResult ?? null)].join(
      "\n",
    );
  }
  throw new Error("the assertion was expected to fail");
}

/** How many of the sentinels `printed` holds, in any case or percent-encoded. */
const leaked = (printed: string) =>
  ALL.filter((value) =>
    [value, encodeURIComponent(value)].some((form) =>
      printed.toUpperCase().includes(form.toUpperCase()),
    ),
  ).length;

test.describe("browser assertions that can meet a credential", () => {
  test("print neither the address nor the page's errors when the page is elsewhere and throws", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    const messages: string[] = [];
    page.on("pageerror", (error) => messages.push(error.message));
    await strayPage(page);
    await expect.poll(() => errors.count, { message: "the page threw" }).toBe(1);

    const safe = [
      await printedBy(() => expectAt(page, /\/two-factor$/, { timeout: 500 })),
      await printedBy(() => expectNoPageErrors(errors)),
    ];
    for (const output of safe) expect(leaked(output), "sentinels a failing check printed").toBe(0);
    expect(safe[0]?.includes("the page is at /\\/two-factor$/"), "the label").toBe(true);

    // Playwright's own forms print them.
    const naive = [
      await printedBy(() => expect(page).toHaveURL(/\/two-factor$/, { timeout: 500 })),
      await printedBy(() => expect(messages).toEqual([])),
    ];
    expect(
      naive.map((output) => leaked(output) > 0),
      "the naive forms print sentinels",
    ).toEqual([true, true]);
  });
});

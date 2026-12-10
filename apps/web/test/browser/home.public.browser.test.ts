// SPDX-License-Identifier: AGPL-3.0-only
// The browser smoke test: a real Chromium opens the home page of the built app,
// as a person would, with the browser set to Italian. `pnpm test:browser` runs
// it against `next start` (the "serve:browser" script), and CI keeps its
// screenshot and trace as an artefact: the file publishes (*.public.browser.test.ts),
// so it may handle no credential (scripts/check-test-scripts.mjs).
import { expect, test } from "@playwright/test";

test.describe("home page in a real browser", () => {
  test.use({ locale: "it-IT" });

  test("opens in Italian with the main menu", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

    const response = await page.goto("/");
    expect(response?.status()).toBe(200);
    await expect(page).toHaveTitle("Weft");
    await expect(page.locator("html")).toHaveAttribute("lang", "it");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Ti diamo il benvenuto in Weft",
    );
    const menu = page.getByRole("navigation", { name: "Menu principale" });
    await expect(menu.getByRole("link")).toHaveText(["Contatti", "Agenda", "Impostazioni"]);
    expect(errors).toEqual([]);
  });
});

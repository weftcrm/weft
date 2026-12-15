// SPDX-License-Identifier: AGPL-3.0-only
// The browser smoke test: a real Chromium opens the home page of the built app,
// as a person would, with the browser set to Italian. `pnpm test:browser` runs
// it against `next start` (the "serve:browser" script), and CI keeps its
// screenshot and trace as an artefact: the file publishes (*.public.browser.test.ts),
// so it may handle no credential (scripts/check-test-scripts.mjs).
import { expect, test } from "@playwright/test";

test.describe("home page in a real browser", () => {
  test.use({ locale: "it-IT" });

  test("the rail weaves once, leaving the menu and shortcuts in place", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/");
    await page.evaluate(() => document.fonts.ready);
    const gap = page.locator(".shell__threads");
    const weave = gap.locator(".loom--rail");
    const help = page.locator(".shell__help");
    await expect(gap).toHaveAttribute("aria-hidden", "true");
    await expect(weave).toHaveCSS("pointer-events", "none");
    await expect(weave).toBeInViewport({ ratio: 1 });
    const menu = await page.getByRole("navigation").boundingBox();
    const crossing = await weave.boundingBox();
    const before = await help.boundingBox();
    if (!menu || !crossing || !before) throw new Error("Missing rail content");
    expect(crossing.y).toBeGreaterThan(menu.y + menu.height);
    expect(crossing.y + crossing.height).toBeLessThan(before.y);
    const sequence = await weave.locator("span").evaluateAll((layers) =>
      layers.map((layer) => {
        const style = getComputedStyle(layer);
        return [
          style.maskImage !== "none",
          style.animationName,
          style.animationDelay,
          style.animationDuration,
          style.animationIterationCount,
        ];
      }),
    );
    expect(sequence).toEqual([
      [true, "weave-in", "0s", "0.5s", "1"],
      [true, "weft-in", "0.12s", "0.86s", "1"],
      [true, "draw-in", "0.53s", "0.67s", "1"],
    ]);
    await expect
      .poll(() => weave.evaluate((el) => el.getAnimations({ subtree: true }).length))
      .toBe(0);
    expect(await help.boundingBox()).toEqual(before);
  });

  test("the finished weave yields to controls when the rail has no room", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    const weave = page.locator(".loom--rail");
    await expect(weave).toBeVisible();
    for (const layer of await weave.locator("span").all()) {
      await expect(layer).toHaveCSS("animation-name", "none");
      await expect(layer).toHaveCSS("clip-path", "none");
    }
    const compact = page.getByRole("button", { name: "Navigazione compatta" });
    await compact.press("Space");
    await expect(weave).toBeHidden();
    await compact.press("Enter");
    await expect(weave).toBeVisible();
    for (const [width, height] of [
      [1280, 480],
      [768, 1024],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect(weave).toBeHidden();
      await expect(page.getByRole("navigation")).toBeInViewport();
      await expect(page.locator(".shell__help")).toBeInViewport();
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(weave).toBeVisible();
    await page.emulateMedia({ forcedColors: "active" });
    await expect(weave).toBeHidden();
  });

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

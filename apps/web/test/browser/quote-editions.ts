// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Page } from "@playwright/test";
import { expectAccessible } from "./a11y";
import { expectAt } from "./safe-expect";

const path = "/vendite/editions";

export async function reviewEditions(admin: Page, seller: Page, configure: () => Promise<void>) {
  await seller.goto("/vendite");
  await expect(seller.locator(`a[href="${path}"]`)).toHaveCount(0);
  expect((await seller.goto(path))?.status()).toBe(404);
  await admin.goto("/vendite");
  await admin.locator(`a[href="${path}"]`).press("Enter");
  await expect(admin.getByText(/Nessun tipo di riga/)).toBeVisible();
  await expect(admin.locator("[data-edition] strong")).toHaveText([
    "Approvazione non richiesta",
    "Approvazione non richiesta",
  ]);
  await admin.locator('[data-edition="it"] a').press("Enter");
  await expect(admin.locator("#review")).toBeVisible();
  await expect(admin.locator("main form")).toHaveCount(0);
  await configure();
  await admin.goto("/vendite/print");
  const save = async (text: string) => {
    await admin.locator('[name="terms"]').fill(text);
    await admin.locator('main button[type="submit"]').click();
    await expect(admin.locator("[data-print-settings-saved]")).toBeVisible();
    await admin.reload();
    await expect(admin.locator('[name="terms"]')).toHaveValue(text);
  };
  await admin.locator('[name="termsVersion"]').fill("C1");
  await admin.locator('[name="privacyVersion"]').fill("P1");
  await admin.locator('[name="privacy"]').fill("Dati per il preventivo");
  await save("Validità 14 giorni");
  const browser = admin.context().browser();
  if (!browser) throw new Error("Missing browser");
  const options = {
    baseURL: new URL(admin.url()).origin,
    storageState: await admin.context().storageState(),
  };
  const review = await browser.newPage({ ...options, locale: "it-IT" });
  const phone = await browser.newPage({ ...options, locale: "en-US", hasTouch: true });
  try {
    await review.goto(path);
    await expect(review.locator('[data-edition="en"]')).toContainText("Incompleta");
    await review.locator('[data-edition="en"] a').press("Enter");
    await expect(review.locator("#review form")).toHaveCount(0);
    await expect(review.locator("#review")).not.toContainText("Validità");
    const open = review.locator('[data-edition="it"] a');
    await open.press("Enter");
    const check = review.locator("#review input[type=checkbox]");
    const submit = review.locator("#review button");
    await expect(review.locator("#review")).toContainText("Validità 14 giorni");
    await check.press("Space");
    // Same version label, changed text and no approval to withdraw.
    await save("Validità 21 giorni");
    await submit.press("Enter");
    await expectAt(review, /notice=changed/);
    await expect(review.locator("main [role=alert]")).toContainText("Decisione non applicata");
    await open.press("Enter");
    await expect(check).not.toBeChecked();
    await expect(review.locator("#review")).toContainText("Validità 21 giorni");
    await check.press("Space");
    await review.keyboard.press("Tab");
    await review.keyboard.press("Tab");
    await expect(submit).toBeFocused();
    await review.keyboard.press("Enter");
    await expectAt(review, /updated=it/);
    await expect(review.locator('[data-edition="it"] strong')).toHaveText("Approvata");
    await open.press("Enter");
    await check.press("Space");
    await phone.goto(path);
    for (const width of [320, 390]) {
      await phone.setViewportSize({ width, height: 740 });
      await phone.locator('[data-edition="it"] a').tap();
      const area = phone.locator("#review");
      await expect(area.getByRole("button")).toHaveText(
        width === 320 ? "Revoke approval · Italian" : "Approve · Italian",
      );
      if (width === 320) {
        await expect(area).toContainText("signed originals");
        await expectAccessible(phone, "revoking a quote edition");
      }
      expect(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await area.getByRole("checkbox").tap();
      await area.getByRole("button").tap();
      await expectAt(phone, /updated=it/);
      await expect(phone.locator('[data-edition="it"] strong')).toHaveText(
        width === 320 ? "Awaiting approval" : "Approved",
      );
    }
    // Same strings, but the ID is new. An open revoke must not remove it.
    await submit.press("Enter");
    await expectAt(review, /notice=changed/);
    await expect(review.locator('[data-edition="it"] strong')).toHaveText("Approvata");
  } finally {
    await Promise.all([review.close(), phone.close()]);
  }
}

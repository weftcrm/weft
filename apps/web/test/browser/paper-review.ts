// SPDX-License-Identifier: AGPL-3.0-only
import { expect, type Page } from "@playwright/test";

const review = (page: Page) => page.locator("#accept-sheet");
const button = (page: Page, name: string | RegExp) =>
  review(page).getByRole("button", { name, exact: typeof name === "string" });
export const scanFile = (page: Page, buffer: Buffer) =>
  page
    .locator("#signed-sheet")
    .setInputFiles({ name: "signed.pdf", mimeType: "application/pdf", buffer });

export async function compareAll(page: Page, touch = false) {
  const area = review(page);
  const next = button(page, /Confermo e (avanzo|riepilogo)/);
  for (let n = 1; n <= 500; n++) {
    await expect(area.getByText(new RegExp(`^Pagina ${n} di `))).toBeVisible();
    await expect(area.locator("figure img")).toHaveCount(2);
    await expect(next).toBeEnabled();
    const last = await next.innerText();
    if (touch) await next.tap();
    else await next.press("Enter");
    if (last.includes("riepilogo")) break;
  }
  await expect(area.getByRole("heading", { name: "Riepilogo" })).toBeFocused();
  const confirm = area.getByRole("checkbox");
  await expect(confirm).not.toBeChecked();
  const accept = button(page, "Segna come accettato");
  await expect(accept).toBeDisabled();
  if (touch) await confirm.tap();
  else await confirm.press("Space");
  await expect(accept).toBeEnabled();
}

export async function reviewOnPhone(page: Page, signed: Buffer) {
  const area = review(page);
  const print = page.locator("#prints").getByRole("radio").first();
  await print.tap();
  await scanFile(page, signed);
  const zoom = button(page, "Ingrandisci");
  await expect(zoom).toBeEnabled();
  expect(await area.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await zoom.tap();
  const dialog = page.getByRole("dialog", { name: "Ingrandisci" });
  await dialog.getByRole("button", { name: "Zoom +" }).tap();
  const viewport = dialog.locator(".paper-review__viewport");
  await viewport.evaluate((el) => el.scrollTo(120, 180));
  await dialog.getByRole("button", { name: "Scansione" }).tap();
  expect(await viewport.evaluate((el) => [el.scrollLeft, el.scrollTop])).toEqual([120, 180]);
  await dialog.getByRole("button", { name: "Chiudi" }).tap();
  await button(page, "Ho un dubbio").tap();
  await expect(area.getByRole("alert")).toBeVisible();
  await expect(area.getByRole("checkbox")).toHaveCount(0);
  await scanFile(page, signed);
  await compareAll(page, true);
  await button(page, "Torna al confronto").tap();
  await expect(zoom).toBeEnabled();
  await button(page, "Non corrisponde").tap();
  await expect(area.getByRole("alert")).toBeVisible();
  await expect(area.getByRole("checkbox")).toHaveCount(0);
}

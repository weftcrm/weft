// SPDX-License-Identifier: AGPL-3.0-only
// What the browser tests of Weft's two plugin pages share to set and to read the look.
import type { Locator, Page } from "@playwright/test";
import {
  type AppearanceMode,
  type PersonActor,
  readAppearance,
  setCompanyTheme,
  setPersonAppearance,
} from "@weft/core";
import type { CompanyTheme } from "@weft/theme";
import type pg from "pg";

/** Sets the look that the owner chooses, and the mode that the person chooses. */
export async function paint(
  pool: pg.Pool,
  company: string,
  owner: PersonActor,
  person: PersonActor,
  theme: CompanyTheme,
  mode: AppearanceMode,
) {
  const { themeRevision } = await readAppearance(pool, company, owner);
  await setCompanyTheme(pool, company, owner, { ...theme, expectedRevision: themeRevision });
  await setPersonAppearance(pool, company, person, { mode, singleKey: true });
}

/**
 * The page asks Weft again, and so learns the new look. It has one question open at a time and
 * forgets an event that comes meanwhile, so the event is repeated for a few seconds.
 */
export const follow = (page: Page) =>
  page.evaluate(() => {
    for (let second = 0; second < 5; second++)
      setTimeout(() => dispatchEvent(new Event("online")), second * 1_000);
  });

/** What the browser made of the look, in a page or in a frame. */
export const worn = (item: Locator) =>
  item.evaluate((element) => {
    const root = getComputedStyle(document.documentElement);
    const names = Array.from(document.documentElement.style).filter((n) => n.startsWith("--"));
    const own = getComputedStyle(element);
    return {
      vars: Object.fromEntries(names.map((name) => [name, root.getPropertyValue(name).trim()])),
      color: own.color,
      background: own.backgroundColor,
      size: own.fontSize,
      family: own.fontFamily,
      scheme: root.colorScheme,
      faces: [...document.fonts].map(({ family, status }) => `${family} ${status}`),
    };
  });

export const rgb = (hex: string) =>
  `rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;

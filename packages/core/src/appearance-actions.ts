// SPDX-License-Identifier: AGPL-3.0-only
// The action of the company theme (slice S24b). A person whose role updates
// the theme (the ready owner) applies a theme; the fact keeps the theme it
// replaced, so the inverse is this same action, undone through the record
// history of S19 while the theme is still the one the change applied.
import { companyTheme } from "@weft/theme";
import type { ActionDef } from "./actions.ts";

export const COMPANY_THEME_CHANGED = "core.company_theme.changed";
export const COMPANY_THEME_CHANGED_REF = `${COMPANY_THEME_CHANGED}@1`;

/** The input of core.company_theme.changed@1, as packages/theme writes a theme. */
export interface CompanyThemeInput {
  readonly accent: string;
  readonly label: string;
  readonly font: string;
  readonly size: string;
  readonly radius: number;
}

/** The body kept with the fact: the theme it replaced, [accent, label, font, size, radius]. */
export interface ReplacedTheme {
  readonly previous: readonly string[];
}

const COMPANY_THEME_EDITED: ActionDef<CompanyThemeInput> = {
  id: COMPANY_THEME_CHANGED,
  version: 1,
  target: "company_theme",
  allow: {
    system: [],
    grant: {
      resource: "company_theme",
      operation: "update",
      fields: ["accent", "label", "font", "size", "radius"],
    },
  },
  undo: { kind: "inverse", action: COMPANY_THEME_CHANGED_REF },
  content: { keepDays: 365 },
  statements: {
    set_theme: "select weft.company_theme_set($1, $2, $3, $4, $5, $6) as previous",
  },
  async run(data, call) {
    // The same rule as the form and the database: an input that is not a
    // theme, or whose colour fails the validator, never reaches the write.
    const theme = companyTheme(call.input);
    const set = await data.run<{ previous: string[] }>("set_theme", [
      call.callId,
      theme.accent,
      theme.label,
      theme.font,
      theme.size,
      theme.radius,
    ]);
    const replaced: ReplacedTheme = { previous: set.rows[0]?.previous ?? [] };
    return { content: replaced };
  },
};

export const APPEARANCE_ACTIONS = Object.freeze([COMPANY_THEME_EDITED]);

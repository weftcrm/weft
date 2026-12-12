// SPDX-License-Identifier: AGPL-3.0-only
// The action of the company theme (slice S24b). A person whose role updates
// the theme (the ready owner) applies a theme, made from the revision of the
// theme it was edited from; the fact keeps the theme it replaced and the one
// it applied, so the inverse is this same action, undone through the record
// history of S19 while the theme is still the one the change applied.
import { companyTheme } from "@weft/theme";
import type { ActionDef } from "./actions.ts";

export const COMPANY_THEME_CHANGED = "core.company_theme.changed";
export const COMPANY_THEME_CHANGED_REF = `${COMPANY_THEME_CHANGED}@1`;

/** The input of core.company_theme.changed@1, as packages/theme writes a theme. */
export interface CompanyThemeInput {
  /**
   * The revision of the theme the change was made from; null while the
   * company has no theme of its own. A theme changed since refuses the write.
   */
  readonly expectedRevision: string | null;
  readonly accent: string;
  readonly label: string;
  readonly font: string;
  readonly size: string;
  readonly radius: number;
}

/**
 * The body kept with the fact: the theme it replaced, then the theme the
 * write stored, read back from the row, as [accent, label, font, size,
 * radius, accent, label, font, size, radius]. The key is the one every change
 * of the team keeps its body under.
 */
export interface ThemeChange {
  readonly previous: readonly string[];
}

const REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A revision as the database takes it; anything else is no revision. */
function revisionOf(value: unknown): string | null {
  return typeof value === "string" && REVISION.test(value) ? value.toLowerCase() : null;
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
    set_theme: "select weft.company_theme_set($1, $2, $3, $4, $5, $6, $7) as previous",
  },
  async run(data, call) {
    // The same rule as the form and the database: an input that is not a
    // theme, or whose colour fails the validator, never reaches the write.
    const theme = companyTheme(call.input);
    const set = await data.run<{ previous: string[] | null }>("set_theme", [
      call.callId,
      revisionOf(call.input.expectedRevision),
      theme.accent,
      theme.label,
      theme.font,
      theme.size,
      theme.radius,
    ]);
    const content: ThemeChange = { previous: set.rows[0]?.previous ?? [] };
    return { content };
  },
};

export const APPEARANCE_ACTIONS = Object.freeze([COMPANY_THEME_EDITED]);

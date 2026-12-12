// SPDX-License-Identifier: AGPL-3.0-only
// Appearance (slice S24b): the company theme, which only a person whose role
// updates it changes, and each person's own mode (light, dark, system) and
// single-key shortcut switch, which only that person changes. Every write
// boundary applies the same rule: packages/theme here and in the form, and the
// database's copy of the validator in weft.company_theme_set and the check
// constraint of weft.company_themes (migration 0029).
import {
  type CompanyTheme,
  companyTheme,
  DEFAULT_THEME,
  type FontKey,
  type LabelKey,
  type SizeKey,
  ThemeInputError,
} from "@weft/theme";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { COMPANY_THEME_CHANGED_REF } from "./appearance-actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { performAction } from "./core-actions.ts";

/** A person's choice of colours: light, dark, or system (prefers-color-scheme). */
export const APPEARANCE_MODES = Object.freeze(["light", "dark", "system"] as const);
export type AppearanceMode = (typeof APPEARANCE_MODES)[number];

export function isAppearanceMode(value: unknown): value is AppearanceMode {
  return typeof value === "string" && (APPEARANCE_MODES as readonly string[]).includes(value);
}

/** What every page needs to draw itself for a person. */
export interface Appearance {
  readonly theme: CompanyTheme;
  /**
   * The revision of the company theme; null while the company has no theme of
   * its own. A change names the revision it was made from.
   */
  readonly themeRevision: string | null;
  readonly mode: AppearanceMode;
  /** Single-key shortcuts (G C, /, ?) on; modifier shortcuts are always on. */
  readonly singleKey: boolean;
  /** Whether the person may change the company theme (every change is checked again). */
  readonly canChangeTheme: boolean;
}

/** The appearance of a person before migration 0030, or without a session. */
export const DEFAULT_APPEARANCE: Appearance = Object.freeze({
  theme: DEFAULT_THEME,
  themeRevision: null,
  mode: "system",
  singleKey: true,
  canChangeTheme: false,
});

/** A personal choice that is not one: the mode or the switch. */
export class AppearanceInputError extends Error {
  readonly field: "mode" | "singleKey";

  constructor(field: "mode" | "singleKey") {
    super(`invalid appearance: ${field}`);
    this.name = "AppearanceInputError";
    this.field = field;
  }
}

/**
 * A change of the company theme made from a revision that is no longer the
 * theme's: someone changed it in the meantime. Nothing was written; the
 * person sees the theme as it is now before changing it again.
 */
export class CompanyThemeStaleError extends Error {
  constructor() {
    super("the company theme changed after this change was made from it");
    this.name = "CompanyThemeStaleError";
  }
}

/**
 * A change of the company theme that is not allowed: the person's roles do
 * not update the theme. A target that is not the person's company answers
 * the same.
 */
export class CompanyThemeDeniedError extends Error {
  constructor() {
    super("the company theme may not be changed by this person");
    this.name = "CompanyThemeDeniedError";
  }
}

function code(error: unknown): unknown {
  return typeof error === "object" && error !== null
    ? (error as { code?: unknown }).code
    : undefined;
}

/**
 * Whether this database answers the appearance functions to this
 * connection's role. False before migration 0030 granted them, so an app
 * started during an upgrade draws the ready theme instead of an error.
 */
export async function appearanceAvailable(pool: pg.Pool, companyId: string): Promise<boolean> {
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ ready: boolean }>(
      `select coalesce(pg_catalog.has_function_privilege(
         pg_catalog.to_regprocedure('weft.appearance_for()'), 'EXECUTE'
       ), false) as ready`,
    );
    return result.rows[0]?.ready === true;
  }).catch(() => false);
}

interface StoredAppearance {
  theme: { accent: string; label: string; font: string; size: string; radius: number };
  revision: string | null;
  mode: string;
  singleKey: boolean;
  canChangeTheme: boolean;
}

/** The person's appearance, as weft.appearance_for() answers it. */
export async function readAppearance(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<Appearance> {
  const stored = await asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ appearance: StoredAppearance }>(
      "select weft.appearance_for() as appearance",
    );
    return result.rows[0]?.appearance;
  });
  if (stored === undefined) throw new Error("weft.appearance_for() answered nothing");
  return Object.freeze({
    // The database refuses an invalid theme; reading one back would be a bug.
    theme: companyTheme(stored.theme),
    themeRevision: typeof stored.revision === "string" ? stored.revision : null,
    mode: isAppearanceMode(stored.mode) ? stored.mode : "system",
    singleKey: stored.singleKey !== false,
    canChangeTheme: stored.canChangeTheme === true,
  });
}

/**
 * Saves the person's own mode and shortcut switch. The person is the proved
 * session: there is no way to name someone else.
 */
export async function setPersonAppearance(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  values: { mode: unknown; singleKey: unknown },
): Promise<void> {
  if (!isAppearanceMode(values.mode)) throw new AppearanceInputError("mode");
  if (typeof values.singleKey !== "boolean") throw new AppearanceInputError("singleKey");
  try {
    await asViewer(pool, companyId, viewer, (client) =>
      client.query("select weft.person_appearance_set($1, $2)", [values.mode, values.singleKey]),
    );
  } catch (error) {
    if (code(error) === "22023") throw new AppearanceInputError("mode");
    throw error;
  }
}

/** The settings of a theme as an untrusted form gives them. */
export interface CompanyThemeValues {
  /** The revision of the theme the change was made from (Appearance.themeRevision). */
  readonly expectedRevision: unknown;
  readonly accent: unknown;
  readonly label: unknown;
  readonly font: unknown;
  readonly size: unknown;
  readonly radius: unknown;
}

/**
 * `actor` applies a theme to their company, through the audited action
 * core.company_theme.changed@1, made from revision `expectedRevision` of the
 * theme. A malformed setting or a colour that fails the validator is a
 * ThemeInputError, here or from the database (22023, 23514); a person whose
 * roles do not update the theme gets CompanyThemeDeniedError; a theme changed
 * since that revision gets CompanyThemeStaleError (WFT01, checked under the
 * team's lock). Answers the theme now applied.
 */
export async function setCompanyTheme(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  values: CompanyThemeValues,
): Promise<CompanyTheme> {
  let theme: CompanyTheme;
  try {
    theme = companyTheme(values);
  } catch (error) {
    // A person whose roles do not update the theme gets the same answer
    // whatever they send: the right is checked before the settings are named.
    if (error instanceof ThemeInputError) await requireThemeRight(pool, companyId, actor);
    throw error;
  }
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: COMPANY_THEME_CHANGED_REF,
      target: { kind: "company_theme", id: companyId },
      input: {
        expectedRevision:
          typeof values.expectedRevision === "string" && values.expectedRevision !== ""
            ? values.expectedRevision
            : null,
        accent: theme.accent,
        label: theme.label as LabelKey,
        font: theme.font as FontKey,
        size: theme.size as SizeKey,
        radius: theme.radius,
      },
    });
  } catch (error) {
    throw themeRefusal(error);
  }
  return theme;
}

/**
 * Refuses, as CompanyThemeDeniedError, a person whose roles do not update the
 * theme. Only a first answer for a malformed theme: the database checks the
 * right again inside the action, under its lock.
 */
async function requireThemeRight(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<void> {
  const appearance = await readAppearance(pool, companyId, actor);
  if (!appearance.canChangeTheme) throw new CompanyThemeDeniedError();
}

/** The controlled answer to every refusal a person can cause. */
function themeRefusal(error: unknown): unknown {
  if (error instanceof ActionDeniedError) return new CompanyThemeDeniedError();
  if (error instanceof ActionFailedError) {
    const cause = error.cause;
    if (cause instanceof ThemeInputError) return cause;
    const sqlstate = code(cause);
    if (sqlstate === "42501") return new CompanyThemeDeniedError();
    if (sqlstate === "WFT01") return new CompanyThemeStaleError();
    if (sqlstate === "23514") return new ThemeInputError("contrast");
    if (sqlstate === "22023") return new ThemeInputError("accent");
  }
  return error;
}

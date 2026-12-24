// SPDX-License-Identifier: AGPL-3.0-only
import { isPluginId } from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer, ViewerMismatchError } from "./contacts.ts";
import { INTEGRITY_UNAVAILABLE } from "./plugin-integrity/index.ts";
import {
  installationSettings,
  loadPrivatePlugin,
  type PluginScreen,
  type PrivatePluginOptions,
} from "./plugins.ts";

export interface LivePluginScreen {
  readonly status: "ok";
  readonly screen: PluginScreen;
  /** The package the files come from. A page keeps it, so a newer package is noticed. */
  readonly packageDigest: string;
}
export type ScreenRefusal =
  /** This person can start no operation of a plugin. Nothing was read about the plugin. */
  | "permission_lost"
  /** No such screen in the live package. */
  | "missing"
  | "plugin_disabled"
  | "plugin_invalid"
  | "plugin_updated"
  /** Nothing was decided. The same question can be asked again. */
  | "unavailable";
export type ScreenAnswer = LivePluginScreen | { readonly status: ScreenRefusal };

export interface PluginScreenRequest {
  readonly pluginId: string;
  readonly screen: string;
  /** The package the page was opened with. */
  readonly packageDigest?: string;
}

/**
 * What the database asks before any operation of a plugin (`weft.interactive_issue`), without the
 * contact: an active person with a full web session and a right to read contacts, in a copy that
 * is not under review. The contact is not known here, and the publisher's script could read it in
 * its own address. The page that opens the screen and each call ask about that one contact.
 */
async function mayStartOperations(business: pg.Pool, companyId: string, person: PersonActor) {
  if (person.credential.kind !== "web") return false;
  try {
    return await asViewer(business, companyId, person, async (client) => {
      const { rows } = await client.query<{ may: boolean }>(
        `select coalesce(obj_description(to_regnamespace('weft_meta'),'pg_namespace'),'open')='open'
            and exists(select from weft.my_bundles()
              where resource='contact' and operation='read' and cardinality(fields)>0) as may`,
      );
      return rows[0]?.may === true;
    });
  } catch (error) {
    if (
      error instanceof ViewerMismatchError ||
      (error as { code?: string } | null)?.code === "42501"
    )
      return false;
    throw error;
  }
}

/**
 * The files of one screen, for a person who may start its operations. Each operation that a screen
 * names is an interactive one of the same signed card, so one rule covers them all. The person
 * comes first: a refused one learns nothing about the plugin, not even from the time it takes.
 */
export async function readPluginScreenAs(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  person: PersonActor,
  request: PluginScreenRequest,
  options: PrivatePluginOptions = {},
): Promise<ScreenAnswer> {
  if (!(await mayStartOperations(business, companyId, person)))
    return { status: "permission_lost" };
  return readPluginScreen(jobs, companyId, request, options);
}

/**
 * Of these screens, the plugins with one whose files cannot be read or checked now. For the owner:
 * the person who opens such a screen is told nothing.
 */
export async function pluginsWithUnreadableScreens(
  jobs: pg.Pool,
  companyId: string,
  declared: Readonly<Record<string, readonly string[]>>,
  options: PrivatePluginOptions = {},
): Promise<readonly string[]> {
  const found: string[] = [];
  for (const [pluginId, screens] of Object.entries(declared))
    for (const screen of screens) {
      const { status } = await readPluginScreen(jobs, companyId, { pluginId, screen }, options);
      if (status !== "unavailable") continue;
      found.push(pluginId);
      break;
    }
  return found;
}

/** The files of one screen of a live package. It asks nothing about a person or a contact. */
export async function readPluginScreen(
  jobs: pg.Pool,
  companyId: string,
  request: PluginScreenRequest,
  options: PrivatePluginOptions = {},
): Promise<ScreenAnswer> {
  const { pluginId, screen: id, packageDigest } = request;
  if (!isPluginId(pluginId) || !id) return { status: "missing" };
  const { trust, store } = await installationSettings(options);
  const pkg = await loadPrivatePlugin(jobs, companyId, pluginId, null, {
    ...options,
    trust,
    ...(store !== undefined && { store }),
    screen: id,
  });
  if (!pkg) return { status: "plugin_disabled" };
  if (pkg.answer !== "verified")
    return { status: pkg.answer === INTEGRITY_UNAVAILABLE ? "unavailable" : "plugin_invalid" };
  if (packageDigest !== undefined && packageDigest !== pkg.packageDigest)
    return { status: "plugin_updated" };
  if (!pkg.screen) return { status: "missing" };
  return { status: "ok", screen: pkg.screen, packageDigest: pkg.packageDigest };
}

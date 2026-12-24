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
  /** The operations that its card lets this screen ask for. */
  readonly operations: readonly string[];
}
export type ScreenRefusal =
  /** This person can start no operation of this plugin, or it is off. No file was read. */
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
 * The interactive operations of a plugin that the role and the branches of this person allow, also
 * when no contact exists today that the person may read. The database asks the same function before
 * it opens the context of a call (`weft.interactive_issue`). The contact is not known here, and the
 * publisher's script could read it in its own address. The page that opens the screen and each call
 * ask about that one contact.
 */
async function startableOperations(
  business: pg.Pool,
  companyId: string,
  person: PersonActor,
  pluginId: string,
): Promise<readonly string[]> {
  try {
    return await asViewer(business, companyId, person, async (client) => {
      const { rows } = await client.query<{ operations: string[] }>(
        "select weft.interactive_person($1) as operations",
        [pluginId],
      );
      return rows[0]?.operations ?? [];
    });
  } catch (error) {
    if (
      error instanceof ViewerMismatchError ||
      (error as { code?: string } | null)?.code === "42501"
    )
      return [];
    throw error;
  }
}

/**
 * The files of one screen, for a person who may start one of its operations. The person comes
 * before the files: a refused one learns nothing about the plugin, not even from the time it takes.
 */
export async function readPluginScreenAs(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  person: PersonActor,
  request: PluginScreenRequest,
  options: PrivatePluginOptions = {},
): Promise<ScreenAnswer> {
  const startable = isPluginId(request.pluginId)
    ? await startableOperations(business, companyId, person, request.pluginId)
    : [];
  if (startable.length === 0) return { status: "permission_lost" };
  const live = await readPluginScreen(jobs, companyId, request, options);
  if (live.status !== "ok") return live;
  return live.operations.some((operation) => startable.includes(operation))
    ? live
    : { status: "permission_lost" };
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
  const declared = pkg.manifest.screens?.find((screen) => screen.id === id);
  if (!pkg.screen || !declared) return { status: "missing" };
  return {
    status: "ok",
    screen: pkg.screen,
    packageDigest: pkg.packageDigest,
    operations: declared.operations,
  };
}

// SPDX-License-Identifier: AGPL-3.0-only
import { isPluginId, type LineField, type PluginManifest } from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer, hasContact, isRefusal } from "./contacts.ts";
import { mayIssuePluginContext, PluginContextContendedError } from "./plugin-context.ts";
import { INTEGRITY_UNAVAILABLE } from "./plugin-integrity/index.ts";
import { UUID } from "./plugin-runner/protocol.ts";
import {
  installationSettings,
  loadPrivatePlugin,
  type PluginScreen,
  type PrivatePluginOptions,
} from "./plugins.ts";

export interface LivePluginScreen {
  readonly status: "ok";
  readonly screen: PluginScreen;
  readonly publisher: string;
  /** The package the files come from. A page keeps it, so a newer package is noticed. */
  readonly packageDigest: string;
  /** What the screen may ask for, and whether the call may write and so needs a key. */
  readonly operations: Readonly<Record<string, { readonly writes: boolean }>>;
  /** What the screen may propose for a quote: the kinds of line with rules on the signed card. */
  readonly lines: Readonly<Record<string, ScreenLine>>;
  /** How many contacts the signed card lets the screen work on. */
  readonly people: 1 | 2;
}
/** Every field a line can have, with its closed list of values or the ends of its range. */
type LineRules = Readonly<
  Record<string, readonly string[] | { readonly min: number; readonly max: number }>
>;
export interface ScreenLine {
  readonly fields: LineRules;
  readonly parts?: LineRules;
}
export type ScreenRefusal =
  /** This person can start no operation of this plugin, or none on this contact, or it is off. */
  | "permission_lost"
  /** No such screen in the live package. */
  | "missing"
  | "plugin_disabled"
  | "plugin_invalid"
  | "plugin_updated"
  /** Nothing was decided. The same question can be asked again. */
  | "busy"
  | "unavailable";
export type ScreenAnswer = LivePluginScreen | { readonly status: ScreenRefusal };

/** A screen that may be open now, with the answer about the second contact when one was named. */
export type OpenPluginScreen = LivePluginScreen & { readonly second?: "ok" | "permission_lost" };

/** One contact cannot sit in both places. */
export const isOtherContact = (secondId: string, contactId: string) =>
  UUID.test(secondId) && secondId.toLowerCase() !== contactId.toLowerCase();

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
    if (isRefusal(error)) return [];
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
  return Object.keys(live.operations).some((operation) => startable.includes(operation))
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

function operationsOf(manifest: PluginManifest, references: readonly string[]) {
  const operations: Record<string, { writes: boolean }> = {};
  for (const reference of references) {
    const action = manifest.actions.find((a) => `${a.id}@${a.version}` === reference);
    if (action?.interactive) operations[reference] = { writes: action.risk === "internal_write" };
  }
  return operations;
}

const rulesOf = (fields: readonly LineField[]): LineRules =>
  Object.fromEntries(
    fields.map(({ key, values, min = 0, max = 0 }) => [
      key,
      values ? Object.keys(values) : { min, max },
    ]),
  );

function linesOf(manifest: PluginManifest) {
  const lines: Record<string, ScreenLine> = {};
  for (const { key, check } of manifest.data.adds.lineKinds)
    if (check)
      lines[key] = {
        fields: rulesOf(check.fields),
        ...(check.parts && {
          parts: { part: Object.keys(check.parts.names), ...rulesOf(check.parts.fields) },
        }),
      };
  return lines;
}

/** The live package with the settings that may show a screen, also in a published installation. */
async function loadScreens(
  jobs: pg.Pool,
  companyId: string,
  pluginId: string,
  options: PrivatePluginOptions,
  screen?: string,
) {
  const { trust, store } = await installationSettings(options);
  return loadPrivatePlugin(jobs, companyId, pluginId, null, {
    ...options,
    trust,
    ...(store !== undefined && { store }),
    ...(screen !== undefined && { screen }),
  });
}

/**
 * The names of the screens, for the contact tab of a plugin whose code a published installation
 * does not run there. The rest of the tab stays closed.
 */
export async function listPluginScreens(
  jobs: pg.Pool,
  companyId: string,
  pluginId: string,
  options: PrivatePluginOptions = {},
) {
  const pkg = await loadScreens(jobs, companyId, pluginId, options);
  if (pkg?.answer !== "verified" || !pkg.manifest.screens) return null;
  const view = pkg.manifest.ui.find(({ slot }) => slot === "contact.detail.tab");
  return view?.content
    ? {
        title: view.content.title,
        screens: pkg.manifest.screens.map(({ id, title }) => ({ id, title })),
      }
    : null;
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
  const pkg = await loadScreens(jobs, companyId, pluginId, options, id);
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
    publisher: pkg.manifest.publisher,
    packageDigest: pkg.packageDigest,
    operations: operationsOf(pkg.manifest, declared.operations),
    lines: linesOf(pkg.manifest),
    people: declared.people ?? 1,
  };
}

/**
 * Whether this person may have this screen open on this contact now: the rule of an
 * interactive call, without a call. The right on the contact comes first: without it there is one
 * answer, whatever the package, the screen or the plugin. A page asks again while it is open.
 *
 * With `secondId` it also says whether the same person may work on that contact. A no about the
 * second contact is not a no about the screen.
 */
export async function openPluginScreen(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  actor: PersonActor,
  request: PluginScreenRequest & { readonly contactId: string; readonly secondId?: string },
  options: PrivatePluginOptions = {},
): Promise<OpenPluginScreen | { readonly status: ScreenRefusal }> {
  const { contactId, secondId } = request;
  if (!UUID.test(contactId)) return { status: "missing" };
  if (!(await hasContact(business, companyId, actor, contactId)))
    return { status: "permission_lost" };
  const live = await readPluginScreenAs(business, jobs, companyId, actor, request, options);
  if (live.status === "permission_lost") {
    // The plugin can be off. This person may read the contact, so the page says it.
    const found = await readPluginScreen(jobs, companyId, request, options);
    return found.status === "ok" ? live : found;
  }
  if (live.status !== "ok") return live;
  if (secondId !== undefined && (live.people !== 2 || !isOtherContact(secondId, contactId)))
    return { status: "missing" };
  const mayUse = (targetId: string) =>
    mayIssuePluginContext(business, {
      companyId,
      actor,
      pluginId: request.pluginId,
      publisher: live.publisher,
      operation: "core.plugin.records@1",
      targetId,
    });
  try {
    if (!(await mayUse(contactId))) return { status: "permission_lost" };
    if (secondId === undefined) return live;
    const second =
      (await hasContact(business, companyId, actor, secondId)) && (await mayUse(secondId));
    return { ...live, second: second ? "ok" : "permission_lost" };
  } catch (error) {
    if (error instanceof PluginContextContendedError) return { status: "busy" };
    throw error;
  }
}

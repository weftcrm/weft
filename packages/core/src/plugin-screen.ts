// SPDX-License-Identifier: AGPL-3.0-only
import { isPluginId } from "@weft/plugin-manifest";
import type pg from "pg";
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
  /** No such screen in the live package. */
  | "missing"
  | "plugin_disabled"
  | "plugin_invalid"
  | "plugin_updated"
  /** Nothing was decided. The same question can be asked again. */
  | "unavailable";
export type ScreenAnswer = LivePluginScreen | { readonly status: ScreenRefusal };

/** The files of one screen of a live package. It says nothing about a person or a contact. */
export async function readPluginScreen(
  jobs: pg.Pool,
  companyId: string,
  request: {
    readonly pluginId: string;
    readonly screen: string;
    /** The package the page was opened with. */
    readonly packageDigest?: string;
  },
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

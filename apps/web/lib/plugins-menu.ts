// SPDX-License-Identifier: AGPL-3.0-only
// Declarative app.menu entries for enabled plugins (excluding Vendite, which
// owns its dedicated /vendite room). Memoized per request with React cache so
// RootLayout, generateMetadata and PluginMenuPage share one database lookup.
import { isDeepStrictEqual } from "node:util";
import {
  loadOfficialPlugin,
  loadPrivatePlugin,
  logPluginReloadRefusal,
  type PersonActor,
  pluginSlotCards,
} from "@weft/core";
import { isPluginId } from "@weft/plugin-manifest";
import { MENU_SLOTS, type ViewContent } from "@weft/plugin-ui";
import { cache } from "react";
import { viewer } from "../app/contacts/read";
import type { Locale } from "../i18n/locale";
import type { ShellSection } from "../ui/shell";
import { instanceCompanyId } from "./company";
import { businessPool, pluginHostPool } from "./database";
import { logEvent } from "./log";

export const VENDITE_PLUGIN_ID = "com.weft.vendite";
export const MAX_MENU_PLUGINS = 8;

export interface PluginMenuView {
  readonly pluginId: string;
  readonly publisher: string;
  readonly content: ViewContent;
  readonly actionPackage?: string;
  readonly generation?: string;
}

function loadMenuViewsFor(actor: PersonActor) {
  return actor.credential.kind === "web"
    ? cachedMenu(actor.id, actor.credential.session)
    : loadViews(actor);
}
const cachedMenu = cache((id: string, session: string) =>
  loadViews({ kind: "user", id, credential: { kind: "web", session } }),
);
async function loadViews(actor: PersonActor): Promise<readonly PluginMenuView[]> {
  const pool = businessPool();
  const host = pluginHostPool();
  const companyId = instanceCompanyId();
  if (!pool || !host || companyId === undefined) return [];
  const [slot] = MENU_SLOTS;
  const rows = await pluginSlotCards(pool, companyId, actor, slot, (refusal) => {
    logPluginReloadRefusal(
      refusal,
      refusal.code === "unknown_component"
        ? "plugin_slot.unknown_component"
        : "plugin_slot.invalid",
    );
  });
  const candidates = rows.filter(
    ({ plugin_id, declaration }) => plugin_id !== VENDITE_PLUGIN_ID && declaration.content,
  );
  if (candidates.length === 0) return [];
  const verified: PluginMenuView[] = [];
  for (const { plugin_id, publisher, declaration } of candidates) {
    if (verified.length >= MAX_MENU_PLUGINS) break;
    if (!declaration.content) continue;
    const official =
      (await loadOfficialPlugin(host, companyId, plugin_id, publisher)) ??
      (await loadPrivatePlugin(host, companyId, plugin_id, publisher));
    if (official && official.answer !== "verified") continue;
    if (official !== undefined) {
      const view = official.manifest.ui.find(({ slot: declared }) => declared === slot);
      if (!view?.content || !isDeepStrictEqual(declaration.content, view.content)) continue;
      verified.push({
        pluginId: plugin_id,
        publisher,
        content: view.content,
        ...("revision" in official &&
          typeof official.revision === "string" && { generation: official.revision }),
        ...("packageDigest" in official &&
        typeof official.packageDigest === "string" &&
        official.digest
          ? { actionPackage: official.packageDigest }
          : {}),
      });
      continue;
    }
    verified.push({ pluginId: plugin_id, publisher, content: declaration.content });
  }
  return verified;
}

export async function pluginMenuShell(locale: Locale): Promise<readonly ShellSection[]> {
  const actor = await viewer();
  if (!actor) return [];
  try {
    const views = await loadMenuViewsFor(actor);
    return views.map(({ pluginId, content }) => ({
      href: `/plugins/${encodeURIComponent(pluginId)}`,
      title: content.title[locale],
      keys: [],
    }));
  } catch (error) {
    logEvent("plugins.unavailable", error);
    return [];
  }
}

export async function readPluginMenuView(
  actor: PersonActor,
  pluginId: string,
): Promise<PluginMenuView | null> {
  if (!isPluginId(pluginId) || pluginId === VENDITE_PLUGIN_ID) return null;
  const views = await loadMenuViewsFor(actor);
  return views.find((entry) => entry.pluginId === pluginId) ?? null;
}

// SPDX-License-Identifier: AGPL-3.0-only
// Declarative app.menu entries for enabled plugins (excluding Vendite, which
// owns its dedicated /vendite room).
import { isDeepStrictEqual } from "node:util";
import {
  loadOfficialPlugin,
  logPluginReloadRefusal,
  type PersonActor,
  pluginSlotCards,
} from "@weft/core";
import { isPluginId } from "@weft/plugin-manifest";
import { MENU_SLOTS, type ViewContent } from "@weft/plugin-ui";
import { viewer } from "../app/contacts/read";
import type { Locale } from "../i18n/locale";
import type { ShellSection } from "../ui/shell";
import { instanceCompanyId } from "./company";
import { businessPool, pluginHostPool } from "./database";

const VENDITE_PLUGIN_ID = "com.weft.vendite";
const MAX_MENU_PLUGINS = 8;

export interface PluginMenuView {
  readonly pluginId: string;
  readonly publisher: string;
  readonly content: ViewContent;
}

async function verifiedMenuViews(actor: PersonActor): Promise<readonly PluginMenuView[]> {
  const pool = businessPool();
  const host = pluginHostPool();
  const companyId = instanceCompanyId();
  if (!pool || companyId === undefined) return [];
  const [slot] = MENU_SLOTS;
  const rows = await pluginSlotCards(pool, companyId, actor, slot, (refusal) => {
    logPluginReloadRefusal(
      refusal,
      refusal.code === "unknown_component"
        ? "plugin_slot.unknown_component"
        : "plugin_slot.invalid",
    );
  });
  const candidates = rows
    .filter(({ plugin_id, declaration }) => plugin_id !== VENDITE_PLUGIN_ID && declaration.content)
    .slice(0, MAX_MENU_PLUGINS);
  const verified = await Promise.all(
    candidates.map(async ({ plugin_id, publisher, declaration }) => {
      if (!declaration.content) return null;
      const official = await loadOfficialPlugin(host, companyId, plugin_id, publisher);
      if (official && official.answer !== "verified") return null;
      if (official !== undefined) {
        const view = official.manifest.ui.find(({ slot: declared }) => declared === slot);
        if (!view?.content || !isDeepStrictEqual(declaration.content, view.content)) return null;
        return { pluginId: plugin_id, publisher, content: view.content };
      }
      return { pluginId: plugin_id, publisher, content: declaration.content };
    }),
  );
  return verified.filter((entry): entry is PluginMenuView => entry !== null);
}

export async function pluginMenuShell(locale: Locale): Promise<readonly ShellSection[]> {
  const actor = await viewer();
  if (!actor) return [];
  try {
    const views = await verifiedMenuViews(actor);
    return views.map(({ pluginId, content }) => ({
      href: `/plugins/${encodeURIComponent(pluginId)}`,
      title: content.title[locale],
      keys: [],
    }));
  } catch (error) {
    console.error("plugins.menu", error instanceof Error ? error.name : "error");
    return [];
  }
}

export async function readPluginMenuView(
  actor: PersonActor,
  pluginId: string,
): Promise<PluginMenuView | null> {
  if (!isPluginId(pluginId) || pluginId === VENDITE_PLUGIN_ID) return null;
  const views = await verifiedMenuViews(actor);
  return views.find((entry) => entry.pluginId === pluginId) ?? null;
}

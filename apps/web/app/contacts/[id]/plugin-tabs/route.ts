// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import {
  CONTACT_SLOTS,
  issuePluginContext,
  loadOfficialPlugin,
  PluginContextContendedError,
  type PluginContextTarget,
  pluginSlotCards,
  projectPluginContact,
  releasePluginContext,
} from "@weft/core";
import { checkManifestView, isPluginId } from "@weft/plugin-manifest";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, runtimePool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { SALUTI } from "../../../../lib/saluti";
import { canReadContactFor, viewer } from "../../read";

export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();
    const host = runtimePool();
    const company = instanceCompanyId();
    const { id } = await params;
    if (!person || !pool || !host || !company || !(await canReadContactFor(person, id))) {
      return Response.json([], { status: 404, headers: cacheHeaders });
    }

    const [slot] = CONTACT_SLOTS;
    // The SQL projection already matches this slot exactly.
    const rows = await pluginSlotCards(pool, company, person, slot);
    const tabs = rows.flatMap(({ plugin_id, publisher, declaration }) => {
      const checked = checkManifestView(declaration);
      if (!checked.ok) {
        const code = checked.issue.code;
        logEvent(
          code === "unknown_component" ? "plugin_slot.unknown_component" : "plugin_slot.invalid",
        );
        return [];
      }
      if (!isPluginId(plugin_id) || !checked.view.content) return [];
      return [{ publisher, tab: { pluginId: plugin_id, content: checked.view.content } }];
    });
    const projected = await Promise.all(
      tabs.map(async ({ publisher, tab }) => {
        const verified = await loadOfficialPlugin(host, company, tab.pluginId, publisher);
        if (verified && verified.answer !== "verified") return null;
        if (verified !== undefined) {
          const view = verified.manifest.ui.find(({ slot: declared }) => declared === slot);
          if (!view?.content || !isDeepStrictEqual(tab.content, view.content)) return null;
          tab = { ...tab, content: view.content };
        }
        // Temporary host integration until S29 routes plugin calls.
        if (tab.pluginId !== SALUTI.id || publisher !== SALUTI.publisher) return tab;
        const target: PluginContextTarget = {
          companyId: company,
          actor: person,
          pluginId: tab.pluginId,
          publisher,
          operation: "core.contact.read@1",
          targetId: id,
        };
        const token = await issuePluginContext(pool, target).catch((error: unknown) => {
          if (error instanceof PluginContextContendedError) return error;
          throw error;
        });
        if (token instanceof PluginContextContendedError) {
          return { ...tab, saluti: { status: token.code } };
        }
        if (token === null) return { ...tab, saluti: { name: null, phoneDenied: true } };
        try {
          const name = await projectPluginContact(pool, target, token, ["name"]);
          const phone = await projectPluginContact(pool, target, token, ["phone"]);
          return {
            ...tab,
            saluti: {
              name: name.answer === "ok" ? (name.fields.name ?? null) : null,
              phoneDenied: phone.answer === "denied",
            },
          };
        } finally {
          try {
            await releasePluginContext(pool, target, token);
          } catch (error) {
            logEvent("plugin_slot.context-release-failed", error);
          }
        }
      }),
    );
    return Response.json(
      projected.filter((tab) => tab !== null),
      { headers: cacheHeaders },
    );
  } catch (error) {
    logEvent("plugin_slot.unavailable", error);
    return Response.json([], { status: 503, headers: cacheHeaders });
  }
}

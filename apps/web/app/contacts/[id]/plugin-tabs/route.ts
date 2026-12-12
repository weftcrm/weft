// SPDX-License-Identifier: AGPL-3.0-only
import {
  CONTACT_SLOTS,
  issuePluginContext,
  type PluginContextTarget,
  pluginSlot,
  projectPluginContact,
} from "@weft/core";
import { checkManifestView, isPluginId } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { canReadContactFor, viewer } from "../../read";

export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();
    const company = instanceCompanyId();
    const { id } = await params;
    if (!person || !pool || !company || !(await canReadContactFor(person, id))) {
      return Response.json([], { status: 404, headers: cacheHeaders });
    }

    const [slot] = CONTACT_SLOTS;
    // The SQL projection already matches this slot exactly.
    const rows = await pluginSlot(pool, company, person, slot);
    const tabs = rows.flatMap(({ plugin_id, declaration }) => {
      const checked = checkManifestView(declaration);
      if (!checked.ok) {
        const code = checked.issue.code;
        logEvent(
          code === "unknown_component" ? "plugin_slot.unknown_component" : "plugin_slot.invalid",
        );
        return [];
      }
      if (!isPluginId(plugin_id) || !checked.view.content) return [];
      return [{ pluginId: plugin_id, content: checked.view.content }];
    });
    const projected = await Promise.all(
      tabs.map(async (tab) => {
        if (tab.pluginId !== saluti.id) return tab;
        const target: PluginContextTarget = {
          companyId: company,
          actor: person,
          pluginId: tab.pluginId,
          operation: "core.contact.read@1",
          targetId: id,
        };
        const token = await issuePluginContext(pool, target);
        if (token === null) return { ...tab, saluti: { name: null, phoneDenied: true } };
        const name = await projectPluginContact(pool, target, token, ["name"]);
        const phone = await projectPluginContact(pool, target, token, ["phone"]);
        return {
          ...tab,
          saluti: {
            name: name.answer === "ok" ? (name.fields.name ?? null) : null,
            phoneDenied: phone.answer === "denied",
          },
        };
      }),
    );
    return Response.json(projected, { headers: cacheHeaders });
  } catch (error) {
    logEvent("plugin_slot.unavailable", error);
    return Response.json([], { status: 503, headers: cacheHeaders });
  }
}

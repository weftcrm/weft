// SPDX-License-Identifier: AGPL-3.0-only
import { CONTACT_SLOTS, pluginSlot } from "@weft/core";
import { checkManifestView, isPluginId } from "@weft/plugin-manifest";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { readContactFor, viewer } from "../../read";

export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();
    const company = instanceCompanyId();
    const { id } = await params;
    if (!person || !pool || !company || (await readContactFor(person, id)) === null) {
      return Response.json([], { status: 404, headers: cacheHeaders });
    }

    const [slot] = CONTACT_SLOTS;
    const rows = await pluginSlot(pool, company, person, slot);
    const tabs = rows.flatMap(({ plugin_id, declaration }) => {
      const checked = checkManifestView(declaration);
      if (!checked.ok) {
        const code = checked.issue.code;
        logEvent(
          code === "unknown_slot" || code === "unknown_component"
            ? `plugin_slot.${code}`
            : "plugin_slot.invalid",
        );
        return [];
      }
      if (checked.view.slot !== slot || !isPluginId(plugin_id) || !checked.view.content) return [];
      return [{ pluginId: plugin_id, content: checked.view.content }];
    });
    return Response.json(tabs, { headers: cacheHeaders });
  } catch (error) {
    logEvent("plugin_slot.unavailable", error);
    return Response.json([], { status: 503, headers: cacheHeaders });
  }
}

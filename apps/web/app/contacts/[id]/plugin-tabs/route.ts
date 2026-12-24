// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import {
  CONTACT_SLOTS,
  CONVERSATIONS_ID,
  issuePluginContext,
  listContactPrivateAssets,
  listConversationThreads,
  listPluginScreens,
  loadOfficialPlugin,
  loadPrivatePlugin,
  logPluginReloadRefusal,
  PluginContextContendedError,
  type PluginContextTarget,
  pluginSlotCards,
  projectPluginContact,
  releasePluginContext,
  runHostedPlugin,
} from "@weft/core";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { modelChoices } from "../../../../lib/model-assets";
import { SALUTI } from "../../../../lib/saluti";
import { canReadContactFor, viewer } from "../../read";

export const dynamic = "force-dynamic";
const cacheHeaders = { "Cache-Control": "private, no-store" };

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const person = await viewer();
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    const { id } = await params;
    if (!person || !pool || !company || !(await canReadContactFor(person, id))) {
      return Response.json([], { status: 404, headers: cacheHeaders });
    }

    const [slot] = CONTACT_SLOTS;
    const rows = await pluginSlotCards(pool, company, person, slot, (refusal) => {
      logPluginReloadRefusal(
        refusal,
        refusal.code === "unknown_component"
          ? "plugin_slot.unknown_component"
          : "plugin_slot.invalid",
      );
    });
    if (!host) return Response.json([], { status: 503, headers: cacheHeaders });
    const tabs = rows.flatMap(({ plugin_id, publisher, declaration }) =>
      declaration.content
        ? [{ publisher, tab: { pluginId: plugin_id, content: declaration.content } }]
        : [],
    );
    const projected = await Promise.all(
      tabs.map(async ({ publisher, tab }) => {
        const verified =
          (await loadOfficialPlugin(host, company, tab.pluginId, publisher)) ??
          (await loadPrivatePlugin(host, company, tab.pluginId, publisher));
        if (verified && verified.answer !== "verified") {
          // A published installation runs no code in a tab. A screen still opens from there.
          const found = await listPluginScreens(host, company, tab.pluginId);
          if (!found) return null;
          const { title, screens } = found;
          const { messages } = tab.content;
          return { pluginId: tab.pluginId, content: { title, messages, blocks: [] }, screens };
        }
        if (verified !== undefined) {
          const view = verified.manifest.ui.find(({ slot: declared }) => declared === slot);
          if (!view?.content || !isDeepStrictEqual(tab.content, view.content)) return null;
          tab = { ...tab, content: view.content };
          const screens = verified.manifest.screens?.map(({ id, title }) => ({ id, title }));
          if (screens) tab = { ...tab, ...{ screens } };
        }
        if (tab.pluginId === CONVERSATIONS_ID && publisher === "weft") {
          const { rows } = await listConversationThreads(pool, company, person, { contactId: id });
          return {
            ...tab,
            threads: rows.map(({ id, channelLabel, lastMessageAt }) => ({
              id,
              channelLabel,
              lastMessageAt,
            })),
          };
        }
        const actions = verified?.manifest.actions ?? [];
        const editors = actions.flatMap(({ record }) => {
          if (record?.op !== "read") return [];
          if (
            !["create", "update", "undo"].every((op) =>
              actions.some(
                (a) =>
                  a.record?.resource === record.resource &&
                  a.record.key === record.key &&
                  a.record.op === op,
              ),
            )
          )
            return [];
          if (
            tab.content.blocks.some(
              (block) =>
                block.component === "button" &&
                actions.some(
                  (a) =>
                    a.record?.resource === record.resource &&
                    block.action === `${a.id}@${a.version}`,
                ),
            )
          )
            return [];
          return [{ resource: record.resource, recordKey: record.key }];
        });
        if (editors.length) tab = { ...tab, ...{ editors } };
        if (tab.content.blocks.some((block) => block.component === "model")) {
          const assets = await listContactPrivateAssets(pool, company, person, id);
          const modelAssets: Record<number, ReturnType<typeof modelChoices>> = {};
          for (const [blockIndex, block] of tab.content.blocks.entries()) {
            if (block.component !== "model") continue;
            const match = modelChoices(assets, block);
            if (match.length) modelAssets[blockIndex] = match;
          }
          if (Object.keys(modelAssets).length > 0) tab = { ...tab, ...{ modelAssets } };
        }
        if (tab.content.flow)
          return verified && "revision" in verified
            ? { ...tab, generation: verified.revision }
            : null;
        // Executable views require a live contact context.
        const executable = verified?.digest !== undefined;
        if (!executable && (tab.pluginId !== SALUTI.id || publisher !== SALUTI.publisher))
          return tab;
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
        if (executable && token === null) return null;
        if (executable && token instanceof PluginContextContendedError)
          return { pluginId: tab.pluginId, content: tab.content, busy: true };
        if (token instanceof PluginContextContendedError) {
          return { ...tab, saluti: { status: token.code } };
        }
        if (token === null) return { ...tab, saluti: { name: null, phoneDenied: true } };
        try {
          if (executable) {
            try {
              return host && (await runHostedPlugin(pool, host, { target, token })) === "complete"
                ? tab
                : null;
            } catch (error) {
              logEvent("plugin_slot.runner-failed", error);
              return null;
            }
          }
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

// SPDX-License-Identifier: AGPL-3.0-only
// Interactive plugin action submission endpoint (S63).
// Checks origin, full session, two-site contact visibility, live enabled plugin
// declaration in PostgreSQL, official package integrity, declared action
// reference and field values.
// Record bindings use the record host. Other actions require signed private code.
import { isDeepStrictEqual } from "node:util";
import {
  issuePluginContext,
  loadOfficialPlugin,
  loadPrivatePlugin,
  logPluginReloadRefusal,
  type PluginContextTarget,
  pluginDeclarations,
  pluginSlotCards,
  releasePluginContext,
  runHostedPlugin,
  writePluginRecord,
} from "@weft/core";
import { isPluginId } from "@weft/plugin-manifest";
import {
  type FieldBlock,
  isPluginActionRef,
  VIEW_LIMITS,
  VIEW_SLOTS,
  type ViewContent,
  type ViewSlot,
} from "@weft/plugin-ui";
import { sameOrigin } from "../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../lib/database";
import { logEvent } from "../../../../lib/log";
import { readPluginMenuView } from "../../../../lib/plugins-menu";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";
import { canReadContactFor } from "../../../contacts/read";

export const dynamic = "force-dynamic";

const MAX_BODY = 16_384;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cacheHeaders = { "Cache-Control": "private, no-store" };

function json(body: Record<string, unknown>, status: number): Response {
  return Response.json(body, { status, headers: cacheHeaders });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _char of value) count++;
  return count;
}

/** Stream the request body with a hard byte cap, including chunked transfers. */
async function readBoundedText(request: Request, limit: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    return null;
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        if (bytes === 0) return null;
        return text + decoder.decode();
      }
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function validateValues(
  fields: readonly FieldBlock[],
  values: Record<string, unknown>,
  isSubmit: boolean,
): { ok: true } | { ok: false; status: "invalid_values" | "validation_error"; field?: string } {
  const keys = Object.keys(values);
  if (!isSubmit) {
    return keys.length === 0 ? { ok: true } : { ok: false, status: "invalid_values" };
  }
  const byName = new Map(fields.map((field) => [field.name, field]));
  for (const key of keys) {
    if (!byName.has(key)) return { ok: false, status: "invalid_values" };
    if (typeof values[key] !== "string") {
      return { ok: false, status: "validation_error", field: key };
    }
  }
  for (const field of fields) {
    const raw = values[field.name];
    const text = typeof raw === "string" ? raw : "";
    if (codePointLength(text) > VIEW_LIMITS.text) {
      return { ok: false, status: "validation_error", field: field.name };
    }
    if (field.required === true && text.trim().length === 0) {
      return { ok: false, status: "validation_error", field: field.name };
    }
    if (
      field.input === "choice" &&
      (text !== "" || field.required === true) &&
      !field.options.some((option) => option.value === text)
    ) {
      return { ok: false, status: "validation_error", field: field.name };
    }
  }
  return { ok: true };
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ pluginId: string }> },
): Promise<Response> {
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("plugins.unavailable", error);
    return json({ status: "unavailable" }, 503);
  }
  if (!sameOrigin(request.headers, origin)) {
    return json({ status: "forbidden" }, 403);
  }

  let person: Awaited<ReturnType<typeof requirePerson>>;
  try {
    person = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) return json({ status: "forbidden" }, 403);
    if (error instanceof AuthConfigError) {
      logEvent("plugins.unavailable", error);
      return json({ status: "unavailable" }, 503);
    }
    logEvent("proxy.session-unchecked", error);
    return json({ status: "unavailable" }, 503);
  }

  const { pluginId } = await params;
  if (!isPluginId(pluginId)) return json({ status: "invalid" }, 400);

  let rawBody: string | null;
  try {
    rawBody = await readBoundedText(request, MAX_BODY);
  } catch (error) {
    logEvent("plugins.unavailable", error);
    return json({ status: "invalid" }, 400);
  }
  if (rawBody === null) return json({ status: "invalid" }, 400);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return json({ status: "invalid" }, 400);
  }
  if (!isPlainObject(parsed)) return json({ status: "invalid" }, 400);

  const allowedKeys = new Set(["slot", "contactId", "action", "values"]);
  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) return json({ status: "invalid" }, 400);
  }

  const slot = parsed.slot;
  if (typeof slot !== "string" || !(VIEW_SLOTS as readonly string[]).includes(slot)) {
    return json({ status: "invalid" }, 400);
  }
  const validSlot = slot as ViewSlot;

  const action = parsed.action;
  if (!isPluginActionRef(action)) return json({ status: "invalid_action" }, 400);

  const contactId = parsed.contactId;
  if (validSlot === "contact.detail.tab") {
    if (typeof contactId !== "string" || !UUID.test(contactId)) {
      return json({ status: "invalid" }, 400);
    }
  } else if (contactId !== undefined) {
    return json({ status: "invalid" }, 400);
  }

  const rawValues = parsed.values === undefined ? {} : parsed.values;
  if (!isPlainObject(rawValues)) return json({ status: "invalid_values" }, 400);

  const pool = businessPool();
  const host = pluginHostPool();
  const companyId = instanceCompanyId();
  if (!pool || !host || companyId === undefined) {
    return json({ status: "unavailable" }, 503);
  }

  try {
    let content: ViewContent;
    let actionPackage: string | undefined;
    let publisher: string | undefined;
    if (validSlot === "app.menu") {
      // Align with the sidebar menu and /plugins/[pluginId] (excludes Vendite and enforces the 8-plugin cap).
      const menuView = await readPluginMenuView(person, pluginId);
      if (!menuView) return json({ status: "plugin_disabled" }, 409);
      content = menuView.content;
      actionPackage = menuView.actionPackage;
    } else {
      if (!(await canReadContactFor(person, contactId as string))) {
        return json({ status: "not_found" }, 404);
      }
      const cards = await pluginSlotCards(pool, companyId, person, validSlot, (refusal) => {
        logPluginReloadRefusal(
          refusal,
          refusal.code === "unknown_component"
            ? "plugin_slot.unknown_component"
            : "plugin_slot.invalid",
        );
      });
      const matched = cards.find((entry) => entry.plugin_id === pluginId);
      if (!matched?.declaration.content) {
        return json({ status: "plugin_disabled" }, 409);
      }
      content = matched.declaration.content;
      const official =
        (await loadOfficialPlugin(host, companyId, pluginId, matched.publisher)) ??
        (await loadPrivatePlugin(host, companyId, pluginId, matched.publisher));
      if (official?.answer === "verified") publisher = matched.publisher;
      if (official && official.answer !== "verified") {
        return json({ status: "plugin_disabled" }, 409);
      }
      if (official !== undefined) {
        const view = official.manifest.ui.find(({ slot: declared }) => declared === validSlot);
        if (!view?.content || !isDeepStrictEqual(content, view.content)) {
          return json({ status: "plugin_disabled" }, 409);
        }
        content = view.content;
        if (
          "packageDigest" in official &&
          typeof official.packageDigest === "string" &&
          official.digest
        )
          actionPackage = official.packageDigest;
      }
    }

    const button = content.blocks.find(
      (block) => block.component === "button" && block.action === action,
    );
    if (button?.component !== "button") {
      return json({ status: "invalid_action" }, 400);
    }

    const declaredActions = await pluginDeclarations(
      pool,
      companyId,
      person,
      pluginId,
      "actions",
      logPluginReloadRefusal,
    );
    if (!declaredActions) {
      return json({ status: "plugin_disabled" }, 409);
    }
    if (!declaredActions.some((declared) => `${declared.id}@${declared.version}` === action)) {
      return json({ status: "invalid_action" }, 400);
    }

    const fields = content.blocks.filter(
      (block): block is FieldBlock => block.component === "field",
    );
    const validated = validateValues(fields, rawValues, button.submit === true);
    if (!validated.ok) {
      return json(
        {
          status: validated.status,
          ...(validated.field ? { field: validated.field } : {}),
        },
        400,
      );
    }

    const record = declaredActions.find((a) => `${a.id}@${a.version}` === action)?.record;
    if (record) {
      if (
        !publisher ||
        typeof contactId !== "string" ||
        !button.submit ||
        (record.op !== "create" && record.op !== "update")
      )
        return json({ status: "denied" }, 403);
      const { version, ...values } = rawValues;
      const target: PluginContextTarget = {
        companyId,
        pluginId,
        publisher,
        actor: person,
        operation: "core.plugin.records@1",
        targetId: contactId,
      };
      const token = await issuePluginContext(pool, target);
      if (!token) return json({ status: "denied" }, 403);
      try {
        const result = await writePluginRecord(pool, target, token, {
          resource: record.resource,
          recordKey: record.key,
          op: record.op,
          fields: values,
          ...(record.op === "update" ? { expectedVersion: Number(version) } : {}),
        });
        if (result.status === "saved")
          return json({ status: "accepted", version: result.version, simulated: false }, 200);
        return json(
          result,
          result.status === "version_conflict" || result.status === "record_exists" ? 409 : 403,
        );
      } finally {
        await releasePluginContext(pool, target, token);
      }
    }
    if (!actionPackage) return json({ status: "action_unavailable", reason: "no_code" }, 422);
    const outcome = await runHostedPlugin(pool, host, {
      companyId,
      pluginId,
      actor: person,
      operation: action,
      packageDigest: actionPackage,
      values: rawValues as Record<string, string>,
    });
    if (outcome === "complete")
      return json({ status: "accepted", pluginId, action, simulated: false }, 200);
    if (outcome === "context_denied") return json({ status: "plugin_disabled" }, 409);
    if (outcome === "denied" || outcome === "invalid") return json({ status: "denied" }, 403);
    return json({ status: "unavailable" }, 503);
  } catch (error) {
    logEvent("plugins.unavailable", error);
    return json({ status: "unavailable" }, 503);
  }
}

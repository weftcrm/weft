// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { PluginActionRef, ViewContent, ViewSlot } from "@weft/plugin-ui";
import { useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { Blocks, hasInteractiveAction, InteractiveBlocks } from "../../ui/blocks";

type ActionFeedback =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "saved"; readonly seq: number }
  | {
      readonly kind: "error";
      readonly reason: "disabled" | "denied" | "invalid" | "unavailable";
      readonly seq: number;
    };

export function PluginViewBlocks({
  pluginId,
  slot,
  contactId,
  content,
  locale,
}: {
  pluginId: string;
  slot: ViewSlot;
  contactId?: string;
  content: ViewContent;
  locale: Locale;
}) {
  const t = translator(locale);
  const [feedback, setFeedback] = useState<ActionFeedback>({ kind: "idle" });
  const [pluginDisabled, setPluginDisabled] = useState(false);

  const viewText = (key: string) => content.messages[locale][key] ?? "";

  if (!hasInteractiveAction(content.blocks)) {
    return <Blocks blocks={content.blocks} t={viewText} passive />;
  }

  async function handleAction(action: PluginActionRef, values: Record<string, string>) {
    setFeedback({ kind: "pending" });
    try {
      const response = await fetch(`/plugins/${encodeURIComponent(pluginId)}/actions`, {
        method: "POST",
        cache: "no-store",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slot,
          ...(contactId !== undefined ? { contactId } : {}),
          action,
          values,
        }),
      });
      const payload = (await response.json().catch(() => null)) as { status?: unknown } | null;
      const status = typeof payload?.status === "string" ? payload.status : undefined;
      if (response.ok && status === "accepted") {
        setFeedback((prev) => ({
          kind: "saved",
          seq: "seq" in prev ? prev.seq + 1 : 1,
        }));
        return;
      }
      if (response.status === 409 || status === "plugin_disabled") {
        setPluginDisabled(true);
        setFeedback((prev) => ({
          kind: "error",
          reason: "disabled",
          seq: "seq" in prev ? prev.seq + 1 : 1,
        }));
        return;
      }
      if (
        response.status === 400 ||
        status === "validation_error" ||
        status === "invalid_values" ||
        status === "invalid_action" ||
        status === "invalid"
      ) {
        setFeedback((prev) => ({
          kind: "error",
          reason: "invalid",
          seq: "seq" in prev ? prev.seq + 1 : 1,
        }));
        return;
      }
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        setFeedback((prev) => ({
          kind: "error",
          reason: "denied",
          seq: "seq" in prev ? prev.seq + 1 : 1,
        }));
        return;
      }
      setFeedback((prev) => ({
        kind: "error",
        reason: "unavailable",
        seq: "seq" in prev ? prev.seq + 1 : 1,
      }));
    } catch {
      setFeedback((prev) => ({
        kind: "error",
        reason: "unavailable",
        seq: "seq" in prev ? prev.seq + 1 : 1,
      }));
    }
  }

  return (
    <>
      <InteractiveBlocks
        blocks={content.blocks}
        t={viewText}
        disabled={pluginDisabled}
        pending={feedback.kind === "pending"}
        onAction={(action, values) => {
          void handleAction(action, values);
        }}
      />
      {feedback.kind === "pending" ? (
        <p className="slot__empty" role="status">
          {t("plugins.action.submitting")}
        </p>
      ) : feedback.kind === "saved" ? (
        <p className="slot__empty" role="status" key={`saved-${feedback.seq}`}>
          {t("plugins.action.saved")}
        </p>
      ) : feedback.kind === "error" ? (
        <p className="notice notice--error" role="alert" key={`err-${feedback.seq}`}>
          {t(`plugins.action.${feedback.reason}`)}
        </p>
      ) : null}
    </>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { PluginActionRef, ViewContent, ViewSlot } from "@weft/plugin-ui";
import { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import type { ModelChoices } from "../../lib/model-assets";
import { Blocks, hasInteractiveAction, InteractiveBlocks } from "../../ui/blocks";
import { FlowDialog } from "./flow-dialog";

type ActionFeedback =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "saved"; readonly seq: number }
  | {
      readonly kind: "error";
      readonly reason: "conflict" | "disabled" | "denied" | "invalid" | "unavailable" | "noCode";
      readonly field?: string | undefined;
      readonly seq: number;
    };

export function PluginViewBlocks({
  pluginId,
  slot,
  contactId,
  content,
  locale,
  modelAssets,
  generation,
}: {
  generation?: string | undefined;
  pluginId: string;
  slot: ViewSlot;
  contactId?: string;
  content: ViewContent;
  locale: Locale;
  modelAssets?: ModelChoices | undefined;
}) {
  const t = translator(locale);
  const errorId = `${useId()}-error`;
  const formRef = useRef<HTMLFormElement | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback>({ kind: "idle" });
  const [pluginDisabled, setPluginDisabled] = useState(false);

  const viewText = (key: string) => content.messages[locale][key] ?? "";

  useEffect(() => {
    if (feedback.kind !== "error" || !feedback.field || !formRef.current) return;
    const controls = formRef.current.elements;
    for (let index = 0; index < controls.length; index++) {
      const control = controls[index];
      if (
        (control instanceof HTMLInputElement || control instanceof HTMLSelectElement) &&
        control.name === feedback.field
      ) {
        control.focus();
        break;
      }
    }
  }, [feedback]);

  const viewerContext = {
    pluginId,
    contactId: slot === "contact.detail.tab" ? contactId : undefined,
    locale,
    resolvedAssets: modelAssets,
  };

  if (content.flow)
    return (
      <FlowDialog
        pluginId={pluginId}
        content={content}
        generation={generation}
        locale={locale}
        target={contactId ? { slot, contact: contactId } : { slot }}
        viewerContext={viewerContext}
      />
    );
  if (!hasInteractiveAction(content.blocks)) {
    return <Blocks blocks={content.blocks} t={viewText} passive viewerContext={viewerContext} />;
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
      const payload = (await response.json().catch(() => null)) as {
        status?: unknown;
        field?: unknown;
      } | null;
      const status = typeof payload?.status === "string" ? payload.status : undefined;
      const field = typeof payload?.field === "string" ? payload.field : undefined;
      if (response.ok && status === "accepted") {
        setFeedback((prev) => ({
          kind: "saved",
          seq: "seq" in prev ? prev.seq + 1 : 1,
        }));
        return;
      }
      if (status === "version_conflict" || status === "record_exists") {
        setFeedback((prev) => ({
          kind: "error",
          reason: "conflict",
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
          field,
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
        reason: status === "action_unavailable" ? "noCode" : "unavailable",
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
        invalidField={feedback.kind === "error" ? feedback.field : undefined}
        errorId={feedback.kind === "error" && feedback.field ? errorId : undefined}
        formRef={formRef}
        viewerContext={viewerContext}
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
        <p id={errorId} className="notice notice--error" role="alert" key={`err-${feedback.seq}`}>
          {t(`plugins.action.${feedback.reason}`)}
        </p>
      ) : null}
    </>
  );
}

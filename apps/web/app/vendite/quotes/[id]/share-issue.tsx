// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Before the link exists, the page shows the fields in force and a preview of
// the exact PDF. Confirmation issues the link for those bytes and that revision.
// The supplier link is shown once, in this form result. It never enters the address.
// A later refresh of the quote page remounts this form, so the once URL stays
// in memory for this visit until the link is revoked or the page is left.
import { useActionState, useEffect, useState } from "react";
import { Submit } from "../../../../ui/submit";
import {
  issueQuoteShareAction,
  previewQuoteShareAction,
  type ShareIssueState,
  type SharePreviewState,
} from "../letter-actions";

const issued = new Map<string, string>();
// A later decide can remount this form after a successful preview. Keep that
// preview for this visit while the decided texts stay the same.
const previewed = new Map<string, SharePreviewState>();

function previewReady(preview: SharePreviewState): boolean {
  return (
    typeof preview.revision === "number" &&
    typeof preview.hash === "string" &&
    preview.hash.length === 64 &&
    typeof preview.pdf === "string"
  );
}

export function ShareIssueForm({
  quoteId,
  live,
  stamp,
  previewLabel,
  confirmLabel,
  once,
  problem,
  problems,
  catalogueLabel,
  fieldsLabel,
  fieldName,
}: {
  quoteId: string;
  live: boolean;
  stamp: string;
  previewLabel: string;
  confirmLabel: string;
  once: string;
  problem: string;
  /** The message of each known refusal; any other one gets `problem`. */
  problems: Record<string, string>;
  catalogueLabel: string;
  fieldsLabel: string;
  fieldName: Record<string, string>;
}) {
  const previewKey = `${quoteId}:${stamp}`;
  const [preview, show] = useActionState<SharePreviewState, FormData>(async (previous, form) => {
    const next = await previewQuoteShareAction(previous, form);
    if (previewReady(next)) previewed.set(previewKey, next);
    return next;
  }, previewed.get(previewKey) ?? { attempt: 0 });
  const [state, send] = useActionState<ShareIssueState, FormData>(
    async (previous, form) => {
      const next = await issueQuoteShareAction(previous, form);
      if (next.url) issued.set(quoteId, next.url);
      return next;
    },
    { attempt: 0 },
  );
  const [held, setHeld] = useState<string | undefined>(() =>
    live ? issued.get(quoteId) : undefined,
  );
  useEffect(() => {
    if (state.url) {
      issued.set(quoteId, state.url);
      setHeld(state.url);
      return;
    }
    if (!live) {
      issued.delete(quoteId);
      setHeld(undefined);
    }
  }, [state.url, live, quoteId]);
  const url = state.url ?? (live ? held : undefined);
  const ready = previewReady(preview);
  const refused = state.problem ?? preview.problem;
  return (
    <div className="form">
      {refused ? (
        <p className="form__error" role="status" data-quote-share-problem={refused}>
          {problems[refused] ?? problem}
        </p>
      ) : null}
      {url ? (
        <p className="form__notice" role="status" data-quote-share-url="">
          {once} <code>{url}</code>
        </p>
      ) : null}
      {ready ? (
        <section data-quote-share-preview="">
          <p className="field__hint">{fieldsLabel}</p>
          <ul>
            {Object.entries(preview.fields ?? {})
              .filter(([, on]) => on)
              .map(([key]) => (
                <li key={key}>{fieldName[key] ?? key}</li>
              ))}
          </ul>
          {preview.catalogue?.length ? (
            <p className="field__hint" data-quote-share-catalogue="">
              {catalogueLabel} {preview.catalogue.join(", ")}
            </p>
          ) : null}
          {(preview.lines ?? []).map((line) => (
            <p key={line} className="room__text">
              {line}
            </p>
          ))}
          <iframe
            title={confirmLabel}
            src={`data:application/pdf;base64,${preview.pdf}`}
            data-quote-share-pdf=""
            style={{ width: "100%", minHeight: "24rem", border: 0 }}
          />
          <form action={send}>
            <input type="hidden" name="quote" value={quoteId} />
            <input type="hidden" name="revision" value={String(preview.revision)} />
            <input type="hidden" name="hash" value={preview.hash} />
            <Submit label={confirmLabel} primary />
          </form>
        </section>
      ) : (
        <form action={show}>
          <input type="hidden" name="quote" value={quoteId} />
          <Submit label={previewLabel} primary />
        </form>
      )}
    </div>
  );
}

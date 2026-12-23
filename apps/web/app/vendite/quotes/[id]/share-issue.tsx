// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The supplier link is shown once, in this form result. It never enters the address.
// A later refresh of the quote page remounts this form, so the once URL stays
// in memory for this visit until the link is revoked or the page is left.
import { useActionState, useEffect, useState } from "react";
import { Submit } from "../../../../ui/submit";
import { issueQuoteShareAction, type ShareIssueState } from "../letter-actions";

const issued = new Map<string, string>();

export function ShareIssueForm({
  quoteId,
  live,
  label,
  once,
  problem,
}: {
  quoteId: string;
  live: boolean;
  label: string;
  once: string;
  problem: string;
}) {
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
  return (
    <form className="form" action={send}>
      <input type="hidden" name="quote" value={quoteId} />
      {state.problem ? (
        <p className="form__error" role="status">
          {problem}
        </p>
      ) : null}
      {url ? (
        <p className="form__notice" role="status" data-quote-share-url="">
          {once} <code>{url}</code>
        </p>
      ) : null}
      <Submit label={label} primary />
    </form>
  );
}

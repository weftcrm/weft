// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { QuoteEmailMode } from "@weft/core";
import { useId, useState } from "react";
import { Submit } from "../../../../ui/submit";
import { sendQuoteEmailAction } from "../letter-actions";

export interface QuoteEmailFormLabels {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly attachment: string;
  readonly linkWarning: string;
  readonly send: string;
}

export function QuoteEmailForm({
  quoteId,
  printId,
  revision,
  seenSendId,
  seenSendStatus,
  mailboxAddress,
  recipients,
  mode,
  defaultSubject,
  defaultBody,
  labels,
}: {
  quoteId: string;
  printId: string;
  revision: number;
  seenSendId: string | null;
  seenSendStatus: string | null;
  mailboxAddress: string;
  recipients: readonly string[];
  mode: QuoteEmailMode;
  defaultSubject: string;
  defaultBody: string;
  labels: QuoteEmailFormLabels;
}) {
  // Stable per-form key: a double click or retry reuses the same key so at most one email leaves.
  const [clientKey] = useState(() => crypto.randomUUID());
  const [recipient, setRecipient] = useState(recipients[0] ?? "");
  const recipientId = useId();
  const subjectId = useId();
  const bodyId = useId();

  return (
    <form action={sendQuoteEmailAction} className="form" data-quote-email-form="">
      <input type="hidden" name="quote" value={quoteId} />
      <input type="hidden" name="print" value={printId} />
      <input type="hidden" name="revision" value={String(revision)} />
      <input type="hidden" name="seenSend" value={seenSendId ?? ""} />
      <input type="hidden" name="seenSendStatus" value={seenSendStatus ?? ""} />
      <input type="hidden" name="clientKey" value={clientKey} />
      <input type="hidden" name="mode" value={mode} />

      <div className="quote-email-meta">
        <p className="field__hint" data-quote-email-from="">
          {labels.from}: <strong>{mailboxAddress}</strong>
        </p>

        {recipients.length === 1 ? (
          <>
            <input type="hidden" name="recipient" value={recipients[0]} />
            <p className="field__hint" data-quote-email-to="">
              {labels.to}: <strong>{recipients[0]}</strong>
            </p>
          </>
        ) : null}

        {mode === "attachment" ? (
          <p className="field__hint" data-quote-email-attachment="">
            {labels.attachment}
          </p>
        ) : null}
      </div>

      {recipients.length > 1 ? (
        <div className="field">
          <label className="field__label" htmlFor={recipientId}>
            {labels.to}
          </label>
          <select
            id={recipientId}
            name="recipient"
            className="field__input"
            value={recipient}
            onChange={(event) => setRecipient(event.target.value)}
            required
          >
            {recipients.map((addr) => (
              <option key={addr} value={addr}>
                {addr}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {mode === "link" ? (
        <p className="form__notice" role="status" data-quote-email-link-fallback="">
          {labels.linkWarning}
        </p>
      ) : null}

      <div className="field field--wide">
        <label className="field__label" htmlFor={subjectId}>
          {labels.subject}
        </label>
        <input
          id={subjectId}
          name="subject"
          type="text"
          className="field__input"
          defaultValue={defaultSubject}
          maxLength={200}
          required
        />
      </div>

      <div className="field field--wide">
        <label className="field__label" htmlFor={bodyId}>
          {labels.body}
        </label>
        <textarea
          id={bodyId}
          name="body"
          className="field__input"
          defaultValue={defaultBody}
          maxLength={10000}
          rows={7}
          required
        />
      </div>

      <Submit label={labels.send} primary />
    </form>
  );
}

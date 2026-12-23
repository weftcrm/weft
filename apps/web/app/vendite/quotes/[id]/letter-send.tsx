// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { LetterMailTarget } from "@weft/core";
// Send is mail only. The page shows channel and recipient. Send refuses if
// the recipient changed since it was shown.
import { useState } from "react";
import { Submit } from "../../../../ui/submit";
import { sendQuoteLetterAction } from "../letter-actions";

export function LetterSendForm({
  quoteId,
  revision,
  hash,
  mail,
  labels,
}: {
  quoteId: string;
  revision: number;
  hash: string;
  mail: readonly LetterMailTarget[];
  labels: {
    sendHint: string;
    channel: string;
    recipient: string;
    send: string;
  };
}) {
  const [threadId, setThreadId] = useState(mail[0]?.threadId ?? "");
  const target = mail.find((row) => row.threadId === threadId) ?? mail[0];
  if (!target) return null;
  return (
    <form action={sendQuoteLetterAction} className="form">
      <input type="hidden" name="quote" value={quoteId} />
      <input type="hidden" name="revision" value={String(revision)} />
      <input type="hidden" name="hash" value={hash} />
      <input type="hidden" name="thread" value={target.threadId} />
      <input type="hidden" name="recipient" value={target.recipient} />
      <p className="field__hint">{labels.sendHint}</p>
      {mail.map((row) => (
        <label key={row.threadId} className="field__hint">
          <input
            type="radio"
            name="shown"
            value={row.threadId}
            required
            checked={row.threadId === target.threadId}
            onChange={() => setThreadId(row.threadId)}
          />{" "}
          {labels.channel}: {row.channel}. {labels.recipient}: {row.recipient}
        </label>
      ))}
      <Submit label={labels.send} primary />
    </form>
  );
}

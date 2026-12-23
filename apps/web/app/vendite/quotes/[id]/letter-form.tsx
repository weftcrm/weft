// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { LetterMailTarget, QuoteLetter } from "@weft/core";
// Approval and send bind the text the page shows. An unsaved edit cannot be
// approved or sent, and the page does not say approved over a different text.
import { useEffect, useState } from "react";
import { Icon } from "../../../../ui/icon";
import { Submit } from "../../../../ui/submit";
import { approveQuoteLetterAction, saveQuoteLetterAction } from "../letter-actions";
import { LetterSendForm } from "./letter-send";

export type LetterFormLabels = {
  print: string;
  body: string;
  bodyHint: string;
  save: string;
  approved: string;
  dirty: string;
  approve: string;
  noMail: string;
  sendHint: string;
  channel: string;
  recipient: string;
  send: string;
};

function normalized(body: string): string {
  return body.replace(/\r\n?/g, "\n");
}

async function hashOf(body: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalized(body));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function LetterForm({
  quoteId,
  letter,
  mail,
  writable,
  locked,
  labels,
}: {
  quoteId: string;
  letter: QuoteLetter | null;
  mail: readonly LetterMailTarget[];
  writable: boolean;
  locked: boolean;
  labels: LetterFormLabels;
}) {
  const saved = letter?.body ?? "";
  const [body, setBody] = useState(saved);
  const [hash, setHash] = useState(letter?.hash ?? "");
  const dirty = normalized(body) !== normalized(saved);
  useEffect(() => {
    let live = true;
    void hashOf(body).then((next) => {
      if (live) setHash(next);
    });
    return () => {
      live = false;
    };
  }, [body]);
  const shownApproved =
    letter?.approved === true && !dirty && hash.length === 64 && hash === letter.hash;
  const print =
    shownApproved && letter ? (
      <form method="post" action="/vendite/quotes/letter">
        <input type="hidden" name="quote" value={quoteId} />
        <button type="submit" className="button">
          <Icon name="file" size={15} />
          {labels.print}
        </button>
      </form>
    ) : null;
  if (locked) {
    return (
      <>
        <p className="room__text" data-quote-letter-body="">
          {letter?.body}
        </p>
        {letter?.approved ? (
          <form method="post" action="/vendite/quotes/letter">
            <input type="hidden" name="quote" value={quoteId} />
            <button type="submit" className="button">
              <Icon name="file" size={15} />
              {labels.print}
            </button>
          </form>
        ) : null}
      </>
    );
  }
  return (
    <>
      <form action={saveQuoteLetterAction} className="form">
        <input type="hidden" name="quote" value={quoteId} />
        <div className="field field--wide">
          <label className="field__label" htmlFor="quote-letter-body">
            {labels.body}
          </label>
          <textarea
            id="quote-letter-body"
            name="body"
            className="field__input"
            rows={8}
            maxLength={8000}
            required
            disabled={!writable}
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
          <p className="field__hint">{labels.bodyHint}</p>
        </div>
        {writable ? <Submit label={labels.save} /> : null}
      </form>
      {shownApproved ? (
        <p className="form__notice" role="status" data-quote-letter-approved="">
          {labels.approved}
        </p>
      ) : null}
      {dirty ? (
        <p className="form__error" role="status" data-quote-letter-dirty="">
          {labels.dirty}
        </p>
      ) : null}
      {writable &&
      letter &&
      letter.body.length > 0 &&
      !shownApproved &&
      !dirty &&
      hash.length === 64 ? (
        <form action={approveQuoteLetterAction} className="quote-actions">
          <input type="hidden" name="quote" value={quoteId} />
          <input type="hidden" name="revision" value={String(letter.revision)} />
          <input type="hidden" name="hash" value={hash} />
          <Submit label={labels.approve} primary />
        </form>
      ) : null}
      {print}
      {writable && shownApproved && letter?.state === "approved" ? (
        mail.length === 0 ? (
          <p className="field__hint" data-quote-letter-print-only="">
            {labels.noMail}
          </p>
        ) : (
          <LetterSendForm
            quoteId={quoteId}
            revision={letter.revision}
            hash={hash}
            mail={mail}
            labels={{
              sendHint: labels.sendHint,
              channel: labels.channel,
              recipient: labels.recipient,
              send: labels.send,
            }}
          />
        )
      ) : null}
    </>
  );
}

// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  approveQuoteLetter,
  closeQuoteLetterSend,
  decideShareText,
  issueQuoteShare,
  previewQuoteShareDocument,
  QuoteDeniedError,
  QuoteInputError,
  QuoteLineRefusedError,
  QuoteSalesOffError,
  revokeQuoteShare,
  saveQuoteLetter,
  sendQuoteEmail,
  sendQuoteLetter,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { QUOTE_EMAIL_FAILURE_CODES } from "./quote-email-codes";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

function uuid(value: string): string | undefined {
  return UUID.test(value) ? value : undefined;
}

function refused(error: unknown): string {
  if (error instanceof QuoteSalesOffError) return "sales_off";
  if (error instanceof QuoteDeniedError) return "denied";
  if (error instanceof QuoteLineRefusedError)
    return error.problem === "production" ? "share_production" : "share_line";
  if (error instanceof QuoteInputError) {
    if (error.message === "letter send refused: quote") return "letter_changed";
    if (error.message === "letter send refused: mail") return "letter_thread";
    if (error.message === "quote email refused: superseded") return "email_superseded";
    if (error.message === "quote email refused: cancelled") return "email_cancelled";
    if (error.message === "quote email refused: erased") return "email_erased";
    if (error.message === "quote email refused: missing_texts") return "missing_texts";
    if (error.message === "quote email refused: not_published") return "email_not_published";
    if (error.message === "quote email refused: no_mailbox") return "email_no_mailbox";
    if (error.message === "quote email refused: recipient") return "email_recipient";
    if (error.message === "quote email refused: refused") return "email_refused";
    if (error.message === "quote email refused: too_large") return "email_too_large";
    if (error.message === "quote email refused: mail_off") return "email_mail_off";
    if (error.message === "quote email refused: already_sent") return "email_already_sent";
    if (error.message === "share text refused") return "share_undecided";
    if (error.message === "share changed") return "share_changed";
    if (error.message === "share unprintable") return "share_unprintable";
    if (error.message.includes("conversation")) return "letter_thread";
    if (error.message.includes("recipient")) return "letter_recipient";
    if (error.message.includes("share field refused")) return "share_field";
    if (error.message.includes("prepare")) return "letter_prepare";
    return "invalid";
  }
  logEvent("quote.failed", error);
  return "unavailable";
}

async function personOf() {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  return requirePerson(requestHeaders);
}

export async function saveQuoteLetterAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "letter_saved";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await saveQuoteLetter(pool, companyId, person, quote, text(form, "body"));
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#letter`);
  redirect("/vendite/quotes?code=unavailable");
}

export async function approveQuoteLetterAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  // No banner for a success: the form says it only over the approved text.
  let code = "letter_approved";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await approveQuoteLetter(pool, companyId, person, quote, {
        revision: text(form, "revision"),
        hash: text(form, "hash"),
      });
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#letter`);
  redirect("/vendite/quotes?code=unavailable");
}

export async function sendQuoteLetterAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "letter_sent";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      const letter = await sendQuoteLetter(pool, companyId, person, quote, {
        revision: text(form, "revision"),
        hash: text(form, "hash"),
        threadId: text(form, "thread"),
        recipient: text(form, "recipient"),
      });
      if (letter.state === "uncertain") code = "letter_uncertain";
      else if (letter.state === "approved") code = "letter_refused";
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#letter`);
  redirect("/vendite/quotes?code=unavailable");
}

export async function closeQuoteLetterSendAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  const outcome = text(form, "outcome");
  let code = outcome === "sent" ? "letter_sent" : "letter_closed";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await closeQuoteLetterSend(pool, companyId, person, quote, text(form, "attempt"), outcome);
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#letter`);
  redirect("/vendite/quotes?code=unavailable");
}

export async function decideShareTextAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "share_text";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await decideShareText(pool, companyId, person, quote, {
        hash: text(form, "hash"),
        choice: text(form, "choice"),
        corrected: text(form, "corrected"),
      });
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#share`);
  redirect("/vendite/quotes?code=unavailable");
}

export interface SharePreviewState {
  readonly revision?: number;
  readonly hash?: string;
  readonly fields?: Record<string, boolean>;
  readonly lines?: readonly string[];
  readonly catalogue?: readonly string[];
  readonly pdf?: string;
  readonly problem?: string;
  readonly attempt: number;
}

export async function previewQuoteShareAction(
  previous: SharePreviewState,
  form: FormData,
): Promise<SharePreviewState> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (pool === undefined || companyId === undefined || quote === undefined) {
    return { problem: "unavailable", attempt: previous.attempt + 1 };
  }
  try {
    const preview = await previewQuoteShareDocument(pool, companyId, person, quote);
    return {
      revision: preview.revision,
      hash: preview.hash,
      fields: preview.fields,
      lines: preview.lines,
      catalogue: preview.catalogue,
      pdf: preview.pdf,
      attempt: previous.attempt + 1,
    };
  } catch (error) {
    return { problem: refused(error), attempt: previous.attempt + 1 };
  }
}

export interface ShareIssueState {
  readonly url?: string;
  readonly problem?: string;
  readonly attempt: number;
}

export async function issueQuoteShareAction(
  previous: ShareIssueState,
  form: FormData,
): Promise<ShareIssueState> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  if (pool === undefined || companyId === undefined || quote === undefined) {
    return { problem: "unavailable", attempt: previous.attempt + 1 };
  }
  try {
    const issued = await issueQuoteShare(pool, companyId, person, quote, {
      revision: text(form, "revision"),
      hash: text(form, "hash"),
    });
    revalidatePath(`/vendite/quotes/${quote}`);
    return { url: issued.url, attempt: previous.attempt + 1 };
  } catch (error) {
    return { problem: refused(error), attempt: previous.attempt + 1 };
  }
}

export async function revokeQuoteShareAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "share_revoked";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await revokeQuoteShare(pool, companyId, person, quote);
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#share`);
  redirect("/vendite/quotes?code=unavailable");
}

export async function sendQuoteEmailAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "email_sent";
  if (pool === undefined || companyId === undefined || quote === undefined) {
    code = "unavailable";
  } else {
    const envBase = process.env.WEFT_BASE_URL?.trim();
    const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
    const proto = requestHeaders.get("x-forwarded-proto") ?? "http";
    const baseUrl = envBase || (host ? `${proto}://${host}` : "");
    try {
      const sent = await sendQuoteEmail(pool, companyId, person, quote, {
        printId: text(form, "print"),
        revision: text(form, "revision"),
        seenSendId: text(form, "seenSend") || null,
        seenSendStatus: text(form, "seenSendStatus") || null,
        recipient: text(form, "recipient"),
        subject: text(form, "subject"),
        body: text(form, "body"),
        clientKey: text(form, "clientKey"),
        mode: text(form, "mode") || undefined,
        baseUrl,
      });
      if (sent.deliveryStatus === "uncertain") code = "email_uncertain";
      else if (sent.deliveryStatus === "queued") code = "email_queued";
      else if (sent.deliveryStatus === "failed") {
        code =
          (sent.failureReason &&
            QUOTE_EMAIL_FAILURE_CODES[
              sent.failureReason as keyof typeof QUOTE_EMAIL_FAILURE_CODES
            ]) ||
          "email_not_sent";
      }
    } catch (error) {
      code = refused(error);
    }
  }
  if (quote) redirect(`/vendite/quotes/${quote}?code=${code}#quote-email`);
  redirect("/vendite/quotes?code=unavailable");
}

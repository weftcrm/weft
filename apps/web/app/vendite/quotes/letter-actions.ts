// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  approveQuoteLetter,
  decideShareText,
  issueQuoteShare,
  prepareQuoteLetter,
  QuoteDeniedError,
  QuoteInputError,
  QuoteSalesOffError,
  revokeQuoteShare,
  saveQuoteLetter,
  sendQuoteLetter,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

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
  if (error instanceof QuoteInputError) {
    if (error.message.includes("conversation")) return "letter_thread";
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

export async function prepareQuoteLetterAction(form: FormData): Promise<void> {
  const person = await personOf();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const quote = uuid(text(form, "quote"));
  let code = "letter_saved";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await prepareQuoteLetter(pool, companyId, person, quote);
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
  let code = "letter_approved";
  if (pool === undefined || companyId === undefined || quote === undefined) code = "unavailable";
  else {
    try {
      await approveQuoteLetter(pool, companyId, person, quote);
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
      const letter = await sendQuoteLetter(pool, companyId, person, quote);
      if (letter.state === "uncertain") code = "letter_uncertain";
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
    const issued = await issueQuoteShare(pool, companyId, person, quote);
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

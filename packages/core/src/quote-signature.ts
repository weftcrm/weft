// SPDX-License-Identifier: AGPL-3.0-only
// Stage S93: a customer signs one revision of a quote on a tablet or computer
// by typing a code sent by SMS. This is an electronic signature with a code
// sent by SMS. It is not a qualified electronic signature.
//
// The salesperson starts the screen. The database freezes the document, the
// text the customer agrees to, the signer and the number, and opens a signing
// session bound to that one request. The customer screen holds only the token
// of that request: it reads the frozen document, asks for a code and types it,
// with no person proven. Confirmation runs as the salesperson through the
// signing session, which may run only the signature and the order it follows
// with, in one transaction.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { normalizeSmsPhone } from "@weft/plugin-sms/send";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { performAction } from "./core-actions.ts";
import {
  assertPrintable,
  loadPrintFonts,
  loadPrintTemplate,
  type PrintContent,
  PrintGlyphError,
  type PrintInput,
  type PrintLanguage,
  type PrintTemplate,
  printContent,
  printCoverage,
  renderQuotePdf,
  separateSections,
} from "./print.ts";
import { QUOTE_SIGNATURE_STARTED_REF, QUOTE_SIGNED_REF } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import { signedPrintInput, UUID } from "./quote-print.ts";
import {
  type SigningScope,
  type SmsTransport,
  sendSigningCode,
  smsPhoneKey,
  verifySigningCode,
} from "./sms.ts";

/** Why a signature cannot start or go on. Paper acceptance stays available. */
export type SignatureProblem =
  | "denied"
  | "sales_off"
  | "contact"
  | "state"
  | "totals"
  | "lines"
  | "rights"
  | "signer"
  | "minor"
  | "phone"
  | "adult"
  | "sms_off"
  | "sms_template"
  | "sms_country"
  | "changed"
  | "code"
  | "expired"
  | "missing_texts"
  | "print";

/** Why the latest screen of a revision closed, for the salesperson. */
export type SignatureClosedReason = "cancelled" | "changed" | "expired" | "replaced" | "erased";

export const SIGNATURE_LOCALES = ["it", "en"] as const;
export type SignatureLocale = (typeof SIGNATURE_LOCALES)[number];

export interface SignatureCandidate {
  id: string;
  name: string;
  quoteContact: boolean;
  problem: SignatureProblem | null;
  phones: { id: string; last4: string }[];
}

export interface SignatureOptions {
  /** Null when an SMS signature may start for some candidate. */
  problem: SignatureProblem | null;
  revision: number;
  candidates: SignatureCandidate[];
  /** The latest screen of this revision, if any. */
  last: { state: "open" | "signed" | "closed"; reason: SignatureClosedReason | null } | null;
}

export class SignatureUnavailableError extends Error {
  readonly reason: SignatureProblem;
  constructor(reason: SignatureProblem) {
    super(`signature unavailable: ${reason}`);
    this.name = "SignatureUnavailableError";
    this.reason = reason;
  }
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The hash the database keeps of a signing token. The token itself is never stored. */
export function signingTokenHash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function problemOf(error: unknown): SignatureProblem | null {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "P3931" &&
    "detail" in cause &&
    typeof cause.detail === "string"
  ) {
    return cause.detail as SignatureProblem;
  }
  return null;
}

/** Who may sign a quote and with which numbers, for the salesperson. */
export async function signatureOptions(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
): Promise<SignatureOptions | null> {
  if (!UUID.test(quote)) return null;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ value: SignatureOptions | null }>(
      "select weft.quote_sign_options($1) as value",
      [quote],
    );
    return result.rows[0]?.value ?? null;
  });
}

export interface StartSignatureInput {
  quote: string;
  signer: string;
  phone: string;
  locale: SignatureLocale;
  /** The salesperson confirms that the signer is an adult. */
  adultConfirmed: boolean;
}

/**
 * Freezes the current revision for one signer and number and returns the
 * token of the customer screen. The caller ends the salesperson's browser
 * session before it shows the screen.
 */
export async function startQuoteSignature(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: StartSignatureInput,
): Promise<{ token: string; request: string }> {
  if (
    !UUID.test(input.quote) ||
    !UUID.test(input.signer) ||
    !UUID.test(input.phone) ||
    !(SIGNATURE_LOCALES as readonly string[]).includes(input.locale)
  ) {
    throw new SignatureUnavailableError("denied");
  }
  await requireSalesBarrier();
  const chosen = await asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{
      value: SignatureDraft | { problem: SignatureProblem } | null;
    }>("select weft.quote_sign_number($1,$2,$3,$4) as value", [
      input.quote,
      input.signer,
      input.phone,
      input.locale,
    ]);
    return result.rows[0]?.value ?? null;
  });
  if (!chosen) throw new SignatureUnavailableError("denied");
  if ("problem" in chosen) throw new SignatureUnavailableError(chosen.problem);
  const normalized = normalizeSmsPhone(chosen.phone);
  if (!normalized) throw new SignatureUnavailableError("phone");
  // The signed copy must print: a glyph its fonts lack refuses the start.
  if (!(await printableCopy(chosen, input.locale))) throw new SignatureUnavailableError("print");
  const token = randomBytes(32).toString("base64url");
  const request = randomUUID();
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: QUOTE_SIGNATURE_STARTED_REF,
      target: { kind: "quote", id: input.quote },
      input: {
        request,
        signer: input.signer,
        phone: input.phone,
        locale: input.locale,
        adult: input.adultConfirmed,
        tokenHash: signingTokenHash(token).toString("hex"),
        phoneKey: smsPhoneKey(companyId, normalized.e164).toString("hex"),
        country: normalized.country,
        last4: normalized.last4,
      },
    });
  } catch (error) {
    const problem = problemOf(error);
    if (problem) throw new SignatureUnavailableError(problem);
    if (error instanceof ActionDeniedError) throw new SignatureUnavailableError("denied");
    throw error;
  }
  return { token, request };
}

/** What quote_sign_number returns: the number and what the signed copy would print. */
interface SignatureDraft {
  phone: string;
  document: unknown;
  signer: string;
  salesperson: string;
  text: string;
}

async function printableCopy(draft: SignatureDraft, locale: SignatureLocale): Promise<boolean> {
  const [template, fonts] = await Promise.all([signedTemplate(), loadPrintFonts()]);
  const copy = signedCopyInput(draft.document, locale, {
    signer: draft.signer,
    adultConfirmedBy: draft.salesperson,
    phone: "****0000",
    codeSentAt: new Date().toISOString(),
    deliveryReference: null,
    salesperson: draft.salesperson,
    signedAt: new Date().toISOString(),
    documentDigest: "0".repeat(64),
    text: draft.text,
  });
  try {
    assertPrintable(printCoverage(fonts), template, copy);
    return true;
  } catch (error) {
    if (error instanceof PrintGlyphError) return false;
    throw error;
  }
}

export type SignatureView =
  | {
      state: "open";
      locale: SignatureLocale;
      document: Record<string, unknown>;
      text: string;
      signer: string;
      last4: string;
      expiresAt: string;
      codeSent: boolean;
    }
  | { state: "signed"; locale: SignatureLocale; order: string | null }
  | { state: "unavailable"; locale: SignatureLocale };

function scopeOf(pool: pg.Pool, companyId: string, token: string): SigningScope | null {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  return { signing: pool, companyId, tokenHash: signingTokenHash(token) };
}

/** What the customer screen shows, or null for an unknown token. */
export async function openSignature(
  pool: pg.Pool,
  companyId: string,
  token: string,
): Promise<SignatureView | null> {
  const scope = scopeOf(pool, companyId, token);
  if (!scope) return null;
  return withCompany(pool, companyId, async (client) => {
    const result = await client.query<{ value: SignatureView | null }>(
      "select weft.quote_sign_view($1) as value",
      [scope.tokenHash],
    );
    return result.rows[0]?.value ?? null;
  });
}

export type SendSignatureCodeResult =
  { ok: true; uncertain: boolean } | { ok: false; reason: string };

/** Send a code to the number bound to the screen. The code is never returned. */
export async function sendSignatureCode(
  pool: pg.Pool,
  companyId: string,
  token: string,
  transport?: SmsTransport,
): Promise<SendSignatureCodeResult> {
  const scope = scopeOf(pool, companyId, token);
  if (!scope) return { ok: false, reason: "unavailable" };
  // A change the triggers do not see closes the request before a code leaves.
  // Any other refusal of the request ends the screen: the customer sees no
  // reason of the salesperson's.
  const problem = await recheck(pool, companyId, token);
  if (problem) return { ok: false, reason: problem === "changed" ? "changed" : "unavailable" };
  const sent = await sendSigningCode(scope, transport);
  if (!sent.ok) return { ok: false, reason: sent.error };
  return { ok: true, uncertain: sent.status === "uncertain" };
}

export type ConfirmSignatureResult =
  { ok: true; order: string | null } | { ok: false; reason: string; remaining?: number };

/**
 * Check the typed code and, when it matches, sign: the acceptance, its
 * evidence and the order in one transaction. A retry, or two confirmations at
 * the same time, give the same single order.
 */
export async function confirmSignature(
  pool: pg.Pool,
  companyId: string,
  token: string,
  code: string,
): Promise<ConfirmSignatureResult> {
  const scope = scopeOf(pool, companyId, token);
  if (!scope) return { ok: false, reason: "unavailable" };
  // Once the order exists, every answer is that order: never a failure.
  const signed = async (): Promise<ConfirmSignatureResult | null> => {
    const view = await openSignature(pool, companyId, token).catch(() => null);
    return view?.state === "signed" ? { ok: true, order: view.order } : null;
  };
  let checked: Awaited<ReturnType<typeof verifySigningCode>>;
  try {
    checked = await verifySigningCode(scope, code);
  } catch (error) {
    const done = await signed();
    if (done) return done;
    throw error;
  }
  if (!checked.ok) return (await signed()) ?? checked;
  const target = await withCompany(pool, companyId, async (client) => {
    const result = await client.query<{
      value: { request: string; quote: string; salesperson: string } | null;
    }>("select weft.quote_sign_target($1) as value", [scope.tokenHash]);
    return result.rows[0]?.value ?? null;
  }).catch(() => null);
  let failure: unknown = null;
  let wrote = false;
  if (target) {
    try {
      // The signing session ends in this transaction, after the order.
      await performAction(pool, {
        companyId,
        actor: { kind: "user", id: target.salesperson, credential: { kind: "signing", token } },
        via: "web",
        action: QUOTE_SIGNED_REF,
        target: { kind: "quote", id: target.quote },
        input: { request: target.request },
      });
      wrote = true;
    } catch (error) {
      failure = error;
    }
  }
  const done = await signed();
  if (done) return done;
  if (wrote) return { ok: true, order: null };
  const problem = problemOf(failure);
  // A refusal as changed is checked again by the database, which closes the screen.
  if (problem === "changed") await recheck(pool, companyId, token);
  return { ok: false, reason: problem ?? "unavailable" };
}

/**
 * Compares the frozen document with the quote as it is now, under the
 * signing session, and closes the screen when it changed. Null when nothing
 * changed or the screen is no longer open.
 */
async function recheck(pool: pg.Pool, companyId: string, token: string): Promise<string | null> {
  const hash = signingTokenHash(token);
  return withCompany(pool, companyId, async (client) => {
    await client.query("select weft.prove_signing($1)", [token]);
    const result = await client.query<{ value: string | null }>(
      "select weft.quote_sign_recheck($1) as value",
      [hash],
    );
    return result.rows[0]?.value ?? null;
  }).catch(() => null);
}

/** Ends the customer screen: the request closes and its signing session ends. */
export async function closeSignature(
  pool: pg.Pool,
  companyId: string,
  token: string,
): Promise<void> {
  const scope = scopeOf(pool, companyId, token);
  if (!scope) return;
  await withCompany(pool, companyId, (client) =>
    client.query("select weft.quote_sign_close($1)", [scope.tokenHash]),
  );
}

export interface SignatureEvidence {
  id: string;
  method: "sms_code";
  revision: number;
  number: string;
  document: Record<string, unknown>;
  documentDigest: string;
  locale: SignatureLocale;
  text: string;
  textDigest: string;
  signer: string;
  adultConfirmedBy: string | null;
  phone: string;
  deliveryId: string | null;
  deliveryReference: string | null;
  codeSentAt: string | null;
  salesperson: string;
  signedAt: string;
}

/** The evidence of an electronic signature, for those who may read the quote. */
export async function signatureEvidence(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
): Promise<SignatureEvidence | null> {
  if (!UUID.test(quote)) return null;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ value: SignatureEvidence | null }>(
      "select weft.quote_signature_for($1) as value",
      [quote],
    );
    return result.rows[0]?.value ?? null;
  });
}

/**
 * The frozen document as the customer screen shows it: the same content the
 * signed copy prints, every amount, rate, note and term, in the language of
 * the signature.
 */
export async function signatureDocument(
  snapshot: unknown,
  locale: SignatureLocale,
): Promise<PrintContent> {
  return printContent(await loadPrintTemplate(), signedPrintInput(snapshot, locale));
}

const EVIDENCE_LABELS = {
  en: {
    title: "Signed copy",
    heading: "Evidence of the signature",
    method: "Electronic signature with a code sent by SMS",
    signer: "Signer",
    adult: "Adult confirmed by",
    phone: "Code sent to",
    sent: "Code sent at",
    reference: "Delivery reference",
    salesperson: "Salesperson",
    signed: "Signed at",
    digest: "Document digest (SHA-256)",
    text: "Text accepted",
  },
  it: {
    title: "Copia firmata",
    heading: "Prova della firma",
    method: "Firma elettronica con codice inviato via SMS",
    signer: "Firmatario",
    adult: "Maggiore età confermata da",
    phone: "Codice inviato a",
    sent: "Codice inviato il",
    reference: "Riferimento di consegna",
    salesperson: "Venditore",
    signed: "Firmato il",
    digest: "Impronta del documento (SHA-256)",
    text: "Testo accettato",
  },
} as const;

function instant(value: string | null, language: PrintLanguage): string {
  if (!value) return "-";
  return (
    new Intl.DateTimeFormat(language === "it" ? "it-IT" : "en-GB", {
      dateStyle: "long",
      timeStyle: "medium",
      timeZone: "UTC",
    }).format(new Date(value)) + " UTC"
  );
}

async function signedTemplate(): Promise<PrintTemplate> {
  const base = await loadPrintTemplate();
  return {
    ...base,
    labels: {
      en: { ...base.labels.en, title: EVIDENCE_LABELS.en.title },
      it: { ...base.labels.it, title: EVIDENCE_LABELS.it.title },
    },
  };
}

type CopyEvidence = Pick<
  SignatureEvidence,
  | "signer"
  | "adultConfirmedBy"
  | "phone"
  | "codeSentAt"
  | "deliveryReference"
  | "salesperson"
  | "signedAt"
  | "documentDigest"
  | "text"
>;

/** The signed copy: the frozen document with its evidence. */
function signedCopyInput(
  document: unknown,
  language: SignatureLocale,
  evidence: CopyEvidence,
): PrintInput {
  const label = EVIDENCE_LABELS[language];
  const input = signedPrintInput(document, language);
  const proof = [
    label.method,
    `${label.signer}: ${evidence.signer}`,
    `${label.adult}: ${evidence.adultConfirmedBy ?? "-"}`,
    `${label.phone}: ${evidence.phone}`,
    `${label.sent}: ${instant(evidence.codeSentAt, language)}`,
    `${label.reference}: ${evidence.deliveryReference ?? "-"}`,
    `${label.salesperson}: ${evidence.salesperson}`,
    `${label.signed}: ${instant(evidence.signedAt, language)}`,
    `${label.digest}: ${evidence.documentDigest}`,
    `${label.text}: ${evidence.text}`,
  ].join("\n");
  if (separateSections(input)) {
    return { ...input, evidence: { heading: label.heading, body: proof } };
  }
  // Old copies included the heading and proof inside the box. Even when the
  // combined text passes 4,000 characters, their bytes must stay the same.
  return {
    ...input,
    inlineTerms: true,
    terms: [input.terms, label.heading + "\n" + proof].filter(Boolean).join("\n\n"),
  };
}

/**
 * The signed document as an A4 PDF, built from the snapshot frozen at the
 * signature, with its evidence, always in the language the
 * customer signed in. It never replaces a stored print or a signed sheet, and
 * it reads nothing of the quote as it is now.
 */
export async function downloadSignedCopy(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  quote: string,
) {
  const evidence = await signatureEvidence(pool, companyId, actor, quote);
  if (!evidence) return undefined;
  const [template, fonts] = await Promise.all([signedTemplate(), loadPrintFonts()]);
  const copy = signedCopyInput(evidence.document, evidence.locale, evidence);
  assertPrintable(printCoverage(fonts), template, copy);
  const { bytes } = await renderQuotePdf(template, fonts, copy);
  const number = evidence.number.replace(/[^A-Za-z0-9-]/g, "-");
  return {
    body: new Uint8Array(bytes),
    byteSize: bytes.length,
    fileName: `${number}-r${evidence.revision}-signed.pdf`,
  };
}

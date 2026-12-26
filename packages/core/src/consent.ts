// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import type { ConsentCopy, ConsentRequest } from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { hashImportToken, type ImportSessionCredentials } from "./import/session.ts";

export interface ConsentOption {
  plugin: string;
  pluginId: string;
  purpose: string;
  question: string;
  guardian: boolean;
  receipt: { id: string; proof: string; state: string; sha256: string } | null;
  /** `authorNotRecorded`: the older system did not say who produced the file. */
  originals?: { id: string; name: string; authorNotRecorded?: true }[];
  writable: boolean;
  status: "none" | "declared" | "yes" | "no" | "renew" | "revoked";
}
type Target = Pick<ConsentOption, "plugin" | "purpose"> & { subject: string };
export type ConsentIssue = Target & {
  channel: "link" | "tablet" | "qr" | "message" | "cancel";
  review: boolean;
} & (
    | { role: "self" }
    | { role: "parent" | "soleParent" | "guardian"; responder: string; birth: string }
  );

/** The secret of a link: it goes after the `#` of an address, and only its digest is kept. */
export function linkSecret() {
  return randomBytes(32).toString("base64url");
}
export function linkDigest(token: string) {
  return createHash("sha256").update(token).digest();
}

/** Web-only projection. A declaration is never a binding or an export grant. */
export function consentOptions(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  subject: string,
) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{ options: ConsentOption[] }>(
          "select weft.consent_options($1) options",
          [subject],
        )
      ).rows[0]?.options ?? [],
  );
}

export function consentFile(pool: pg.Pool, company: string, actor: PersonActor, receipt: string) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (await client.query<{ file: Buffer | null }>("select weft.consent_file($1) file", [receipt]))
        .rows[0]?.file ?? null,
  );
}

export function declareHistoricalConsent(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  target: Target,
  reason: string,
  session?: ImportSessionCredentials,
  roster?: { subjects: string[]; sha256: string },
) {
  return asViewer(
    pool,
    company,
    actor,
    async (client) =>
      (
        await client.query<{ ok: string | null }>(
          "select weft.consent_declare($1,$2,$3,$4,$5,$6,$7,$8,$9) ok",
          [
            target.subject,
            target.plugin,
            target.purpose,
            reason,
            session?.sessionId,
            session && hashImportToken(session.token),
            session?.batchKey,
            roster?.subjects,
            roster?.sha256,
          ],
        )
      ).rows[0]?.ok ?? false,
  );
}

export function issueConsent(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: ConsentIssue,
) {
  const token = input.channel === "message" ? undefined : linkSecret();
  return asViewer(pool, company, actor, async (client) => {
    const { subject, plugin, purpose, role, channel } = input;
    const result = await client.query("select weft.consent_issue($1,$2,$3,$4,$5,$6,$7,$8,$9) ok", [
      subject,
      plugin,
      purpose,
      channel,
      role,
      role === "self" ? subject : input.responder,
      role === "self" ? null : input.birth,
      token && linkDigest(token),
      input.review,
    ]);
    const id: string | undefined = result.rows[0]?.ok;
    if (!id) return null;
    if (channel === "cancel") return { cancelled: true as const };
    return token ? { token } : { requestId: id };
  });
}

export interface ConsentView {
  theme: string[];
  text: ConsentCopy;
  version: string;
  illustration: ConsentRequest["illustration"] | null;
  previous: "yes" | "no" | null;
}
type Confirmed = { confirmation: string; choiceDate?: string; review?: string; tablet?: boolean };

async function exchange<T>(
  pool: pg.Pool,
  company: string,
  token: string,
  answer: boolean | null,
  message?: string,
  next?: string,
) {
  if (message ? !/^[0-9a-f-]{36}$/.test(token) : !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return withCompany(
    pool,
    company,
    async (client) =>
      (
        await client.query<{ result: T | null }>("select weft.consent_answer($1,$2,$3,$4) result", [
          token && linkDigest(token),
          answer,
          message,
          next && linkDigest(next),
        ])
      ).rows[0]?.result ?? null,
  );
}

export function openConsent(pool: pg.Pool, company: string, token: string) {
  return exchange<ConsentView>(pool, company, token, null);
}

/** A trusted message adapter must correlate the invitation with the sender
 * and original outbound message before passing the inbound message ID. */
export async function answerConsent(
  pool: pg.Pool,
  company: string,
  token: string,
  reply: { choice: "yes" | "no" } | { messageId: string; reply: "SÌ" | "NO" },
): Promise<Confirmed | null> {
  const message = "messageId" in reply;
  if (
    message
      ? !["SÌ", "NO"].includes(reply.reply) || !reply.messageId
      : !["yes", "no"].includes(reply.choice)
  )
    return null;
  const yes = message ? reply.reply === "SÌ" : reply.choice === "yes";
  const review = !message && yes ? linkSecret() : undefined;
  const result = await exchange<Confirmed & { reviewable?: boolean }>(
    pool,
    company,
    token,
    yes,
    message ? reply.messageId : undefined,
    review,
  );
  if (!result) return null;
  const { confirmation, tablet, reviewable, choiceDate } = result;
  if (message) return { confirmation };
  const replyData = choiceDate ? { confirmation, choiceDate } : { confirmation };
  if (tablet) return { ...replyData, tablet };
  return reviewable && review ? { ...replyData, review } : replyData;
}

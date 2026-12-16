// SPDX-License-Identifier: AGPL-3.0-only

import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import type { ContactStatus } from "./contact-statuses.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { type QuoteDocument, quoteDocumentOf } from "./quotes.ts";

export type ReviewRequest =
  | { action: "core.quote.cancelled"; target: string; input: Record<string, never> }
  | { action: "core.order.created"; target: string; input: { previous: null; change: null } }
  | {
      action: "core.person.roles_set" | "core.person.sites_set";
      target: string;
      input: { ids: string[] };
    }
  | {
      action: "core.contact.merged" | "core.contact.unmerged";
      target: string;
      input: { absorbedId: string };
    }
  | {
      action: "core.contact.status_changed_many";
      target: string;
      input: { contacts: string[]; status: string };
    };

export interface ConfirmationView {
  action: ReviewRequest["action"];
  target: string;
  contacts: { id: string; name: string; status: Pick<ContactStatus, "label" | "readyKey"> }[];
  destination: Pick<ContactStatus, "label" | "readyKey"> | null;
  title?: string;
  number?: string;
  revision?: number;
  document?: QuoteDocument;
  deal?: string;
  dealTitle?: string;
  member?: string;
  before?: Assignment[];
  after?: Assignment[];
  moved?: Partial<
    Record<"note" | "channel" | "status_change" | "activity" | "deal" | "quote", number>
  >;
  timeZone: string;
}

export interface Assignment {
  name: string | null;
  ready_key?: string | null;
}

export type Confirmation =
  | {
      state: "pending" | "approved";
      view: ConfirmationView;
      label: string;
      expires: string;
      nonce: string | null;
      digest: string;
    }
  | { state: "denied" | "bound" | "failed" | "changed" | "done" | "expired" };

export interface Decision {
  decision: "approved" | "denied";
  nonce: string;
  digest: string;
}

export function requestConfirmation(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  request: ReviewRequest,
): Promise<string> {
  return asViewer(
    pool,
    companyId,
    actor,
    async (client) =>
      (
        await client.query("select weft.request_confirmation($1,$2,$3) as id", [
          request.action,
          request.target,
          request.input,
        ])
      ).rows[0].id,
  );
}

export function reviewConfirmation(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  id: string,
  decision?: Decision,
): Promise<Confirmation> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result: Confirmation = (
      await client.query("select weft.review_confirmation($1,$2,$3,$4) as review", [
        id,
        decision?.decision,
        decision?.nonce,
        decision?.digest,
      ])
    ).rows[0].review;
    if ("view" in result && result.view.document)
      result.view.document = quoteDocumentOf(result.view.document);
    return result;
  });
}

// The decision commits separately. Re-entry after a lost response can only
// start a still-unbound approval from the original browser session.
export async function executeConfirmation(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  id: string,
): Promise<void> {
  if (actor.credential.kind !== "web") throw new Error("Web session required");
  const review = await reviewConfirmation(pool, companyId, actor, id);
  if (review.state !== "approved") return;
  const { action, target } = review.view;
  await performAction(pool, {
    companyId,
    actor: {
      kind: "user",
      id: actor.id,
      credential: { kind: "confirmed", session: actor.credential.session, confirmation: id },
    },
    via: "mcp",
    action: `${action}@1`,
    target: {
      kind: action.startsWith("core.contact.")
        ? "contact"
        : action.startsWith("core.person.")
          ? "user"
          : "quote",
      id: target,
    },
  });
}

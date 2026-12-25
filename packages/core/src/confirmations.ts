// SPDX-License-Identifier: AGPL-3.0-only

import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import type { HandoverStop } from "./contact-handover.ts";
import type { ContactStatus } from "./contact-statuses.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { type QuoteDocument, type QuoteRule, quoteDocumentOf } from "./quotes.ts";

type Numbering = {
  quotePrefix: string;
  quoteTemplate: string;
  orderPrefix: string;
  orderTemplate: string;
};
export type OrderChange =
  | { remove: string }
  | {
      kind: string;
      body: string;
      quantity: number;
      priceId: string | null;
      category: string | null;
      discountBps: 0;
    };

export type ReviewRequest =
  | { action: "core.plugin.record.reviewed"; target: string; input: Record<string, unknown> }
  | { action: "core.quote_line.removed"; target: string; input: { lineId: string } }
  | {
      action: "core.catalog.price_set";
      target: string;
      input: { listId: string; variantId: string; amountMinor: string };
    }
  | { action: "core.catalog.regime_selected"; target: string; input: { regimeId: string } }
  | { action: "core.catalog.numbering_changed"; target: string; input: Numbering }
  | { action: "core.catalog.quote_rule_changed"; target: string; input: { rule: QuoteRule } }
  | {
      action: "core.order.revised";
      target: string;
      input: { previous: string; change: OrderChange };
    }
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
      action: "core.contact.handed_over";
      target: string;
      input: { from: string; to: string; reason: "given" };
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
  pluginWrite?: {
    contactName?: string | null;
    plugin_id: string;
    action: string;
    resource: string;
    record_key: string;
    op: string;
    risk: string;
    label: string;
    value: string;
  };
  destination: Pick<ContactStatus, "label" | "readyKey"> | null;
  title?: string;
  number?: string;
  revision?: number;
  document?: QuoteDocument;
  proposed?: QuoteDocument;
  removed?: string;
  price?: {
    list: string;
    product: string;
    variant: string;
    currency: string;
    included: boolean;
    old: string | null;
    amount: string;
  };
  regime?: { old: string | null; next: string; verified: boolean };
  item?: { product: string; variant: string; list: string };
  numbering?: { old: Numbering; next: Numbering };
  rule?: { old: QuoteRule; next: QuoteRule };
  deal?: string;
  dealTitle?: string;
  member?: string;
  before?: Assignment[];
  after?: Assignment[];
  moved?: Partial<
    Record<"note" | "channel" | "status_change" | "activity" | "deal" | "quote", number>
  >;
  handover?: { from: string | null; to: string | null; stops: HandoverStop[] };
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
      actorName?: string | null;
      assistantKind?: "key" | "access";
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
    if ("view" in result && result.view.proposed)
      result.view.proposed = quoteDocumentOf(result.view.proposed);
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
      kind:
        action.startsWith("core.contact.") || action === "core.plugin.record.reviewed"
          ? "contact"
          : action.startsWith("core.person.")
            ? "user"
            : action.startsWith("core.catalog.")
              ? "catalog"
              : "quote",
      id: target,
    },
  });
}

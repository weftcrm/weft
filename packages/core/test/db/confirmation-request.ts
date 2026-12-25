// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../../src/actions.ts";
import type { ReviewRequest } from "../../src/confirmations.ts";
import { asViewer } from "../../src/contacts.ts";

const tools = {
  "core.plugin.record.reviewed": "plugin.review",
  "core.contact.status_changed_many": "contact.status_bulk",
  "core.contact.handed_over": "contact.hand_over",
  "core.contact.merged": "contact.merge",
  "core.contact.unmerged": "contact.unmerge",
  "core.person.roles_set": "person.roles_set",
  "core.person.sites_set": "person.sites_set",
  "core.order.revised": "order.revise",
  "core.quote_line.removed": "quote.line_remove",
  "core.catalog.regime_selected": "catalog.regime_select",
  "core.catalog.numbering_changed": "catalog.numbering_set",
  "core.catalog.quote_rule_changed": "catalog.quote_rule_set",
  "core.catalog.price_set": "catalog.price_set",
  "core.order.created": "order.create",
  "core.quote.cancelled": "quote.cancel",
};

// Each fixture creates a distinct invitation, including repeated payloads.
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
        await client.query(
          "select weft.assistant_request($1,$2,$3,$4,gen_random_uuid()::text)->>'confirmation' as id",
          [tools[request.action], request.action, request.target, request.input],
        )
      ).rows[0].id,
  );
}

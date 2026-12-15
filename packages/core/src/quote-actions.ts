// SPDX-License-Identifier: AGPL-3.0-only
// Quote actions (S35). Adding a line can be undone while that line is still
// the one that was added. Creating a quote, registering a kind, and removing
// a line cannot: a removed line is added again. Nothing here follows another
// action. Follow stays inside the core. Each write checks the live barrier
// before it touches the database, so a stale report refuses an undo as well.
import type { ActionDef } from "./actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export const QUOTE_CREATED = "core.quote.created";
export const QUOTE_LINE_ADDED = "core.quote_line.added";
export const QUOTE_LINE_REMOVED = "core.quote_line.removed";
export const QUOTE_LINE_KIND_REGISTERED = "core.quote_line_kind.registered";

export const QUOTE_CREATED_REF = `${QUOTE_CREATED}@1`;
export const QUOTE_LINE_ADDED_REF = `${QUOTE_LINE_ADDED}@1`;
export const QUOTE_LINE_REMOVED_REF = `${QUOTE_LINE_REMOVED}@1`;
export const QUOTE_LINE_KIND_REGISTERED_REF = `${QUOTE_LINE_KIND_REGISTERED}@1`;

const KEEP = { keepDays: 365 } as const;

export interface QuoteLineAddInput {
  readonly lineId: string;
  readonly kind: string;
  readonly priceId: string | null;
  readonly body: string;
  readonly quantity: number;
  readonly category: string | null;
  readonly discountBps: number;
}

export interface QuoteLineKindInput {
  readonly id: string;
  readonly key: string;
  readonly capability: string;
  readonly printable: boolean;
  readonly itemRef: "price" | "text";
}

const QUOTE_CREATED_ACTION: ActionDef<{
  id: string;
  contactId: string;
  dealId: string | null;
  title: string;
  discountBps: number;
}> = {
  id: QUOTE_CREATED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "create", fields: ["title"] } },
  undo: {
    kind: "none",
    reason: "Once it exists, a quote gains lines. Removing one is a later slice.",
  },
  content: KEEP,
  statements: {
    create_quote: "select weft.quote_create($1, $2, $3, $4, $5, $6) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("create_quote", [
      call.callId,
      call.target.id,
      call.input.contactId,
      call.input.dealId,
      call.input.title,
      call.input.discountBps ?? 0,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const QUOTE_LINE_ADDED_ACTION: ActionDef<QuoteLineAddInput> = {
  id: QUOTE_LINE_ADDED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "inverse", action: QUOTE_LINE_REMOVED_REF },
  content: KEEP,
  statements: {
    add_line: "select weft.quote_line_add($1, $2, $3, $4, $5, $6, $7, $8, $9) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("add_line", [
      call.callId,
      call.input.lineId,
      call.target.id,
      call.input.kind,
      call.input.priceId,
      call.input.body,
      call.input.quantity,
      call.input.category ?? null,
      call.input.discountBps ?? 0,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const QUOTE_LINE_REMOVED_ACTION: ActionDef<{ lineId: string }> = {
  id: QUOTE_LINE_REMOVED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "Add the line again." },
  content: KEEP,
  statements: {
    remove_line: "select weft.quote_line_remove($1, $2, $3) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("remove_line", [
      call.callId,
      call.target.id,
      call.input.lineId,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const QUOTE_LINE_KIND_REGISTERED_ACTION: ActionDef<QuoteLineKindInput, string> = {
  id: QUOTE_LINE_KIND_REGISTERED,
  version: 1,
  target: "quote_line_kind",
  allow: {
    system: [],
    grant: { resource: "quote_line_kind", operation: "create", fields: ["key"] },
  },
  undo: {
    kind: "none",
    reason: "A registered line kind stays. Lines of an unknown kind stay text.",
  },
  content: KEEP,
  statements: {
    register_kind: "select weft.quote_line_kind_register($1, $2, $3, $4, $5, $6) as previous",
  },
  async run(data, call) {
    const written = await data.run<{ previous: string[] | null }>("register_kind", [
      call.callId,
      call.target.id,
      call.input.key,
      call.input.capability,
      call.input.printable,
      call.input.itemRef,
    ]);
    const previous = written.rows[0]?.previous ?? [];
    return { output: previous[0] ?? "", content: { previous } };
  },
};

export const QUOTE_RULE_CHANGED = "core.catalog.quote_rule_changed";
const QUOTE_RULE_ACTION: ActionDef<{ rule: string }> = {
  id: QUOTE_RULE_CHANGED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: {
    kind: "none",
    reason: "Select the previous rule in tax settings. Existing quotes keep their rule.",
  },
  content: KEEP,
  statements: { change_rule: "select weft.quote_rule_change($1, $2) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ previous: string[] }>("change_rule", [
      call.callId,
      call.input.rule,
    ]);
    return { content: { previous: result.rows[0]?.previous ?? [] } };
  },
};

export const QUOTE_ACTIONS = Object.freeze([
  QUOTE_RULE_ACTION,
  QUOTE_CREATED_ACTION,
  QUOTE_LINE_ADDED_ACTION,
  QUOTE_LINE_KIND_REGISTERED_ACTION,
  QUOTE_LINE_REMOVED_ACTION,
]);

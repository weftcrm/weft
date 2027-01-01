// SPDX-License-Identifier: AGPL-3.0-only
// Quote actions (S35, S37, S38). Adding a line can be undone while that line is
// still the one that was added on the current draft revision. Creating,
// revising or cancelling a quote, registering a kind, changing the numbering
// and removing a line cannot: numbers are never given back, and a removed
// line is added again. Creating an order follows another action, and so do the
// lines of a proposal (0138). Follow stays inside the core. Each write checks the live barrier
// before it touches the database, so a stale report refuses an undo as well.
import type { ActionData, ActionDef } from "./actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export const QUOTE_CREATED = "core.quote.created";
export const QUOTE_LINE_ADDED = "core.quote_line.added";
export const QUOTE_LINE_REMOVED = "core.quote_line.removed";
export const QUOTE_LINE_KIND_REGISTERED = "core.quote_line_kind.registered";
export const QUOTE_REVISED = "core.quote.revised";
export const QUOTE_CANCELLED = "core.quote.cancelled";

export const QUOTE_CREATED_REF = `${QUOTE_CREATED}@1`;
export const QUOTE_LINE_ADDED_REF = `${QUOTE_LINE_ADDED}@1`;
export const QUOTE_LINE_PRICED_REF = "core.quote_line.priced@1";
export const QUOTE_LINE_DISCOUNTED_REF = "core.quote_line.discounted@1";
export const QUOTE_DISCOUNTED_REF = "core.quote.discounted@1";
export const QUOTE_LINE_REMOVED_REF = `${QUOTE_LINE_REMOVED}@1`;
export const QUOTE_LINE_KIND_REGISTERED_REF = `${QUOTE_LINE_KIND_REGISTERED}@1`;
export const QUOTE_REVISED_REF = `${QUOTE_REVISED}@1`;
export const QUOTE_CANCELLED_REF = `${QUOTE_CANCELLED}@1`;

const KEEP = { keepDays: 365 } as const;

export interface QuoteLineAddInput {
  readonly custom?: {
    readonly group: string;
    readonly size: string;
    readonly language: "it" | "en";
  };
  readonly lineId: string;
  readonly kind: string;
  readonly priceId: string | null;
  readonly body: string;
  readonly quantity: number;
  readonly category: string | null;
  readonly discountBps: number;
  /** A discount in the currency on the whole line, instead of the percentage. */
  readonly discountMinor?: string;
  /** The price a person set, in minor units: of a free line, or for this customer only. */
  readonly unitMinor?: string;
  /** Free line only: a line of the price list has the tax of its list. */
  readonly vatIncluded?: boolean;
  /** A line of a kind with declared rules: what weft.quote_line_offer takes, then the summary seen. */
  readonly checked?: readonly unknown[];
}

/** A checked line of a proposal. */
type ProposedLineInput = Pick<QuoteLineAddInput, "lineId" | "checked">;

/** The save of a proposal, which happens once and only with the total that the person saw. */
export interface ProposalStart {
  readonly contactId: string;
  readonly firstLine: string;
  /** The summaries that the person saw. */
  readonly seen: readonly unknown[];
  /**
   * Takes the quote as it is under the lock, before the lines, and as it is with them when only the
   * database can tell. Throws when the total is another.
   */
  readonly agree: (stored: unknown, after?: unknown) => void;
}
const PROPOSAL_STATEMENTS = {
  start_proposal: "select weft.quote_proposal_start($1, $2, $3) as stored",
  proposal_after: "select weft.quote_with_lines($1, $2::jsonb) as stored",
};
async function startProposal(data: ActionData, quote: string, proposal?: ProposalStart) {
  if (!proposal) return;
  const values = [quote, proposal.contactId, proposal.firstLine];
  const { rows } = await data.run<{ stored: unknown }>("start_proposal", values);
  const stored = rows[0]?.stored;
  if (!Object(stored).discountMinor) return proposal.agree(stored);
  const lines = [quote, JSON.stringify(proposal.seen)];
  const after = await data.run<{ stored: unknown }>("proposal_after", lines);
  proposal.agree(stored, after.rows[0]?.stored);
}

/** The other lines of a proposal, each with a fact of its own, all in the transaction of the call. */
const linesOf = (quote: string, lines: readonly ProposedLineInput[] = []) => ({
  follow: lines.map((input) => ({
    action: QUOTE_LINE_ADDED_REF,
    target: { kind: "quote" as const, id: quote },
    input,
  })),
});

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
  lines?: readonly ProposedLineInput[];
  proposal?: ProposalStart;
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
    ...PROPOSAL_STATEMENTS,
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
    await startProposal(data, call.target.id, call.input.proposal);
    return {
      content: { previous: written.rows[0]?.previous ?? [] },
      ...linesOf(call.target.id, call.input.lines),
    };
  },
};

const QUOTE_LINE_ADDED_ACTION: ActionDef<
  QuoteLineAddInput & {
    readonly more?: readonly ProposedLineInput[];
    readonly proposal?: ProposalStart;
  }
> = {
  id: QUOTE_LINE_ADDED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "inverse", action: QUOTE_LINE_REMOVED_REF },
  content: KEEP,
  statements: {
    add_custom:
      "select weft.quote_line_add_custom($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) as previous",
    add_line: "select weft.quote_line_add($1, $2, $3, $4, $5, $6, $7, $8, $9) as previous",
    add_priced:
      "select weft.quote_line_add_priced($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) as previous",
    add_checked:
      "select weft.quote_line_add_checked($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10::jsonb) as previous",
    add_less:
      "select weft.quote_line_add_less($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) as previous",
    ...PROPOSAL_STATEMENTS,
  },
  async run(data, call) {
    await requireSalesBarrier();
    const { lineId, checked } = call.input;
    if (checked) {
      await startProposal(data, call.target.id, call.input.proposal);
      const values = [call.callId, lineId, call.target.id, ...checked];
      const saved = await data.run<{ previous: string[] | null }>("add_checked", values);
      return {
        content: { previous: saved.rows[0]?.previous ?? [] },
        ...linesOf(call.target.id, call.input.more),
      };
    }
    const { unitMinor, vatIncluded, discountMinor, custom } = call.input;
    const own = unitMinor === undefined ? [] : [unitMinor, vatIncluded ?? null];
    const written = await data.run<{ previous: string[] | null }>(
      custom ? "add_custom" : discountMinor ? "add_less" : own[0] ? "add_priced" : "add_line",
      [
        call.callId,
        call.input.lineId,
        call.target.id,
        call.input.kind,
        call.input.priceId,
        call.input.body,
        call.input.quantity,
        call.input.category ?? null,
        ...(custom
          ? [
              call.input.discountBps ?? 0,
              unitMinor ?? null,
              discountMinor ?? null,
              JSON.stringify(custom),
            ]
          : discountMinor
            ? [unitMinor ?? null, vatIncluded ?? null, discountMinor]
            : [call.input.discountBps ?? 0, ...own]),
      ],
    );
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

/** A null price goes back to the list price that the line keeps. */
export interface QuoteLinePriceInput {
  readonly lineId: string;
  readonly unitMinor: string | null;
  readonly seenMinor: string;
  /** A total of zero is wanted. */
  readonly zero: boolean;
}

const QUOTE_LINE_PRICED_ACTION: ActionDef<QuoteLinePriceInput> = {
  id: "core.quote_line.priced",
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "inverse", action: QUOTE_LINE_PRICED_REF },
  content: KEEP,
  statements: { price_line: "select weft.quote_line_price($1, $2, $3, $4, $5, $6) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("price_line", [
      call.callId,
      call.target.id,
      call.input.lineId,
      call.input.unitMinor,
      call.input.seenMinor,
      call.input.zero,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

/** The discount as it was on the page, and the new one. A total of zero says that it is wanted. */
export interface QuoteLineDiscountInput {
  readonly lineId: string;
  readonly discountBps: number;
  readonly discountMinor: string | null;
  readonly seenBps: number;
  readonly seenMinor: string | null;
  readonly zero: boolean;
}

const QUOTE_LINE_DISCOUNTED_ACTION: ActionDef<QuoteLineDiscountInput> = {
  id: "core.quote_line.discounted",
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "inverse", action: QUOTE_LINE_DISCOUNTED_REF },
  content: KEEP,
  statements: {
    discount_line: "select weft.quote_line_discount($1, $2, $3, $4, $5, $6, $7, $8) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("discount_line", [
      call.callId,
      call.target.id,
      call.input.lineId,
      call.input.discountBps,
      call.input.discountMinor,
      call.input.seenBps,
      call.input.seenMinor,
      call.input.zero,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

/** `payMinor` is the final amount that the person wrote: what is over it is the rounding. */
export interface QuoteDiscountInput {
  readonly discountBps: number;
  readonly discountMinor: string | null;
  readonly payMinor: string | null;
  readonly seenMinor: string;
  readonly zero: boolean;
}

const QUOTE_DISCOUNTED_ACTION: ActionDef<QuoteDiscountInput> = {
  id: "core.quote.discounted",
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "inverse", action: QUOTE_DISCOUNTED_REF },
  content: KEEP,
  statements: {
    discount_quote: "select weft.quote_discount_set($1, $2, $3, $4, $5, $6, $7) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("discount_quote", [
      call.callId,
      call.target.id,
      call.input.discountBps,
      call.input.discountMinor,
      call.input.payMinor,
      call.input.seenMinor,
      call.input.zero,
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

export const DELIVERY_DAYS_CHANGED = "core.catalog.delivery_days_changed";
const DELIVERY_DAYS_ACTION: ActionDef<{ days: number | null }> = {
  id: DELIVERY_DAYS_CHANGED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "Change delivery days again for future orders." },
  content: KEEP,
  statements: { change_days: "select weft.delivery_days_change($1, $2) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ previous: string[] }>("change_days", [
      call.callId,
      call.input.days,
    ]);
    return { content: { previous: result.rows[0]?.previous ?? [] } };
  },
};

export const SIGNER_RULE_CHANGED = "core.catalog.signer_rule_changed";
const SIGNER_RULE_ACTION: ActionDef<{ only: boolean }> = {
  id: SIGNER_RULE_CHANGED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "Change who may sign in Sales settings." },
  content: KEEP,
  statements: { change_signer: "select weft.signer_rule_change($1, $2) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ previous: string[] }>("change_signer", [
      call.callId,
      call.input.only,
    ]);
    return { content: { previous: result.rows[0]?.previous ?? [] } };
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

// The target is the draft revision that becomes superseded; the input names
// the new revision.
const QUOTE_REVISED_ACTION: ActionDef<{ id: string }> = {
  id: QUOTE_REVISED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: {
    kind: "none",
    reason: "A revision keeps its number. Cancel it, or revise it again.",
  },
  content: KEEP,
  statements: { revise_quote: "select weft.quote_revise($1, $2, $3) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("revise_quote", [
      call.callId,
      call.target.id,
      call.input.id,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const QUOTE_CANCELLED_ACTION: ActionDef<Record<string, never>> = {
  id: QUOTE_CANCELLED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "A cancelled quote keeps its number. Draft a new quote." },
  content: KEEP,
  statements: { cancel_quote: "select weft.quote_cancel($1, $2) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("cancel_quote", [
      call.callId,
      call.target.id,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

export const NUMBERING_CHANGED_ID = "core.catalog.numbering_changed";
const NUMBERING_ACTION: ActionDef<{
  quotePrefix: string;
  quoteTemplate: string;
  orderPrefix: string;
  orderTemplate: string;
}> = {
  id: NUMBERING_CHANGED_ID,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: {
    kind: "none",
    reason: "Save the previous format again. Existing numbers never change.",
  },
  content: KEEP,
  statements: {
    change_numbering: "select weft.document_series_change($1, $2, $3, $4, $5) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ previous: string[] }>("change_numbering", [
      call.callId,
      call.input.quotePrefix,
      call.input.quoteTemplate,
      call.input.orderPrefix,
      call.input.orderTemplate,
    ]);
    return { content: { previous: result.rows[0]?.previous ?? [] } };
  },
};

export const QUOTE_PRINTED = "core.quote.printed";
export const QUOTE_PRINTED_REF = `${QUOTE_PRINTED}@1`;

export interface QuotePrintInput {
  readonly print: string;
}

// A print is a stored file of a read-only revision as it is now. The row is
// reserved and its bytes stored before the call: the call publishes the row
// and records the print, so no fact names bytes that never reached the disk.
const QUOTE_PRINTED_ACTION: ActionDef<QuotePrintInput, string> = {
  id: QUOTE_PRINTED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "read", fields: ["title", "lines"] },
  },
  undo: {
    kind: "none",
    reason: "A print is kept as it was made. Print the quote again after a change.",
  },
  content: KEEP,
  statements: {
    publish_print: "select weft.quote_print_publish($1, $2, $3) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("publish_print", [
      call.callId,
      call.target.id,
      call.input.print,
    ]);
    const previous = written.rows[0]?.previous ?? [];
    return { output: previous[0] ?? "", content: { previous } };
  },
};

export const PRINT_SETTINGS_CHANGED = "core.catalog.print_settings_changed";
export const PRINT_SETTINGS_CHANGED_REF = `${PRINT_SETTINGS_CHANGED}@1`;

const PRINT_SETTINGS_ACTION: ActionDef<{
  terms: string;
  companyDetails: string;
  options?: object;
}> = {
  id: PRINT_SETTINGS_CHANGED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: {
    kind: "none",
    reason: "Save the previous text again. Stored prints keep the text they were made with.",
  },
  content: KEEP,
  statements: {
    save_print: "select weft.print_settings_save($1,$2,$3,$4) as previous",
    change_print: "select weft.print_settings_change($1, $2, $3) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ previous: string[] }>(
      call.input.options ? "save_print" : "change_print",
      [
        call.callId,
        call.input.terms,
        call.input.companyDetails,
        ...(call.input.options ? [JSON.stringify(call.input.options)] : []),
      ],
    );
    return { content: { previous: result.rows[0]?.previous ?? [] } };
  },
};

export const QUOTE_EDITIONS_CHANGED = "core.catalog.quote_editions_changed";

const QUOTE_EDITIONS_ACTION: ActionDef = {
  id: QUOTE_EDITIONS_CHANGED,
  version: 1,
  target: "catalog",
  // The database also checks web ownership at admission and after taking team.
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "Revocation and fresh approval are separate recorded decisions." },
  content: KEEP,
  statements: { decide: "select weft.quote_edition_change($1,$2) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    if (call.via !== "web") throw new Error("A web session is required");
    const { rows } = await data.run<{ previous: string[] }>("decide", [
      call.callId,
      JSON.stringify(call.input),
    ]);
    const previous = rows[0]?.previous;
    if (!previous?.[2]) throw new Error("Missing edition decision");
    return { output: JSON.parse(previous[2]), content: { previous } };
  },
};

export const QUOTE_ACCEPTED = "core.quote.accepted";
export const QUOTE_ACCEPTED_REF = `${QUOTE_ACCEPTED}@1`;

// One receipt audits both the uploaded bytes and the transition they seal.
const QUOTE_ACCEPTED_ACTION: ActionDef<{
  turn: string;
  print: string;
  root: string;
  attested: boolean;
}> = {
  id: QUOTE_ACCEPTED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "An accepted quote keeps its signed sheet." },
  content: KEEP,
  statements: {
    seal_review: "select weft.quote_review($1,'seal',$2,$3) as review",
    accept_quote: "select weft.quote_accept($1, $2, $3) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const { storedObjectIs } = await import("./quote-print.ts");
    const { rows } = await data.run("seal_review", [
      call.target.id,
      call.input.attested === true ? call.input.turn : null,
      call.input.print,
    ]);
    const proof = rows[0]!.review;
    const written = await data.run<{ previous: string[] }>("accept_quote", [
      call.callId,
      call.target.id,
      proof.upload,
    ]);
    // Still holding the draft, publication and receipt through the action
    // transaction. Any missing or damaged object rolls everything back.
    if (
      !(await storedObjectIs(call.input.root, proof.company, proof.original, proof.originalSize)) ||
      !(await storedObjectIs(call.input.root, proof.company, proof.scan, proof.size))
    ) {
      throw new Error("Paper review object unavailable");
    }
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

export const QUOTE_SIGNATURE_STARTED = "core.quote.signature_started";
export const QUOTE_SIGNATURE_STARTED_REF = `${QUOTE_SIGNATURE_STARTED}@1`;
export const QUOTE_SIGNED = "core.quote.signed";
export const QUOTE_SIGNED_REF = `${QUOTE_SIGNED}@1`;

export interface QuoteSignatureStartInput {
  readonly request: string;
  readonly signer: string;
  readonly phone: string;
  readonly locale: "it" | "en";
  /** The salesperson confirmed that the signer is an adult. */
  readonly adult: boolean;
  /** Hex SHA-256 of the screen token. The token itself is never stored. */
  readonly tokenHash: string;
  /** Hex keyed hash of the number, as the SMS stage keys it. */
  readonly phoneKey: string;
  readonly country: string;
  readonly last4: string;
}

// S93. The salesperson freezes one revision for one signer and number and
// hands the screen to the customer. The database checks the number again.
const QUOTE_SIGNATURE_STARTED_ACTION: ActionDef<QuoteSignatureStartInput> = {
  id: QUOTE_SIGNATURE_STARTED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "A new signature screen closes the previous one." },
  content: KEEP,
  statements: {
    start_signature:
      "select weft.quote_sign_start($1,$2,$3,$4,$5,$6,$7,decode($8,'hex'),decode($9,'hex'),$10,$11) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const input = call.input;
    const written = await data.run<{ previous: string[] }>("start_signature", [
      call.callId,
      call.target.id,
      input.request,
      input.signer,
      input.phone,
      input.locale,
      input.adult === true,
      input.tokenHash,
      input.phoneKey,
      input.country,
      input.last4,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

// S93. One signature is one order: the order follows in the same transaction.
const QUOTE_SIGNED_ACTION: ActionDef<{ request: string }> = {
  id: QUOTE_SIGNED,
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "A signed quote keeps its signature and its evidence." },
  content: KEEP,
  statements: { sign_quote: "select weft.quote_sign($1,$2,$3) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] }>("sign_quote", [
      call.callId,
      call.target.id,
      call.input.request,
    ]);
    return {
      content: { previous: written.rows[0]?.previous ?? [] },
      follow: [
        {
          action: "core.order.created@1",
          target: call.target,
          input: { previous: null, change: null },
        },
      ],
    };
  },
};

type OrderInput = {
  previous: string | null;
  change: Omit<QuoteLineAddInput, "lineId"> | { remove: string } | null;
};

function orderAction(
  id: "core.order.created" | "core.order.revised",
): ActionDef<OrderInput, string> {
  return {
    id,
    version: 1,
    target: "quote",
    allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
    undo: { kind: "none", reason: "An amendment creates a new order revision." },
    content: KEEP,
    statements: {
      own_price: "select weft.quote_line_prices($1)",
      own_discount: "select weft.quote_with_lines($1, '[]'::jsonb)",
      save_order: "select weft.order_write($1,$2,$3,$4) as receipt",
    },
    async run(data, call) {
      await requireSalesBarrier();
      // Before its migration order_write ignores a price that a person sets and takes the one of the
      // list. This function comes with the same migration, so without it nothing is saved.
      if (call.input.change && "unitMinor" in call.input.change)
        await data.run("own_price", [call.target.id]);
      // The same for a discount in the currency.
      if (call.input.change && "discountMinor" in call.input.change)
        await data.run("own_discount", [call.target.id]);
      const saved = await data.run<{ receipt: string[] }>("save_order", [
        call.callId,
        call.target.id,
        call.input.previous,
        call.input.change,
      ]);
      const receipt = saved.rows[0]?.receipt;
      // The final three fields route the follows. Only the preceding
      // revision metadata and line change belong in the audit receipt.
      const [contact, deal, stageId] = receipt?.slice(-3) ?? [];
      if (!receipt?.[0] || !contact) throw new Error("Missing order receipt");
      const result = { output: receipt[0], content: { previous: receipt.slice(0, -3) } };
      if (id === "core.order.revised") return result;
      // The deal action itself follows with the customer action if needed.
      return {
        ...result,
        follow: [
          deal
            ? {
                action: "core.deal.moved@1",
                target: { kind: "deal", id: deal },
                input: { stageId },
              }
            : {
                action: "core.contact.became_customer@1",
                target: { kind: "contact", id: contact },
                input: {},
              },
        ],
      };
    },
  };
}

export const QUOTE_LINE_COMPLETED_REF = "core.quote_line.completed@1";
interface PartInput {
  readonly line: string;
  readonly part: string;
  readonly values: Readonly<Record<string, string | number>>;
}
// A part of a draft that the customer could have signed as open for production.
const QUOTE_LINE_COMPLETED_ACTION: ActionDef<PartInput> = {
  id: "core.quote_line.completed",
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "Remove the line and add it again." },
  content: KEEP,
  statements: { complete: "select weft.quote_line_complete($1,$2,$3,$4,$5) as previous" },
  async run(data, call) {
    await requireSalesBarrier();
    const { line, part, values } = call.input;
    const saved = await data.run<{ previous: string[] | null }>("complete", [
      call.callId,
      call.target.id,
      line,
      part,
      values,
    ]);
    return { content: { previous: saved.rows[0]?.previous ?? [] } };
  },
};

export const ORDER_COMPLETED_REF = "core.order.completed@1";
interface CompletionInput extends PartInput {
  readonly order: string;
  readonly confirmedBy: string;
  readonly via: string;
  readonly on: string;
}
// A part that the customer signed as open for production. The receipt names no person.
const ORDER_COMPLETED_ACTION: ActionDef<CompletionInput, string> = {
  id: "core.order.completed",
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "A completed part creates a new order revision." },
  content: KEEP,
  statements: { complete: "select weft.order_complete($1,$2,$3,$4,$5,$6,$7,$8,$9) as receipt" },
  async run(data, call) {
    await requireSalesBarrier();
    const { order, line, part, values, confirmedBy, via, on } = call.input;
    const saved = await data.run<{ receipt: string[] }>("complete", [
      call.callId,
      call.target.id,
      order,
      line,
      part,
      values,
      confirmedBy,
      via,
      on,
    ]);
    const receipt = saved.rows[0]?.receipt;
    if (!receipt?.[0]) throw new Error("Missing order receipt");
    return { output: receipt[0], content: { previous: receipt } };
  },
};

export const ORDER_CANCELLED_REF = "core.order.cancelled@1";
interface CancellationInput {
  readonly seen: string;
  readonly reason: string;
}
// The receipt holds figures only. The reason is free text, so it stays in the row of the order.
const ORDER_CANCELLED_ACTION: ActionDef<CancellationInput> = {
  id: "core.order.cancelled",
  version: 1,
  target: "quote",
  allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
  undo: { kind: "none", reason: "A cancelled order stays cancelled. Make a new quote." },
  content: KEEP,
  statements: { cancel: "select weft.order_cancel($1,$2,$3,$4) as receipt" },
  async run(data, call) {
    await requireSalesBarrier();
    const { seen, reason } = call.input;
    const saved = await data.run<{ receipt: string[] }>("cancel", [
      call.callId,
      call.target.id,
      seen,
      reason,
    ]);
    return { content: { previous: saved.rows[0]?.receipt ?? [] } };
  },
};

export interface PaymentCall {
  item: string;
  request: string;
  data: unknown;
}

/** On an imported document: they share one ledger entry point and the contact as their target. */
export const HISTORIC_PAYMENT_ACTIONS: readonly string[] = [
  "core.payment.historic_recorded",
  "core.payment.balance_confirmed",
  "core.payment.balance_reopened",
];

function paymentAction(
  id:
    | "core.payment.recorded"
    | "core.payment.historic_recorded"
    | "core.payment.balance_confirmed"
    | "core.payment.balance_reopened"
    | "core.bank_account.added"
    | "core.bank_account.archived",
): ActionDef<PaymentCall, string> {
  const [target, field, post] =
    id === "core.payment.recorded"
      ? (["quote", "lines", "post_payment"] as const)
      : HISTORIC_PAYMENT_ACTIONS.includes(id)
        ? (["contact", "activities", "post_historic_payment"] as const)
        : (["company", "bank_accounts", "post_payment"] as const);
  return {
    id,
    version: 1,
    target,
    allow: {
      system: [],
      grant: {
        resource: target,
        operation: "update",
        fields: [field],
      },
    },
    undo: {
      kind: "none",
      reason: "Payments require explicit reversals and bank accounts are archived.",
    },
    content: KEEP,
    statements: { post: `select weft.${post}($1,$2,$3,$4) as receipt` },
    async run(data, call) {
      await requireSalesBarrier();
      const { item, request, data: entry } = call.input;
      const result = await data.run<{ receipt: string[] }>("post", [
        call.callId,
        item,
        request,
        entry,
      ]);
      const [output, ...previous] = result.rows[0]?.receipt ?? [];
      if (!output) throw new Error("Missing payment receipt");
      return { output, content: { previous } };
    },
  };
}

export const SHARE_SETTINGS_CHANGED = "core.catalog.share_settings_changed";
export const SHARE_SETTINGS_CHANGED_REF = `${SHARE_SETTINGS_CHANGED}@1`;
export const LETTER_SAVED = "core.quote.letter_saved";
export const LETTER_SAVED_REF = `${LETTER_SAVED}@1`;
export const LETTER_APPROVED = "core.quote.letter_approved";
export const LETTER_APPROVED_REF = `${LETTER_APPROVED}@1`;
export const LETTER_SENT = "core.quote.letter_sent";
export const LETTER_SENT_REF = `${LETTER_SENT}@1`;
export const LETTER_SEND_CLOSED = "core.quote.letter_send_closed";
export const LETTER_SEND_CLOSED_REF = `${LETTER_SEND_CLOSED}@1`;
export const QUOTE_EMAILED = "core.quote.emailed";
export const QUOTE_EMAILED_REF = `${QUOTE_EMAILED}@1`;
export const SHARE_ISSUED = "core.quote.share_issued";
export const SHARE_ISSUED_REF = `${SHARE_ISSUED}@1`;
export const SHARE_REVOKED = "core.quote.share_revoked";
export const SHARE_REVOKED_REF = `${SHARE_REVOKED}@1`;
export const SHARE_TEXT_DECIDED = "core.quote.share_text_decided";
export const SHARE_TEXT_DECIDED_REF = `${SHARE_TEXT_DECIDED}@1`;

function previousOf(value: unknown): string[] {
  if (
    value !== null &&
    typeof value === "object" &&
    "previous" in value &&
    Array.isArray((value as { previous: unknown }).previous)
  ) {
    return (value as { previous: unknown[] }).previous.map((item) => String(item));
  }
  return [];
}

function withoutPrevious(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const { previous: _previous, ...rest } = value as Record<string, unknown>;
  return rest;
}

const SHARE_SETTINGS_ACTION: ActionDef<{
  seconds: number;
  opens: number;
  fields: Record<string, boolean>;
  warning: boolean;
}> = {
  id: SHARE_SETTINGS_CHANGED,
  version: 1,
  target: "catalog",
  allow: { system: [], grant: { resource: "catalog", operation: "update", fields: ["regime"] } },
  undo: { kind: "none", reason: "Save the previous supplier-link settings again." },
  content: KEEP,
  statements: {
    change_share: "select weft.quote_share_settings_change($1, $2, $3, $4, $5) as settings",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ settings: unknown }>("change_share", [
      call.callId,
      call.input.seconds,
      call.input.opens,
      call.input.fields,
      call.input.warning,
    ]);
    const settings = result.rows[0]?.settings;
    return { output: withoutPrevious(settings), content: { previous: previousOf(settings) } };
  },
};

const LETTER_SAVED_ACTION: ActionDef<{ body: string }> = {
  id: LETTER_SAVED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: { kind: "none", reason: "Save the previous letter text again." },
  content: KEEP,
  statements: { save_letter: "select weft.quote_letter_save($1, $2, $3) as letter" },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ letter: unknown }>("save_letter", [
      call.callId,
      call.target.id,
      call.input.body,
    ]);
    const letter = result.rows[0]?.letter;
    return { output: withoutPrevious(letter), content: { previous: previousOf(letter) } };
  },
};

const LETTER_APPROVED_ACTION: ActionDef<{ revision: number; hash: Buffer }> = {
  id: LETTER_APPROVED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: { kind: "none", reason: "An approved letter stays bound to that text and revision." },
  content: KEEP,
  statements: {
    approve_letter: "select weft.quote_letter_approve($1, $2, $3, $4) as letter",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ letter: unknown }>("approve_letter", [
      call.callId,
      call.target.id,
      call.input.revision,
      call.input.hash,
    ]);
    const letter = result.rows[0]?.letter;
    return { output: withoutPrevious(letter), content: { previous: previousOf(letter) } };
  },
};

const LETTER_SENT_ACTION: ActionDef<{
  revision: number;
  hash: Buffer;
  thread: string;
  recipient: string;
}> = {
  id: LETTER_SENT,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: {
    kind: "none",
    reason: "A sent letter is not rewritten. An uncertain send is closed by the owner.",
  },
  content: KEEP,
  statements: {
    begin_send: "select weft.quote_letter_begin_send($1, $2, $3, $4, $5, $6) as started",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ started: unknown }>("begin_send", [
      call.callId,
      call.target.id,
      call.input.revision,
      call.input.hash,
      call.input.thread,
      call.input.recipient,
    ]);
    const started = result.rows[0]?.started;
    return { output: withoutPrevious(started), content: { previous: previousOf(started) } };
  },
};

const LETTER_SEND_CLOSED_ACTION: ActionDef<{ attempt: string; outcome: string }> = {
  id: LETTER_SEND_CLOSED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: {
    kind: "none",
    reason: "An uncertain send stays closed as sent or as not sent.",
  },
  content: KEEP,
  statements: {
    close_send: "select weft.quote_letter_close_send($1, $2, $3, $4) as letter",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ letter: unknown }>("close_send", [
      call.callId,
      call.target.id,
      call.input.attempt,
      call.input.outcome,
    ]);
    const letter = result.rows[0]?.letter;
    return { output: withoutPrevious(letter), content: { previous: previousOf(letter) } };
  },
};

const SHARE_ISSUED_ACTION: ActionDef<{
  bytes: Buffer;
  hash: Buffer;
  revision: number;
  fields: Record<string, boolean>;
  source: Buffer;
}> = {
  id: SHARE_ISSUED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: {
    kind: "none",
    reason: "Revoke the supplier link. A new issue replaces the previous one.",
  },
  content: KEEP,
  statements: {
    issue_share: "select weft.quote_share_issue($1, $2, $3, $4, $5, $6, $7) as issued",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ issued: unknown }>("issue_share", [
      call.callId,
      call.target.id,
      call.input.bytes,
      call.input.hash,
      call.input.revision,
      call.input.fields,
      call.input.source,
    ]);
    const issued = result.rows[0]?.issued;
    return { output: withoutPrevious(issued), content: { previous: previousOf(issued) } };
  },
};

const SHARE_REVOKED_ACTION: ActionDef<Record<string, never>> = {
  id: SHARE_REVOKED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: { kind: "none", reason: "Issue a new supplier link if the quote still needs one." },
  content: KEEP,
  statements: { revoke_share: "select weft.quote_share_revoke($1, $2) as revoked" },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ revoked: unknown }>("revoke_share", [
      call.callId,
      call.target.id,
    ]);
    const revoked = result.rows[0]?.revoked;
    const done =
      revoked !== null &&
      typeof revoked === "object" &&
      (revoked as { revoked?: unknown }).revoked === true;
    return { output: done, content: { previous: previousOf(revoked) } };
  },
};

const SHARE_TEXT_DECIDED_ACTION: ActionDef<{
  hash: Buffer;
  choice: string;
  corrected: string | null;
}> = {
  id: SHARE_TEXT_DECIDED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: { kind: "none", reason: "Decide that free text again on the same revision." },
  content: KEEP,
  statements: {
    decide_text: "select weft.quote_share_decide_text($1, $2, $3, $4, $5) as texts",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ texts: unknown }>("decide_text", [
      call.callId,
      call.target.id,
      call.input.hash,
      call.input.choice,
      call.input.corrected,
    ]);
    const texts = result.rows[0]?.texts;
    return { output: withoutPrevious(texts), content: { previous: previousOf(texts) } };
  },
};

const QUOTE_EMAILED_ACTION: ActionDef<{
  printId: string;
  revision: number;
  recipient: string;
  subject: string;
  body: string;
  clientKey: string;
  mode: string;
  asset: string | null;
  pdfBytes: Buffer | null;
  tokenHash: Buffer | null;
  fileName: string;
  seenSendId: string | null;
  seenSendStatus: string | null;
}> = {
  id: QUOTE_EMAILED,
  version: 1,
  target: "quote",
  allow: {
    system: [],
    grant: { resource: "quote", operation: "update", fields: ["lines"] },
  },
  undo: {
    kind: "none",
    reason: "A quote email cannot be unsent once delivered.",
  },
  content: KEEP,
  statements: {
    begin_email:
      "select weft.quote_email_begin($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) as started",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const result = await data.run<{ started: unknown }>("begin_email", [
      call.callId,
      call.target.id,
      call.input.printId,
      call.input.revision,
      call.input.recipient,
      call.input.subject,
      call.input.body,
      call.input.clientKey,
      call.input.mode,
      call.input.asset,
      call.input.pdfBytes,
      call.input.tokenHash,
      call.input.fileName,
      call.input.seenSendId,
      call.input.seenSendStatus,
    ]);
    const started = result.rows[0]?.started;
    return { output: withoutPrevious(started), content: { previous: previousOf(started) } };
  },
};

export const QUOTE_ACTIONS = Object.freeze([
  paymentAction("core.payment.recorded"),
  paymentAction("core.payment.historic_recorded"),
  paymentAction("core.payment.balance_confirmed"),
  paymentAction("core.payment.balance_reopened"),
  paymentAction("core.bank_account.added"),
  paymentAction("core.bank_account.archived"),
  ORDER_COMPLETED_ACTION,
  ORDER_CANCELLED_ACTION,
  QUOTE_LINE_COMPLETED_ACTION,
  QUOTE_LINE_PRICED_ACTION,
  QUOTE_LINE_DISCOUNTED_ACTION,
  QUOTE_DISCOUNTED_ACTION,
  orderAction("core.order.created"),
  orderAction("core.order.revised"),
  QUOTE_ACCEPTED_ACTION,
  QUOTE_SIGNATURE_STARTED_ACTION,
  QUOTE_SIGNED_ACTION,
  NUMBERING_ACTION,
  PRINT_SETTINGS_ACTION,
  QUOTE_EDITIONS_ACTION,
  SHARE_SETTINGS_ACTION,
  QUOTE_PRINTED_ACTION,
  DELIVERY_DAYS_ACTION,
  SIGNER_RULE_ACTION,
  QUOTE_RULE_ACTION,
  QUOTE_CANCELLED_ACTION,
  QUOTE_CREATED_ACTION,
  QUOTE_LINE_ADDED_ACTION,
  QUOTE_LINE_KIND_REGISTERED_ACTION,
  QUOTE_LINE_REMOVED_ACTION,
  QUOTE_REVISED_ACTION,
  LETTER_SAVED_ACTION,
  LETTER_APPROVED_ACTION,
  LETTER_SENT_ACTION,
  LETTER_SEND_CLOSED_ACTION,
  QUOTE_EMAILED_ACTION,
  SHARE_ISSUED_ACTION,
  SHARE_REVOKED_ACTION,
  SHARE_TEXT_DECIDED_ACTION,
]);

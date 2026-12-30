// SPDX-License-Identifier: AGPL-3.0-only
import * as core from "@weft/core/mcp-writes";
import type pg from "pg";
import { BadInput, notice, uuid } from "./reads.ts";

type Context = [pg.Pool, string, core.PersonActor];
const text = (maxLength: number) => ({ type: "string" as const, minLength: 1, maxLength });
const choice = <const T extends readonly string[]>(...values: T) => ({
  type: "string" as const,
  enum: values,
});
const ids = (minItems: number) => ({
  type: "array" as const,
  items: uuid,
  uniqueItems: true,
  minItems,
  maxItems: 100,
});
const amount = { type: "integer", minimum: 0, maximum: 999999999999 } as const;
const quantity = { type: "integer", minimum: 1, maximum: 9999 } as const;
type Field =
  | typeof amount
  | typeof quantity
  | typeof uuid
  | ReturnType<typeof text>
  | ReturnType<typeof choice>
  | ReturnType<typeof ids>;
type Fields = Record<string, Field>;
type Args<F extends Fields> = {
  [K in keyof F]: F[K] extends typeof quantity | typeof amount
    ? number
    : F[K] extends { items: unknown }
      ? string[]
      : F[K] extends { enum: readonly (infer T)[] }
        ? T
        : string;
};

function parse(field: Field, value: unknown): string | string[] | number {
  if ("minimum" in field) {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < field.minimum ||
      value > field.maximum
    )
      throw new BadInput();
    return value;
  }
  if ("items" in field) {
    if (!Array.isArray(value) || value.length < field.minItems || value.length > field.maxItems)
      throw new BadInput();
    const list = value.map((item) => parse(uuid, item) as string);
    if (new Set(list).size !== list.length) throw new BadInput();
    return list;
  }
  if (typeof value !== "string" || value.includes("\0") || /\p{Cs}/u.test(value))
    throw new BadInput();
  if ("pattern" in field) {
    if (!new RegExp(field.pattern).test(value)) throw new BadInput();
    return value.toLowerCase();
  }
  if (
    "enum" in field
      ? !field.enum.includes(value)
      : !value.length || Array.from(value).length > field.maxLength
  )
    throw new BadInput();
  return value;
}

export type Plan =
  | { kind: "read"; confirmation: string }
  | {
      kind: "write";
      undo?: { record: string; fact: string };
      run: (ctx: Context) => Promise<unknown>;
    }
  | { kind: "confirm"; request: core.ReviewRequest; key?: string };

export function operation<R extends Fields, O extends Fields>(
  name: string,
  description: string,
  required: R,
  optional: O,
  plan: (args: Args<R> & Partial<Args<O>>, company: string) => Plan,
) {
  const readOnlyHint = name === "confirmation.result";
  const properties: Fields = { ...required, ...optional };
  const keys = Object.keys(required);
  return {
    tool: {
      name,
      description: description + " " + notice,
      inputSchema: { type: "object", properties, required: keys, additionalProperties: false },
      annotations: {
        readOnlyHint,
        destructiveHint:
          !readOnlyHint &&
          ![
            "contact.create",
            "contact.note_add",
            "contact.activity_add",
            "deal.create",
            "quote.create",
            "quote.line_add",
          ].includes(name),
        openWorldHint: false,
      },
    },
    prepare(input: unknown, company: string) {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        keys.some((k) => !Object.hasOwn(input, k))
      )
        throw new BadInput();
      const values = Object.fromEntries(
        Object.entries(input).map(([k, v]) => {
          const field = properties[k];
          if (!field || !Object.hasOwn(properties, k)) throw new BadInput();
          return [k, parse(field, v)];
        }),
      );
      return plan(values as Args<R> & Partial<Args<O>>, company);
    },
  };
}

const reviewHint =
  " Requires confirmation in Weft within 15 minutes. Reuse request_key on retries. Choose a new key to repeat.";
export function review<R extends Fields>(
  name: string,
  description: string,
  required: R,
  request: (args: Args<R>, company: string) => core.ReviewRequest,
) {
  return operation(
    name,
    description + reviewHint,
    required,
    { request_key: text(64) },
    (a, company) => ({
      kind: "confirm",
      request: request(a, company),
      ...(a.request_key ? { key: a.request_key } : {}),
    }),
  );
}
const write = (run: (ctx: Context) => Promise<unknown>): Plan => ({ kind: "write", run });
const limits = core.CONTACT_LIMITS;
const localTime = text(16);
const merge = { survivor: uuid, absorbed: uuid };
export const operations = [
  operation(
    "confirmation.result",
    "Check a request made by this connection.",
    { confirmation: uuid },
    {},
    (a) => ({ kind: "read", confirmation: a.confirmation }),
  ),
  operation(
    "deal.create",
    "Create a deal for one contact.",
    { contact: uuid, title: text(80) },
    {},
    (a) => write(async (ctx) => ({ deal: await core.createDeal(...ctx, a.contact, a.title) })),
  ),
  operation(
    "deal.move",
    "Move a deal to a stage. Winning can also mark the contact as a customer.",
    { deal: uuid, stage: uuid },
    {},
    (a) =>
      write(async (ctx) => ({ changed: (await core.moveDeal(...ctx, a.deal, a.stage)).changed })),
  ),
  operation(
    "quote.create",
    "Create a draft quote without a discount. Optionally link a deal for the same contact.",
    { contact: uuid, title: text(80) },
    { deal: uuid },
    (a) =>
      write(async (ctx) => ({ quote: await core.createQuote(...ctx, a.contact, a.title, a.deal) })),
  ),
  operation(
    "quote.line_add",
    "Add a line without a discount. For vendite.product supply priceId and, only for split taxes, category. Omit both for vendite.note. If discount_web_only, add the priced line in Weft. A note with a price of its own (a free line) and a price for one customer only are set in Weft.",
    { quote: uuid, kind: text(80), body: text(500), quantity },
    { priceId: uuid, category: text(32) },
    (a) =>
      write(async (ctx) => ({
        line: await core.addQuoteLine(...ctx, a.quote, {
          kind: a.kind,
          body: a.body,
          quantity: a.quantity,
          priceId: a.priceId,
          category: a.category,
        }),
      })),
  ),
  operation(
    "contact.create",
    "Create a contact at one of your sites.",
    { name: text(limits.name), kind: choice(...core.CONTACT_KINDS), site: uuid },
    {
      source: choice(...core.CONTACT_SOURCES),
      email: text(limits.email),
      phone: text(limits.phone),
      address: text(limits.address),
    },
    ({ site, ...a }) =>
      write(async (ctx) => ({ contact: await core.createContact(...ctx, { ...a, siteId: site }) })),
  ),
  operation(
    "contact.note_add",
    "Add a note.",
    { contact: uuid, text: text(limits.note) },
    {},
    (a) => write((ctx) => core.addContactNote(...ctx, a.contact, a.text)),
  ),
  operation(
    "contact.activity_add",
    "Schedule a call, meeting or task at company local time (YYYY-MM-DDTHH:mm). A task requires an assignee. A call or meeting is yours unless you name an assignee.",
    { contact: uuid, kind: choice(...core.ACTIVITY_KINDS), title: text(200), localTime },
    { assignee: uuid },
    (a) =>
      write((ctx) =>
        core.addContactActivity(...ctx, a.contact, { ...a, assignee: a.assignee ?? null }),
      ),
  ),
  operation(
    "contact.task_change",
    "Edit title and localTime, complete, or reassign a task at its current revision.",
    {
      contact: uuid,
      operation: choice("edit", "complete", "reassign"),
      task: uuid,
      revision: uuid,
    },
    { title: text(200), localTime, assignee: uuid },
    (a) =>
      write(async (ctx) => ({
        revision: await core.changeContactTask(...ctx, a.contact, core.taskChangeInput(a)),
      })),
  ),
  operation(
    "contact.appointment_change",
    "Move a call or meeting to a new localTime, and optionally to another assignee of the shop, cancel it, close it with an outcome code of contact.activities, or say that a meeting is by video or in the shop, at its current revision.",
    {
      contact: uuid,
      operation: choice("move", "cancel", "close", "video", "shop"),
      appointment: uuid,
      revision: uuid,
    },
    { localTime, outcome: text(64), assignee: uuid },
    (a) =>
      write(async (ctx) => ({
        revision: await core.changeContactAppointment(
          ...ctx,
          a.contact,
          core.appointmentChangeInput(a),
        ),
      })),
  ),
  operation(
    "contact.phone_change",
    "Replace a phone number.",
    { contact: uuid, channel: uuid, phone: text(limits.phone) },
    {},
    (a) => write((ctx) => core.changeContactPhone(...ctx, a.contact, a.channel, a.phone)),
  ),
  operation(
    "contact.status_set",
    "Change one contact's status.",
    { contact: uuid, status: uuid },
    {},
    (a) =>
      write(async (ctx) => ({ changed: await core.setContactStatus(...ctx, a.contact, a.status) })),
  ),
  operation(
    "contact.mark_customer",
    "Mark one contact as a customer.",
    { contact: uuid },
    {},
    (a) =>
      write(async (ctx) => ({ destination: await core.markContactCustomer(...ctx, a.contact) })),
  ),
  operation(
    "contact.relation_set",
    "Link two contacts. Supply the revision to replace an existing link.",
    { contact: uuid, related: uuid, type: text(64) },
    { direction: choice("incoming", "outgoing"), revision: uuid },
    (a) =>
      write((ctx) =>
        core.setContactRelation(
          ...ctx,
          a.contact,
          core.contactRelationChange(
            a.contact,
            a.related,
            a.revision ?? null,
            a.type,
            a.direction ?? null,
          ),
        ),
      ),
  ),
  ...(["team", "owner"] as const).map((access) =>
    operation(
      access === "team" ? "contact.custom_set" : "contact.private_custom_set",
      "Set a " +
        (access === "owner" ? "private" : "shared") +
        " custom field using a JSON-encoded value. Supply its revision from contact.custom and the change is refused as conflict if someone wrote the field in the meantime.",
      { contact: uuid, field: uuid, value: text(65536) },
      { revision: text(64) },
      (a) =>
        write((ctx) =>
          core.setContactCustomValue(...ctx, a.contact, a.field, access, a.value, a.revision),
        ),
    ),
  ),
  operation(
    "contact.file_restore",
    "Restore a retained attachment.",
    { contact: uuid, file: uuid },
    {},
    (a) => write((ctx) => core.restoreContactFile(...ctx, a.contact, a.file)),
  ),
  operation(
    "history.undo",
    "Undo one eligible ordinary change.",
    {
      kind: choice("contact"),
      record: uuid,
      fact: uuid,
    },
    {},
    (a) => ({
      kind: "write",
      undo: a,
      run: (ctx) => core.undoHistory(...ctx, a.kind, a.record, a.fact),
    }),
  ),
  review("quote.cancel", "Cancel a draft quote.", { quote: uuid }, (a) => ({
    action: "core.quote.cancelled",
    target: a.quote,
    input: {},
  })),
  review(
    "quote.line_remove",
    "Remove a line from a draft quote.",
    { quote: uuid, line: uuid },
    (a) => ({ action: "core.quote_line.removed", target: a.quote, input: { lineId: a.line } }),
  ),
  review(
    "catalog.price_set",
    "Set a variant price in an existing list in minor currency units.",
    { list: uuid, variant: uuid, amountMinor: amount },
    (a) => ({
      action: "core.catalog.price_set",
      target: a.variant,
      input: { listId: a.list, variantId: a.variant, amountMinor: String(a.amountMinor) },
    }),
  ),
  review(
    "catalog.regime_select",
    "Select an enabled tax regime.",
    { regime: text(16) },
    (a, company) => ({
      action: "core.catalog.regime_selected",
      target: company,
      input: { regimeId: a.regime },
    }),
  ),
  review(
    "catalog.numbering_set",
    "Set both series. Each template needs {prefix}, {year} and {seq} or {seq:4} (width 1-9).",
    {
      quotePrefix: text(16),
      quoteTemplate: text(60),
      orderPrefix: text(16),
      orderTemplate: text(60),
    },
    ({ quotePrefix, quoteTemplate, orderPrefix, orderTemplate }, company) => ({
      action: "core.catalog.numbering_changed",
      target: company,
      input: { quotePrefix, quoteTemplate, orderPrefix, orderTemplate },
    }),
  ),
  review(
    "catalog.quote_rule_set",
    "Set the calculation rule for future documents.",
    { rule: choice("none", "before_tax", "after_tax") },
    (a, company) => ({
      action: "core.catalog.quote_rule_changed",
      target: company,
      input: { rule: a.rule },
    }),
  ),
  review(
    "order.create",
    "Create an order from an accepted quote. Win the linked deal and mark the contact as a customer.",
    { quote: uuid },
    (a) => ({
      action: "core.order.created",
      target: a.quote,
      input: { previous: null, change: null },
    }),
  ),
  operation(
    "order.revise",
    "Revise the latest order. Supply only remove (line ID), or kind, body and quantity with priceId for a product and category for split taxes. Add priced lines to orders with a document discount in Weft." +
      reviewHint,
    { quote: uuid, previous: uuid },
    {
      remove: uuid,
      kind: text(80),
      body: text(500),
      quantity,
      priceId: uuid,
      category: text(32),
      request_key: text(64),
    },
    ({ quote, previous, remove, kind, body, quantity, priceId, category, request_key }) => {
      let change: core.OrderChange;
      if (remove) {
        if (kind || body || quantity || priceId || category) throw new BadInput();
        change = { remove };
      } else {
        if (!kind || !body || !quantity || (!priceId && category)) throw new BadInput();
        change = {
          kind,
          body,
          quantity,
          priceId: priceId ?? null,
          category: category ?? null,
          discountBps: 0,
        };
      }
      return {
        kind: "confirm",
        ...(request_key ? { key: request_key } : {}),
        request: { action: "core.order.revised", target: quote, input: { previous, change } },
      };
    },
  ),
  review("contact.merge", "Move the absorbed contact into the survivor.", merge, (a) => ({
    action: "core.contact.merged",
    target: a.survivor,
    input: { absorbedId: a.absorbed },
  })),
  review("contact.unmerge", "Reverse the latest eligible merge.", merge, (a) => ({
    action: "core.contact.unmerged",
    target: a.survivor,
    input: { absorbedId: a.absorbed },
  })),
  review(
    "contact.hand_over",
    "Give a contact to a colleague of its site.",
    { contact: uuid, from: uuid, to: uuid },
    (a) => ({
      action: "core.contact.handed_over",
      target: a.contact,
      input: { from: a.from, to: a.to, reason: "given" },
    }),
  ),
  review(
    "contact.status_bulk",
    "Change all listed statuses together.",
    { contacts: ids(1), status: uuid },
    (a) => ({
      action: "core.contact.status_changed_many",
      target: a.contacts[0] ?? "",
      input: { contacts: a.contacts, status: a.status },
    }),
  ),
  review(
    "person.roles_set",
    "Replace all roles of another person.",
    { person: uuid, roles: ids(0) },
    (a) => ({ action: "core.person.roles_set", target: a.person, input: { ids: a.roles } }),
  ),
  review(
    "person.sites_set",
    "Replace all sites of another person.",
    { person: uuid, sites: ids(0) },
    (a) => ({ action: "core.person.sites_set", target: a.person, input: { ids: a.sites } }),
  ),
];

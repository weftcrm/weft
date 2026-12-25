// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type pg from "pg";
import { expect, it, vi } from "vitest";
import { selectRegime, setPrice } from "../src/catalog.ts";
import { handOverContact } from "../src/contact-handover.ts";
import { setContactStatuses } from "../src/contact-statuses.ts";
import { CORE_ACTIONS } from "../src/core-actions.ts";
import { moveDeal } from "../src/deals.ts";
import { mergeContacts, unmergeContacts } from "../src/duplicates.ts";
import { changeNumbering, DEFAULT_TEMPLATE } from "../src/numbering.ts";
import {
  cancelQuote,
  changeQuoteRule,
  createOrder,
  removeQuoteLine,
  reviseOrder,
} from "../src/quotes.ts";
import { setPersonRoles, setPersonSites } from "../src/team.ts";
import {
  catalogue,
  confirmed,
  exclusions,
  followPaths,
  ordinary,
  pluginWrites,
} from "../src/tools/catalogue.ts";
import { encodePage, pageSize, readCursor, signCursor } from "../src/tools/cursor.ts";
import { renderTools, toolsPage } from "../src/tools/docs.ts";

it("covers every action version, web submission and generated reference row", () => {
  const refs = [...ordinary, ...confirmed, ...pluginWrites]
    .map((row) => row.action)
    .concat(exclusions.flatMap((group) => group.actions));
  expect(refs.sort()).toEqual(CORE_ACTIONS.map((a) => a.ref).sort());
  expect(new Set(catalogue.map((row) => row.name)).size).toBe(catalogue.length);
  const web = join(import.meta.dirname, "../../../apps/web");
  const described = new Set([
    ...catalogue.map((row) => row.web),
    ...exclusions.flatMap((group) => group.forms),
  ]);
  for (const base of ["app", "i18n"]) {
    for (const file of readdirSync(join(web, base), { withFileTypes: true, recursive: true })) {
      if (!file.isFile() || !/(actions|route)\.ts$/.test(file.name)) continue;
      const source = readFileSync(join(file.parentPath, file.name), "utf8");
      for (const match of source.matchAll(/export (?:async )?(?:function|const) (\w+)/g)) {
        const name = match[1];
        if (!name || (file.name === "route.ts" && name !== "POST")) continue;
        expect(described, join(file.parentPath, file.name)).toContain(
          name === "POST" ? relative(join(web, "app"), file.parentPath) : name,
        );
      }
    }
  }
  expect(readFileSync(toolsPage, "utf8")).toEqual(renderTools());
});

it("authenticates the complete query and connection until the exact cursor deadline", () => {
  const key = randomBytes(32);
  const scope = {
    tool: "contact.list",
    company: "a",
    person: "b",
    connection: "c",
    filters: { site: "d", active: true },
    sort: "name",
  };
  const cursor = signCursor(key, scope, "last", 100);
  expect(readCursor(key, { ...scope, filters: { active: true, site: "d" } }, cursor, 900099)).toBe(
    "last",
  );
  for (const field of Object.keys(scope))
    expect(
      readCursor(key, { ...scope, [field]: field === "filters" ? {} : "other" }, cursor, 101),
    ).toBeNull();
  for (const time of [99, 900100]) expect(readCursor(key, scope, cursor, time)).toBeNull();
  expect(readCursor(randomBytes(32), scope, cursor, 101)).toBeNull();
  for (const bad of [
    "",
    `.${cursor}`,
    cursor.slice(1),
    `${cursor}=`,
    cursor.slice(0, -1) + (cursor.endsWith("a") ? "b" : "a"),
  ])
    expect(readCursor(key, scope, bad, 101)).toBeNull();
  expect(pageSize()).toBe(25);
  expect(pageSize(100)).toBe(100);
  expect(JSON.parse(encodePage([1], cursor))).toEqual({ rows: [1], next: cursor });
  expect(() => encodePage(Array(26), null)).toThrow();
  expect(() => encodePage(["é".repeat(32768)], cursor)).toThrow();
  expect(() => signCursor(key, { ...scope, filters: { bad: NaN } }, "x")).toThrow();
  for (const size of [0, 1.2, 101, NaN]) expect(() => pageSize(size)).toThrow();
});

// Keep the entry points, registry, handlers and nested follow logic real.
// Record the final driver arguments. The first parameter alone is registry
// bookkeeping and must be the same call id as the admitted attempt.
vi.mock("../src/context.ts", () => ({
  COMPANY_SETTING: "weft.company_id",
  withCompany: async (pool: pg.Pool, _company: string, work: (client: pg.Pool) => unknown) =>
    work(pool),
}));
vi.mock("../src/quote-gate.ts", () => ({
  requireSalesBarrier: async () => {},
  salesBarrierReady: async () => true,
}));
it("sends only reviewed values to every checked writer, including ordered and nested follows", async () => {
  const company = randomUUID(),
    person = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  const actor = {
    kind: "user",
    id: person,
    credential: { kind: "web", session: "fixture" },
  } as const;
  let withDeal = true;
  const attempts = new Map<string, string>();
  const stack: string[] = [];
  const observed = new Set<string>();
  const writes: unknown[][] = [];
  const pool = {
    async query(query: string | pg.QueryConfig, values: unknown[] = []) {
      if (typeof query === "string") {
        if (query.includes("open_person_attempt")) {
          const ref = `${values[2]}@${values[3]}`;
          attempts.set(String(values[0]), ref);
          if (stack.length && confirmed.some((row) => row.action === stack[0])) {
            observed.add([stack[0], stack.at(-1), ref].join("/"));
          }
          stack.push(ref);
        }
        if (query.includes("finish_person_call"))
          expect(stack.pop()).toBe(attempts.get(String(values[0])));
        return { rows: [{ company, person, held: true, problem: null }] };
      }
      const [call, ...args] = query.values ?? [];
      const writer = query.text.match(/select weft\.(\w+)\(/)?.[1];
      // It compares the price that the person saw, and writes nothing.
      if (writer === "price_seen") return { rows: [] };
      writes.push([attempts.get(call), writer, ...args]);
      return {
        rows: [
          {
            contacts: [a, b],
            receipt: [c, a, withDeal ? b : null, c],
            previous: [a, c, a, "won", "t", "t"],
          },
        ],
      };
    },
  } as unknown as pg.Pool;
  const ctx = [pool, company, actor] as const;
  const series = {
    quotePrefix: "Q",
    quoteTemplate: DEFAULT_TEMPLATE,
    orderPrefix: "O",
    orderTemplate: DEFAULT_TEMPLATE,
  };
  const cases: [string, () => Promise<unknown>, unknown[]][] = [
    ["contact.merge", () => mergeContacts(...ctx, a, b), [a, b]],
    ["contact.unmerge", () => unmergeContacts(...ctx, a, b), [a, b]],
    [
      "contact.hand_over",
      () => handOverContact(...ctx, a, { from: b, to: c, reason: "given", family: [] }),
      [a, b, c, "given", null],
    ],
    ["contact.status_bulk", () => setContactStatuses(...ctx, [a, b], c), [[a, b], c]],
    ["person.roles_set", () => setPersonRoles(...ctx, a, [b]), [a, [b]]],
    ["person.sites_set", () => setPersonSites(...ctx, a, [c]), [a, [c]]],
    ["quote.cancel", () => cancelQuote(...ctx, a), [a]],
    ["quote.line_remove", () => removeQuoteLine(...ctx, a, b), [a, b]],
    ["catalog.price_set", () => setPrice(...ctx, a, b, 175n), [a, b, "175"]],
    ["catalog.regime_select", () => selectRegime(...ctx, "it"), ["it"]],
    ["catalog.numbering_set", () => changeNumbering(...ctx, series), Object.values(series)],
    ["catalog.quote_rule_set", () => changeQuoteRule(...ctx, "before_tax"), ["before_tax"]],
    ["order.create", () => createOrder(...ctx, a), [a, null, null]],
    ["order.revise", () => reviseOrder(...ctx, a, b, { remove: c }), [a, b, { remove: c }]],
  ];
  expect(cases.map(([name]) => name).sort()).toEqual(confirmed.map((row) => row.name).sort());
  const status = (id: string) => ["core.contact.status_changed@1", "contact_set_status", id, c];
  const move = ["core.deal.moved@1", "deal_move", b, c];
  const customer = ["core.contact.became_customer@1", "contact_become_customer", a];
  for (const [name, run, args] of cases) {
    const row = confirmed.find((r) => r.name === name);
    await run();
    const children =
      name === "contact.status_bulk"
        ? [status(a), status(b)]
        : name === "order.create"
          ? [move, customer]
          : [];
    expect(writes.splice(0), name).toEqual([[row?.action, row?.sql, ...args], ...children]);
  }
  withDeal = false;
  await createOrder(...ctx, a);
  expect(writes.splice(0)).toEqual([
    ["core.order.created@1", "order_write", a, null, null],
    customer,
  ]);
  await moveDeal(...ctx, b, c);
  expect(writes.splice(0)).toEqual([move, customer]);
  const line = { kind: "example.text", priceId: null, body: "Details", quantity: 1 };
  await reviseOrder(...ctx, a, b, line);
  expect(writes.splice(0)).toEqual([
    ["core.order.revised@1", "order_write", a, b, { ...line, category: null, discountBps: 0 }],
  ]);
  expect(observed).toEqual(
    new Set(followPaths.map(({ root, parent, child }) => [root, parent, child].join("/"))),
  );
  for (const edge of followPaths) {
    expect(ordinary.some((row) => row.action === edge.child)).toBe(true);
    expect(confirmed.some((row) => row.action === edge.root)).toBe(true);
    expect(
      [...ordinary, ...confirmed].find((row) => row.action === edge.parent)?.follows,
    ).toContain(edge.child);
  }
});

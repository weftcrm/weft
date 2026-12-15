// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { fileRoot } from "./files.ts";
import { salesBarrierReady } from "./quote-gate.ts";
import { storedObjectIs } from "./quote-print.ts";
import { quoteDocumentOf } from "./quotes.ts";

const capabilities = ["sales.products", "sales.deals", "sales.quotes", "sales.orders"];

interface SalesOption {
  plugin: string;
  offered: Record<string, string>;
  required: Record<string, string>;
  bound: string[];
  dependants: string[];
  may_bind: boolean;
}

export function salesOffers(offered: Record<string, string>) {
  return capabilities.filter((cap) => /^1(?:\.0){0,2}$/.test(offered[cap] ?? ""));
}

export async function salesOptions(pool: pg.Pool, company: string, person: PersonActor) {
  return asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<SalesOption>("select * from weft.sales_options()");
    return rows.map((row) => ({
      ...row,
      offers: salesOffers(row.offered).filter((cap) => !(cap in row.required)),
    }));
  });
}

export async function resolveSalesProvider(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  consumer: string,
  capability: string,
) {
  return asViewer(
    pool,
    company,
    person,
    async (client) =>
      (
        await client.query<{ provider: string | null }>(
          "select weft.sales_resolve($1,$2) as provider",
          [consumer, capability],
        )
      ).rows[0]?.provider ?? null,
  );
}

class IncompatibleProvider extends Error {}

interface Probe {
  answer?: string;
  id: string;
  number?: string;
  document?: unknown;
  count?: number;
  sha?: string;
  size?: number;
}

// Version one uses the core reader. Never load a provider's code or send
// it a signed sheet. A missing object or unreadable line aborts the switch.
export async function bindSalesProvider(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  plugin: string,
  capability: string,
  root?: string,
) {
  if (!capabilities.includes(capability) || !(await salesBarrierReady())) return "denied";
  try {
    return await asViewer(pool, company, person, async (client) => {
      const { rows } = await client.query<{ record: Probe }>(
        "select weft.sales_bind($1,$2) as record",
        [plugin, capability],
      );
      const answer = rows.pop()?.record.answer;
      if (!answer) throw new Error("Missing binding result");
      for (const { record } of rows) {
        if (!record.id) throw new IncompatibleProvider();
        if (capability === "sales.orders" || capability === "sales.quotes") {
          if (!record.number || !record.document) throw new IncompatibleProvider();
          const doc = quoteDocumentOf(record.document);
          if (
            (record.count !== undefined && doc.lines.length !== record.count) ||
            doc.lines.some((line) => !line.id || !line.kind || !line.text)
          )
            throw new IncompatibleProvider();
          if (
            record.sha &&
            (!record.size ||
              !(await storedObjectIs(root ?? fileRoot(), company, record.sha, record.size)))
          )
            throw new IncompatibleProvider();
        }
      }
      if (!(await salesBarrierReady())) throw new IncompatibleProvider();
      return answer;
    });
  } catch (error) {
    if (error instanceof IncompatibleProvider) return "incompatible";
    if (error instanceof Error && "code" in error && error.code === "42501") return "denied";
    throw error;
  }
}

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
  if (!capabilities.includes(capability)) return "denied";
  if (!(await salesBarrierReady())) return "barrier";
  try {
    return await asViewer(pool, company, person, async (client) => {
      await client.query("savepoint sales_check");
      const { rows } = await client.query<{ record: Probe }>(
        "select weft.sales_bind($1,$2) as record",
        [plugin, capability],
      );
      const answer = rows.pop()?.record.answer;
      if (!answer) throw new Error("Missing binding result");
      if (answer !== "bound") return answer;
      const verified = new Set<string>();
      let ok = true;
      for (const { record } of rows) {
        if (!record.id) {
          ok = false;
          break;
        }
        if (capability !== "sales.orders" && capability !== "sales.quotes") continue;
        // A disabled line provider still leaves its saved printable text.
        try {
          const doc = quoteDocumentOf(record.document);
          if (
            !record.number ||
            (record.count !== undefined && doc.lines.length !== record.count) ||
            doc.lines.some((line) => !line.id || !line.kind || !line.text?.trim())
          ) {
            ok = false;
            break;
          }
          if (record.sha) {
            const key = `${record.sha}-${record.size}`;
            if (
              !verified.has(key) &&
              (!record.size ||
                !(await storedObjectIs(root ?? fileRoot(), company, record.sha, record.size)))
            ) {
              ok = false;
              break;
            }
            verified.add(key);
          }
        } catch {
          ok = false;
          break;
        }
      }
      const ready = await salesBarrierReady();
      if (!ok || !ready) {
        await client.query("rollback to savepoint sales_check");
        await client.query("select weft.sales_bind($1,$2,true)", [plugin, capability]);
        return ready ? "incompatible" : "barrier";
      }
      return answer;
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "42501") return "denied";
    throw error;
  }
}

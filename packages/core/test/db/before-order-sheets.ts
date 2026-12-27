// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import type pg from "pg";

/** The changes that a migration makes to functions of before, in its order. */
const changes = (migration: string, name: string, least: number) => {
  const sql = readFileSync(new URL(`../../migrations/${migration}.sql`, import.meta.url), "utf8");
  const found = [
    ...sql.matchAll(
      new RegExp(String.raw`\('(${name}[^']*)',\$x\$(.*?)\$x\$,\s*\$x\$(.*?)\$x\$\)`, "gs"),
    ),
  ];
  if (found.length < least) throw Error(`the changes of ${migration} were not found`);
  return found;
};

/**
 * Runs the work with the functions of documents and links as they were before migration 0166, and
 * puts the new ones back. The old text comes from the migrations: each of their changes is undone,
 * the last one first.
 */
export async function beforeOrderSheets<T>(admin: pg.Pool, work: () => Promise<T>): Promise<T> {
  const undone = [
    ...changes("0166_order_sheets", "(?:document_|plugin_document)", 11),
    ...changes("0167_supplier_sheets", "", 19),
    ...changes("0174_order_cancellation", "(?:document_|plugin_document|quote_share_live)", 4),
  ].reverse();
  const now = new Map<string, string>();
  const old = new Map<string, string>();
  for (const [, name = "", before = "", after = ""] of undone) {
    if (!now.has(name)) {
      const { rows } = await admin.query<{ body: string }>(
        "select pg_get_functiondef($1::regprocedure) body",
        [`weft.${name}`],
      );
      now.set(name, rows[0]?.body ?? "");
    }
    const body = old.get(name) ?? now.get(name) ?? "";
    if (body.split(after).length !== 2) throw Error(`unexpected text in ${name}`);
    old.set(
      name,
      body.replace(after, () => before),
    );
  }
  try {
    for (const body of old.values()) await admin.query(body);
    return await work();
  } finally {
    for (const body of now.values()) await admin.query(body);
  }
}

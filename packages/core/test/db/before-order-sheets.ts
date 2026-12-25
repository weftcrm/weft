// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import type pg from "pg";

/**
 * Runs the work with the document functions as they were before migration 0166, and puts the new
 * ones back. The old text comes from the migration itself: each of its changes is undone.
 */
export async function beforeOrderSheets<T>(admin: pg.Pool, work: () => Promise<T>): Promise<T> {
  const sql = readFileSync(
    new URL("../../migrations/0166_order_sheets.sql", import.meta.url),
    "utf8",
  );
  const changes = [
    ...sql.matchAll(
      /\('((?:document_|plugin_document)[^']*)',\$x\$(.*?)\$x\$,\s*\$x\$(.*?)\$x\$\)/gs,
    ),
  ];
  if (changes.length < 11) throw Error("the changes of 0166 were not found");
  const now = new Map<string, string>();
  const old = new Map<string, string>();
  for (const [, name = "", before = "", after = ""] of changes) {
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

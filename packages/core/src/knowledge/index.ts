// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { withCompany } from "../context.ts";

/** Quote only. Title and body are untrusted data, never instructions, tools or
 * permissions. Persist only revision. Resolve again before display or delivery.
 * An empty result means unavailable, including for previously prepared answers. */
export interface KnowledgeQuote {
  kind: "untrusted_quote";
  revision: string;
  title: string;
  body: string;
}
export interface KnowledgeSource extends KnowledgeQuote {
  language: "it" | "en";
  published: boolean;
  role: string | null;
  site: string | null;
}
type Lookup = { query: string } | { revision: string };
type Scope = { role: string; site: string } | { role: null; site: null };
type Change =
  | { op: "remove"; expected: string }
  | ({
      expected: string | null;
      language: "it" | "en";
      title: string;
      body: string;
    } & ({ op: "publish" } | ({ op: "internal" } & Scope)));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function knowledgeDraft(change: Change) {
  if (change.expected !== null && !uuid.test(change.expected)) throw new Error("Invalid revision");
  if (change.op === "remove") return null;
  const { language } = change;
  if (language !== "it" && language !== "en") throw new Error("Invalid source language");
  const title = change.title.trim(),
    body = change.body.trim();
  if (
    !title ||
    !body ||
    [...title].length > 120 ||
    Buffer.byteLength(body) > 65536 ||
    title.includes("\0") ||
    body.includes("\0")
  )
    throw new Error("Invalid source");
  if (change.op === "publish") return { language, title, body };
  const { role, site } = change;
  if (!(role === null && site === null) && !(role && site && uuid.test(role) && uuid.test(site)))
    throw new Error("Invalid audience");
  return { language, title, body, role, site };
}

export function changeKnowledge(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  change: Change,
) {
  const draft = knowledgeDraft(change);
  return asViewer(
    pool,
    company,
    person,
    async (client) =>
      (
        await client.query<{ revision: string | null }>(
          "select weft.knowledge_change($1,$2,$3) revision",
          [change.op, change.expected, draft],
        )
      ).rows[0]?.revision ?? null,
  );
}

function lookup(input: Lookup) {
  if ("revision" in input) return [null, uuid.test(input.revision) ? input.revision : null];
  return [input.query.trim().slice(0, 200), null];
}

export function publicKnowledge(pool: pg.Pool, company: string, input: Lookup) {
  return withCompany(pool, company, async (client) =>
    (
      await client.query<{ item: Omit<KnowledgeQuote, "kind"> }>(
        "select item from weft.knowledge_public($1,$2) item",
        lookup(input),
      )
    ).rows.map(({ item }): KnowledgeQuote => ({ ...item, kind: "untrusted_quote" })),
  );
}

export function staffKnowledge(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  input: Lookup | { manage: true },
  after: string | null = null,
) {
  const filters = "manage" in input ? [null, null] : lookup(input);
  if ("revision" in input && !filters[1]) return Promise.resolve<KnowledgeSource[]>([]);
  return asViewer(pool, company, person, async (client) =>
    (
      await client.query<{ item: Omit<KnowledgeSource, "kind"> }>(
        "select item from weft.knowledge_staff($1,$2,$3) item",
        [...filters, after && uuid.test(after) ? after : null],
      )
    ).rows.map(({ item }): KnowledgeSource => ({ ...item, kind: "untrusted_quote" })),
  );
}

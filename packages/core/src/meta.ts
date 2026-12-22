// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { page, type Query, readGraph } from "@weft/plugin-meta/backfill";
import { events, id, mapping, object, project } from "@weft/plugin-meta/leads";
import type pg from "pg";
import { metaChallenge, receiveMetaWebhook } from "./connectors/meta-webhook.ts";
import { type VaultScope, vaultKeys } from "./connectors/vault.ts";
import {
  asViewer,
  normalizeContactEmail,
  normalizeContactName,
  normalizeContactPhone,
} from "./contacts.ts";
import { withCompany } from "./context.ts";
import { open, seal } from "./two-factor.ts";

const binding = (company: string, account: string, page: string, form: string) =>
  JSON.stringify(["meta", company, account, page, form]);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function web(
  { business, companyId, actor }: VaultScope,
  op: string,
  data: unknown,
  secret: Buffer | null = null,
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (c) =>
      (await c.query("select weft.meta_web($1,$2,$3) as value", [op, data, secret])).rows[0].value,
  );
}
type Choice = { id: string; name: string };
type View = {
  owner: boolean;
  blocked: number;
  sites: Choice[] | null;
  agents: Choice[] | null;
  forms:
    | {
        label: string;
        page: string;
        form: string;
        account: string;
        failed: boolean;
        expires: string | null;
        site: string;
        agent: string;
        mapping: Record<string, string>;
        routes: Record<string, string>;
      }[]
    | null;
  alerts:
    | {
        id: string;
        label: string;
        health: boolean;
        review: string[];
        queued: boolean;
        site: string;
      }[]
    | null;
  requests:
    | {
        id: string;
        contact: string;
        name: string;
        page: string;
        form: string;
        queued: boolean;
        choices: Choice[] | null;
        warning: string | null;
        details: {
          at: string;
          platform: string;
          campaign: string | null;
          ad: string | null;
          label: string;
          invalid?: Record<string, string>;
          values: Record<string, string>;
        };
      }[]
    | null;
};
export function metaQueued(scope: VaultScope, contact: string): Promise<boolean | null> {
  return web(scope, "queued", { contact }).catch((error: unknown) => {
    // The contact page also runs before the optional intake migration during an upgrade.
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "42883" &&
      error.message.includes("weft.meta_web(")
    )
      return null;
    throw error;
  });
}
export function metaView(scope: VaultScope): Promise<View | null> {
  return web(scope, "view", {});
}
export async function metaAction(scope: VaultScope, op: string, d: Record<string, string>) {
  const company = scope.companyId;
  if (op === "app" && d.secret && d.verify) {
    const proof = randomBytes(32);
    const plain = Buffer.concat([proof, Buffer.from(JSON.stringify([d.secret, d.verify]))]);
    try {
      return await web(
        scope,
        op,
        { proof: digest(proof) },
        seal(vaultKeys().key, plain, "meta:" + company),
      );
    } finally {
      plain.fill(0);
      proof.fill(0);
    }
  }
  if (op === "assign") return web(scope, op, { contact: d.contact, agent: d.agent });
  const page = id(d.page),
    form = id(d.form);
  if (op === "remove" || op === "recover") return web(scope, op, { page, form });
  if (op !== "save" || !d.token || !d.label?.trim()) return false;
  const account = id(d.account);
  const fields = Object.fromEntries(mapping(JSON.parse(d.mapping ?? "")));
  const routes = object(JSON.parse(d.routes || "{}"));
  const plain = Buffer.from(d.token);
  try {
    return await web(
      scope,
      op,
      {
        account,
        page,
        form,
        label: d.label,
        site: d.site,
        agent: d.agent,
        expires: d.expires?.match(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/) ? d.expires + "Z" : d.expires,
        mapping: fields,
        routes,
      },
      seal(vaultKeys().key, plain, binding(company, account, page, form)),
    );
  } finally {
    plain.fill(0);
  }
}
export function importMetaOrigin(
  scope: VaultScope,
  row: {
    contact: string;
    page: string;
    form: string;
    lead: string;
    campaign: string | null;
    ad: string | null;
    at: string;
  },
) {
  return web(scope, "history", {
    contact: row.contact,
    page: id(row.page),
    form: id(row.form),
    lead: id(row.lead),
    details: {
      at: new Date(row.at).toISOString(),
      platform: "meta",
      values: {},
      label: id(row.form),
      campaign: row.campaign ? id(row.campaign) : null,
      ad: row.ad ? id(row.ad) : null,
    },
  });
}
export async function metaWebhook(business: pg.Pool, company: string, request: Request) {
  const inbound = (
    data: unknown,
    key: Buffer | null,
    blocked: Buffer | null,
  ): Promise<Buffer | null> =>
    withCompany(
      business,
      company,
      async (c) =>
        (await c.query("select weft.meta_inbound($1,$2,$3) as value", [data, key, blocked])).rows[0]
          .value,
    );
  const envelope = await inbound(null, null, null);
  if (!envelope) return new Response(null, { status: 403 });
  const key = vaultKeys().key;
  const plain = open(key, envelope, "meta:" + company);
  if (!plain) return new Response(null, { status: 503 });
  try {
    const [secret, verify] = JSON.parse(plain.subarray(32).toString());
    if (request.method === "GET") {
      const challenge = metaChallenge(new URL(request.url), Buffer.from(verify));
      return new Response(challenge, {
        status: challenge ? 200 : 403,
        headers: { "cache-control": "no-store" },
      });
    }
    const status = await receiveMetaWebhook(request, Buffer.from(secret), async (raw) => {
      let data: ReturnType<typeof events>;
      try {
        data = events(raw);
      } catch {
        data = { rows: [], failed: true };
      }
      const hash = digest(raw);
      if (
        !(await inbound(
          { ...data, hash },
          plain.subarray(0, 32),
          data.failed ? seal(key, raw, "meta-blocked:" + company + hash) : null,
        ))
      )
        throw Error("Unavailable");
    });
    return new Response(null, { status });
  } finally {
    plain.fill(0);
  }
}

interface Work extends Query {
  page: string;
  account: string;
  ticket: string;
  mapping: unknown;
  sealed: string;
}
export async function metaTick(pool: pg.Pool, company: string, send = fetch) {
  const job = (ticket: string | null, result: unknown) =>
    withCompany(
      pool,
      company,
      async (c) =>
        (await c.query("select weft.meta_job($1,$2) as value", [ticket, result])).rows[0].value,
    );
  const q: Work | null = await job(null, null);
  if (!q) return false;
  let token: Buffer | undefined;
  try {
    token =
      open(
        vaultKeys().key,
        Buffer.from(q.sealed, "hex"),
        binding(company, q.account, q.page, q.form),
      ) ?? undefined;
    if (!token) throw Error("Unavailable");
    const data = await readGraph(q, token.toString(), send);
    if ("problem" in data) await job(q.ticket, data);
    else if (!q.lead) await job(q.ticket, page(data, q.cursor));
    else {
      const details = project(data, q.lead, q.form, q.mapping);
      const v = details.values;
      const name = v.name || [v.first, v.last].filter(Boolean).join(" ");
      const normalized = {
        name: normalizeContactName(name),
        email: normalizeContactEmail(v.email),
        phone: normalizeContactPhone(v.phone),
      };
      for (const field of ["name", "email", "phone"] as const) {
        const original = field === "name" ? name : v[field];
        if (original && !normalized[field]) {
          details.invalid[field] = original;
          details.review.push(field);
        }
      }
      await job(q.ticket, { ...details, values: { ...v, ...normalized } });
    }
  } catch {
    await job(q.ticket, null);
  } finally {
    token?.fill(0);
  }
  return true;
}
export async function runMeta(pool: pg.Pool, company: string, signal: AbortSignal) {
  while (!signal.aborted) {
    if (!(await metaTick(pool, company).catch(() => false)))
      await pause(5000, undefined, { signal }).catch(() => {});
  }
}

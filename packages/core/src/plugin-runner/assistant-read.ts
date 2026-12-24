// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from "node:crypto";
import { type McpCard, readMcpValue } from "@weft/plugin-manifest";
import { checkedResponse, type RpcResponse } from "@weft/plugin-sdk";
import type pg from "pg";
import { withCompany } from "../context.ts";
import { proveCredential } from "../credentials.ts";
import * as integrity from "../plugin-integrity/index.ts";
import { repositoryRoot } from "../repository-root.ts";
import { sha256 } from "./artefact-store.ts";
import * as gate from "./gate.ts";
import { MAX_REQUESTS, object, RunnerError, request, UUID } from "./protocol.ts";

export type AssistantTransaction = <T>(work: (client: pg.PoolClient) => Promise<T>) => Promise<T>;

interface Invocation {
  company: string;
  installation: string;
  plugin: string;
  publisher: string;
  action: string;
  version: number;
  root: string;
  input: string;
  // From the host's tool definition. Only the existing contact RPC has a
  // projection here. No invocation argument can add a resource or field.
  contactFields: readonly ("name" | "phone")[];
  credential: { kind: "assistant"; token: string };
  signal: AbortSignal;
  store?: string;
  releaseRoot?: string;
  privateRelease?: () => Promise<{ digest: string; bundleDigest: string; manifest: string }>;
  list?: { limit: number; card: McpCard };
}

interface Binding {
  person: string;
  connection: string;
  credential_class: "key" | "access";
  revision: string;
  generation: string; // pg returns bigint losslessly as text
  projection: Record<string, unknown> | null;
}

// Trusted launch parameters. The bridge sends only the RPC token and
// invocation payload to the sandbox, never an assistant credential.
type Broker = {
  kind: "assistant_read";
  installation: string;
  root: string;
  action: string;
  version: number;
  releaseDigest: string;
  bundleDigest: string | undefined;
  inputDigest: string;
  token: string;
  input: string;
  signal: AbortSignal;
  /** The `performance.now()` after which nobody takes the answer. */
  expires: number;
  call(raw: unknown): Promise<RpcResponse>;
};

function refuse(): never {
  throw new RunnerError("context_denied");
}

async function verified(plugin: string, publisher: string, store?: string) {
  const release = integrity.officialPlugin(plugin, publisher);
  if (!release) return refuse();
  const checked = await integrity.copyOfficialPlugin(release, store);
  if (checked.answer !== "verified") return refuse();
  return {
    digest: release.digest,
    bundleDigest: checked.digest,
    manifest: JSON.stringify(checked.manifest),
  };
}

// Internal host boundary. The runner receives a one-invocation RPC capability.
// The assistant proof, package binding and release operation stay on this side.
export async function runAssistantRead(
  pool: pg.Pool,
  invocation: Invocation,
  execute: (broker: Broker) => Promise<unknown>,
  provedTransaction?: AssistantTransaction,
) {
  const { company, installation, plugin, publisher, action, version, root, input } = invocation;
  const credential = { ...invocation.credential };
  const { list, store, releaseRoot = repositoryRoot() } = invocation;
  const contactFields = [...invocation.contactFields];
  const signal = AbortSignal.any([invocation.signal, AbortSignal.timeout(10_000)]);
  const expires = performance.now() + 10_000;
  function live() {
    if (signal.aborted || performance.now() >= expires) refuse();
  }
  live();
  if (credential.kind !== "assistant" || !UUID.test(root)) refuse();
  if ((await gate.targetBarrierStatus(releaseRoot)) !== "barrier_ready") refuse();
  const { privateRelease } = invocation;
  const verify = privateRelease ?? (() => verified(plugin, publisher, store));
  const release = await verify();
  const token = randomBytes(32).toString("hex");
  const target = {
    kind: "assistant_read" as const,
    company,
    installation,
    plugin,
    publisher,
    action,
    version,
    root,
    inputDigest: sha256(input),
    contactFields,
    expires,
    release,
  };
  async function check(client: pg.PoolClient, record?: string, fields?: string[]) {
    live();
    const row = (
      await client.query<Binding>("select * from weft.assistant_plugin_read($1,$2,$3,$4,$5,$6)", [
        target.installation,
        target.release.manifest,
        target.action,
        target.version,
        record,
        fields,
      ])
    ).rows[0];
    live();
    return row ?? refuse();
  }
  async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>) {
    live();
    const value = provedTransaction
      ? await provedTransaction((client) => work(client))
      : await withCompany(pool, company, async (client) => {
          await proveCredential(client, credential);
          return work(client);
        });
    live();
    return value;
  }
  const context = { ...target, ...(await transaction((client) => check(client))) };
  function match(row: Binding) {
    if (
      row.person !== context.person ||
      row.connection !== context.connection ||
      row.credential_class !== context.credential_class ||
      row.revision !== context.revision ||
      row.generation !== context.generation
    )
      refuse();
  }
  async function project(client: pg.PoolClient, params: Record<string, unknown>) {
    const { resource, recordId, fields } = params;
    if (
      resource !== "core.contact" ||
      typeof recordId !== "string" ||
      !UUID.test(recordId) ||
      !Array.isArray(fields) ||
      !fields.length ||
      fields.length > 2 ||
      new Set(fields).size !== fields.length ||
      !fields.every((f) => context.contactFields.includes(f))
    )
      refuse();
    const row = await check(client, recordId, fields);
    match(row);
    return row.projection ?? refuse();
  }
  async function listRows(client: pg.PoolClient, ids?: string[]) {
    if (!list) return refuse();
    const { rows } = await client.query<{ id: string; projection: Record<string, unknown> }>(
      privateRelease
        ? "select * from weft.assistant_private_rows($1,$2,$3,$4,$5,$6)"
        : "select * from weft.assistant_plugin_sales_rows($1,$2,$3,$4,$5,$6)",
      [installation, release.manifest, action, version, list.limit, ids],
    );
    return rows;
  }
  let listed: Set<string> | undefined;
  let listing = false;
  let open = true;
  let remaining = MAX_REQUESTS;
  async function call(raw: unknown): Promise<RpcResponse> {
    if (!open || remaining-- <= 0) refuse();
    const rpc = request(raw, token);
    let result: unknown;
    if (list) {
      if (rpc.method !== "records.list" || Object.keys(rpc.params).length !== 0 || listing) {
        return refuse();
      }
      listing = true;
      const rows = await transaction(async (client) => {
        match(await check(client));
        const rows = await listRows(client);
        match(await check(client));
        return rows;
      });
      if (
        privateRelease &&
        readMcpValue({ references: rows.map((r) => r.projection) }, list.card.outputSchema) ===
          undefined
      )
        refuse();
      listed = new Set(rows.map(({ id }) => id));
      result = rows.map(({ projection }) => projection);
    } else {
      if (rpc.method !== "records.read") return refuse();
      result = await transaction((client) => project(client, rpc.params));
    }
    if (!open) refuse();
    return { id: rpc.id, ok: true, result };
  }

  let raw: unknown;
  try {
    raw = await execute({
      kind: context.kind,
      installation: context.installation,
      root: context.root,
      action: context.action,
      version: context.version,
      releaseDigest: context.release.digest,
      bundleDigest: context.release.bundleDigest,
      inputDigest: context.inputDigest,
      token,
      input,
      signal,
      expires,
      call,
    });
  } finally {
    open = false;
  }
  try {
    live();
    // Take a bounded, data-only copy before awaiting anything. Only host
    // projections can populate references in the released value.
    const copy = checkedResponse({ id: "output", ok: true, result: raw }, "output");
    if (!copy.ok) return refuse();
    const result = object(copy.result);
    if (!Object.keys(result).every((k) => ["scalar", "plugin_text", "references"].includes(k)))
      refuse();
    if (
      privateRelease &&
      (Object.keys(result).length !== 1 || !Object.hasOwn(result, "references"))
    )
      refuse();
    const { scalar, plugin_text, references = [] } = result;
    if (
      scalar !== undefined &&
      typeof scalar !== "number" &&
      typeof scalar !== "boolean" &&
      scalar !== null
    )
      refuse();
    if (
      plugin_text !== undefined &&
      (typeof plugin_text !== "string" || Buffer.byteLength(plugin_text) > 2048)
    )
      refuse();
    if (!Array.isArray(references) || references.length > MAX_REQUESTS) refuse();
    const current = await verify();
    if (
      current.digest !== context.release.digest ||
      current.bundleDigest !== context.release.bundleDigest ||
      current.manifest !== context.release.manifest
    )
      refuse();
    if ((await gate.targetBarrierStatus(releaseRoot)) !== "barrier_ready") refuse();
    return await transaction(async (client) => {
      match(await check(client));
      const rows = [];
      if (list && Object.hasOwn(result, "references")) {
        if (
          !listed ||
          references.length > list.limit ||
          new Set(references).size !== references.length ||
          !references.every((id) => typeof id === "string" && listed?.has(id))
        )
          return refuse();
        const projected = new Map(
          (await listRows(client, references)).map(({ id, projection }) => [id, projection]),
        );
        for (const id of references) rows.push(projected.get(id) ?? refuse());
      } else {
        for (const reference of references) rows.push(await project(client, object(reference)));
      }
      const output = {
        ...(scalar !== undefined && { scalar }),
        ...(plugin_text !== undefined && {
          plugin_text,
        }),
        ...((list ? Object.hasOwn(result, "references") : references.length) && {
          references: rows,
        }),
      };
      if (list && readMcpValue(output, list.card.outputSchema) === undefined) refuse();
      const released = {
        ...output,
        ...(plugin_text !== undefined && { label: "testo del plugin, può contenere dati del CRM" }),
      };
      if (Buffer.byteLength(JSON.stringify(released)) > 32 * 1024) refuse();
      // READ COMMITTED gives this last statement its own snapshot, even
      // if another transaction changed grants during projection.
      match(await check(client));
      return released;
    });
  } catch {
    throw new RunnerError("plugin_result_withdrawn");
  }
}

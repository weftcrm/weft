// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, timingSafeEqual } from "node:crypto";
import * as core from "@weft/core/mcp-writes";
import type { WriteBinding } from "@weft/core/plugin-mcp-tools";
import type pg from "pg";
import type { Identity, Transaction } from "./database.ts";
import { operations, type Plan } from "./operations.ts";
import { BadInput, notice, uuid } from "./reads.ts";

export type Prompt = { confirmation: string; url: string; requestState: string };
export class Refused extends Error {}
type Result = { confirmation: string; status: string; expires: string; outcome: object | null };
type Scope = Identity & { company: string; issuer: string; key: Buffer };

export function pluginPlan(binding: WriteBinding, args: unknown): Plan {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new BadInput();
  const { contact, label, value, expectedVersion, ...extra } = args as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof contact !== "string" ||
    !new RegExp(uuid.pattern).test(contact) ||
    typeof label !== "string" ||
    !label ||
    Buffer.byteLength(label) > 256 ||
    typeof value !== "string" ||
    !value ||
    Buffer.byteLength(value) > 256 ||
    [label, value].some((text) => /[\0\p{Cs}]/u.test(text)) ||
    (binding.op === "create"
      ? expectedVersion !== undefined
      : typeof expectedVersion !== "number" ||
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 1 ||
        expectedVersion > 2147483646)
  )
    throw new BadInput();
  const { installation, digest, revision, action } = binding;
  const input = {
    installation,
    digest,
    revision,
    action,
    label,
    value,
    ...(expectedVersion !== undefined && { expectedVersion }),
  };
  if (binding.review)
    return {
      kind: "confirm",
      request: { action: "core.plugin.record.reviewed", target: contact, input },
    };
  return {
    kind: "write",
    run: ([pool, companyId, actor]) =>
      core.performPluginAction(pool, {
        companyId,
        actor,
        via: "mcp",
        action: "core.plugin.record.applied@1",
        target: { kind: "contact", id: contact },
        input,
      }),
  };
}

function sign(
  scope: Scope,
  name: string,
  request: core.ReviewRequest,
  key: string | undefined,
  id: string,
  expires: string,
) {
  const tag = createHmac("sha256", scope.key)
    .update(
      JSON.stringify([
        scope.company,
        scope.person,
        scope.connection,
        "tools/call",
        name,
        request,
        key,
        id,
        expires,
      ]),
    )
    .digest("base64url");
  return id + "." + tag;
}

// The echoed state selects a read only. It can never create, decide or
// execute a request, even if the client says it accepted the invitation.
export async function runOperation(
  pool: pg.Pool,
  transaction: Transaction,
  scope: Scope,
  token: string,
  name: string,
  input: unknown,
  state: unknown,
  binding?: WriteBinding,
): Promise<string | Prompt> {
  const op = operations.find((o) => o.tool.name === name);

  const encode = (data: object) => JSON.stringify({ notice, ...data });
  const result = (id: string) =>
    transaction(
      async (c) =>
        (await c.query<{ r: Result }>("select weft.confirmation_result($1) as r", [id])).rows[0]?.r,
    );
  try {
    const plan = binding ? pluginPlan(binding, input) : op?.prepare(input, scope.company);
    if (!plan) throw new BadInput();
    if (state !== undefined && plan.kind !== "confirm") throw new BadInput();
    if (plan.kind === "read") {
      const row = await result(plan.confirmation);
      if (!row) throw new BadInput();
      return encode(row);
    }
    if (plan.kind === "write") {
      await transaction((c) =>
        c.query("select weft.assistant_write($1,$2,$3)", [
          name,
          plan.undo?.record,
          plan.undo?.fact,
        ]),
      );
      const actor: core.PersonActor = {
        kind: "user",
        id: scope.person,
        credential: { kind: "assistant", token },
      };
      const data = await plan.run([pool, scope.company, actor]);
      return encode({ status: "done", ...(typeof data === "object" ? data : {}) });
    }
    const { request, key } = plan;
    const signed = (r: Result) => sign(scope, name, request, key, r.confirmation, r.expires);
    if (state !== undefined) {
      if (
        typeof state !== "string" ||
        state.length !== 80 ||
        !new RegExp(uuid.pattern).test(state.slice(0, 36))
      )
        throw new BadInput();
      const row = await result(state.slice(0, 36));
      if (
        !row ||
        Date.parse(row.expires) <= Date.now() ||
        Buffer.byteLength(state) !== 80 ||
        !timingSafeEqual(Buffer.from(state), Buffer.from(signed(row)))
      )
        throw new BadInput();
      return encode(row);
    }
    const row = await transaction(
      async (c) =>
        (
          await c.query<{ r: Result }>("select weft.assistant_request($1,$2,$3,$4,$5) as r", [
            binding ? "plugin.review" : name,
            request.action,
            request.target,
            request.input,
            key,
          ])
        ).rows[0]?.r,
    );
    if (!row) throw new BadInput();
    if (row.status !== "pending") return encode(row);
    return {
      confirmation: row.confirmation,
      url: scope.issuer + "/confirm/" + row.confirmation,
      requestState: signed(row),
    };
  } catch (e) {
    if (e instanceof core.QuoteDiscountError) throw new Refused("discount_web_only");
    if (e instanceof core.ActionFailedError)
      throw new Refused(e.recorded === "unknown" ? "outcome_unknown" : "failed");
    if (
      e instanceof core.ActionDeniedError ||
      e instanceof core.DealDeniedError ||
      e instanceof core.QuoteDeniedError ||
      e instanceof core.QuoteSalesOffError
    )
      throw new Refused("denied");
    if (e instanceof core.QuoteTaxError) throw new Refused("tax_required");
    if (e instanceof core.QuoteNumberTakenError) throw new Refused("number_taken");
    if (e instanceof core.RecordInputError && e.problem === "conflict")
      throw new Refused("conflict");
    if (
      e instanceof core.DealInputError ||
      e instanceof core.QuoteInputError ||
      e instanceof core.QuoteLineRefusedError ||
      e instanceof core.UnseenTextError ||
      e instanceof core.ActivityInputError ||
      e instanceof core.ContactInputError ||
      e instanceof core.ContactStatusInputError ||
      e instanceof core.HistoryInputError ||
      e instanceof core.RecordInputError ||
      e instanceof core.FileInputError
    )
      throw new BadInput();
    if (e instanceof Error && "code" in e) {
      if (e.code === "54000")
        throw new Refused(e.message === "use_bulk_tool" ? "use_bulk_tool" : "slow_down");
      if (e.code === "42501" && "detail" in e && e.detail === "discount_web_only")
        throw new Refused("discount_web_only");
      if (e.code === "42501" || e.code === "P0002")
        throw new Refused(e.message === "self_change_web_only" ? e.message : "denied");
      if (e.code === "22023" && e.message === "request_key_conflict") throw new Refused(e.message);
      if (e.code === "22023" || e.code === "22P02" || e.code === "P3941") throw new BadInput();
    }
    throw e;
  }
}

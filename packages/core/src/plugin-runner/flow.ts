// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import {
  checkStoredManifest,
  checkValues,
  type Decisions,
  type Flow,
  type FlowOutput,
  type FlowState,
  type FlowValues,
  isPluginId,
} from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { loadPrivatePlugin, type PrivatePluginOptions, pluginSlotCards } from "../plugins.ts";
import { quoteDocumentOf } from "../quotes.ts";
import { runHostedPlugin } from "./index.ts";
import { UUID } from "./protocol.ts";

interface Archived {
  id: string;
  number: number;
  title: { en: string; it: string };
  pluginId: string;
  generation: string;
}
export async function archivedSheets(
  business: pg.Pool,
  company: string,
  actor: PersonActor,
  contact: string,
) {
  return asViewer(
    business,
    company,
    actor,
    async (client) =>
      (
        await client.query<{ items: Archived[] }>("select weft.sheet_archive($1,null) items", [
          contact,
        ])
      ).rows[0]?.items ?? [],
  ).catch((error: unknown) => {
    // Rolling upgrades may serve contacts before the archive migration has run.
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "42883" &&
      error.message.includes("weft.sheet_archive(")
    )
      return [];
    throw error;
  });
}

export async function lineFlows(
  business: pg.Pool,
  jobs: pg.Pool,
  company: string,
  actor: PersonActor,
) {
  const rows = await pluginSlotCards(business, company, actor, "sales.quote.line");
  const views = [];
  for (const id of new Set(rows.map((r) => r.plugin_id))) {
    const pkg = await loadPrivatePlugin(jobs, company, id, null);
    if (pkg?.answer !== "verified") continue;
    for (const v of pkg.manifest.ui)
      if (v.slot === "sales.quote.line" && v.content?.flow)
        views.push({
          pluginId: id,
          generation: pkg.revision,
          content: v.content,
          lineKind: v.lineKind,
        });
  }
  return views;
}

type ObjectMap = Record<string, unknown>;
function object(v: unknown): v is ObjectMap {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function uuid(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}
function keys(o: ObjectMap, names: string[]) {
  return Object.keys(o).every((k) => names.includes(k));
}
function validTarget(t: unknown): t is ObjectMap {
  if (!object(t) || (t.sheet !== undefined && !uuid(t.sheet))) return false;
  switch (t.slot) {
    case "sales.quote.line":
      return (
        keys(t, ["slot", "quote", "line", "revision", "lineKind", "sheet", "historical"]) &&
        uuid(t.quote) &&
        (t.historical === true
          ? typeof t.line === "string" && t.line.length > 0 && t.line.length <= 120 && !t.sheet
          : t.historical === undefined && uuid(t.line)) &&
        typeof t.revision === "number" &&
        Number.isSafeInteger(t.revision) &&
        t.revision > 0 &&
        t.revision <= 2147483647
      );
    case "archive":
      return keys(t, ["slot", "contact", "sheet"]) && uuid(t.contact) && uuid(t.sheet);
    case "contact.detail.tab":
      return keys(t, ["slot", "contact", "sheet"]) && uuid(t.contact);
    case "app.menu":
      return keys(t, ["slot"]);
    default:
      return false;
  }
}

function matrix(v: unknown, n: number) {
  return (
    Array.isArray(v) &&
    v.length <= 32 &&
    v.every(
      (row) =>
        Array.isArray(row) &&
        row.length === n &&
        row.every((x) => typeof x === "string" && x.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(x)),
    )
  );
}
export function validOutput(flow: Flow, v: unknown): v is FlowOutput {
  const columns = flow.blocks.find((b) => b.component === "table")?.columns;
  return (
    object(v) &&
    keys(v, ["rows", "summary"]) &&
    matrix(v.summary, 2) &&
    matrix(v.rows, columns?.length ?? 0) &&
    (columns !== undefined || (Array.isArray(v.rows) && !v.rows.length)) &&
    Buffer.byteLength(JSON.stringify(v)) <= 16384
  );
}

interface Snapshot extends FlowState {
  status: string;
  replayed: boolean;
  context: {
    actor: string;
    subject: string | null;
    document: unknown;
    line: unknown;
    scope: unknown;
    catalog: unknown;
    source: unknown;
    owner: boolean;
  };
}
function project(s: Snapshot, requestable: boolean) {
  if (s.status !== "ok")
    return {
      status: s.status,
      ...(s.status === "consent_missing" && "subject" in s && uuid(s.subject)
        ? { subject: s.subject, requestable }
        : {}),
    };
  const { context, replayed, ...publicState } = s;
  return {
    ...publicState,
    ...(s.mode !== "live" && context.subject ? { subject: context.subject, requestable } : {}),
  };
}

export async function pluginFlow(
  business: pg.Pool,
  jobs: pg.Pool,
  companyId: string,
  actor: PersonActor,
  pluginId: string,
  input: unknown,
  options: PrivatePluginOptions = {},
): Promise<Partial<FlowState> & { status: string; subject?: string | null; field?: string }> {
  const invalid = { status: "invalid" };
  const denied = { status: "permission_lost" };
  if (
    !isPluginId(pluginId) ||
    !object(input) ||
    !validTarget(input.target) ||
    !uuid(input.generation) ||
    !keys(input, [
      "target",
      "generation",
      "phase",
      "mode",
      "stamp",
      "request",
      "values",
      "decisions",
    ])
  )
    return invalid;
  const { phase, target, generation, stamp, request } = input;
  const confirm = phase === "confirm";
  const run = confirm || phase === "calculate";
  if (!run && phase !== "open" && phase !== "print" && phase !== "internal" && phase !== "check")
    return invalid;
  if (phase !== "open" && (typeof stamp !== "string" || !/^[a-f0-9]{64}$/.test(stamp)))
    return invalid;
  if (confirm && (!uuid(request) || target.slot === "app.menu" || target.sheet)) return invalid;
  if (target.slot === "archive") {
    if (run || phase === "print") return denied;
    const frozen = await asViewer(
      business,
      companyId,
      actor,
      async (client) =>
        (
          await client.query<{ sheet: FlowState & { pluginId: string } }>(
            "select weft.sheet_archive($1,$2) sheet",
            [target.contact, target.sheet],
          )
        ).rows[0]?.sheet,
    );
    if (!frozen?.saved || frozen.pluginId !== pluginId || frozen.generation !== generation)
      return denied;
    if (phase !== "open" && stamp !== frozen.stamp) return { status: "version_changed" };
    return { ...frozen, status: "ok" };
  }
  const pkg = await loadPrivatePlugin(jobs, companyId, pluginId, null, options);
  if (!pkg) return { status: "plugin_disabled" };
  if (pkg.answer !== "verified") return { status: "plugin_invalid" };
  if (pkg.revision !== generation) return { status: "plugin_updated" };
  const checked = checkStoredManifest(pkg.manifest);
  if (!checked.ok) return { status: "plugin_invalid" };
  const view = checked.manifest.ui.find(
    (v) => v.slot === target.slot && v.lineKind === target.lineKind,
  );
  const flow = view?.content?.flow;
  if (!view?.content || !flow || Boolean(pkg.digest) === Boolean(flow.binding)) return invalid;
  const requestable = Boolean(
    flow.purpose && checked.manifest.data.consentRequests?.[flow.purpose],
  );
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const query = (expected: unknown, payload?: unknown) =>
    asViewer(business, companyId, actor, async (client) => {
      const result = await client.query<{ snapshot: Snapshot }>(
        "select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8) snapshot",
        [
          pluginId,
          generation,
          pkg.packageDigest,
          phase === "open" ? target : { ...target, mode: input.mode, phase },
          expected,
          confirm ? request : null,
          fingerprint,
          payload,
        ],
      );
      return result.rows[0]?.snapshot;
    });
  const initial = await query(null);
  if (!initial) return denied;
  if (initial.status !== "ok") return project(initial, requestable);
  if (phase !== "open" && initial.mode !== input.mode) return { status: "consent_missing" };
  if (run && initial.mode === "revoked")
    return { status: "consent_missing", subject: initial.context.subject };
  if (initial.replayed) return project(initial, requestable);
  if (phase !== "open" && stamp !== initial.stamp) return { status: "version_changed" };
  if ((run || phase === "print") && initial.mode === "declared")
    return { status: "consent_missing" };
  const inspect = phase === "open" && flow.inspect && !initial.saved && initial.mode === "live";
  if (!run && !inspect) return project(initial, requestable);
  if (run && target.slot !== "app.menu" && !initial.editable) return denied;
  const submitted = inspect ? { values: {}, decisions: {} } : input;
  if (!object(submitted.values) || !object(submitted.decisions)) return invalid;
  const values = submitted.values as FlowValues;
  const decisions = submitted.decisions as Decisions;
  const field =
    !inspect && checkValues(flow, initial.mode === "manual", values, decisions, confirm);
  if (field) return { status: "invalid", field };
  let output: unknown;
  if (flow.binding === "fields") {
    // Signed, data-only packages can project an input table without executable code.
    const rows = Object.entries(values)
      .filter(([, v]) => typeof v !== "string" || (v.length <= 256 && !/\p{Cc}/u.test(v)))
      .map(([k, v]) => [k, String(v)]);
    output = { summary: rows, rows: flow.blocks.some((b) => b.component === "table") ? rows : [] };
  } else {
    const context = initial.context;
    const totals = target.historical
      ? (context.document as { money: unknown }).money
      : context.document
        ? quoteDocumentOf(context.document).totals
        : null;
    const operation = inspect ? flow.inspect : confirm ? flow.confirm : flow.calculate;
    if (!operation) return invalid;
    const wire = JSON.parse(
      JSON.stringify(
        {
          ...context,
          document: undefined,
          ...(initial.mode === "manual" && object(context.line)
            ? {
                line: {
                  id: context.line.id,
                  kind: context.line.kind,
                  quantity: context.line.quantity,
                  money: context.line.money,
                },
              }
            : {}),
          totals,
          phase,
          mode: initial.mode,
          decisions,
          previous: initial.saved && { ...initial.saved, template: undefined, author: undefined },
        },
        (_, v) => (typeof v === "bigint" ? String(v) : v),
      ),
    );
    const answer = await runHostedPlugin(
      business,
      jobs,
      {
        companyId,
        actor,
        pluginId,
        packageDigest: pkg.packageDigest,
        operation,
        values,
        interaction: {
          context: wire,
          result: (v) => {
            output = v;
          },
        },
      },
      options,
    );
    if (answer !== "complete")
      return { status: answer === "context_denied" ? "plugin_updated" : "unavailable" };
  }
  if (!validOutput(flow, output)) return { status: "invalid_output" };
  const reloaded = await loadPrivatePlugin(jobs, companyId, pluginId, null, options);
  if (!reloaded) return { status: "plugin_disabled" };
  if (reloaded.answer !== "verified") return { status: "plugin_invalid" };
  if (reloaded.revision !== generation || reloaded.packageDigest !== pkg.packageDigest)
    return { status: "plugin_updated" };
  // Preserve the exact signed presentation across later package upgrades.
  const template = {
    title: view.content.title,
    messages: view.content.messages,
    blocks: flow.blocks,
  };
  const submission = confirm ? { values, decisions, output, template } : undefined;
  if (submission && Buffer.byteLength(JSON.stringify(submission)) > 56000) return invalid;
  const last = await query(initial.stamp, submission);
  if (!last) return denied;
  if (last.status !== "ok") return project(last, requestable);
  if (last.mode !== initial.mode) return { status: "consent_missing" };
  return confirm ? project(last, requestable) : { ...project(last, requestable), output };
}

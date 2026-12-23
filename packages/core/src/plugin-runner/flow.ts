// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  checkStoredManifest,
  checkValues,
  type Decisions,
  type FieldOrigins,
  type FieldOwners,
  type Flow,
  type FlowBlock,
  type FlowOutput,
  type FlowState,
  type FlowValues,
  fieldPersons,
  fieldSteps,
  invalidField as invalidFieldOf,
  isPluginId,
  shownValues,
  usesStructure,
  visibleBlocks,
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
    v.length <= 64 &&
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

interface Source {
  id: string;
  number: number;
  version: number;
  at: string;
  values: FlowValues;
  /** The person and purpose of each protected value read, derived by the database. */
  owners?: FieldOwners;
}
interface Picked {
  key: string;
  version: number;
  label: string;
  value?: Record<string, unknown>;
}
interface Snapshot extends FlowState {
  status: string;
  replayed: boolean;
  people?: Record<string, { name: string | null; consent: FlowState["consent"] }>;
  context: {
    actor: string;
    subject: string | null;
    document: unknown;
    line: unknown;
    scope: unknown;
    catalog: unknown;
    source: unknown;
    owner: boolean;
    people: string[];
    sheets: Record<string, Source & { digest?: string }>;
    picks: Record<string, Picked>;
  };
}
function project(s: Snapshot, requestable: boolean) {
  const { context, replayed, recipients, ...publicState } = s;
  const subject = recipients?.[0]?.id;
  const request = subject ? { subject, requestable, ...(requestable && { recipients }) } : {};
  if (s.status !== "ok")
    return { status: s.status, ...(s.status === "consent_missing" && request) };
  return { ...publicState, ...request };
}

const PHASES = ["open", "calculate", "confirm", "internal", "print", "check", "list", "propose"];

/**
 * References the database must resolve for these shown answers. Never more. The
 * database derives the owner of each sheet from the manifest and the chosen people.
 */
function references(flow: Flow, shown: FlowValues) {
  const persons: Record<string, string> = {};
  const sheets: Record<string, { id: string }> = {};
  const picks: Record<string, string> = {};
  for (const b of visibleBlocks(flow, shown)) {
    const v = b.name === undefined ? undefined : shown[b.name];
    if (typeof v !== "string" || !b.name) continue;
    if (b.component === "person") persons[b.name] = v;
    if (b.component === "sheet") sheets[b.name] = { id: v };
    if (b.component === "pick") picks[b.name] = v;
  }
  return { persons, sheets, picks };
}

/**
 * The contact that owns each field: its side's person, or the document's subject
 * outside a side with a person. A side whose person is not chosen has no owner:
 * never fall back to the subject.
 */
function ownerOf(flow: Flow, values: FlowValues, subject: string | null) {
  const persons = fieldPersons(flow);
  return (name: string): string | null => {
    const person = persons.get(name);
    if (!person) return subject;
    const v = values[person];
    return typeof v === "string" ? v : null;
  };
}

/** Protected fields whose owner has no live consent are closed: not shown, saved or sent. */
function closedFields(flow: Flow, values: FlowValues, snapshot: Snapshot) {
  const closed = new Set<string>();
  if (!snapshot.people) return closed;
  const owner = ownerOf(flow, values, snapshot.context.subject);
  for (const b of flow.blocks)
    if (b.protected && b.name) {
      const who = owner(b.name);
      if (!who || snapshot.people[who]?.consent !== "yes") closed.add(b.name);
    }
  return closed;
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
  const changed = { status: "version_changed" };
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
      "basis",
      "origins",
      "list",
      "step",
    ])
  )
    return invalid;
  const { phase, target, generation, stamp, request } = input;
  const confirm = phase === "confirm";
  const run = confirm || phase === "calculate";
  const listing = phase === "list";
  const proposing = phase === "propose";
  if (typeof phase !== "string" || !PHASES.includes(phase)) return invalid;
  if (phase !== "open" && (typeof stamp !== "string" || !/^[a-f0-9]{64}$/.test(stamp)))
    return invalid;
  if (confirm && (!uuid(request) || target.slot === "app.menu" || target.sheet)) return invalid;
  if (
    input.basis !== undefined &&
    (typeof input.basis !== "string" || !/^[a-f0-9]{64}$/.test(input.basis))
  )
    return invalid;
  // Origins are claimed only by a confirmation. Any other phase refuses them.
  if (input.origins !== undefined && !confirm) return invalid;
  if (target.slot === "archive") {
    if (run || phase === "print" || listing || proposing) return denied;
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
    if (phase !== "open" && stamp !== frozen.stamp) return changed;
    return { ...frozen, status: "ok" };
  }
  const pkg = await loadPrivatePlugin(jobs, companyId, pluginId, null, options);
  if (!pkg) return { status: "plugin_disabled" };
  if (pkg.answer !== "verified") return { status: "plugin_invalid" };
  const packageDigest = pkg.packageDigest;
  if (pkg.revision !== generation) return { status: "plugin_updated" };
  const checked = checkStoredManifest(pkg.manifest);
  if (!checked.ok) return { status: "plugin_invalid" };
  const view = checked.manifest.ui.find(
    (v) => v.slot === target.slot && v.lineKind === target.lineKind,
  );
  const flow = view?.content?.flow;
  if (!view?.content || !flow || Boolean(pkg.digest) === Boolean(flow.binding)) return invalid;
  const structured = usesStructure(flow);
  const requestable = Boolean(
    flow.purpose && checked.manifest.data.consentRequests?.[flow.purpose],
  );
  // Answers come only with the phases that read them. Every name must be declared.
  const inputs = new Map(flow.blocks.flatMap((b) => (b.name ? [[b.name, b] as const] : [])));
  const answered = run || listing || proposing;
  // A check may name the chosen people, so each person's consent is read again.
  const checking = phase === "check" && input.values !== undefined;
  if (answered && (!object(input.values) || (run && !object(input.decisions)))) return invalid;
  if (checking && !object(input.values)) return invalid;
  const raw = (answered || checking ? input.values : {}) as FlowValues;
  if (Object.keys(raw).some((k) => !inputs.has(k))) return invalid;
  let list: { field: string; query: string; page: number } | undefined;
  if (listing) {
    const l = input.list;
    if (
      !object(l) ||
      !keys(l, ["field", "query", "page"]) ||
      typeof l.field !== "string" ||
      !["person", "sheet", "pick"].includes(String(inputs.get(l.field)?.component)) ||
      typeof l.query !== "string" ||
      l.query.length > 64 ||
      /\p{Cc}/u.test(l.query) ||
      !Number.isSafeInteger(l.page) ||
      Number(l.page) < 0 ||
      Number(l.page) > 1000
    )
      return invalid;
    list = { field: l.field, query: l.query, page: Number(l.page) };
  } else if (input.list !== undefined) return invalid;
  const step = input.step;
  if (proposing !== (step !== undefined)) return invalid;
  if (proposing && (!Number.isSafeInteger(step) || Number(step) < 0 || Number(step) > 128))
    return invalid;
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const query = (expected: unknown, payload: unknown, answers: unknown) =>
    asViewer(business, companyId, actor, async (client) => {
      const result = await client.query<{ snapshot: Snapshot }>(
        "select weft.plugin_flow($1,$2,$3,$4,$5,$6,$7,$8,$9) snapshot",
        [
          pluginId,
          generation,
          pkg.packageDigest,
          phase === "open" ? target : { ...target, mode: input.mode, phase },
          expected,
          confirm ? request : null,
          fingerprint,
          payload,
          answers,
        ],
      );
      return result.rows[0]?.snapshot;
    });
  // The server, not the browser, decides which answers are shown: hidden answers are
  // dropped here and never saved or sent. Only the shown references are resolved.
  const values = structured ? shownValues(flow, false, raw) : raw;
  const refs = checking
    ? { persons: references(flow, values).persons, sheets: {}, picks: {} }
    : references(flow, values);
  // A hidden field is never listed: its condition decides on the server too.
  if (list && !visibleBlocks(flow, values).some((b) => b.name === list?.field)) return invalid;
  const answers = () => ({ ...refs, ...(list && { list }) });
  const initial = await query(null, undefined, answers());
  if (!initial) return denied;
  if (initial.status !== "ok") return project(initial, requestable);
  if (phase !== "open" && initial.mode !== input.mode) return { status: "consent_missing" };
  if (run && initial.mode === "revoked")
    return project({ ...initial, status: "consent_missing" }, requestable);
  if (initial.replayed) return project(initial, requestable);
  if (phase !== "open" && stamp !== initial.stamp) return changed;
  if (confirm && structured && input.basis !== initial.basis) return changed;
  if ((run || phase === "print") && initial.mode === "declared")
    return { status: "consent_missing" };
  if (listing)
    return initial.options
      ? { ...project(initial, requestable), options: initial.options }
      : project(initial, requestable);
  // In a people flow the flow stays live; the subject's own answer still decides
  // whether the full line and an inspection may reach the plugin.
  const subjectOpen =
    !initial.people ||
    !flow.purpose ||
    initial.people[String(initial.context.subject)]?.consent === "yes";
  const inspect =
    phase === "open" && flow.inspect && !initial.saved && initial.mode === "live" && subjectOpen;
  if (!run && !inspect && !proposing) return project(initial, requestable);
  if ((run || proposing) && target.slot !== "app.menu" && !initial.editable) return denied;
  const manual = initial.mode === "manual";
  // A closed value (its owner has no live consent) is refused, never silently kept.
  const closed = closedFields(flow, values, initial);
  const blocked = structured
    ? Object.keys(values).find((k) => closed.has(k) || (manual && inputs.get(k)?.protected))
    : undefined;
  if (blocked) return { status: "invalid", field: blocked };
  const decisions = Object.fromEntries(
    Object.entries((run ? input.decisions : {}) as Decisions).filter(([k]) => k in values),
  ) as Decisions;
  if (run && Object.keys(input.decisions as object).some((k) => !inputs.has(k))) return invalid;
  const field =
    !inspect && checkValues(flow, manual, values, decisions, confirm && !proposing, closed);
  if (field && !proposing) return { status: "invalid", field };
  const context = initial.context;
  const steps = fieldSteps(flow);
  const owner = ownerOf(flow, values, context.subject);
  const toWire = (o: object) =>
    JSON.parse(JSON.stringify(o, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  const shortLine = object(context.line)
    ? {
        id: context.line.id,
        kind: context.line.kind,
        quantity: context.line.quantity,
        money: context.line.money,
      }
    : context.line;
  const totals = target.historical
    ? (context.document as { money: unknown }).money
    : context.document
      ? quoteDocumentOf(context.document).totals
      : null;
  const picking = flow.blocks.some((b) => b.component === "pick");
  const wire = (extra: object) =>
    toWire({
      ...context,
      document: undefined,
      ...(picking && { catalog: undefined }),
      ...((manual || !subjectOpen) && { line: shortLine }),
      sheets: Object.fromEntries(
        Object.entries(context.sheets ?? {}).map(([k, v]) => [
          k,
          { ...v, digest: undefined, owners: undefined },
        ]),
      ),
      totals,
      mode: initial.mode,
      previous: initial.saved && { ...initial.saved, template: undefined, author: undefined },
      ...extra,
    });
  // Proposals for one step: declared prefills read from a chosen sheet or a picked
  // record, then the plugin's own `propose` operation. Never confirmed by themselves.
  const shownNow = new Set(visibleBlocks(flow, values).flatMap((b) => (b.name ? [b.name] : [])));
  const proposals = new Map<number, FlowValues | "unavailable">();
  const savedSheet = initial.saved;
  // The person and purpose of a protected value of this flow, or of the saved sheet.
  const ownOwner = (k: string) => {
    const who = owner(k);
    return inputs.get(k)?.protected && flow.purpose && who
      ? { subject: who, purpose: flow.purpose }
      : undefined;
  };
  type Owner = { subject: string; purpose: string } | undefined;
  // The whole context a `propose` call receives, built from one allow-list: every
  // part names its owner and goes only when `allowed` accepts that owner. A part
  // not listed here, such as one added to the snapshot later, never reaches it.
  const proposeContext = (at: number, allowed: (o: Owner) => boolean) => {
    // The line body and the linked records belong to the subject, for this purpose.
    const subjectPart: Owner =
      flow.purpose && context.subject
        ? { subject: String(context.subject), purpose: flow.purpose }
        : undefined;
    const subjectData = allowed(subjectPart) && subjectOpen && !manual;
    const saved = savedSheet;
    const savedOwner = (k: string): Owner =>
      saved?.owners?.[k] ??
      ([...(saved?.template?.blocks ?? []), ...flow.blocks].some((b) => b.name === k && b.protected)
        ? subjectPart
        : undefined);
    return toWire({
      // Ids and company data, owned by no person.
      actor: context.actor,
      subject: context.subject,
      subjects: (context as { subjects?: unknown }).subjects,
      scope: context.scope,
      owner: context.owner,
      people: context.people,
      mode: initial.mode,
      totals,
      ...(!picking && allowed(undefined) && { catalog: context.catalog }),
      picks: Object.fromEntries(
        Object.entries(context.picks ?? {}).filter(() => allowed(undefined)),
      ),
      line: subjectData ? context.line : shortLine,
      ...(subjectData && { source: context.source }),
      sheets: Object.fromEntries(
        Object.entries(context.sheets ?? {}).map(([k, v]) => [
          k,
          {
            id: v.id,
            number: v.number,
            version: v.version,
            at: v.at,
            values: Object.fromEntries(
              Object.entries(v.values ?? {}).filter(([f]) => allowed(v.owners?.[f])),
            ),
          },
        ]),
      ),
      // The saved sheet: its own values by owner; the values it once read from other
      // sheets, its output and its decisions are never part of a proposal.
      previous: saved && {
        id: saved.id,
        number: saved.number,
        version: saved.version,
        at: saved.at,
        values: Object.fromEntries(
          Object.entries(saved.values).filter(([k]) => allowed(savedOwner(k))),
        ),
        decisions: {},
        output: { summary: [], rows: [] },
      },
      phase: "propose",
      step: at,
      decisions: {},
    });
  };
  async function propose(at: number): Promise<FlowValues | "unavailable"> {
    const known = proposals.get(at);
    if (known) return known;
    const out: FlowValues = {};
    const targets = flow?.blocks.filter(
      (b) =>
        b.name &&
        steps.get(b.name) === at &&
        shownNow.has(b.name) &&
        !closed.has(b.name) &&
        !(manual && b.protected) &&
        ["text", "note", "choice", "number"].includes(b.component),
    ) as FlowBlock[];
    for (const b of targets) {
      if (!b.prefill || !b.name) continue;
      const sheet = context.sheets?.[b.prefill.from];
      const pick = context.picks?.[b.prefill.from];
      const v = sheet ? sheet.values?.[b.prefill.field] : pick?.value?.[b.prefill.field];
      // A protected value goes only to a protected field of the same person and purpose,
      // checked with the people really chosen, not only with block names.
      const from = sheet?.owners?.[b.prefill.field];
      const to = ownOwner(b.name);
      if (from && (!to || to.subject !== from.subject || to.purpose !== from.purpose)) continue;
      if (v !== undefined && !invalidProposal(b, v)) out[b.name] = v as FlowValues[string];
    }
    if (flow?.propose && !flow.binding && targets.length) {
      // The plugin may read the protected values of one person only when every field
      // it may fill in this call is protected, for that person and purpose.
      const only = targets.map((b) => ownOwner(String(b.name)));
      const first = only[0];
      const mine =
        first && only.every((o) => o?.subject === first.subject && o.purpose === first.purpose)
          ? first
          : undefined;
      const allowed = (o: Owner) =>
        !o || (mine !== undefined && o.subject === mine.subject && o.purpose === mine.purpose);
      const earlier = Object.fromEntries(
        Object.entries(values).filter(([k]) => (steps.get(k) ?? 0) < at && allowed(ownOwner(k))),
      );
      let result: unknown;
      const answer = await runHostedPlugin(
        business,
        jobs,
        {
          companyId,
          actor,
          pluginId,
          packageDigest,
          operation: flow.propose,
          values: earlier,
          interaction: {
            context: proposeContext(at, allowed),
            result: (v) => {
              result = v;
            },
          },
        },
        options,
      );
      if (answer !== "complete") {
        proposals.set(at, "unavailable");
        return "unavailable";
      }
      if (!object(result) || !keys(result, ["values"]) || !object(result.values)) {
        proposals.set(at, "unavailable");
        return "unavailable";
      }
      for (const [k, v] of Object.entries(result.values)) {
        const b = targets.find((x) => x.name === k);
        if (!b || invalidProposal(b, v)) {
          proposals.set(at, "unavailable");
          return "unavailable";
        }
        out[k] = v as FlowValues[string];
      }
    }
    proposals.set(at, out);
    return out;
  }
  if (proposing) {
    const out = await propose(Number(step));
    if (out === "unavailable") return { status: "invalid_output" };
    return { ...project(initial, requestable), proposals: out };
  }
  // A value counts as proposed only when the server proposes that same value again now.
  const origins: FieldOrigins = {};
  if (confirm) {
    const claimed = input.origins ?? {};
    if (
      !object(claimed) ||
      Object.entries(claimed).some(([k, v]) => v !== "proposed" || !(k in values))
    )
      return invalid;
    for (const k of Object.keys(values)) {
      if (claimed[k] === "proposed") {
        const out = await propose(steps.get(k) ?? 0);
        if (out === "unavailable") return { status: "invalid_output" };
        if (!isDeepStrictEqual(out[k], values[k])) return changed;
        origins[k] = "proposed";
      } else origins[k] = "typed";
    }
  }
  let output: unknown;
  if (flow.binding === "fields") {
    // Signed, data-only packages can project an input table without executable code.
    // References (a chosen person, sheet or record) are ids, never shown as values.
    const rows = Object.entries(values)
      .filter(([k]) => !["sheet", "person", "pick"].includes(String(inputs.get(k)?.component)))
      .filter(([, v]) => typeof v !== "string" || (v.length <= 256 && !/\p{Cc}/u.test(v)))
      .map(([k, v]) => [k, String(v)]);
    output = { summary: rows, rows: flow.blocks.some((b) => b.component === "table") ? rows : [] };
  } else {
    const operation = inspect ? flow.inspect : confirm ? flow.confirm : flow.calculate;
    if (!operation) return invalid;
    const answer = await runHostedPlugin(
      business,
      jobs,
      {
        companyId,
        actor,
        pluginId,
        packageDigest: pkg.packageDigest,
        operation,
        values: inspect ? {} : values,
        interaction: {
          context: wire({ phase, decisions }),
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
  const owners: FieldOwners = {};
  if (flow.purpose)
    for (const k of Object.keys(values)) {
      const who = owner(k);
      if (inputs.get(k)?.protected && who) owners[k] = { subject: who, purpose: flow.purpose };
    }
  const extras = structured
    ? {
        origins,
        owners,
        sources: Object.fromEntries(
          Object.entries(context.sheets ?? {}).map(([k, v]) => [
            k,
            { id: v.id, number: v.number, version: v.version, at: v.at },
          ]),
        ),
        picked: Object.fromEntries(
          Object.entries(context.picks ?? {}).map(([k, v]) => [
            k,
            { key: v.key, version: v.version, label: v.label },
          ]),
        ),
      }
    : Object.keys(owners).length
      ? { owners }
      : {};
  const submission = confirm ? { values, decisions, output, template, ...extras } : undefined;
  if (submission && Buffer.byteLength(JSON.stringify(submission)) > 240000) return invalid;
  const last = await query(initial.stamp, submission, {
    ...answers(),
    ...(structured && { basis: initial.basis }),
  });
  if (!last) return denied;
  if (last.status !== "ok") return project(last, requestable);
  if (last.mode !== initial.mode) return { status: "consent_missing" };
  return confirm ? project(last, requestable) : { ...project(last, requestable), output };
}

function invalidProposal(b: FlowBlock, v: unknown) {
  return v === undefined || v === "" || invalidFieldOf(b, v);
}

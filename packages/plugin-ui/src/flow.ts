// SPDX-License-Identifier: MIT

import type { PluginActionRef } from "./blocks.ts";
import type { ViewContent } from "./view.ts";

/** Shows a block only while an earlier single choice holds one of these options. */
export interface FlowCondition {
  field: string;
  in: string[];
}
/** One condition, or a list in which every condition must hold. No OR, no nesting. */
export type FlowWhen = FlowCondition | FlowCondition[];
/** At most this many conditions in one `when` list. */
export const FLOW_CONDITIONS = 4;

/** The conditions of a `when`, as a list. */
export function conditionsOf(when: FlowWhen | undefined): FlowCondition[] {
  return when === undefined ? [] : Array.isArray(when) ? when : [when];
}

/** Where a proposal comes from: a declared value of a chosen sheet or a picked catalogue record. */
export interface FlowPrefill {
  from: string;
  field: string;
}

/** Flat, ordered blocks. A step starts a page, a side starts a fieldset within it. */
export interface FlowBlock {
  component:
    | "step"
    | "side"
    | "number"
    | "choice"
    | "text"
    | "note"
    | "summary"
    | "table"
    | "preview"
    | "model"
    | "sheet"
    | "person"
    | "pick";
  label: string;
  name?: string;
  required?: boolean;
  protected?: boolean;
  side?: "A" | "B" | "single";
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  maxLength?: number;
  review?: "optional" | "mandatory";
  options?: string[];
  multiple?: boolean;
  columns?: string[];
  /** Engine 0.1.1: shown only while each earlier answer matches. */
  when?: FlowWhen;
  /** Engine 0.1.1, on a side: the person field whose contact owns the side's fields. */
  person?: string;
  /** Engine 0.1.1, on a sheet field: the other view of the same plugin whose sheets it reads. */
  from?: { slot: "contact.detail.tab" };
  /** Engine 0.1.1, on a sheet field: the declared field names it reads from that sheet. */
  fields?: string[];
  /** Engine 0.1.1, on an input: proposes the value read from a sheet or a picked record. */
  prefill?: FlowPrefill;
  /** Engine 0.1.1, on a pick field: the catalogue value field shown, searched and ordered. */
  show?: string;
  /** Engine 0.1.1, on a pick field: the order of `show`, then the record key. */
  order?: "asc" | "desc";
}
export interface Flow {
  inspect?: PluginActionRef;
  extension?: string;
  calculate: PluginActionRef;
  confirm?: PluginActionRef;
  resource?: string;
  series?: string;
  purpose?: string;
  manual?: string;
  access?: "owner";
  catalog?: string;
  source?: string;
  binding?: "fields";
  /** Engine 0.1.1: a read operation that proposes values for the fields of one step. */
  propose?: PluginActionRef;
  blocks: FlowBlock[];
}
export type FlowValues = Record<string, string | number | string[]>;
export type Decisions = Record<
  string,
  { action: "include" | "correct" | "exclude"; text?: string }
>;
export interface FlowOutput {
  summary: [string, string][];
  rows: string[][];
}
/** A confirmed sheet another flow read, by identity and version. */
export interface SourceSheet {
  id: string;
  number: number;
  version: number;
  at: string;
  values?: FlowValues;
}
/** The subject and purpose each protected value belongs to. */
export type FieldOwners = Record<string, { subject: string; purpose: string }>;
export type FieldOrigins = Record<string, "proposed" | "typed">;
export interface PickedRecord {
  key: string;
  version: number;
  label: string;
}
export interface FlowOption {
  id: string;
  label: string;
  number?: number;
  version?: number;
  at?: string;
}
export interface Sheet {
  removed?: string[];
  /** Values left out of this copy because their person is out of reach or said No. */
  closed?: string[];
  sources?: Record<string, SourceSheet>;
  origins?: FieldOrigins;
  owners?: FieldOwners;
  picked?: Record<string, PickedRecord>;
  template: Pick<ViewContent, "title" | "messages"> & { blocks: FlowBlock[] };
  id: string;
  version: number;
  actor: string;
  author: string;
  at: string;
  number: number;
  values: FlowValues;
  output: FlowOutput;
  decisions: Decisions;
}
export interface FlowState {
  generation: string;
  stamp: string;
  mode: "manual" | "declared" | "live" | "revoked" | "archive";
  editable: boolean;
  lineRemoved?: boolean;
  requestable?: boolean;
  recipients?: { id: string; name: string }[];
  consent?: "yes" | "none" | "declared" | "no" | "renew" | "revoked" | null;
  saved?: Sheet;
  history?: { id: string; number: number }[];
  output?: FlowOutput;
  /** Consent state of each chosen person, by contact. */
  people?: Record<string, { name: string | null; consent: FlowState["consent"] }>;
  /** Value-dependent authority digest returned by calculate and required by confirm. */
  basis?: string;
  sources?: Record<string, SourceSheet>;
  picked?: Record<string, PickedRecord>;
  proposals?: FlowValues;
  options?: { items: FlowOption[]; page: number; more: boolean };
}

const inputs = new Set(["choice", "text", "note", "number", "sheet", "person", "pick"]);
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const FLOW_PAGE = 20;

/** Engine 0.1.1 parts. A manifest that uses one must require at least that engine. */
export function usesStructure(flow: Pick<Flow, "blocks" | "propose">) {
  return (
    flow.propose !== undefined ||
    flow.blocks.some(
      (b) =>
        b.when ||
        b.person ||
        b.prefill ||
        b.component === "sheet" ||
        b.component === "person" ||
        b.component === "pick",
    )
  );
}

/**
 * Blocks shown for these answers, in order. A hidden step hides its blocks, a hidden
 * side hides its fields until the next side or the next step, and a condition reads
 * only an answer that is itself shown. The server applies this same function before
 * it validates, saves or sends anything; the browser uses it only to show the form.
 */
export function visibleBlocks(flow: Pick<Flow, "blocks">, values: FlowValues = {}) {
  const shown = new Set<string>();
  const out: FlowBlock[] = [];
  let step = true;
  let side = true;
  for (const b of flow.blocks) {
    const own = conditionsOf(b.when).every(
      (c) =>
        shown.has(c.field) &&
        typeof values[c.field] === "string" &&
        c.in.includes(values[c.field] as string),
    );
    if (b.component === "step") {
      // The end of a step ends its side.
      step = own;
      side = true;
    } else if (b.component === "side") {
      side = step && own;
    }
    const visible =
      b.component === "step" ? step : b.component === "side" ? side : step && side && own;
    if (!visible) continue;
    if (b.name) shown.add(b.name);
    out.push(b);
  }
  return out;
}

/**
 * The person field that owns each input, or null for the document's own subject.
 * A side with a person owns its fields until the next side or the next step. The
 * database derives the same map (weft.flow_field_persons), tested against this one.
 */
export function fieldPersons(flow: Pick<Flow, "blocks">) {
  const owners = new Map<string, string | null>();
  let person: string | null = null;
  for (const b of flow.blocks) {
    if (b.component === "step") person = null;
    else if (b.component === "side") person = b.person ?? null;
    else if (b.name) owners.set(b.name, b.component === "person" ? null : person);
  }
  return owners;
}

/** The side of each block, in order: a side runs until the next side or the next step. */
export function blockSides(blocks: readonly FlowBlock[]) {
  let side: string | undefined;
  return blocks.map((b) => {
    if (b.component === "step") side = undefined;
    else if (b.side) side = b.side;
    return side;
  });
}

/**
 * The printed parts of a sheet: one for each side, where that side first appears,
 * with every block of that side in any step and the blocks outside any side.
 */
export function printedParts(blocks: readonly FlowBlock[]) {
  const sides = blockSides(blocks);
  return blocks
    .filter((b, i) => b.side && sides.indexOf(b.side) === i)
    .map((head) => ({
      head,
      blocks: blocks.filter((_, i) => !sides[i] || sides[i] === head.side),
    }));
}

/** The step index of each field, counting steps from zero. */
export function fieldSteps(flow: Pick<Flow, "blocks">) {
  const steps = new Map<string, number>();
  let step = -1;
  for (const b of flow.blocks) {
    if (b.component === "step") step++;
    else if (b.name) steps.set(b.name, step);
  }
  return steps;
}

export function activeFields(
  flow: Pick<Flow, "blocks">,
  manual: boolean,
  values?: FlowValues,
  closed: ReadonlySet<string> = new Set(),
) {
  const blocks = values === undefined ? flow.blocks : visibleBlocks(flow, values);
  return blocks.filter(
    (b) => inputs.has(b.component) && (!manual || !b.protected) && !(b.name && closed.has(b.name)),
  );
}

/** Keep only the answers of shown, open fields. Hidden values are never saved or sent. */
export function shownValues(
  flow: Pick<Flow, "blocks">,
  manual: boolean,
  values: FlowValues,
  closed: ReadonlySet<string> = new Set(),
) {
  // Conditions read earlier answers, so prune until the shown set is stable.
  let current = values;
  for (let i = 0; i <= flow.blocks.length; i++) {
    const names = new Set(activeFields(flow, manual, current, closed).map((b) => String(b.name)));
    const next = Object.fromEntries(Object.entries(current).filter(([k]) => names.has(k)));
    if (Object.keys(next).length === Object.keys(current).length) return next;
    current = next;
  }
  return current;
}

export function invalidField(field: FlowBlock, v: unknown) {
  if (v === undefined || v === "" || (Array.isArray(v) && !v.length))
    return field.required === true || (Array.isArray(v) && !field.multiple);
  if (field.component === "sheet" || field.component === "person")
    return typeof v !== "string" || !UUID_VALUE.test(v);
  if (field.component === "pick")
    return typeof v !== "string" || v.length > 128 || /[\p{Cc}\p{Cf}]/u.test(v);
  if (field.component === "number") {
    if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < Number(field.min) ||
      v > Number(field.max)
    )
      return true;
    const steps = (v - Number(field.min)) / Number(field.step);
    return Math.abs(Math.round(steps) - steps) > 1e-7;
  }
  if (field.component === "choice")
    return field.multiple
      ? !Array.isArray(v) ||
          v.length > 16 ||
          new Set(v).size !== v.length ||
          v.some((x) => !field.options?.includes(x))
      : typeof v !== "string" || !field.options?.includes(v);
  return (
    typeof v !== "string" ||
    (field.required === true && !v.trim()) ||
    v.length > Number(field.maxLength) ||
    /[\p{Cc}]/u.test(field.component === "note" ? v.replaceAll("\n", "") : v)
  );
}

/** `values` must already be limited to shown, open fields (see `shownValues`). */
export function checkValues(
  flow: Flow,
  manual: boolean,
  values: FlowValues,
  decisions: Decisions,
  confirm: boolean,
  closed: ReadonlySet<string> = new Set(),
): string | undefined {
  const fields = activeFields(flow, manual, values, closed);
  const names = new Set(fields.map((f) => f.name));
  if (Object.keys(values).some((k) => !names.has(k))) return "invalid";
  const reviews = new Set<string>();
  for (const field of fields) {
    const k = String(field.name);
    const v = values[k];
    if (invalidField(field, v)) return k;
    if (confirm && field.review && typeof v === "string" && v.trim()) {
      reviews.add(k);
      const d = decisions[k];
      if (
        !d ||
        typeof d !== "object" ||
        !["include", "exclude", "correct"].includes(d.action) ||
        Object.keys(d).some((key) => key !== "action" && key !== "text") ||
        (d.action === "exclude" && field.review === "mandatory") ||
        (d.action === "correct"
          ? typeof d.text !== "string" || !d.text.trim() || invalidField(field, d.text)
          : d.text !== undefined)
      )
        return k;
    }
  }
  if (Object.keys(decisions).some((k) => !reviews.has(k))) return "invalid";
}

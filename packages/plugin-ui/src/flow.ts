// SPDX-License-Identifier: MIT

import type { PluginActionRef } from "./blocks.ts";
import type { ViewContent } from "./view.ts";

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
    | "model";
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
export interface Sheet {
  removed?: string[];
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
}

const inputs = new Set(["choice", "text", "note", "number"]);
export function activeFields(flow: Pick<Flow, "blocks">, manual: boolean) {
  return flow.blocks.filter((b) => inputs.has(b.component) && (!manual || !b.protected));
}
export function invalidField(field: FlowBlock, v: unknown) {
  if (v === undefined || v === "" || (Array.isArray(v) && !v.length))
    return field.required === true || (Array.isArray(v) && !field.multiple);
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

export function checkValues(
  flow: Flow,
  manual: boolean,
  values: FlowValues,
  decisions: Decisions,
  confirm: boolean,
): string | undefined {
  const fields = activeFields(flow, manual);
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

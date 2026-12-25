// SPDX-License-Identifier: MIT

import {
  conditionsOf,
  FLOW_CONDITIONS,
  type FlowBlock,
  fieldPersons,
  parseBlock,
  usesStructure,
  type ViewContent,
  type ViewSlot,
} from "@weft/plugin-ui";
import type { ManifestAbout } from "./about.ts";
import { formatManifestIssue, type ManifestIssue } from "./errors.ts";
import type { ManifestImport } from "./imports.ts";
import { type InteractiveCard, validInteractiveValue } from "./interactive.ts";
import { checkLineRules, type LineCheck } from "./line-check.ts";
import { type McpCard, registerMcpName, validMcpCard, validResponseSchema } from "./mcp-schema.ts";
import {
  type CapabilityName,
  EFFECT_RISK,
  type EffectName,
  type HttpMethod,
  type ManifestOp,
  RISKS,
  type Risk,
} from "./names.ts";
import { type PersonExport, personExportProblem } from "./person-export.ts";
import type { ManifestPersonalDocument } from "./personal-documents.ts";
import { readManifestShape, readViewShape } from "./plain.ts";
import { freezeTree, MANIFEST_FORMAT_VERSION } from "./schema.ts";
import { type ManifestScreen, validScene } from "./screens.ts";
/**
 * Checks a plugin manifest (format 2) and returns a plain copy.
 * Fail closed: an unknown property, a wildcard field, a second grant for the
 * same operation, or a plugin id where a capability name belongs refuses the
 * whole card. A parent field does not imply its children: `address` and
 * `address.city` stay two paths, and only the paths that are written are kept.
 */
import { isSequenceTriggerFilter, type TemporalTrigger } from "./sequence.ts";
import { renderCheckedSummary, type SummaryLang } from "./summary.ts";
import type { ManifestTouches } from "./touches.ts";

export type ConsentCopy = Readonly<
  Record<"question" | "explanation" | "decline" | "detail" | "yes" | "no", string>
>;
type Strokes = readonly {
  readonly d: string;
  readonly tone: "highlight" | "accent";
  readonly opacity: number;
  readonly width: number;
}[];
export interface ConsentRequest {
  readonly version: string;
  readonly self: ConsentCopy;
  readonly parent: ConsentCopy;
  readonly soleParent: ConsentCopy;
  readonly renew?: ConsentCopy;
  readonly declared?: ConsentCopy;
  readonly declaredParent?: ConsentCopy;
  readonly declaredSoleParent?: ConsentCopy;
  readonly declaredGuardian?: ConsentCopy;
  readonly guardian?: ConsentCopy;
  readonly internalDeclaration?: boolean;
  readonly eraseOnDecline?: boolean;
  /** Absolute paths, in 1000 × 293 and optional 700 × 350 viewBoxes. */
  readonly illustration?: { readonly wide: Strokes; readonly narrow?: Strokes };
}

export interface LineKind {
  readonly key: string;
  readonly schema: string;
  readonly printable?: boolean;
  readonly capability?: CapabilityName;
  readonly version?: string;
  readonly itemRef?: "price" | "text";
  /** Rules the database applies to every line of this kind. Private signed packages only. */
  readonly check?: LineCheck;
}

export interface FieldGrant {
  readonly resource: string;
  readonly op: ManifestOp;
  readonly fields: readonly string[];
}

export interface FileGrant {
  readonly resource: "core.file";
  readonly op: Exclude<ManifestOp, "link">;
  readonly scope: "own_plugin";
}

export type ManifestGrant = FieldGrant | FileGrant;

export interface ManifestAction {
  readonly id: string;
  readonly version: number;
  readonly risk: Risk;
  readonly record?: {
    readonly mcp?: true;
    readonly resource: string;
    readonly op: "create" | "update" | "undo" | "read";
    readonly key: string;
  };
  readonly effects: readonly EffectName[];
  readonly mcp?: McpCard;
  readonly interactive?: InteractiveCard;
  readonly calls: readonly string[];
}

export interface ManifestEvent {
  readonly id: string;
  readonly version: number;
  readonly fields: readonly string[];
}

export interface ManifestView {
  readonly slot: ViewSlot;
  readonly kind: "declarative";
  readonly view: string;
  readonly lineKind?: string;
  readonly content?: ViewContent;
}

// Every accepted pair also needs a byte validator in the host.
const assetTypes: Readonly<Record<string, string>> = Object.freeze({
  glb: "model/gltf-binary",
  obj: "model/obj",
  ply: "model/ply",
  stl: "model/stl",
  pdf: "application/pdf",
  png: "image/png",
  jpeg: "image/jpeg",
});

export function connectorAssetType(extension: string | undefined) {
  return extension && Object.hasOwn(assetTypes, extension) ? assetTypes[extension] : undefined;
}

export interface ManifestConnector {
  readonly id: string;
  readonly baseUrl: string;
  readonly methods: readonly HttpMethod[];
  readonly paths: readonly string[];
  readonly secretRef: string;
  readonly inbound?: readonly string[];
  readonly responses?: readonly {
    readonly action: string;
    readonly method: HttpMethod;
    readonly path: string;
    readonly purpose: string;
    readonly kind: "json" | "asset";
    readonly maxBytes: number;
    readonly schema?: McpCard["outputSchema"];
    readonly mediaTypes?: readonly string[];
    readonly extension?: string;
  }[];
  readonly maxBodyKb: number;
}

export interface ManifestJob {
  readonly id: string;
  readonly schedule: string;
  readonly timezone: string;
  readonly misfire: "skip";
}

/** Where one part of a stored value lives, and whose data it is. */
export interface PurposeErasurePart {
  /** Dotted path into the value; "[]" after a key means every element of that list. */
  readonly path: string;
  /** Path to a contact id in the same value (relative to the list element when it shares the list). */
  readonly owner?: string;
  /** A flow person block whose value is the contact id (sheets). */
  readonly person?: string;
  /** The value at path is the id of a stored file that belongs to this purpose. */
  readonly file?: true;
}

/** One record type for one purpose. "none" says the type does not belong to the purpose. */
export interface PurposeErasureRecord {
  readonly resource: string;
  readonly purpose: string;
  readonly erase: "none" | "record" | "parts";
  readonly owner?: string;
  readonly person?: string;
  readonly parts?: readonly PurposeErasurePart[];
}

export interface PurposeErasure {
  readonly version: 1;
  readonly records: readonly PurposeErasureRecord[];
}

export interface PluginManifest {
  readonly about?: ManifestAbout;
  readonly fiscalIdentifiers?: readonly string[];
  readonly documents?: {
    readonly orderDocument?: string;
    /** The rows of the production sheet, from the checked lines of an order. For the staff only. */
    readonly productionDocument?: string;
    readonly supplierDocument?: string;
    readonly technicalKinds?: readonly string[];
    readonly purchaseFields?: readonly string[];
    readonly supplierRows?: readonly string[];
    /** The rows for the supplier of one checked line. The operation of the production sheet can
     * answer here too: the context then has a supplier. */
    readonly supplierSheet?: string;
    /** The numbers that a supplier may read: each label with its unit, "" for none. */
    readonly supplierNumbers?: Readonly<Record<string, string>>;
  };
  readonly sequenceTriggers?: readonly TemporalTrigger[];
  readonly format: 2;
  readonly id: string;
  readonly version: string;
  readonly publisher: string;
  readonly engines: { readonly weft: string };
  readonly requiresCapabilities: Readonly<Partial<Record<CapabilityName, string>>>;
  readonly providesCapabilities: Readonly<Partial<Record<CapabilityName, string>>>;
  readonly data: {
    readonly companySchemas?: Readonly<
      Record<
        string,
        {
          readonly immutable?: boolean;
          readonly scope?: "company";
          /** Who reads the type: only the owner, or also people with the permission, directly. */
          readonly access?: "owner" | "plugin.reserved";
          readonly visibility?: "any" | "all";
          readonly publicFields?: Readonly<Record<string, "text" | "boolean" | "timestamp">>;
        }
      >
    >;
    readonly consentRequests?: Readonly<Record<string, ConsentRequest>>;
    readonly purposeErasure?: PurposeErasure;
    readonly personExport?: PersonExport;
    /** The same description in a signed file of its own, for a card that has no room for it. */
    readonly personExportFile?: { readonly file: string; readonly digest: string };
    /** What the plugin says that it reads and writes. It gives no right. */
    readonly touches?: ManifestTouches;
    readonly consentEvidence?: {
      readonly ai?: {
        readonly health: string;
        readonly providers: Readonly<
          Partial<Record<"surplus" | "orbio" | "openai" | "mistral", string>>
        >;
        readonly actions: Readonly<
          Record<
            string,
            {
              readonly instruction: string;
              readonly fields: readonly {
                readonly name: string;
                readonly unit?: string;
                readonly min?: number;
                readonly max?: number;
                readonly decimals?: number;
                readonly values?: readonly string[];
              }[];
            }
          >
        >;
      };
      readonly proof: string;
      readonly state: string;
      readonly purposes: readonly string[];
      readonly healthPurposes?: readonly string[];
      readonly fields: {
        readonly purpose: string;
        readonly proofRef: string;
        readonly revoked: string;
        readonly revokedAt?: string;
      };
    };
    readonly adds: {
      readonly sequenceTypes?: readonly string[];
      readonly sequenceLines?: readonly string[];
      readonly numberSeries?: readonly string[];
      readonly companyRecordTypes?: readonly string[];
      readonly recordTypes: readonly string[];
      readonly lineKinds: readonly LineKind[];
    };
    readonly grants: readonly ManifestGrant[];
    readonly export: boolean;
    readonly search: readonly string[];
  };
  readonly actions: readonly ManifestAction[];
  readonly events: {
    readonly emits: readonly ManifestEvent[];
    readonly subscribes: readonly ManifestEvent[];
  };
  readonly ui: readonly ManifestView[];
  /** Full page views. Only a signed private package can carry them. */
  readonly screens?: readonly ManifestScreen[];
  readonly personalDocuments?: readonly ManifestPersonalDocument[];
  /** Settings files that the owner imports. Only a signed private package can carry them. */
  readonly imports?: readonly ManifestImport[];
  readonly connectors: readonly ManifestConnector[];
  readonly jobs: readonly ManifestJob[];
  readonly migrations?: { readonly kind: "declarative"; readonly steps: string };
}

export type CheckResult =
  | {
      readonly ok: true;
      readonly manifest: PluginManifest;
      readonly summary: Record<SummaryLang, string>;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      readonly issues: readonly ManifestIssue[];
    };

export function refused(issue: ManifestIssue): Extract<CheckResult, { ok: false }> {
  return { ok: false, errors: [formatManifestIssue(issue, "en")], issues: [issue] };
}

function repeated<T>(
  entries: readonly T[],
  identity: (entry: T) => string,
  path: string,
  code: "duplicate" | "duplicate_grant" = "duplicate",
): ManifestIssue | undefined {
  const identities = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const key = identity(entry);
    if (identities.has(key)) return { code, path: `${path}[${index}]` };
    identities.add(key);
  }
  return undefined;
}

type WireManifest = Omit<
  PluginManifest,
  "data" | "actions" | "events" | "ui" | "connectors" | "jobs"
> & {
  readonly data: Omit<PluginManifest["data"], "adds"> & {
    readonly adds?: Partial<PluginManifest["data"]["adds"]>;
  };
  readonly actions: readonly (Omit<ManifestAction, "calls"> & {
    readonly calls?: readonly string[];
  })[];
  readonly events?: Partial<PluginManifest["events"]>;
  readonly ui?: PluginManifest["ui"];
  readonly connectors?: PluginManifest["connectors"];
  readonly jobs?: PluginManifest["jobs"];
};

const DAYS_BY_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function increasingBounds(selector: string): boolean {
  const [lower, upper] = selector.split(" ");
  if (!lower || !upper) return true;
  const ordinal = (bound: string) =>
    BigInt(
      bound
        .slice(bound[1] === "=" ? 2 : 1)
        .split(".")
        .map((part) => part.padStart(9, "0"))
        .join(""),
    );
  const from = ordinal(lower);
  const to = ordinal(upper);
  const first = from + (lower[1] === "=" ? 0n : 1n);
  const last = to - (upper[1] === "=" ? 0n : 1n);
  return from < to && first <= last;
}

function validFlow(view: ManifestView) {
  const content = view.content;
  const f = content?.flow;
  if (!content || !f) return view.slot !== "sales.quote.line";
  const menu = view.slot === "app.menu";
  if (
    menu
      ? !!(f.resource || f.confirm || f.purpose || f.series || f.source)
      : !(f.resource && f.confirm && f.series)
  )
    return false;
  if (
    (f.manual && !f.purpose) ||
    f.blocks[0]?.component !== "step" ||
    content.blocks.some(
      (b) =>
        (b.component !== "button" && b.component !== "model") ||
        (b.component === "button" && b.action),
    )
  )
    return false;
  const seen = new Set<string>();
  const keys: string[] = f.manual ? [f.manual] : [];
  let tables = 0;
  let preview = false;
  let summary = false;
  // Earlier single choices that a condition may read, and earlier sources a proposal may read.
  const choices = new Map<string, readonly string[]>();
  const sources = new Map<string, FlowBlock>();
  const people = new Set<string>();
  let owned = false;
  // Sides by step, and the person each side letter keeps when it returns in a later step.
  const steps: FlowBlock[][] = [];
  const sidePerson = new Map<string, string | undefined>();
  for (const b of f.blocks) {
    const kind = b.component;
    const field = INPUTS.includes(kind);
    const attrs = ["component", "label"];
    if (b.when) {
      const conditions = conditionsOf(b.when);
      if (
        !(field || kind === "step" || kind === "side") ||
        conditions.length === 0 ||
        conditions.length > FLOW_CONDITIONS ||
        conditions.some((c) => {
          const options = choices.get(c.field);
          return !options || c.in.some((o) => !options.includes(o));
        })
      )
        return false;
      attrs.push("when");
    }
    if (kind === "step") {
      // The end of a step ends its side.
      owned = false;
      steps.push([]);
    }
    if (field) {
      if (!b.name || seen.has(b.name)) return false;
      seen.add(b.name);
      attrs.push("name", "required");
    }
    if (b.prefill) {
      const source = sources.get(b.prefill.from);
      if (
        !["text", "note", "choice", "number"].includes(kind) ||
        !source ||
        (source.component === "sheet" && !source.fields?.includes(b.prefill.field))
      )
        return false;
      attrs.push("prefill");
    }
    if (kind === "choice") {
      if (!b.options) return false;
      keys.push(...b.options);
      attrs.push("options", "multiple");
      if (!b.multiple && b.name) choices.set(b.name, b.options);
    }
    if (kind === "sheet") {
      if (menu || !b.from || !b.fields) return false;
      attrs.push("from", "fields");
      sources.set(String(b.name), b);
    }
    if (kind === "pick") {
      if (!f.catalog || !b.show) return false;
      attrs.push("show", "order");
      sources.set(String(b.name), b);
    }
    if (kind === "person") {
      // A person is chosen for the document's own subject, never inside a person's side.
      if (menu || owned) return false;
      people.add(String(b.name));
    }
    if (kind === "text" || kind === "note") {
      if (!b.maxLength || (kind === "text" && b.maxLength > 256) || (menu ? b.review : !b.review))
        return false;
      attrs.push("maxLength", "review");
    }
    if (kind === "number") {
      if (
        !b.unit ||
        !b.step ||
        b.min === undefined ||
        b.max === undefined ||
        b.min >= b.max ||
        (b.max - b.min) / b.step > 1e10
      )
        return false;
      keys.push(b.unit);
      attrs.push("unit", "min", "max", "step");
    }
    if (kind === "table") {
      if (!b.columns || ++tables > 1 || (f.binding && b.columns.length !== 2)) return false;
      keys.push(...b.columns);
      attrs.push("columns");
    }
    if (
      kind === "model" &&
      (view.slot !== "contact.detail.tab" ||
        !content.blocks.some((m) => m.component === "model" && m.label === b.label))
    )
      return false;
    if (kind === "side") {
      const current = steps.at(-1) ?? [];
      // A side may return in a later step, always with the same person.
      if (!b.side || current.some((x) => x.side === b.side)) return false;
      if (b.person !== undefined && !people.has(b.person)) return false;
      if (sidePerson.has(b.side) && sidePerson.get(b.side) !== b.person) return false;
      sidePerson.set(b.side, b.person);
      owned = b.person !== undefined;
      current.push(b);
      attrs.push("side", "person");
    }
    if (kind === "preview") {
      if (menu || preview) return false;
      preview = true;
    }
    if (kind === "summary") {
      if (summary) return false;
      summary = true;
    }
    if (f.purpose && kind !== "step") attrs.push("protected");
    if (Object.keys(b).some((k) => !attrs.includes(k))) return false;
    keys.push(b.label);
  }
  return (
    seen.size > 0 &&
    (!f.binding || seen.size <= 64) &&
    (!f.propose || !f.binding) &&
    exclusiveSides(steps.flat()) &&
    (summary || tables === 1) &&
    (menu || preview) &&
    keys.every(
      (k) => Object.hasOwn(content.messages.en, k) && Object.hasOwn(content.messages.it, k),
    )
  );
}

const INPUTS: readonly string[] = ["text", "note", "choice", "number", "sheet", "person", "pick"];

/**
 * "single" may sit beside A and B only when one choice shows either, never both:
 * every side block, in every step, has exactly one condition on the same field.
 */
function exclusiveSides(sides: FlowBlock[]) {
  const single = sides.find((s) => s.side === "single");
  if (!single || sides.length === 1) return true;
  const only = (s: FlowBlock) => {
    const c = conditionsOf(s.when);
    return c.length === 1 ? c[0] : undefined;
  };
  const field = only(single)?.field;
  return (
    field !== undefined &&
    sides.every((s) => only(s)?.field === field) &&
    sides.every(
      (s) => s === single || !only(s)?.in.some((option) => only(single)?.in.includes(option)),
    )
  );
}

/** The lowest engine a range admits is at least `minimum`. Input is a validated range. */
export function engineAtLeast(range: string, minimum: string) {
  const parse = (v: string) => {
    const parts = v.split(".").map(Number);
    while (parts.length < 3) parts.push(0);
    return parts;
  };
  const compare = (a: number[], b: number[]) => {
    for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
    return 0;
  };
  const lower = range.split(" ")[0] ?? "";
  const bound = parse(lower.replace(/^(?:\^|>=|>)/, ""));
  if (lower.startsWith(">") && !lower.startsWith(">=")) bound[2] = (bound[2] ?? 0) + 1;
  return compare(bound, parse(minimum)) >= 0;
}
/** The plugin engine that first reads the flow parts of `usesStructure`. */
export const FLOW_STRUCTURE_ENGINE = "0.1.1";

function flowLinks(manifest: PluginManifest, view: ManifestView) {
  const flow = view.content?.flow;
  if (!flow) return true;
  const action = (ref: string) =>
    manifest.actions.find(
      (a) =>
        a.id + "@" + a.version === ref && !a.record && !a.mcp && !a.interactive && !a.calls.length,
    );
  if (flow.extension && !flow.inspect) return false;
  if (flow.propose) {
    const propose = action(flow.propose);
    if (propose?.risk !== "read" || propose.effects.some((x) => x !== "records.read")) return false;
  }
  for (const b of flow.blocks) {
    if (b.component !== "sheet") continue;
    // A sheet field reads confirmed sheets of another flow of this plugin, by declared names.
    const other = manifest.ui.find((v) => v.slot === b.from?.slot && v !== view)?.content?.flow;
    const names = new Set(other?.blocks.flatMap((x) => (x.name ? [x.name] : [])));
    if (!other?.resource || !other.confirm || b.fields?.some((n) => !names.has(n))) return false;
  }
  // A protected value may be proposed only for a protected field of the same person
  // and the same purpose. The runner checks it again with the people really chosen.
  const persons = fieldPersons(flow);
  for (const b of flow.blocks) {
    const from = b.prefill && flow.blocks.find((x) => x.name === b.prefill?.from);
    if (!from || from.component !== "sheet" || !b.name || !from.name) continue;
    const other = manifest.ui.find((v) => v.slot === from.from?.slot && v !== view)?.content?.flow;
    const source = other?.blocks.find((x) => x.name === b.prefill?.field);
    if (
      source?.protected &&
      (!b.protected ||
        !flow.purpose ||
        other?.purpose !== flow.purpose ||
        fieldPersons(other).get(source.name ?? "") !== null ||
        persons.get(from.name) !== persons.get(b.name))
    )
      return false;
  }
  if (flow.inspect) {
    const inspect = action(flow.inspect);
    if (
      view.slot !== "sales.quote.line" ||
      flow.binding ||
      inspect?.risk !== "read" ||
      inspect.effects.some((x) => x !== "records.read")
    )
      return false;
  }
  const read = action(flow.calculate);
  if (read?.risk !== "read" || read.effects.some((x) => x !== "records.read")) return false;
  const { data } = manifest;
  const grant = (resource: string, op: string) =>
    data.grants.some(
      (g) => g.resource === resource && g.op === op && "fields" in g && g.fields.includes("value"),
    );
  if (
    flow.catalog &&
    (data.companySchemas?.[flow.catalog]?.scope !== "company" || !grant(flow.catalog, "read"))
  )
    return false;
  if (
    flow.source &&
    (!data.adds.companyRecordTypes?.includes(flow.source) ||
      data.companySchemas?.[flow.source]?.scope === "company" ||
      !grant(flow.source, "read") ||
      !flow.purpose)
  )
    return false;
  if (flow.purpose && !data.consentEvidence?.purposes.includes(flow.purpose)) return false;
  if (flow.confirm) {
    const write = action(flow.confirm);
    if (
      write?.risk !== "internal_write" ||
      !write.effects.includes("records.write") ||
      write.effects.some((x) => x !== "records.write" && x !== "records.read")
    )
      return false;
    if (
      !flow.resource ||
      !data.adds.recordTypes.includes(flow.resource) ||
      !grant(flow.resource, "create") ||
      !grant(flow.resource, "read") ||
      !data.adds.numberSeries?.includes(String(flow.series))
    )
      return false;
  }
  return true;
}

function checkViewContent(view: ManifestView, path: string): ManifestIssue | undefined {
  const content = view.content;
  if (!validFlow(view)) return { code: "value", path: path + ".content.flow" };
  if (content === undefined) return undefined;
  if (view.lineKind !== undefined && view.slot !== "sales.quote.line")
    return { code: "value", path: `${path}.lineKind` };
  const fieldNames = new Set<string>();
  for (const [index, block] of content.blocks.entries()) {
    const blockPath = `${path}.content.blocks[${index}]`;
    if (!parseBlock(block).ok) return { code: "value", path: blockPath };
    if (block.component === "model" && view.slot === "app.menu")
      return { code: "value", path: blockPath };
    const keys = [block.label];
    if (block.component === "list") keys.push(block.empty);
    if (block.component === "model") keys.push(block.description, block.empty);
    if (block.component === "field") {
      if (fieldNames.has(block.name)) return { code: "duplicate", path: `${blockPath}.name` };
      fieldNames.add(block.name);
      if (block.hint !== undefined) keys.push(block.hint);
      if (block.input === "choice") keys.push(...block.options.map((option) => option.label));
    }
    for (const locale of ["en", "it"] as const) {
      if (keys.some((key) => !Object.hasOwn(content.messages[locale], key))) {
        return { code: "reference", path: `${path}.content.messages.${locale}` };
      }
    }
  }
}

/** Recheck a stored declaration before exposing it to a renderer. */
export function checkManifestView(
  input: unknown,
):
  | { readonly ok: true; readonly view: ManifestView }
  | { readonly ok: false; readonly issue: ManifestIssue } {
  const shape = readViewShape(input, "view");
  if ("code" in shape) return { ok: false, issue: shape };
  const view = shape.value as unknown as ManifestView;
  const issue = checkViewContent(view, "view");
  return issue === undefined ? { ok: true, view } : { ok: false, issue };
}

// Installation policy. Callers may narrow ranges and precision only.
const measurementLimits = new Map<string, readonly [number, number, number]>([
  ["cm", [0, 300, 1]],
  ["mm", [0, 3000, 1]],
  ["kg", [0, 700, 1]],
  ["%", [0, 100, 1]],
  ["deg", [-180, 180, 1]],
  ["mmHg", [0, 300, 1]],
  ["kPa", [0, 100, 2]],
  ["punti", [0, 100, 1]],
]);
function validMeasurement(field: {
  unit?: string;
  min?: number;
  max?: number;
  decimals?: number;
  values?: readonly string[];
}) {
  const { unit, min, max, decimals, values } = field;
  if (unit === undefined)
    return values !== undefined && min === undefined && max === undefined && decimals === undefined;
  const limits = measurementLimits.get(unit);
  return (
    !!limits &&
    values === undefined &&
    min !== undefined &&
    max !== undefined &&
    decimals !== undefined &&
    min >= limits[0] &&
    max <= limits[1] &&
    min <= max &&
    decimals <= limits[2] &&
    Number(min.toFixed(decimals)) === min &&
    Number(max.toFixed(decimals)) === max
  );
}

/** Every record type of the plugin: contact records, company records and flow sheets. */
export function pluginRecordTypes(manifest: PluginManifest): string[] {
  return [
    ...new Set([
      ...manifest.data.adds.recordTypes,
      ...(manifest.data.adds.companyRecordTypes ?? []),
    ]),
  ];
}

/**
 * A reserved type never feeds a copy. The card may name it only to declare it, to grant its
 * fields and to say what an erasure does: no flow, action, search, event or document.
 */
function namedOutside({ data, ...rest }: PluginManifest, type: string): boolean {
  const { companySchemas: _schemas, grants: _grants, purposeErasure: _erasure, ...others } = data;
  const { companyRecordTypes: _types, ...adds } = data.adds;
  const names = (value: unknown): boolean =>
    value === type ||
    (typeof value === "object" && value !== null && Object.values(value).some(names));
  return names([rest, { ...others, adds }]);
}

/**
 * True when the declaration accounts for every record type of the plugin for this purpose,
 * names every protected block of the purpose's flows, and covers the consent proof and state.
 */
export function purposeErasureComplete(manifest: PluginManifest, purpose: string): boolean {
  const declaration = manifest.data.purposeErasure;
  if (declaration?.version !== 1) return false;
  const entries = new Map<string, PurposeErasureRecord>();
  for (const record of declaration.records)
    if (record.purpose === purpose) entries.set(record.resource, record);
  if (pluginRecordTypes(manifest).some((type) => !entries.has(type))) return false;
  for (const view of manifest.ui) {
    const flow = view.content?.flow;
    if (flow?.purpose !== purpose || !flow.resource) continue;
    const entry = entries.get(flow.resource);
    if (!entry || entry.erase === "none") return false;
    if (entry.erase === "parts") {
      const listed = new Set((entry.parts ?? []).map((part) => part.path));
      for (const block of flow.blocks)
        if (block.name && block.protected && !listed.has(block.name)) return false;
    }
  }
  const evidence = manifest.data.consentEvidence;
  if (evidence?.purposes.includes(purpose)) {
    for (const resource of [evidence.proof, evidence.state])
      if ((entries.get(resource)?.erase ?? "none") === "none") return false;
  }
  return true;
}

/**
 * The purposes a record type is declared for, by its erasure entry or by the flow that
 * writes it. An empty set means that the manifest ties the type to no purpose.
 */
export function pluginRecordPurposes(manifest: PluginManifest, resource: string): Set<string> {
  const purposes = new Set<string>();
  for (const record of manifest.data.purposeErasure?.records ?? [])
    if (record.resource === resource && record.erase !== "none") purposes.add(record.purpose);
  for (const view of manifest.ui) {
    const flow = view.content?.flow;
    if (flow?.purpose && (flow.resource === resource || flow.source === resource))
      purposes.add(flow.purpose);
  }
  return purposes;
}

/** An interactive operation uses only this plugin's records of the contact, the types it links to
 * the contact, and its catalogues. */
function checkInteractive(
  manifest: PluginManifest,
  action: ManifestAction,
  path: string,
): ManifestIssue | undefined {
  const card = action.interactive;
  if (!card) return undefined;
  const writes = action.effects.includes("records.write");
  if (
    action.record ||
    action.mcp ||
    action.calls.length ||
    action.effects.some((effect) => effect !== "records.read" && effect !== "records.write") ||
    action.risk !== (writes || card.document !== undefined ? "internal_write" : "read")
  )
    return { code: "risk", path };
  // Names go into a document, which nobody but Weft shows. A record or an answer would let them out.
  if (card.names && (card.document === undefined || writes))
    return { code: "risk", path: `${path}.names` };
  if (card.document === undefined && !card.outputSchema)
    return { code: "required", path: `${path}.outputSchema` };
  if (card.document !== undefined) {
    if (card.outputSchema) return { code: "unknown_property", path: `${path}.outputSchema` };
    // A document is about a person, so it lives as long as the consent for its purpose.
    if (card.purpose === undefined) return { code: "required", path: `${path}.purpose` };
    if (!manifest.personalDocuments?.some(({ id }) => id === card.document))
      return { code: "reference", path: `${path}.document` };
  }
  for (const side of ["inputSchema", "outputSchema"] as const) {
    const schema = card[side];
    if (schema && !validInteractiveValue(schema)) return { code: "value", path: `${path}.${side}` };
  }
  const { data } = manifest;
  // The host opens a contact only for a plugin that may read its own records there. A linked type
  // is such a record, and below it needs its own grant.
  if (
    !card.linked &&
    !data.grants.some(
      ({ op, resource }) => op === "read" && data.adds.recordTypes.includes(resource),
    )
  )
    return { code: "reference", path };
  if (card.purpose !== undefined && !Object.hasOwn(data.consentRequests ?? {}, card.purpose))
    return { code: "reference", path: `${path}.purpose` };
  for (const [index, resource] of (card.reads ?? []).entries()) {
    const schema = data.companySchemas?.[resource];
    if (
      // A type of linked records has no company scope, and any other type has no schema here.
      schema?.scope !== "company" ||
      // A type with a level is for some people only. A later version that adds one is refused here.
      Object.hasOwn(schema, "access") ||
      !data.grants.some((grant) => grant.resource === resource && grant.op === "read")
    )
      return { code: "reference", path: `${path}.reads[${index}]` };
  }
  const { proof, state } = data.consentEvidence ?? {};
  for (const [index, resource] of (card.linked ?? []).entries()) {
    const purposes = pluginRecordPurposes(manifest, resource);
    if (
      !data.adds.companyRecordTypes?.includes(resource) ||
      data.companySchemas?.[resource]?.scope === "company" ||
      // An operation must not write the proof that lets it run.
      resource === proof ||
      resource === state ||
      (purposes.size > 0 && !(card.purpose !== undefined && purposes.has(card.purpose))) ||
      !data.grants.some((grant) => grant.resource === resource && grant.op === "read")
    )
      return { code: "reference", path: `${path}.linked[${index}]` };
  }
}

function checkScreens(manifest: PluginManifest): ManifestIssue | undefined {
  for (const [index, screen] of (manifest.screens ?? []).entries()) {
    const path = `manifest.screens[${index}]`;
    for (const [at, reference] of screen.operations.entries())
      if (
        !manifest.actions.some(
          (action) => action.interactive && `${action.id}@${action.version}` === reference,
        )
      )
        return { code: "reference", path: `${path}.operations[${at}]` };
    if (screen.scene && !validScene(screen.scene)) return { code: "value", path: `${path}.scene` };
    for (const [at, purpose] of (screen.consents ?? []).entries())
      if (!Object.hasOwn(manifest.data.consentRequests ?? {}, purpose))
        return { code: "reference", path: `${path}.consents[${at}]` };
    // The contact page opens a screen from the plugin's own tab.
    if (!manifest.ui.some((view) => view.slot === "contact.detail.tab" && view.content))
      return { code: "reference", path };
  }
}

function checkPersonalDocuments(manifest: PluginManifest): ManifestIssue | undefined {
  for (const [index, { id, fonts }] of (manifest.personalDocuments ?? []).entries()) {
    const path = `manifest.personalDocuments[${index}]`;
    // A document that nothing makes would promise the owner a page that never comes.
    if (!manifest.actions.some((action) => action.interactive?.document === id))
      return { code: "reference", path };
    const twice = repeated(
      fonts ?? [],
      ({ family, weight, style }) => `${family.toLowerCase()} ${weight} ${style}`,
      `${path}.fonts`,
    );
    if (twice) return twice;
  }
}

const MAX_RECORD_KEY = 63;
/** A kind fills a company type of this plugin, and an action that reaches nothing checks it. */
function checkImports({ imports = [], data, actions }: PluginManifest): ManifestIssue | undefined {
  const needs = { read: ["value", "version"], create: ["record_key", "label", "value"] };
  for (const [index, { resource, check, key, versions }] of imports.entries()) {
    const path = `manifest.imports[${index}]`;
    // A schema is refused elsewhere when the card does not add its type.
    const schema = data.companySchemas?.[resource];
    if (
      schema?.scope !== "company" ||
      schema.access === "plugin.reserved" ||
      // A kept version never changes, and a record that is replaced must be able to.
      (schema.immutable === true) !== (versions !== undefined) ||
      !Object.entries({ ...needs, ...(!versions && { update: ["value"] }) }).every(([op, fields]) =>
        data.grants.some(
          (grant) =>
            grant.op === op &&
            grant.resource === resource &&
            "fields" in grant &&
            fields.every((field) => grant.fields.includes(field)),
        ),
      )
    )
      return { code: "reference", path: `${path}.resource` };
    if (
      versions &&
      (key.length + versions.digits > MAX_RECORD_KEY ||
        (versions.downFrom ?? 1) > 10 ** versions.digits)
    )
      return { code: "value", path: `${path}.versions` };
    const action = actions.find(({ id, version }) => `${id}@${version}` === check);
    if (!action) return { code: "reference", path: `${path}.check` };
    if (
      action.risk !== "read" ||
      action.effects.length ||
      action.calls.length ||
      action.record ||
      action.mcp ||
      action.interactive
    )
      return { code: "risk", path: `${path}.check` };
  }
}

function checkLinks(manifest: PluginManifest): ManifestIssue | undefined {
  for (const [index, trigger] of (manifest.sequenceTriggers ?? []).entries()) {
    const filter = trigger.triggerFilter;
    if (
      filter &&
      (!isSequenceTriggerFilter(trigger.triggerKind, filter) ||
        (filter.plugin && filter.plugin !== manifest.id) ||
        (filter.type && !manifest.data.adds.sequenceTypes?.includes(filter.type)) ||
        (filter.line && !manifest.data.adds.sequenceLines?.includes(filter.line)))
    ) {
      return { code: "reference", path: `manifest.sequenceTriggers[${index}].triggerFilter` };
    }
  }
  const lineKinds = new Set(manifest.data.adds.lineKinds.map((entry) => entry.key));
  for (const [index, kind] of manifest.data.adds.lineKinds.entries()) {
    if (!kind.check) continue;
    const path = `manifest.data.adds.lineKinds[${index}]`;
    // Sales stays the provider of quotes: a checked kind only needs it.
    if (
      kind.capability !== "sales.quotes" ||
      kind.version === undefined ||
      kind.itemRef !== "price" ||
      manifest.requiresCapabilities?.["sales.quotes"] === undefined ||
      manifest.providesCapabilities["sales.quotes"] !== undefined
    )
      return { code: "value", path: `${path}.check` };
    const issue = checkLineRules(kind.check, `${path}.check`);
    if (issue) return issue;
  }
  // A view button runs without a contact, so it never names an interactive operation.
  const declaredActions = new Set(
    manifest.actions
      .filter((action) => !action.interactive)
      .map((action) => `${action.id}@${action.version}`),
  );
  for (const [index, view] of manifest.ui.entries()) {
    const issue = checkViewContent(view, `manifest.ui[${index}]`);
    if (issue !== undefined) return issue;
    if (!flowLinks(manifest, view))
      return { code: "reference", path: "manifest.ui[" + index + "].content.flow" };
    const flow = view.content?.flow;
    if (flow && usesStructure(flow) && !engineAtLeast(manifest.engines.weft, FLOW_STRUCTURE_ENGINE))
      return { code: "flow_engine", path: "manifest.engines.weft" };
    if (view.lineKind && !lineKinds.has(view.lineKind)) {
      return { code: "reference", path: `manifest.ui[${index}].lineKind` };
    }
    if (view.content) {
      for (const [blockIndex, block] of view.content.blocks.entries()) {
        if (
          block.component === "button" &&
          block.action !== undefined &&
          !declaredActions.has(block.action)
        ) {
          return {
            code: "reference",
            path: `manifest.ui[${index}].content.blocks[${blockIndex}].action`,
          };
        }
      }
    }
  }

  const checkFields = (fields: readonly string[], path: string): ManifestIssue | undefined => {
    for (const [index, field] of fields.entries()) {
      for (const [, kind] of field.matchAll(/\[kind=([^\]]+)\]/g)) {
        if (kind && !lineKinds.has(kind)) return { code: "reference", path: `${path}[${index}]` };
      }
    }
    return undefined;
  };
  for (const [index, type] of (manifest.data.adds.companyRecordTypes ?? []).entries()) {
    if (manifest.data.adds.recordTypes.includes(type) || manifest.data.search.includes(type))
      return { code: "reference", path: `manifest.data.adds.companyRecordTypes[${index}]` };
  }
  const { companySchemas, consentEvidence: evidence, adds } = manifest.data;
  if (Object.keys(companySchemas ?? {}).some((type) => !adds.companyRecordTypes?.includes(type)))
    return { code: "reference", path: "manifest.data.companySchemas" };
  for (const [type, schema] of Object.entries(companySchemas ?? {})) {
    if (schema.access !== undefined && schema.scope !== "company")
      return { code: "reference", path: "manifest.data.companySchemas" };
    if (schema.access === "plugin.reserved" && namedOutside(manifest, type))
      return { code: "reference", path: "manifest.data.companySchemas" };
    if (
      schema.scope === "company" &&
      (schema.visibility !== undefined ||
        schema.publicFields !== undefined ||
        evidence?.proof === type ||
        evidence?.state === type)
    )
      return { code: "reference", path: "manifest.data.companySchemas" };
  }
  if (evidence) {
    if (evidence.ai) {
      const { health, providers, actions } = evidence.ai;
      const purposes = [health, ...Object.values(providers)];
      if (
        purposes.length < 2 ||
        new Set(purposes).size !== purposes.length ||
        purposes.some((p) => !evidence.purposes.includes(p)) ||
        !Object.keys(actions).length ||
        Object.values(actions).some(
          ({ fields, instruction }) =>
            !instruction.trim() ||
            new Set(fields.map((f) => f.name)).size !== fields.length ||
            fields.some(
              (f) =>
                /(^|_)(id|identifier|name|firstname|lastname|fullname|surname|cf|ssn|tax|fiscal|codice_fiscale|birthday|dob|birth|birthdate|email|address|phone|mobile|contact|nome|cognome|nascita|indirizzo|telefono|recapito)(_|$)/.test(
                  f.name,
                ) || !validMeasurement(f),
            ),
        )
      )
        return { code: "reference", path: "manifest.data.consentEvidence.ai" };
    }
    const fields = companySchemas?.[evidence.state]?.publicFields;
    const { purpose, proofRef, revoked, revokedAt } = evidence.fields;
    if (
      !adds.companyRecordTypes?.includes(evidence.proof) ||
      evidence.healthPurposes?.some((purpose) => !evidence.purposes.includes(purpose)) ||
      evidence.state === evidence.proof ||
      companySchemas?.[evidence.state]?.immutable === true ||
      purpose === proofRef ||
      fields?.[purpose] !== "text" ||
      fields[proofRef] !== "text" ||
      fields[revoked] !== "boolean" ||
      (revokedAt !== undefined && fields[revokedAt] !== "timestamp")
    )
      return { code: "reference", path: "manifest.data.consentEvidence" };
  }
  for (const [purpose, request] of Object.entries(manifest.data.consentRequests ?? {})) {
    const path = `manifest.data.consentRequests.${purpose}`;
    const erasureReady = purposeErasureComplete(manifest, purpose);
    if (request.eraseOnDecline && !erasureReady)
      return { code: "consent_erasure_unavailable", path };
    for (const variant of [
      "self",
      "declared",
      "declaredParent",
      "declaredSoleParent",
      "declaredGuardian",
      "renew",
      "parent",
      "soleParent",
      "guardian",
    ] as const) {
      for (const [field, content] of Object.entries(request[variant] ?? {})) {
        if (
          !erasureReady &&
          (((field === "decline" || field === "no") && /cancellazion/i.test(content)) ||
            /cancelliamo|cancelleremo|eliminiamo|elimineremo|rimuoviamo|rimuoveremo|verranno cancellat|saranno cancellat|vengono cancellat|we['’]ll (delet|eras|remov)|data (is|are) (delet|eras|remov)|will (be )?(delet|eras|remov)|we (delet|eras|remov)/i.test(
              content,
            ))
        )
          return { code: "consent_erasure_unavailable", path: `${path}.${variant}.${field}` };
        if (
          /[{}]/.test(content) &&
          (![
            "parent",
            "soleParent",
            "guardian",
            "declaredParent",
            "declaredSoleParent",
            "declaredGuardian",
          ].includes(variant) ||
            field !== "question" ||
            !/^[^{}]*[{]givenName[}][^{}]*$/.test(content))
        )
          return { code: "consent_name", path: `${path}.${variant}.${field}` };
      }
    }
    if (
      !evidence?.purposes.includes(purpose) ||
      companySchemas?.[evidence.proof]?.immutable !== true
    )
      return { code: "reference", path: "manifest.data.consentRequests" };
  }
  const readable = new Set(manifest.data.adds.recordTypes);
  for (const [index, grant] of manifest.data.grants.entries()) {
    if (
      companySchemas?.[grant.resource]?.scope === "company" &&
      (!["read", "create", "update"].includes(grant.op) ||
        !("fields" in grant) ||
        grant.fields.some((field) => !["label", "value", "record_key", "version"].includes(field)))
    )
      return { code: "reference", path: `manifest.data.grants[${index}]` };
    if (
      grant.op === "link" &&
      (!adds.companyRecordTypes?.includes(grant.resource) ||
        grant.fields.length !== 1 ||
        grant.fields[0] !== "subject")
    )
      return { code: "reference", path: `manifest.data.grants[${index}]` };
    if (grant.op === "read") readable.add(grant.resource);
    if ("fields" in grant) {
      const problem = checkFields(grant.fields, `manifest.data.grants[${index}].fields`);
      if (problem) return problem;
    }
  }
  for (const [index, type] of manifest.data.search.entries()) {
    if (!readable.has(type)) return { code: "reference", path: `manifest.data.search[${index}]` };
  }
  for (const kind of ["emits", "subscribes"] as const) {
    for (const [index, event] of manifest.events[kind].entries()) {
      const problem = checkFields(event.fields, `manifest.events.${kind}[${index}].fields`);
      if (problem) return problem;
    }
  }
  return undefined;
}

/** Names of the person blocks of the flows that write this resource. */
function flowPeople(manifest: PluginManifest, resource: string) {
  const names = new Set<string>();
  for (const view of manifest.ui) {
    const flow = view.content?.flow;
    if (flow?.resource !== resource) continue;
    for (const block of flow.blocks)
      if ((block.component as string) === "person" && block.name) names.add(block.name);
  }
  return names;
}

function checkRules(manifest: PluginManifest): ManifestIssue | undefined {
  const erasure = manifest.data.purposeErasure;
  if (erasure) {
    const types = new Set(pluginRecordTypes(manifest));
    const seen = new Set<string>();
    for (const [index, record] of erasure.records.entries()) {
      const path = `manifest.data.purposeErasure.records[${index}]`;
      const key = `${record.resource}/${record.purpose}`;
      if (seen.has(key) || !types.has(record.resource)) return { code: "reference", path };
      seen.add(key);
      if (
        manifest.data.consentEvidence &&
        !manifest.data.consentEvidence.purposes.includes(record.purpose)
      )
        return { code: "reference", path };
      const people = flowPeople(manifest, record.resource);
      const owned = (item: { owner?: string; person?: string }) =>
        !(item.owner && item.person) && (!item.person || people.has(item.person));
      if (
        (record.erase === "parts") !== !!record.parts ||
        (record.erase === "none" && (record.owner || record.person)) ||
        (record.erase === "parts" && (record.owner || record.person)) ||
        !owned(record)
      )
        return { code: "reference", path };
      const paths = new Set<string>();
      for (const [partIndex, part] of (record.parts ?? []).entries()) {
        if (paths.has(part.path) || !owned(part))
          return { code: "reference", path: `${path}.parts[${partIndex}]` };
        paths.add(part.path);
      }
    }
  }
  if (manifest.data.personExport && manifest.data.personExportFile)
    return { code: "duplicate", path: "manifest.data.personExportFile" };
  const exported = personExportProblem(manifest, new Set(pluginRecordTypes(manifest)));
  if (exported)
    return { code: exported.endsWith(".kept") ? "required" : "reference", path: exported };
  for (const connector of manifest.connectors) {
    const actions = new Set<string>(),
      routes = new Set<string>();
    for (const r of connector.responses ?? []) {
      if (
        r.kind === "asset" &&
        (r.mediaTypes?.length !== 1 ||
          r.mediaTypes[0]?.toLowerCase() !== connectorAssetType(r.extension))
      )
        return { code: "connector_asset_type", path: "manifest.connectors.responses" };
      const route = r.method + r.path;
      if (
        connector.baseUrl !== "configured-at-install" ||
        !connector.methods.includes(r.method) ||
        !connector.paths.includes(r.path) ||
        actions.has(r.action) ||
        routes.has(route) ||
        !manifest.data.consentEvidence?.purposes.includes(r.purpose) ||
        (r.kind === "json"
          ? !r.schema ||
            !validResponseSchema(r.schema) ||
            r.maxBytes > 32768 ||
            r.mediaTypes ||
            r.extension
          : r.schema || !r.mediaTypes || !r.extension)
      )
        return { code: "value", path: "manifest.connectors" };
      actions.add(r.action);
      routes.add(route);
    }
  }

  const exposed = new Set<string>();
  for (const [index, action] of manifest.actions.entries()) {
    const interactive = checkInteractive(
      manifest,
      action,
      `manifest.actions[${index}].interactive`,
    );
    if (interactive) return interactive;
    if (action.record) {
      const { op, mcp } = action.record;
      if (
        mcp &&
        ((op !== "create" && op !== "update") ||
          action.risk === "read" ||
          action.id.length > 57 ||
          !registerMcpName(exposed, action.id))
      )
        return { code: "value", path: `manifest.actions[${index}].record` };
      // The record broker checks live resource and field grants on every call.
      if (
        action.mcp ||
        action.calls?.length ||
        action.effects.length !== 1 ||
        (op === "read"
          ? action.effects[0] !== "records.read" || action.risk !== "read"
          : action.effects[0] !== "records.write" || (!mcp && action.risk !== "internal_write"))
      )
        return { code: "value", path: `manifest.actions[${index}].record` };
    }
    if (action.mcp) {
      const path = `manifest.actions[${index}].mcp`;
      if (action.risk !== "read" || action.effects.length || action.calls.length) {
        return { code: "risk", path };
      }
      if (!registerMcpName(exposed, action.id)) return { code: "value", path };
      if (!validMcpCard(action.mcp)) return { code: "value", path };
      if (
        !action.mcp.read.every(({ resource, fields }) =>
          manifest.data.grants.some(
            (grant) =>
              grant.op === "read" &&
              grant.resource === resource &&
              "fields" in grant &&
              fields.every((field) => grant.fields.includes(field)),
          ),
        )
      )
        return { code: "reference", path };
    }
    if (
      action.effects.some(
        (effect) => RISKS.indexOf(EFFECT_RISK[effect]) > RISKS.indexOf(action.risk),
      )
    ) {
      return { code: "risk", path: `manifest.actions[${index}].risk` };
    }
  }
  for (const [index, job] of manifest.jobs.entries()) {
    const [, , day, month, weekday] = job.schedule.split(" ");
    const maximum = DAYS_BY_MONTH[Number(month) - 1] ?? 31;
    if (day !== "*" && (weekday !== "*" || Number(day) > maximum)) {
      return { code: "schedule", path: `manifest.jobs[${index}].schedule` };
    }
  }
  if (!increasingBounds(manifest.engines.weft)) {
    return { code: "version_range", path: "manifest.engines.weft" };
  }
  for (const [name, range] of Object.entries(manifest.requiresCapabilities)) {
    if (!increasingBounds(range)) {
      return { code: "version_range", path: `manifest.requiresCapabilities.${name}` };
    }
  }
  return (
    checkScreens(manifest) ??
    checkPersonalDocuments(manifest) ??
    checkImports(manifest) ??
    checkLinks(manifest)
  );
}

/** Recheck a parsed card (for example from JSONB) without generating a summary. */
export function checkStoredManifest(
  input: unknown,
):
  | { readonly ok: true; readonly manifest: PluginManifest }
  | { readonly ok: false; readonly issue: ManifestIssue } {
  const shape = readManifestShape(input);
  if ("code" in shape) return { ok: false, issue: shape };

  // The schema walk has copied the data. Normalize optional sections for SDK and core callers.
  const raw = shape.value as unknown as WireManifest;
  const manifest: PluginManifest = {
    ...raw,
    format: MANIFEST_FORMAT_VERSION,
    data: {
      ...raw.data,
      adds: {
        ...(raw.data.adds?.sequenceTypes ? { sequenceTypes: raw.data.adds.sequenceTypes } : {}),
        ...(raw.data.adds?.sequenceLines ? { sequenceLines: raw.data.adds.sequenceLines } : {}),
        ...(raw.data.adds?.numberSeries ? { numberSeries: raw.data.adds.numberSeries } : {}),
        ...(raw.data.adds?.companyRecordTypes
          ? { companyRecordTypes: raw.data.adds.companyRecordTypes }
          : {}),
        recordTypes: raw.data.adds?.recordTypes ?? [],
        lineKinds: raw.data.adds?.lineKinds ?? [],
      },
    },
    actions: raw.actions.map((action) => ({ ...action, calls: action.calls ?? [] })),
    events: { emits: raw.events?.emits ?? [], subscribes: raw.events?.subscribes ?? [] },
    ui: raw.ui ?? [],
    connectors: raw.connectors ?? [],
    jobs: raw.jobs ?? [],
  };

  const versioned = (entry: { id: string; version: number }) => `${entry.id}@${entry.version}`;
  const docs = manifest.documents;
  if (
    docs &&
    ((!docs.orderDocument && !docs.supplierDocument && !docs.productionDocument) ||
      (docs.supplierDocument && (!docs.supplierRows?.length || !docs.purchaseFields?.length)) ||
      // The check of the shop, where a supplier sheet starts, comes with the production sheet.
      (docs.supplierSheet
        ? !docs.productionDocument ||
          !(docs.supplierRows?.length || Object.keys(docs.supplierNumbers ?? {}).length)
        : docs.supplierNumbers) ||
      [docs.orderDocument, docs.supplierDocument, docs.productionDocument, docs.supplierSheet].some(
        (ref) =>
          ref &&
          !manifest.actions.some(
            (a) =>
              versioned(a) === ref &&
              a.risk === "read" &&
              !a.record &&
              !a.mcp &&
              !a.interactive &&
              !a.calls.length &&
              !a.effects.length,
          ),
      ))
  ) {
    return { ok: false, issue: { code: "value", path: "manifest.documents" } };
  }
  const duplicate =
    repeated(
      manifest.data.grants,
      (grant) => `${grant.resource}/${grant.op}`,
      "manifest.data.grants",
      "duplicate_grant",
    ) ??
    repeated(manifest.data.adds.lineKinds, (kind) => kind.key, "manifest.data.adds.lineKinds") ??
    repeated(manifest.actions, versioned, "manifest.actions") ??
    repeated(manifest.events.emits, versioned, "manifest.events.emits") ??
    repeated(manifest.events.subscribes, versioned, "manifest.events.subscribes") ??
    repeated(manifest.ui, (view) => `${view.slot}/${view.lineKind ?? ""}`, "manifest.ui") ??
    repeated(manifest.screens ?? [], (screen) => screen.id, "manifest.screens") ??
    repeated(
      manifest.personalDocuments ?? [],
      (document) => document.id,
      "manifest.personalDocuments",
    ) ??
    repeated(manifest.imports ?? [], (kind) => kind.id, "manifest.imports") ??
    repeated(
      manifest.imports ?? [],
      // The highest version is looked for in the whole type, so its kind is alone there.
      (kind) => (kind.versions ? kind.resource : `${kind.resource}/${kind.key}`),
      "manifest.imports",
    ) ??
    repeated(manifest.connectors, (connector) => connector.id, "manifest.connectors") ??
    repeated(manifest.jobs, (job) => job.id, "manifest.jobs");
  const issue = duplicate ?? checkRules(manifest);
  if (issue) return { ok: false, issue };
  return { ok: true, manifest: freezeTree(manifest) };
}

/** Checks `input` and, when it is a manifest, explains it in Italian and English. */
export function checkManifest(input: unknown): CheckResult {
  const checked = checkStoredManifest(input);
  return checked.ok
    ? { ...checked, summary: renderCheckedSummary(checked.manifest) }
    : refused(checked.issue);
}

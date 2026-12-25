// SPDX-License-Identifier: MIT

/**
 * Kit for plugin authors: the RPC client. The in-process harness is in the testing subpath.
 * The manifest schema lives in `@weft/plugin-manifest`. The view blocks live
 * in `@weft/plugin-ui`. The process that runs a plugin is not part of this package.
 */
export const SDK_NAME = "@weft/plugin-sdk" as const;

export {
  isSequenceTriggerFilter,
  type SequenceTriggerFilter,
  type TemporalTrigger,
} from "@weft/plugin-manifest";
/** A flow runs once and finishes with a validated result, without write RPCs. */
export interface PluginFlowInput {
  operation: string;
  values: import("@weft/plugin-manifest").FlowValues;
  context: {
    subject: string | null;
    actor: string;
    mode: "live" | "manual" | "declared";
    phase: "open" | "calculate" | "confirm";
    subjects: string[] | null;
    scope: { slot: string; quote?: string; line?: string; revision?: number } | null;
    line: Readonly<Record<string, unknown>> | null;
    totals: Readonly<Record<string, unknown>> | null;
    catalog: readonly PluginFlowRow[] | null;
    source: readonly PluginFlowRow[] | null;
    previous?: import("@weft/plugin-manifest").FlowState["saved"];
    decisions: import("@weft/plugin-manifest").Decisions;
    owner: boolean;
  };
}
/** The start frame of a `core.plugin.records@1` job. */
export interface PluginRecordsInput {
  operation: "core.plugin.records@1";
  /** The contact, or the company for a job on the records of the company. */
  recordId: string;
  /** The contacts merged into this one, at every level, that own a record this job can read. Their
   * records stay on them. Empty when there are none and in a job of the company. Weft gives the
   * list as it is when the job starts. Missing on a Weft older than migration 0142. */
  mergedFrom?: readonly string[];
}
/** The start frame of an interactive operation: a person waits for the result on one contact. */
export interface PluginInteractiveInput<Values = Readonly<Record<string, unknown>>> {
  /** `<id>@<version>` of the declared action. */
  operation: string;
  /** The contact. `records.*` calls reach this plugin's records of this contact alone,
   * the records of the types in `linked` that have this contact as their only person, and the
   * company catalogues that the action names in `reads`. */
  recordId: string;
  /** The person who asks, given by Weft. */
  operatorId: string;
  /** The branch of the contact, given by Weft. A contact always has exactly one. Weft
   * compares it at the start and at the end: if it is different, nothing is saved and the page gets
   * `failed`, or `permission_lost` if the person does not work in the new branch. A contact that went to another branch and came back during the job is in the same
   * branch, and the call may save. */
  siteId: string;
  /** The contacts merged into this one, as in `PluginRecordsInput`. If the list is different at the
   * end, nothing is saved and the page gets `failed`. */
  mergedFrom?: readonly string[];
  /** Only with a `purpose`: the key of the record that proves the contact's live consent. */
  proofId?: string;
  /** Only when the card asks for `names` beside `document`: how Weft shows the contact, its branch
   * and the person who asks, when the job starts. Put them in the document and nowhere else. */
  names?: { contact: string; site: string; operator: string };
  /** Only when the action has a `document`: the look of the company, always with its light
   * colours. The document keeps it. Missing on a Weft that does not give it yet. */
  theme?: import("@weft/plugin-manifest").PluginTheme;
  /** Already checked against the declared `inputSchema`. */
  values: Values;
}
/** The reply to `records.write` in an interactive operation. The host saves after the job. */
export interface StagedRecordWrite {
  status: "staged";
  recordKey: string;
  version: number;
}
interface PluginFlowRow {
  record_key: string;
  version: number;
  value: unknown;
}

export type { FlowOutput, PluginTheme } from "@weft/plugin-manifest";
export type { RightsHandler, RightsRequest, RightsSubject } from "./client.ts";
export {
  createPluginClient,
  DEFAULT_MAX_RPC_CALLS,
  DEFAULT_RPC_TIMEOUT_MS,
  type ListRecordsOptions,
  MAX_RPC_CALLS,
  MAX_RPC_TIMEOUT_MS,
  type PluginClient,
  type PluginClientOptions,
  type RecordSeries,
  type SeriesRecord,
  type WriteRecordOptions,
} from "./client.ts";
export {
  isDisplayRead,
  PluginRpcError,
  RPC_METHODS,
  type RpcFailure,
  type RpcMethod,
  type RpcRequest,
  type RpcResponse,
  type RpcTransport,
} from "./rpc.ts";
export {
  checkedRequest,
  checkedResponse,
  isSeriesPrefix,
  MAX_LIST_LIMIT,
  MAX_RECORD_VALUE_BYTES,
  MAX_RECORD_VERSION,
  MAX_RPC_BYTES,
  MAX_RPC_DEPTH,
  MAX_SERIES_RECORDS,
} from "./wire.ts";

/** Sales document actions receive these values in context, with empty values and no RPC grants. */
export interface DocumentBinding {
  quoteId: string;
  revision: number;
  lineId: string;
  sheetId: string;
  version: number;
}
export interface PurchaseSheet {
  binding: DocumentBinding;
  payload: {
    choices: Record<string, { side: "A" | "B" | "single" | null; value: string | string[] }>;
    requiredText: boolean;
  };
}
export interface SupplierDocumentInput {
  lang: "it" | "en";
  selection: DocumentBinding;
  sheet: PurchaseSheet;
  supplierId: string;
  settings: { supplierIds: string[]; durationSeconds: number };
}
export interface OrderDocumentInput {
  lang: "it" | "en";
  order: {
    id: string;
    revisionId: string;
    revision: number;
    number: string;
    buyer: string;
    lines: {
      text: string;
      technical: DocumentBinding | "not_applicable" | "missing";
      /** Only on a checked line of a kind of this plugin. */
      checked?: CheckedLineData;
    }[];
    totals: string[];
  };
  tax: {
    revisionId: string;
    pack: string;
    version: string;
    regime: string;
    kind: "person" | "company";
    identifiers: { label: string; value: string }[];
    status: "ready" | "missing" | "disabled" | "unverified";
    verified: boolean;
  };
  settings: { company: string; address: string; privacyEmail: string; bank: string };
  sheets: PurchaseSheet[];
}
/** What a checked line says now, with the parts filled after the signature. The keys are the ones
 * of the card. There is no free text here. */
export interface CheckedLineData {
  kind: string;
  values: Record<string, string | number>;
  parts: { part: string; values: Record<string, string | number> }[];
}
/** The production sheet reads the checked lines of the plugin, and nothing about the customer. */
export interface ProductionDocumentInput {
  lang: "it" | "en";
  order: { number: string; revision: number };
  lines: ({ id: string; quantity: number; text: string } & CheckedLineData)[];
}
export interface ProductionRow {
  label: string;
  /** Weft writes a number in the language of the sheet. */
  value: string | number;
  unit?: string;
  note?: string;
}
/** One group for each part of each line, or with a null part for a line without parts. A line with
 * parts may have a group with a null part too. A missing side stops the sheet. */
export interface ProductionDocumentOutput {
  groups: { line: string; part: string | null; rows: ProductionRow[] }[];
}
/** The document for the supplier of one line reads that line and nothing else of the order: no
 * number, no description, no note. The input has one line. */
export interface SupplierSheetInput {
  lang: "it" | "en";
  supplierId: string;
  lines: [{ id: string; quantity: number } & CheckedLineData];
}
/** A row of `supplierRows`, word for word, or a number with a label of `supplierNumbers` and the unit
 * declared for it. A number has at most 6 digits before the decimal sign and 3 after it. */
export type SupplierRow = string | { label: string; value: number; unit?: string };
/** The groups of the production sheet, for the one line: every side must be there. */
export interface SupplierSheetOutput {
  groups: { line: string; part: string | null; rows: SupplierRow[] }[];
}
export interface DocumentPages {
  pages: string[][];
}

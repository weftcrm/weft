// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { checkStoredManifest, type PluginManifest } from "@weft/plugin-manifest";
import {
  type CheckedLineData,
  MAX_RPC_BYTES,
  type OrderDocumentInput,
  type PurchaseSheet,
  type SupplierDocumentInput,
} from "@weft/plugin-sdk";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import { newCapabilityToken } from "./files.ts";
import { pdfBytes } from "./letter.ts";
import { runHostedPlugin } from "./plugin-runner/index.ts";
import { loadPrivatePlugin, type PrivatePluginOptions } from "./plugins.ts";
import {
  loadPrintFonts,
  loadPrintTemplate,
  longTerms,
  printContent,
  printCoverage,
} from "./print.ts";
import {
  type ProductionSource,
  productionGroups,
  productionInput,
  productionPdf,
  type ShopNote,
  UNSAFE_TEXT,
} from "./production-sheet.ts";
import { SHARE_ISSUED_REF } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import { printExtras, printedTerms, signedPrintInput } from "./quote-print.ts";
import { type LineLabel, quoteDocumentOf } from "./quotes.ts";
import {
  type SupplierSource,
  supplierAnswer,
  supplierInput,
  supplierPdf,
} from "./supplier-sheet.ts";

type Client = { pool: pg.Pool; companyId: string; actor: PersonActor };
interface Source {
  plugin: string;
  generation: string;
  digest: string;
  revision: number;
  orderId: string;
  print: {
    document: unknown;
    revision: number;
    number: string;
    contact: string;
    terms: string | null;
    privacy?: string;
    termsVersion?: string;
    privacyVersion?: string;
  };
  tax: OrderDocumentInput["tax"];
  settings: OrderDocumentInput["settings"];
  sheets: (PurchaseSheet & { excluded: string[] })[];
  seconds: number;
  suppliers: string[];
  /** Only when the order has checked lines of this plugin. */
  checked?: (CheckedLineData & { line: string })[];
}
export interface ShopCheck {
  id: string;
  revision: number;
  /** The check that stands now, for the order as it is. */
  current: boolean;
  by: string | null;
  /** YYYY-MM-DD HH:MM, in the time of the company, as every moment here. */
  at: string;
  notes: ShopNote[];
  withdrawnBy: string | null;
  withdrawnAt: string | null;
  sheet: { id: string; at: string; version: number } | null;
  /** Something was issued from it, so it cannot be withdrawn any more. */
  used?: boolean;
}
/** An issued supplier document of one checked line. */
export interface SupplierSheet {
  id: string;
  line: string;
  position: number;
  supplier: string;
  reference: string;
  version: number;
  /** The version before this one, when it has the same content. */
  same: number | null;
  at: string;
  /** Whether it still says what to make. */
  current: boolean;
  /** Whether a link can be given now. */
  open: boolean;
  /** When the link that opens it now expires. */
  until: string | null;
}
export interface DocumentList {
  /** The checks of the shop, the last one first. Null for a person who may not update the order, and
   * missing on a database without them. */
  production?: {
    order: string;
    /** Whether this person may check the order and make its sheet now. */
    open: boolean;
    /** The order was cancelled, or it has no line any more. */
    ended: boolean;
    /** A part is still open for production. */
    waits: boolean;
    parts: { line: string; position: number; part: string | null; name: LineLabel | null }[];
    checks: ShopCheck[];
    /** Missing on a database without the supplier documents. The approved codes are null when the
     * plugin makes no such document. */
    supplier?: { suppliers: string[] | null; documents: SupplierSheet[] };
  } | null;
  fiscal: {
    revision: string;
    pack: string;
    version: string;
    date: string;
    regime: string;
    kind: string;
    labels: string[];
    checked: boolean;
  } | null;
  bound: boolean;
  active: boolean;
  orderPreview: boolean;
  suppliers: string[] | null;
  lines: string[];
  originals: string[];
  links: { line: string; recipient: string; reference: string }[];
}
async function request<T>(
  client: Client,
  mode: string,
  quote: string | null,
  options: unknown = {},
  bytes?: Buffer,
) {
  return asViewer(
    client.pool,
    client.companyId,
    client.actor,
    async (db) =>
      (
        await db.query<{ result: T }>("select weft.plugin_document($1,$2,$3,$4) result", [
          mode,
          quote,
          options,
          bytes,
        ])
      ).rows[0]!.result,
  );
}
export function documentList(client: Client, quote: string) {
  return request<DocumentList>(client, "list", quote);
}
export function documentSettings(client: Client) {
  return request<{
    available: {
      plugin: string;
      version: string;
      generation: string;
      rows: string[] | null;
      numbers?: Record<string, string> | null;
    }[];
    plugin?: string;
    generation?: string;
    suppliers?: string[];
    company?: OrderDocumentInput["settings"];
  }>(client, "settings", null);
}
export async function saveDocumentSettings(client: Client, settings: unknown) {
  await requireSalesBarrier();
  await request(client, "configure", null, settings);
}
export async function verifyDocumentCase(
  client: Client,
  quote: string,
  revision: string,
  values: Record<string, string>,
) {
  await requireSalesBarrier();
  await request(client, "verify", quote, { revision, values });
}
export function originalDocument(client: Client, quote: string, id: string) {
  return request<{ pdf: string }>(client, "original", quote, { id });
}
/** Whether the person may still open all that an open page listed. */
export async function documentsStillOpen(
  client: Client,
  quote: string,
  held: { lines: string[]; originals: string[]; writes: boolean },
) {
  try {
    const now = await documentList(client, quote);
    return (
      (!held.writes || !!now.suppliers) &&
      held.lines.every((line) => now.lines.includes(line)) &&
      held.originals.every((id) => now.originals.includes(id))
    );
  } catch (error) {
    if (["P0002", "42501"].includes((error as { code?: string }).code ?? "")) return false;
    throw error;
  }
}

// Allow room for the operation, token, result envelope and line terminator.
// The protocol encoder independently checks the exact framed size.
export function documentBudget(value: unknown) {
  if (Buffer.byteLength(JSON.stringify(value) ?? "") > MAX_RPC_BYTES - 2048)
    throw Error("document limit");
}
export function documentPages(output: unknown, allowed?: ReadonlySet<string>): string[][] {
  documentBudget(output);
  if (
    !output ||
    typeof output !== "object" ||
    Object.keys(output).length !== 1 ||
    !("pages" in output) ||
    !Array.isArray(output.pages) ||
    !output.pages.length
  )
    throw Error("invalid document");
  if (output.pages.length > 32) throw Error("document limit");
  for (const page of output.pages) {
    if (!Array.isArray(page) || !page.length) throw Error("invalid document");
    if (page.length > 80) throw Error("document limit");
    for (const line of page) {
      if (
        typeof line !== "string" ||
        !line.trim() ||
        UNSAFE_TEXT.test(line) ||
        (allowed && !allowed.has(line))
      )
        throw Error("invalid document");
      if (line.length > 2000) throw Error("document limit");
    }
  }
  return output.pages;
}
const checkedData = ({ kind, values, parts }: CheckedLineData) => ({ kind, values, parts });
async function orderInput(
  src: Source,
  quote: string,
  lang: "en" | "it",
  sheets: PurchaseSheet[],
): Promise<OrderDocumentInput> {
  const input = signedPrintInput(src.print, lang);
  const content = printContent(await loadPrintTemplate(), input);
  const doc = quoteDocumentOf(src.print.document);
  if (
    !content.sums ||
    !doc.tax ||
    !src.settings ||
    !["company", "address", "privacyEmail", "bank"].every(
      (k) => typeof src.settings[k as keyof typeof src.settings] === "string",
    )
  )
    throw Error("incomplete document");
  if (doc.lines.length > 100) throw Error("document limit");
  const lines = content.lines.map((line, i) => {
    const checked = src.checked?.find((one) => one.line === doc.lines[i]?.id);
    return {
      text: Object.values(line)
        .filter((v) => v !== null)
        .join(" · "),
      technical:
        sheets.find((s) => s.binding.lineId === doc.lines[i]?.id)?.binding ??
        ("not_applicable" as const),
      ...(checked ? { checked: checkedData(checked) } : {}),
    };
  });
  return {
    lang,
    order: {
      id: quote,
      revisionId: src.orderId,
      revision: src.print.revision,
      number: src.print.number,
      buyer: src.print.contact,
      lines,
      totals: [
        ...(doc.tax.mode === "included_only" ? [content.sums.heading] : []),
        ...content.sums.rows.map((r) => r.label + " " + r.value),
        lang === "it" ? "Arrotondamento per eccesso a metà unità" : "Rounding to nearest, half up",
        ...content.notes,
      ],
    },
    settings: src.settings,
    tax: { ...src.tax, status: "ready", verified: true },
    sheets,
  };
}
/** Runs the operation that the verified card of the source names, and gives its answer. */
async function runDocument(
  { pool, companyId, actor }: Client,
  jobs: pg.Pool,
  source: { plugin: string; generation: string },
  pick: (documents: NonNullable<PluginManifest["documents"]>) => string | undefined,
  input: () => unknown,
  options: PrivatePluginOptions,
) {
  const pkg = await loadPrivatePlugin(jobs, companyId, source.plugin, null, options);
  if (pkg?.answer !== "verified" || pkg.revision !== source.generation) throw Error("unavailable");
  const checked = checkStoredManifest(pkg.manifest);
  const policy = checked.ok ? checked.manifest.documents : undefined;
  const operation = policy && pick(policy);
  if (!operation) throw Error("unavailable");
  const context = await input();
  documentBudget({ operation, values: {}, context });
  let output: unknown;
  const outcome = await runHostedPlugin(
    pool,
    jobs,
    {
      companyId,
      actor,
      pluginId: source.plugin,
      operation,
      packageDigest: pkg.packageDigest,
      values: {},
      interaction: {
        context,
        result: (v) => {
          output = v;
        },
      },
    },
    options,
  );
  if (outcome !== "complete") throw Error("unavailable");
  return { output, policy };
}
export async function previewPluginDocument(
  client: Client,
  jobs: pg.Pool,
  quote: string,
  lang: "en" | "it",
  selection: { line: string; supplier: string } | { orderId: string },
  options: PrivatePluginOptions = {},
) {
  await requireSalesBarrier();
  const supplier = "line" in selection;
  const reference = randomUUID();
  const opts = { ...selection, lang, reference };
  const source = await request<Source>(client, "source", quote, opts);
  if (!supplier && selection.orderId !== source.orderId) throw Error("stale document");
  const sheets = source.sheets.map(({ binding, payload }) => ({ binding, payload }));
  const { output, policy } = await runDocument(
    client,
    jobs,
    source,
    (documents) => (supplier ? documents.supplierDocument : documents.orderDocument),
    (): SupplierDocumentInput | Promise<OrderDocumentInput> =>
      supplier
        ? {
            lang,
            selection: sheets[0]!.binding,
            sheet: sheets[0]!,
            supplierId: selection.supplier,
            settings: { supplierIds: source.suppliers, durationSeconds: source.seconds },
          }
        : orderInput(source, quote, lang, sheets),
    options,
  );
  const pages = documentPages(output, supplier ? new Set(policy.supplierRows) : undefined);
  // Terms never enter the plugin RPC or the supplier document. The SQL
  // source binds them to the preview digest and the accepted revision.
  const order =
    !supplier &&
    (source.print.privacy ||
      source.print.termsVersion ||
      source.print.terms === null ||
      longTerms(source.print.terms))
      ? {
          template: await loadPrintTemplate(),
          language: lang,
          number: source.print.number,
          revision: source.print.revision,
          terms: printedTerms(source.print.terms, lang),
          ...printExtras(source.print),
        }
      : undefined;
  const bytes = await pdfBytes(supplier ? reference : "", [], pages, order);
  const saved = await request<{ id: string }>(
    client,
    "preview",
    quote,
    { ...opts, digest: source.digest },
    bytes,
  );
  return {
    ...saved,
    pdf: bytes.toString("base64"),
    excluded: source.sheets.flatMap((s) => s.excluded),
    ...(supplier ? { reference } : {}),
  };
}

/** The shop checked the order: what the person saw, and a note for each side that needs one. */
export async function checkOrder(
  client: Client,
  quote: string,
  seen: { order: string; after: string | null; notes: ShopNote[] },
) {
  await requireSalesBarrier();
  const covers = printCoverage(await loadPrintFonts());
  if (seen.notes.some((note) => covers(note.text).length)) throw Error("unprintable note");
  await request(client, "check", quote, {
    revision: seen.order,
    after: seen.after,
    notes: seen.notes,
  });
}
export async function withdrawOrderCheck(client: Client, quote: string, id: string) {
  await requireSalesBarrier();
  await request(client, "uncheck", quote, { id });
}
export async function previewProductionSheet(
  client: Client,
  jobs: pg.Pool,
  quote: string,
  lang: "en" | "it",
  selection: { orderId: string; check: string },
  options: PrivatePluginOptions = {},
) {
  await requireSalesBarrier();
  const opts = { ...selection, lang, reference: randomUUID() };
  const source = await request<ProductionSource>(client, "source", quote, opts);
  const { shop } = source;
  const { output } = await runDocument(
    client,
    jobs,
    source,
    (documents) => documents.productionDocument,
    () => productionInput(shop, lang),
    options,
  );
  const answer = productionGroups(output, shop);
  const bytes = await productionPdf(shop, answer, lang);
  const saved = await request<{ id: string }>(
    client,
    "preview",
    quote,
    { ...opts, digest: source.digest, answer },
    bytes,
  );
  return { ...saved, pdf: bytes.toString("base64") };
}
/** The document for the supplier of one line of an order that the shop has checked. */
export async function previewSupplierSheet(
  client: Client,
  jobs: pg.Pool,
  quote: string,
  lang: "en" | "it",
  selection: { orderId: string; shopCheck: string; shopLine: string; supplier: string },
  options: PrivatePluginOptions = {},
) {
  await requireSalesBarrier();
  const reference = randomUUID();
  const opts = { ...selection, lang, reference };
  const source = await request<SupplierSource>(client, "source", quote, opts);
  const { shop } = source;
  const { output, policy } = await runDocument(
    client,
    jobs,
    source,
    (documents) => documents.supplierSheet,
    () => supplierInput(shop, selection.supplier, lang),
    options,
  );
  const answer = supplierAnswer(output, shop, policy, lang);
  const bytes = await supplierPdf(shop, answer, reference, lang);
  const saved = await request<{ id: string }>(
    client,
    "preview",
    quote,
    { ...opts, digest: source.digest, answer },
    bytes,
  );
  return { ...saved, pdf: bytes.toString("base64"), reference };
}
/** A new link to an issued supplier document. It closes the link given before for the same one. */
export async function shareSupplierSheet(client: Client, quote: string, id: string) {
  await requireSalesBarrier();
  return shareDocument(client, quote, { document: id });
}
export async function confirmPluginDocument(
  client: Client,
  quote: string,
  id: string,
  supplier: boolean,
) {
  await requireSalesBarrier();
  if (!supplier) return request<{ id: string }>(client, "issue", quote, { id });
  return shareDocument(client, quote, { preview: id });
}
async function shareDocument(client: Client, quote: string, fields: object) {
  const { token, hash } = newCapabilityToken();
  const issued = await performAction<{ asset: string }>(client.pool, {
    companyId: client.companyId,
    actor: client.actor,
    via: "web",
    action: SHARE_ISSUED_REF,
    target: { kind: "quote", id: quote },
    input: { fields, hash },
  });
  return { url: `/files/s?file=${issued.asset}#${token}` };
}

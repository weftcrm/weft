// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { checkStoredManifest } from "@weft/plugin-manifest";
import {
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
import { loadPrintTemplate, printContent } from "./print.ts";
import { SHARE_ISSUED_REF } from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import { signedPrintInput } from "./quote-print.ts";
import { quoteDocumentOf } from "./quotes.ts";

type Client = { pool: pg.Pool; companyId: string; actor: PersonActor };
interface Source {
  plugin: string;
  generation: string;
  digest: string;
  revision: number;
  orderId: string;
  print: { document: unknown; revision: number; number: string; contact: string };
  tax: OrderDocumentInput["tax"];
  settings: OrderDocumentInput["settings"];
  sheets: (PurchaseSheet & { excluded: string[] })[];
  seconds: number;
  suppliers: string[];
}
export interface DocumentList {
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
    available: { plugin: string; version: string; generation: string; rows: string[] | null }[];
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
        /[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?:[a-z][\w+.-]*:\/\/|www\.|mailto:|data:|javascript:)/iu.test(
          line,
        ) ||
        (allowed && !allowed.has(line))
      )
        throw Error("invalid document");
      if (line.length > 2000) throw Error("document limit");
    }
  }
  return output.pages;
}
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
  const lines = content.lines.map((line, i) => ({
    text: Object.values(line)
      .filter((v) => v !== null)
      .join(" · "),
    technical:
      sheets.find((s) => s.binding.lineId === doc.lines[i]?.id)?.binding ??
      ("not_applicable" as const),
  }));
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
  const { companyId, actor, pool } = client;
  const pkg = await loadPrivatePlugin(jobs, companyId, source.plugin, null, options);
  if (pkg?.answer !== "verified" || pkg.revision !== source.generation) throw Error("unavailable");
  const checked = checkStoredManifest(pkg.manifest);
  const policy = checked.ok ? checked.manifest.documents : undefined;
  const operation = supplier ? policy?.supplierDocument : policy?.orderDocument;
  if (!operation) throw Error("unavailable");
  const sheets = source.sheets.map(({ binding, payload }) => ({ binding, payload }));
  const context: SupplierDocumentInput | OrderDocumentInput = supplier
    ? {
        lang,
        selection: sheets[0]!.binding,
        sheet: sheets[0]!,
        supplierId: selection.supplier,
        settings: { supplierIds: source.suppliers, durationSeconds: source.seconds },
      }
    : await orderInput(source, quote, lang, sheets);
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
  const pages = documentPages(output, supplier ? new Set(policy?.supplierRows) : undefined);
  const bytes = await pdfBytes(supplier ? reference : "", [], pages);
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
export async function confirmPluginDocument(
  client: Client,
  quote: string,
  id: string,
  supplier: boolean,
) {
  await requireSalesBarrier();
  if (!supplier) return request<{ id: string }>(client, "issue", quote, { id });
  const { token, hash } = newCapabilityToken();
  const issued = await performAction<{ asset: string }>(client.pool, {
    companyId: client.companyId,
    actor: client.actor,
    via: "web",
    action: SHARE_ISSUED_REF,
    target: { kind: "quote", id: quote },
    input: {
      fields: { preview: id },
      hash,
    },
  });
  return { url: `/files/s?file=${issued.asset}#${token}` };
}

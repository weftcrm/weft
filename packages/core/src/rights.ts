// SPDX-License-Identifier: AGPL-3.0-only
import type { PersonExportRecord } from "@weft/plugin-manifest";
import type { RightsHandler, RightsRequest } from "@weft/plugin-sdk";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { exportFileBytes } from "./files.ts";
import { exportedDocuments, provedDocuments } from "./personal-document.ts";

// These modules are handled together by person_request in a single transaction.
// Additional stores (including external indexes) must register before opening.
export const coreStores = [
  "contact",
  "channels",
  "mailOppositions",
  "metaRequests",
  "custom",
  "notes",
  "activities",
  "records",
  "messages",
  "files",
  "originals",
  "deals",
  "payments",
  "merged",
  "taskChanges",
  "quotes",
  "orders",
  "salesRevisions",
  "afterSales",
  "sequences",
  "consents",
  "smsDeliveries",
  "quoteSignatures",
  "documentChecks",
  "documentShares",
  "purchaseChoices",
  "recordSeries",
  "personalDocuments",
  "plugins",
  "holders",
  // "orderConfirmations" (0153) is given when the database has it. It is not in this list, so an
  // export also works on a database one version older. So are "webRequests", "whatsapp" (0170) and
  // "orderCancellations" (0174).
] as const;

/** A contact that passed to another person. A name that the reader may not see is null. */
export interface ExportedHolder {
  at: string;
  taken: boolean;
  from: string | null;
  to: string | null;
}

/** The records of one plugin type in an export, without anything of other people. */
export interface ExportedPluginType {
  plugin: string;
  type: string;
  /** What the card says of the type. Null when it says nothing. */
  entry: PersonExportRecord | null;
  /** Something of this type is not here, and somebody has to look at it. */
  check: boolean;
  /** The description that Weft keeps is not the signed one, so it says nothing. */
  damaged?: boolean;
  /** Each value names its field by position, and `company` the withheld values to explain. */
  records: { groups: { f: number; v: string | number | boolean }[][]; company: number[] }[];
}

export function rightsRegistry(required: readonly string[], handlers: readonly RightsHandler[]) {
  const byName = new Map(handlers.map((handler) => [handler.module, handler]));
  if (byName.size !== handlers.length || required.some((name) => !byName.has(name)))
    throw new Error("Missing or duplicate rights handler");
  return async (request: RightsRequest) => {
    const results = new Map<string, unknown>();
    let review = false;
    for (const handler of byName.values()) {
      const result = await handler.handle(request);
      if (result.review !== false) review = true;
      else if (request.operation === "export") results.set(handler.module, result.data);
    }
    return { review, data: Object.fromEntries(results) };
  };
}

export async function isErasureOwner(pool: pg.Pool, company: string, person: PersonActor) {
  return asViewer(pool, company, person, async (client) => {
    const { rows } = await client.query<{ owner: boolean }>(
      "select weft.require_erasure_owner() as owner",
    );
    return rows[0]?.owner === true;
  });
}

// Only person_erase_run sets this local value, after writing the owner fact.
// Clear it before each operation so a reused connection cannot supply it.
async function reportErasure(client: pg.PoolClient, confirmed: (copies: number) => void) {
  const { rows } = await client.query(
    "select nullif(current_setting('weft.erasure_copies',true),'') as copies",
  );
  if (rows[0]?.copies != null) confirmed(Number(rows[0].copies));
}

export async function personRights(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  subject: string,
  operation: "check" | "export" | "erase" | "resolve",
  // How many contacts of this person the owner confirmed: the erasure takes all of them or none.
  contacts = 1,
  confirmed?: (copies: number) => void,
) {
  type Made = ReturnType<typeof exportedDocuments>;
  /** The documents of an export need a live consent, so they are proved again when it is ready. */
  const prove = async <T extends { review: boolean } | null>(ready: T) => {
    if (!ready || !("data" in ready)) return ready;
    const data = ready.data as Record<string, unknown>;
    const made = data.personalDocuments as Made;
    const proved = await provedDocuments(pool, company, person, subject, made);
    if (!proved) return null;
    const { documents, checking, changed } = proved;
    return {
      ...ready,
      review: ready.review || changed,
      ...(checking && { checking }),
      data: { ...data, personalDocuments: documents },
    };
  };
  const answer = asViewer(pool, company, person, async (client) => {
    if (confirmed) await client.query("set local weft.erasure_copies = ''");
    const row = (
      await client.query("select weft.person_request($1,$2) as result", [
        subject,
        contacts > 1 && (operation === "erase" || operation === "resolve")
          ? `${operation}:${contacts}`
          : operation,
      ])
    ).rows[0]?.result;
    if (!row) return null;
    if (confirmed) await reportErasure(client, confirmed);
    if (operation !== "export") {
      const calendarCopies: number = row.calendarCopies ?? 0;
      return {
        review: operation !== "check" && row.review !== false,
        ...(calendarCopies > 0 ? { calendarCopies } : {}),
        ...(row.contacts > 1 ? { contacts: row.contacts as number } : {}),
        ...(row.progress === true ? { progress: true } : {}),
      };
    }
    // A database one version older gives no records of plugins. It still asks for a review when it
    // finds some, and null lets the file say that they are missing.
    if (!("plugins" in row)) row.plugins = null;
    if (!("holders" in row)) row.holders = null;
    const run = rightsRegistry(
      coreStores,
      Object.keys(row)
        .filter((key) => !["review", "omitted", "timeZone"].includes(key))
        .map((module) => ({
          module,
          async handle() {
            if (module === "personalDocuments")
              return { review: false, data: exportedDocuments(row[module]) };
            if (module !== "files") return { review: false, data: row[module] };
            const data = [];
            for (const file of row.files)
              data.push({ name: file.name, bytes: await exportFileBytes(company, file.sha) });
            return { review: false, data };
          },
        })),
    );
    const result = await run({ operation: "export", subject: { kind: "contact", id: subject } });
    // Documents that the reader may not open are left out. It never says which or how many.
    const omitted = row.omitted === true;
    return {
      ...result,
      review: row.review !== false || result.review || omitted,
      ...(omitted && { omitted }),
      // Of the company, for whoever writes the dates. An older database does not give it.
      ...("timeZone" in row && { timeZone: row.timeZone as string }),
    };
  });
  return answer.then(prove).catch((error: unknown) => {
    // During a rolling upgrade the contact page must still work on the old
    // schema. Only the availability probe may treat this missing function as off.
    if (
      operation === "check" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "42883" &&
      error.message.includes("weft.person_request(")
    )
      return null;
    if ((error as { code?: string })?.code === "42501") return null;
    throw error;
  });
}

// Every reason the database can return, in the order of its check
// constraints. The web texts and the constraints are tested against these lists.
export const purposeErasureReasons = [
  "merge_close",
  "declaration_missing",
  "declaration_incomplete",
  "withdrawer_unknown",
  "merge_check",
] as const;
export const purposeItemReasons = [
  "shared",
  "undeclared",
  "value",
  "signers",
  "failed",
  "withdrawal",
  "residue",
  "owner_unknown",
  "sales_retention",
  "restored_open",
  "delivery_unknown",
  "restored_kept",
] as const;
export type PurposeErasureReason = (typeof purposeErasureReasons)[number];
export type PurposeItemReason = (typeof purposeItemReasons)[number];

// Who kept something with a written reason, and when. The name stays when the
// person is no longer active. A decision of an older release can lack the time.
export interface PurposeDecided {
  by: string | null;
  at: string | null;
}

export interface PurposeErasureItem {
  id: string;
  kind:
    | "record"
    | "company"
    | "sheet"
    | "original"
    | "message"
    | "event"
    | "automation"
    | "sale"
    | "imported_sale";
  outcome: "review" | "kept";
  reason: PurposeItemReason | null;
  note: string | null;
  resource: string | null;
  // The day that the owner chose to look at a kept item again. Nothing is erased by itself.
  remind: string | null;
  // True when remind has arrived (or passed) in the company's time zone. Absent on databases before 0187.
  due?: boolean;
  decided: PurposeDecided | null;
}

export interface PurposeErasureOutcome {
  id: string;
  subject_id: string;
  subject_name: string;
  contact_visible?: boolean;
  plugin_name: string;
  // "*" is the erasure of the whole person.
  purpose: string;
  status: "progress" | "done" | "review";
  reason: PurposeErasureReason | null;
  source: "withdrawal" | "declared_no" | "merge_close" | "owner";
  note: string | null;
  files_reminder: boolean;
  other_plugins: string[];
  items: PurposeErasureItem[];
  // The withdrawal of a state of several people whose withdrawer nobody knows:
  // the same value on each person's erasure, so the owner chooses among them.
  withdrawal: string | null;
  decided: PurposeDecided | null;
}

// The owner's outcome of each erasure of one purpose. Items list only what is
// in review or kept, never a protected value.
export async function openPurposeErasures(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  withContactVisibility = false,
): Promise<PurposeErasureOutcome[]> {
  return asViewer(
    pool,
    company,
    person,
    async (client) =>
      (
        await client.query<PurposeErasureOutcome>(
          withContactVisibility
            ? `select e.*, exists(select from weft.contact_for(e.subject_id)) as contact_visible
               from weft.open_purpose_erasures() e`
            : "select * from weft.open_purpose_erasures()",
        )
      ).rows,
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "42501" ||
        (error.code === "42883" && error.message.includes("weft.open_purpose_erasures(")))
    )
      return [];
    throw error;
  });
}

export type PurposeDecision = "erase" | "keep";

async function decide(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  fn: "decide_purpose_item" | "decide_purpose_erasure",
  id: string,
  decision: PurposeDecision,
  note: string | null,
  remind: string | null = null,
  confirmed?: (copies: number) => void,
): Promise<boolean | "undated"> {
  return asViewer(pool, company, person, async (client) => {
    if (confirmed) await client.query("set local weft.erasure_copies = ''");
    // Asked before the decision: an error of a missing function would undo it.
    const reminds =
      remind !== null &&
      (
        await client.query<{ ready: boolean }>(
          "select to_regprocedure('weft.remind_purpose_item(uuid,date)') is not null as ready",
        )
      ).rows[0]?.ready === true;
    const row = (
      await client.query<{ done: boolean }>(`select weft.${fn}($1, $2, $3) as done`, [
        id,
        decision,
        note,
      ])
    ).rows[0];
    if (row?.done !== true) return false;
    if (confirmed) await reportErasure(client, confirmed);
    if (remind === null) return true;
    if (!reminds) return "undated";
    const { rows } = await client.query<{ done: boolean }>(
      "select weft.remind_purpose_item($1, $2::date) as done",
      [id, remind],
    );
    return rows[0]?.done === true ? true : "undated";
  }).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "42501" ||
        error.code === "22P02" ||
        error.code === "22007" ||
        error.code === "22008" ||
        (error.code === "42883" && error.message.includes(`weft.${fn}(`)))
    )
      return false;
    throw error;
  });
}

// The owner closes one item in review: erase it now, or keep it with a
// written reason and, if they want, a day to look at it again. What an erasure
// of a whole person kept can still be erased later. "undated" says that the
// decision is saved without the day: the database is one version older.
export function decidePurposeItem(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  id: string,
  decision: PurposeDecision,
  note: string | null,
  remind: string | null = null,
  confirmed?: (copies: number) => void,
) {
  return decide(
    pool,
    company,
    person,
    "decide_purpose_item",
    id,
    decision,
    note,
    remind,
    confirmed,
  );
}

// The owner closes a review of a whole erasure: a merge close can be erased
// now; a merge close or an incomplete declaration can be kept with a reason.
export function decidePurposeErasure(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  id: string,
  decision: PurposeDecision,
  note: string | null,
) {
  return decide(pool, company, person, "decide_purpose_erasure", id, decision, note);
}

export async function openRights(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  withNames = false,
) {
  return asViewer(pool, company, person, async (client) =>
    (
      await client.query<{
        subject_id: string;
        subject_name?: string | null;
        modules: string[];
        erasure: boolean;
        calendar_copies: number;
        contacts?: number;
      }>(
        withNames
          ? `select r.*, c.name as subject_name from weft.open_rights() r
               left join lateral weft.contact_for(r.subject_id) c on true`
          : "select * from weft.open_rights()",
      )
    ).rows.map((row) => ({ ...row, contacts: row.contacts ?? 1 })),
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "42501" ||
        (error.code === "42883" && error.message.includes("weft.open_rights(")))
    )
      return [];
    throw error;
  });
}

// Owner-only audited view of one kept sale (requires 2FA web session and a
// written reason). On a database at 0185 or earlier, returns null cleanly.
export async function readRetainedSale(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  item: string,
  reason: string,
): Promise<Record<string, unknown> | null> {
  return asViewer(
    pool,
    company,
    person,
    async (client) =>
      (
        await client.query<{ sale: Record<string, unknown> | null }>(
          "select weft.retained_sale_view($1, $2) as sale",
          [item, reason],
        )
      ).rows[0]?.sale ?? null,
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "42501" ||
        error.code === "22P02" ||
        error.code === "22023" ||
        (error.code === "42883" && error.message.includes("weft.retained_sale_view(")))
    )
      return null;
    throw error;
  });
}

// Periodic pass (called from retain and worker): notifies active owners in scope
// when a kept sale reaches its review date. No-op on databases before 0187.
export async function sweepSalesReviewReminders(pool: pg.Pool, companyId: string): Promise<number> {
  return withCompany(pool, companyId, async (client) => {
    const ready = await client.query<{ ok: boolean }>(
      "select to_regprocedure('weft.sweep_sales_review_reminders()') is not null as ok",
    );
    if (!ready.rows[0]?.ok) return 0;
    const { rows } = await client.query<{ n: number }>(
      "select weft.sweep_sales_review_reminders() as n",
    );
    return rows[0]?.n ?? 0;
  });
}

// SPDX-License-Identifier: AGPL-3.0-only

// Lines that a plugin screen proposes for a contact. One page shows them with the summary the
// database makes, and one save writes all of them: in a new quote, or in a draft of the contact.
// The page is a form that is filled in already. Nothing in it proves where the lines come from, so
// the rights and the rules are checked again when it is saved.
import { createHash } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import type { PartChoice } from "./order-production.ts";
import {
  type ProposalStart,
  QUOTE_CREATED_REF,
  QUOTE_LINE_ADDED_REF,
  type QuoteLineAddInput,
} from "./quote-actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";
import {
  type CheckedLineInput,
  discountOf,
  type LineLabel,
  type LineSummary,
  offerValues,
  optionalUuid,
  type Quote,
  type QuoteDocument,
  QuoteInputError,
  quoteDocumentOf,
  refusal,
  storedTotals,
  titleOf,
  uuidOf,
} from "./quotes.ts";

/** What a proposal may be: at most this many lines, and as JSON this many characters. */
export const MAX_PROPOSED_LINES = 8;
export const MAX_PROPOSAL_CHARS = 4_000;

export interface ProposedLine {
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The lines in this JSON text, or null when it has another form. It says nothing about the values:
 * `previewQuoteProposal` compares each one with the signed card.
 */
export function parseProposal(text: unknown): readonly ProposedLine[] | null {
  if (typeof text !== "string" || text.length > MAX_PROPOSAL_CHARS) return null;
  let lines: unknown;
  try {
    lines = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(lines) || lines.length < 1 || lines.length > MAX_PROPOSED_LINES) return null;
  const fits = lines.every(
    (line) =>
      plain(line) &&
      Object.keys(line).length === 2 &&
      typeof line.kind === "string" &&
      plain(line.data),
  );
  return fits ? lines : null;
}

/** Where the lines go: a draft of this contact, or a new quote when there is no `quoteId`. */
export interface ProposalTarget {
  readonly contactId: unknown;
  readonly quoteId?: unknown;
  /** The discount of a new quote. A draft keeps its own. */
  readonly discountBps?: unknown;
}

export interface OfferedLine {
  /** What the card calls this kind of line. Null when its plugin is off or damaged. */
  readonly name: LineLabel | null;
  /** Every choice in the words of the card. A value that the card does not have is not here. */
  readonly choices: readonly { part: LineLabel | null; name: LineLabel; value: LineLabel }[];
  readonly summary?: LineSummary;
  /** The name of the price list. */
  readonly list?: string;
  /** Something is still to choose: the line can be saved in a draft and not accepted. */
  readonly open?: boolean;
  /** The parts open for production: the line can be signed, and they are filled on the order. */
  readonly waiting?: readonly { readonly part: string; readonly name: LineLabel }[];
  readonly refusal?: { problem: string; part?: LineLabel; field?: LineLabel };
}

type Totals = NonNullable<QuoteDocument["totals"]>;

export interface QuoteProposal {
  readonly tax: NonNullable<QuoteDocument["tax"]>;
  readonly discountBps: number;
  readonly lines: readonly OfferedLine[];
  /** Of the whole quote after the save: the lines of the draft and the proposed ones with a summary. */
  readonly totals: Totals;
  /** Of the draft as it is now. Null for a new quote. */
  readonly before: Totals | null;
  /** The drafts of this contact that this person can add the lines to. */
  readonly drafts: readonly string[];
}

/** The total that the page shows. It goes back unchanged with the save, which compares it. */
export type SeenTotal = Readonly<{ payableMinor: string; netMinor?: string; vatMinor?: string }>;
const TOTAL = ["netMinor", "vatMinor", "payableMinor"] as const;
export const seenTotal = (totals: Totals): SeenTotal => ({
  ...(totals.netMinor !== undefined && totals.vatMinor !== undefined
    ? { netMinor: String(totals.netMinor), vatMinor: String(totals.vatMinor) }
    : {}),
  payableMinor: String(totals.payableMinor),
});

/** The total is not the one that the page showed. Nothing was saved. */
export class QuoteTotalError extends Error {
  constructor() {
    super("the total of the quote changed");
    this.name = "QuoteTotalError";
  }
}

/** A quote with these lines at its end, worked out by the function of every quote. */
function totalsWith(quote: object, before: readonly unknown[], added: readonly LineSummary[]) {
  const lines = [...before, ...added.map((money) => ({ money }))];
  const { totals } = quoteDocumentOf({ ...quote, lines });
  if (!totals) throw new QuoteInputError("a quote without a tax");
  return totals;
}

type StoredTotals = Parameters<typeof storedTotals>[0] | null;
type Stored = Omit<QuoteProposal, "totals" | "before"> & {
  before: readonly unknown[] | null;
  /** Of a draft with a discount in the currency or a rounding, which only the database works out. */
  amounts?: { before: StoredTotals; after: StoredTotals } | null;
};

/** What a save would write now, line by line. A refused line says why. Saves nothing. */
export async function previewQuoteProposal(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  target: ProposalTarget,
  lines: readonly CheckedLineInput[],
): Promise<QuoteProposal> {
  try {
    await requireSalesBarrier();
    const values = [
      uuidOf(target.contactId, "a contact"),
      optionalUuid(target.quoteId, "a quote"),
      discountOf(target.discountBps),
      lines[0]?.language,
      JSON.stringify(
        lines.map((line) => {
          const [kind, , quantity, category, discountBps] = offerValues(line);
          return { kind, data: line.data, quantity, category, discountBps };
        }),
      ),
    ];
    const found = await asViewer(pool, companyId, actor, async (client) => {
      const sql = "select weft.quote_proposal($1, $2, $3, $4, $5::jsonb) as found";
      return (await client.query<{ found: Stored }>(sql, values)).rows[0]?.found;
    });
    if (!found) throw new QuoteInputError("no proposal");
    const { before, amounts, ...rest } = found;
    const added = found.lines.flatMap(({ summary }) => (summary ? [summary] : []));
    return {
      ...rest,
      totals: amounts?.after ? storedTotals(amounts.after) : totalsWith(rest, before ?? [], added),
      before: amounts?.before
        ? storedTotals(amounts.before)
        : before && totalsWith(rest, before, []),
    };
  } catch (error) {
    refusal(error);
  }
}

/**
 * The identifier of a proposal in its one form. The identifiers of its lines are made from this
 * text, and the database takes a UUID in capital letters as the same one.
 */
const proposalOf = (id: unknown): string => uuidOf(id, "a proposal").toLowerCase();

/** The UUID that this text always gives. */
function uuidFrom(text: string): string {
  const bytes = createHash("sha256").update(text).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** The identifier of a proposed line. It names no destination, so a proposal has one place. */
const lineId = (proposal: string, index: number) => uuidFrom(`weft.proposal:${proposal}:${index}`);
/** Of every line that this proposal can have. */
const lineIds = (proposal: string) =>
  Array.from({ length: MAX_PROPOSED_LINES }, (_, index) => lineId(proposal, index));

/** Where a proposal was saved. The quote is null for a person who may not read it. */
export interface ProposalPlace {
  readonly quote: Pick<Quote, "id" | "number" | "revision" | "title"> | null;
}

/** The place of this proposal, also when its lines were deleted later. Null when it is not saved. */
export async function proposalPlace(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  id: unknown,
): Promise<ProposalPlace | null> {
  const proposal = proposalOf(id);
  return asViewer(pool, companyId, actor, async (client) => {
    const sql = `select place from unnest($1::uuid[]) id, weft.quote_proposal_place(id) place
      where place is not null limit 1`;
    const values = [[proposal, ...lineIds(proposal)]];
    return (await client.query<{ place: ProposalPlace }>(sql, values)).rows[0]?.place ?? null;
  });
}

/** What the screen of a plugin asks about: its own key, for the contact it is open for. */
export interface ProposalKey {
  readonly pluginId: string;
  readonly key: unknown;
  readonly contactId: unknown;
}
export type KeyedProposal =
  /** Nothing is saved with this key. `id` is the proposal to open: the same one for everybody. */
  | { readonly status: "free"; readonly id: string }
  /** Saved where this person may not read it, or for another contact. */
  | { readonly status: "exists" }
  | {
      readonly status: "same" | "different";
      readonly quote: NonNullable<ProposalPlace["quote"]>;
    }
  /** The same lines, with a choice for parts that wait. A person confirms it: nothing is saved. */
  | {
      readonly status: "fill";
      readonly quote: NonNullable<ProposalPlace["quote"]>;
      /** The latest revision of the order, or null for a draft. */
      readonly order: string | null;
      readonly fill: readonly PartChoice[];
    };

type SavedKey =
  | Exclude<KeyedProposal, { readonly status: "free" }>
  | { readonly status: "free" }
  | { readonly status: "closed" };

/**
 * What became of the lines that a screen proposed with this key. The company and the plugin are
 * part of the proposal, so the key of one plugin says nothing about another. A cancelled quote
 * or order frees the key: the next proposal has the next number.
 */
export async function proposalOfKey(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  { pluginId, key, contactId }: ProposalKey,
  lines: readonly ProposedLine[],
): Promise<KeyedProposal> {
  const contact = uuidOf(contactId, "a contact");
  const name = `weft.proposal-key:${companyId}:${pluginId}:${uuidOf(key, "a key").toLowerCase()}`;
  const proposed = JSON.stringify(lines);
  const answer = asViewer<KeyedProposal>(pool, companyId, actor, async (client) => {
    for (let number = 0; ; number++) {
      const id = uuidFrom(`${name}:${number}`);
      const sql = "select weft.quote_proposal_key($1, $2, $3, $4::jsonb) as found";
      const { rows } = await client.query<{ found: SavedKey }>(sql, [
        contact,
        id,
        lineIds(id),
        proposed,
      ]);
      const found = rows[0]?.found;
      if (!found) throw new QuoteInputError("no proposal");
      if (found.status === "free") return { status: "free", id };
      if (found.status !== "closed") return found;
    }
  });
  return answer.catch(refusal);
}

/** Whether this database can answer about a key. One that is not updated yet cannot. */
export async function takesProposalKeys(pool: pg.Pool): Promise<boolean> {
  const { rows } = await pool.query<{ ready: boolean }>(
    `select coalesce(has_function_privilege(
       to_regprocedure('weft.quote_proposal_key(uuid,uuid,uuid[],jsonb)'), 'execute'), false) as ready`,
  );
  return rows[0]?.ready === true;
}

/** `id` names the proposal, and the quote that it creates. It exists before the page opens. */
export type ProposalSave = ProposalTarget & {
  readonly id: unknown;
  readonly title?: unknown;
  readonly dealId?: unknown;
  /** The total that the page showed. */
  readonly total: SeenTotal;
};
export type SeenLine = CheckedLineInput & { readonly seen: LineSummary };

/**
 * Creates a quote with these lines, or adds them to a draft, in one transaction. Each line carries
 * `seen`, the summary that the page showed. One line that is refused or has changed, or another
 * total, stops all of them. The same `id` again writes nothing, whatever the destination: the
 * answer is the place of the first save.
 */
export async function createQuoteWithLines(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  save: ProposalSave,
  lines: readonly SeenLine[],
): Promise<{ readonly quoteId: string } | { readonly used: ProposalPlace }> {
  try {
    const id = proposalOf(save.id);
    const contactId = uuidOf(save.contactId, "a contact");
    const draft = optionalUuid(save.quoteId, "a quote");
    if (lines.length < 1 || lines.length > MAX_PROPOSED_LINES)
      throw new QuoteInputError("a proposal has one to eight lines");
    const quoteId = draft ?? id;
    const inputs = lines.map(
      (line, index): Pick<QuoteLineAddInput, "lineId" | "checked"> => ({
        lineId: lineId(id, index),
        checked: [...offerValues(line), JSON.stringify(line.seen ?? null)],
      }),
    );
    const proposal: ProposalStart = {
      contactId,
      firstLine: lineId(id, 0),
      seen: lines.map(({ seen }) => seen),
      agree(stored, after) {
        // The new lines remove a rounding, so its totals do not count.
        const { totals: _, ...quote } = stored as { lines: readonly unknown[]; totals?: unknown };
        const totals = after
          ? quoteDocumentOf(after).totals
          : totalsWith(
              quote,
              quote.lines,
              lines.map(({ seen }) => seen),
            );
        if (!totals) throw new QuoteTotalError();
        const now = seenTotal(totals);
        if (TOTAL.some((part) => now[part] !== save.total?.[part])) throw new QuoteTotalError();
      },
    };
    const input = draft
      ? { ...inputs[0], more: inputs.slice(1), proposal }
      : {
          contactId,
          dealId: optionalUuid(save.dealId, "a deal"),
          title: titleOf(save.title),
          discountBps: discountOf(save.discountBps),
          lines: inputs,
          proposal,
        };
    const place = () => proposalPlace(pool, companyId, actor, id);
    const used = await place();
    if (used) return { used };
    // Refused before the action, so no failed fact; the action checks again.
    await requireSalesBarrier();
    try {
      await performAction(pool, {
        companyId,
        actor,
        via: "web",
        action: draft ? QUOTE_LINE_ADDED_REF : QUOTE_CREATED_REF,
        target: { kind: "quote", id: quoteId },
        input,
      });
    } catch (error) {
      const cause = error instanceof ActionFailedError ? error.cause : error;
      if (cause instanceof QuoteTotalError) throw cause;
      // Two saves at once: the second waits for the first and then finds its place.
      const saved = Object(cause).code === "23505" ? await place() : null;
      if (saved) return { used: saved };
      throw error;
    }
    return { quoteId };
  } catch (error) {
    refusal(error);
  }
}

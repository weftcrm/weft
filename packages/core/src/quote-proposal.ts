// SPDX-License-Identifier: AGPL-3.0-only

// Lines that a plugin screen proposes for a contact. One page shows them with the summary the
// database makes, and one save writes all of them: in a new quote, or in a draft of the contact.
import { createHash } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import {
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
  QuoteDeniedError,
  type QuoteDocument,
  QuoteInputError,
  quoteDocumentOf,
  refusal,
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
  readonly refusal?: { problem: string; part?: LineLabel; field?: LineLabel };
}

export interface QuoteProposal {
  readonly tax: NonNullable<QuoteDocument["tax"]>;
  readonly discountBps: number;
  readonly lines: readonly OfferedLine[];
  /** Of the lines with a summary. */
  readonly totals: NonNullable<QuoteDocument["totals"]>;
}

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
      return (await client.query<{ found: Omit<QuoteProposal, "totals"> }>(sql, values)).rows[0]
        ?.found;
    });
    const money = found?.lines.flatMap(({ summary }) => (summary ? [{ money: summary }] : []));
    const { totals } = quoteDocumentOf({ ...found, lines: money });
    if (!found || !totals) throw new QuoteInputError("no proposal");
    return { ...found, totals };
  } catch (error) {
    refusal(error);
  }
}

/** The same proposal saved in the same place has the same lines, so a second save finds them. */
function lineId(proposal: string, target: string, index: number): string {
  const bytes = createHash("sha256")
    .update(`weft.proposal:${proposal}:${target}:${index}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/** Whether this proposal is already in a quote of this contact that the person may read. */
async function saved(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  quoteId: string,
  line?: string,
): Promise<boolean> {
  return asViewer(pool, companyId, actor, async (client) => {
    const { rows } = await client.query<{ found: boolean }>(
      `select exists(select from weft.quotes_for($1) q where q.id = $2)
         and ($3::uuid is null or weft.quote_document_for($2)->'lines' @> jsonb_build_array(jsonb_build_object('id', $3::uuid))) as found`,
      [contactId, quoteId, line ?? null],
    );
    return rows[0]?.found === true;
  });
}

/** Whether the quote that this proposal would create exists. Its page takes the place of the box. */
export async function proposalSaved(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  id: string,
): Promise<boolean> {
  return saved(pool, companyId, actor, uuidOf(contactId, "a contact"), uuidOf(id, "a proposal"));
}

/** `id` names the proposal, and the quote that it creates. It exists before the page opens. */
export type ProposalSave = ProposalTarget & {
  readonly id: unknown;
  readonly title?: unknown;
  readonly dealId?: unknown;
};
export type SeenLine = CheckedLineInput & { readonly seen: LineSummary };

/**
 * Creates a quote with these lines, or adds them to a draft, in one transaction. Each line carries
 * `seen`, the summary that the page showed. One line that is refused or has changed stops all of
 * them. The same `id` again changes nothing: the answer is the same quote.
 */
export async function createQuoteWithLines(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  save: ProposalSave,
  lines: readonly SeenLine[],
): Promise<{ readonly quoteId: string; readonly already: boolean }> {
  try {
    const proposal = uuidOf(save.id, "a proposal");
    const contactId = uuidOf(save.contactId, "a contact");
    const draft = optionalUuid(save.quoteId, "a quote");
    if (lines.length < 1 || lines.length > MAX_PROPOSED_LINES)
      throw new QuoteInputError("a proposal has one to eight lines");
    const quoteId = draft ?? proposal;
    const inputs = lines.map(
      (line, index): Pick<QuoteLineAddInput, "lineId" | "checked"> => ({
        lineId: lineId(proposal, quoteId, index),
        checked: [...offerValues(line), JSON.stringify(line.seen ?? null)],
      }),
    );
    const first = inputs[0]?.lineId;
    const found = () =>
      saved(pool, companyId, actor, contactId, quoteId, draft ? first : undefined);
    const input = draft
      ? { ...inputs[0], more: inputs.slice(1) }
      : {
          contactId,
          dealId: optionalUuid(save.dealId, "a deal"),
          title: titleOf(save.title),
          discountBps: discountOf(save.discountBps),
          lines: inputs,
        };
    if (await found()) return { quoteId, already: true };
    // A draft of another contact is not in the reach of this proposal.
    if (draft && !(await saved(pool, companyId, actor, contactId, draft)))
      throw new QuoteDeniedError();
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
      // Two taps at once: the second waits for the first and then finds its rows.
      const { code } = Object(error instanceof ActionFailedError ? error.cause : error);
      if (code === "23505" && (await found())) return { quoteId, already: true };
      throw error;
    }
    return { quoteId, already: false };
  } catch (error) {
    refusal(error);
  }
}

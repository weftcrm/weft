// SPDX-License-Identifier: AGPL-3.0-only
// The deliberate breaks: migrations that ruin the return, each in breaks/NAME.sql. The rehearsal
// tries them on copies, on the schema of the previous program. It fails when one of them passes, or
// when it stops for another reason than the one written here. Then the comparisons, in
// compared/NAME.sql: what a person is asked about, and what passes without a question.
import type { Check } from "./checks.ts";

export interface DeliberateBreak {
  name: string;
  /** What the comparison of the catalogs has to name, and how. */
  finding: "break" | "review";
  object: string;
  problem: string;
  /** Why the previous program does not open the database even with an approval. */
  refused?: "catalog" | "grants";
  /**
   * For one that the program only meets at work. Somebody declares, wrongly, that these checks cover
   * it. Then exactly these have to fail, with these words.
   */
  use?: {
    /** "read" what was there, or make a whole "visit". */
    act: "read" | "visit";
    checks: [Check, ...Check[]];
    says: string;
    /** The PostgreSQL log links the failure to the object. */
    traced: boolean;
  };
}

export const BREAKS: readonly DeliberateBreak[] = [
  {
    name: "removed_function",
    finding: "break",
    object: "function weft.latest_ping()",
    problem: "is removed",
    refused: "catalog",
  },
  {
    name: "changed_result",
    finding: "break",
    object: "function weft.delivery_days()",
    problem: "changes result",
    refused: "catalog",
  },
  {
    name: "removed_column",
    finding: "break",
    object: "column weft.companies.delivery_days",
    problem: "is removed",
    refused: "catalog",
  },
  {
    name: "revoked_grant",
    finding: "break",
    object: "grant weft_business function weft.delivery_days(): EXECUTE",
    problem: "is taken away from the previous program",
    refused: "grants",
  },
  {
    name: "order_format",
    finding: "review",
    object: "function weft.order_for(p_quote uuid, p_revision uuid)",
    problem: "has a new body",
    use: {
      act: "read",
      checks: ["order revisions", "order pages"],
      says: "doc.lines.map is not a function",
      traced: false,
    },
  },
  {
    name: "refused_company",
    finding: "review",
    object: "constraint weft.contacts.only_people",
    problem: "CHECK (kind <> 'company'",
    use: {
      act: "visit",
      checks: ["new company contact", "changed company contact"],
      says: "only_people",
      traced: true,
    },
  },
  {
    name: "changed_download",
    finding: "review",
    object: "function weft.contact_file_download(p_contact uuid, p_file uuid)",
    problem: "has a new body",
    use: {
      act: "read",
      checks: ["attached file"],
      says: "the download answered",
      traced: true,
    },
  },
  {
    name: "rewritten_rows",
    finding: "review",
    object: "rows weft.contacts",
    problem: "are written by the migration (UPDATE). Of the",
    use: {
      act: "read",
      checks: ["company contact"],
      says: '"source":"other"',
      traced: false,
    },
  },
  {
    name: "emptied_keys",
    finding: "review",
    object: "rows weft.duplicate_keys",
    problem: "are written by the migration (TRUNCATE). Of the",
    use: {
      act: "read",
      checks: ["possible duplicates"],
      says: "the contacts with the same name, email or phone number is not what was written",
      traced: false,
    },
  },
];

/** A migration whose findings are known, in compared/NAME.sql: these, and not one more. */
export interface Comparison {
  name: string;
  /** What the previous program has already, made on the copy first. */
  before?: string;
  breaks: [object: string, problem: string][];
  reviews: [object: string, problem: string][];
  notes: string[];
  /** The previous program starts with the approval, so nothing but the finding stops it. */
  opens: boolean;
}

export const COMPARISONS: readonly Comparison[] = [
  {
    name: "ordinary",
    breaks: [],
    reviews: [],
    notes: ["adds 1 to the list weft_meta.contact_sources"],
    opens: true,
  },
  {
    name: "rules",
    breaks: [],
    reviews: [
      ["index weft.contacts.contacts_once", "UNIQUE"],
      ["index weft.contacts.contacts_without_source", "WHERE (source IS NULL)"],
      ["index weft.contacts.contacts_by_small_name", "lower(name)"],
      ["index weft.notes.notes_by_text", "body"],
      ["index weft.contacts.contacts_by_address_cover", "INCLUDE (id, address)"],
      ["index weft.contacts.contacts_by_address_twice", "(company_id, address, address)"],
      ["index weft.contacts.contacts_by_source_cover", "INCLUDE (id)"],
      ["constraint weft.notes.notes_seen", "CHECK (seen_by IS NOT NULL)"],
      ["trigger weft.notes.notes_late", "BEFORE UPDATE"],
      ["sequence weft.plugin_event_order", "goes back"],
      ["sequence weft.record_ai_policy_seq_seq", "starts again"],
    ],
    notes: [],
    opens: true,
  },
  {
    name: "rows",
    breaks: [],
    reviews: [
      ["rows weft.duplicate_keys", "(INSERT, TRUNCATE). Of the"],
      ["rows weft.notes", "(the whole table again). Of the"],
      ["rows weft.contacts", "(with triggers off). Of the"],
      ["rows weft.deals", "(UPDATE). The rehearsal had none"],
      ["rows weft.outbox", "(INSERT)."],
    ],
    notes: [],
    opens: true,
  },
  {
    name: "definitions",
    before: `create type weft.rehearsal_mood as enum ('good');
      create view weft.rehearsal_view as select 1 as n;`,
    breaks: [
      [
        "column weft.contacts.created_at",
        "default now() to timestamp with time zone, default clock_",
      ],
      ["trigger weft.contacts.contacts_duplicate_keys", "changes"],
      ["policy weft.contacts.contacts_tenant", "to using true"],
      ["relation weft.notes", "changes"],
      ["relation weft.rehearsal_view", "changes"],
      ['rule weft.rehearsal_view."_RETURN"', "SELECT 1 AS n"],
    ],
    reviews: [["type weft.rehearsal_mood", "an approval does not say so"]],
    notes: [],
    opens: false,
  },
];

// SPDX-License-Identifier: AGPL-3.0-only
// The deliberate breaks: migrations that ruin the return, each in breaks/NAME.sql. The rehearsal
// tries them on copies, on the schema of the previous program. It fails when one of them passes, or
// when it stops for another reason than the one written here.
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
    problem: "changed or deleted",
    use: {
      act: "read",
      checks: ["company contact"],
      says: '"source":"other"',
      traced: false,
    },
  },
];

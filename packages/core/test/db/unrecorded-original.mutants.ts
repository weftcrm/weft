// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the originals without a recorded author (0178): one for each guard.
// MUTANT_SUITE=unrecorded-original scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const take = "weft.import_original(text,uuid,bytea,text,text,text,jsonb,bytea)";
const fixed = "weft.asset_immutable()";
const held = "weft.person_request(uuid,text)";

const BEFORE = "keeps the author of an original imported before the upgrade";
const UNKNOWN = "imports an original without its author, and says so in the list and in the export";
const WRONG = "refuses an original that has neither the author nor the declaration, or has both";
const MESSAGE = "still needs the author of a file that came with a message";
const CONSTRAINT = "refuses in the database the declaration on an original that was not imported";
const FIXED = "never changes the declaration or the receipt of an original";

export const ORIGINAL_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  fileAccess: mutant(
    "takes an original in a later run than its document, and leaves the document as it is",
    "hidden",
    "weft.sales_originals(uuid)",
    "and weft.internal_asset(a.id) is true",
    "",
  ),
  fileSource: mutant(
    "takes an original in a later run than its document, and leaves the document as it is",
    "source",
    take,
    "and i.source=sess.source",
    "",
  ),
  fileSubjects: mutant(
    "takes an original in a later run than its document, and leaves the document as it is",
    "subjects",
    take,
    "and r.payload->'subjects'=p_row->'subjects'",
    "",
  ),
  constraint: mutant(
    CONSTRAINT,
    "no receipt",
    "constraint weft.private_assets private_assets_author_recorded",
    "(receipt_id IS NOT NULL)",
    "true",
  ),
  receiptOfAnother: mutant(
    CONSTRAINT,
    "of another",
    "constraint weft.private_assets private_assets_receipt",
    "receipt_id, id) REFERENCES weft.import_records(company_id, id, target_id)",
    "receipt_id) REFERENCES weft.import_records(company_id, id)",
  ),
  message: mutant(
    MESSAGE,
    "database",
    take,
    "(p_adapter is distinct from 'private_assets' and p_row ? 'authorNotRecorded')",
    "false",
  ),
  neither: mutant(
    WRONG,
    "database, neither",
    take,
    "and weft.import_person_in_company(tenant,author,null) is not true)",
    "and false)",
  ),
  both: mutant(
    WRONG,
    "library, both",
    take,
    "weft.import_unrecorded(p_row,'authorId','authorNotRecorded')",
    "p_row ? 'authorNotRecorded'",
  ),
  bothAgain: mutant(
    BEFORE,
    "both",
    take,
    "weft.import_unrecorded(p_row,'authorId','authorNotRecorded')",
    "p_row ? 'authorNotRecorded'",
  ),
  mark: mutant(UNKNOWN, "stored", take, "receipt,unsigned)", "receipt,false)"),
  receipt: mutant(
    UNKNOWN,
    "stored author",
    take,
    "receipt,unsigned)",
    "case when unsigned then receipt end,unsigned)",
  ),
  fixedMark: mutant(
    FIXED,
    "declaration",
    fixed,
    "(new.author_not_recorded,new.receipt_id) is distinct from (old.author_not_recorded,old.receipt_id)",
    "new.receipt_id is distinct from old.receipt_id",
  ),
  fixedReceipt: mutant(
    FIXED,
    "receipt",
    fixed,
    "(new.author_not_recorded,new.receipt_id) is distinct from (old.author_not_recorded,old.receipt_id)",
    "new.author_not_recorded is distinct from old.author_not_recorded",
  ),
  list: mutant(
    UNKNOWN,
    "listed",
    "weft.contact_private_assets(uuid)",
    "octet_length(a.original), a.author_not_recorded",
    "octet_length(a.original), false",
  ),
  exported: mutant(UNKNOWN, "exported", held, "when a.author_not_recorded", "when false"),
  exportedAuthor: mutant(
    UNKNOWN,
    "exported author",
    held,
    "when a.author_not_recorded",
    "when true",
  ),
};

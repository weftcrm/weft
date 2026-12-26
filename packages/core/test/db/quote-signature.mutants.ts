// SPDX-License-Identifier: AGPL-3.0-only
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const test = "checks the named signer again after a company rule change";
export const SIGNER_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  settings: mutant(
    test,
    "read settings",
    "weft.signer_rule()",
    "if weft.quote_rule(null) is null",
    "if false",
  ),
  options: mutant(
    test,
    "options",
    "weft.quote_sign_options(uuid)",
    "and (k.id=q.contact_id or not (select named_signer_only from weft.companies where id=tenant))",
    "",
  ),
  pending: mutant(
    test,
    "pending",
    "weft.quote_sign_problem(uuid,uuid,integer,uuid,uuid)",
    "if p_signer <> q.contact_id",
    "if false",
  ),
};

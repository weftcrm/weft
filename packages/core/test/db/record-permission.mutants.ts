// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the reading permission of plugin records (0128). WEFT_RECORD_MUTANT=<name>
// replaces one fragment of one installed function before the suite runs.
// scripts/record-mutants.sh runs, for each mutant, the one test that must fail: a mutant is
// caught only when the assertion with its message is the one that fails.
import type pg from "pg";

export interface RecordMutant {
  /** Function to change, as `weft.name(argument types)`, or `constraint table name`. */
  readonly fn: string;
  readonly from: string;
  readonly to: string;
  /** The title of the test that must fail. */
  readonly test: string;
  /** The message of the assertion that must fail. */
  readonly fails: string;
}

const rule = "weft.record_type_open(uuid,weft.plugins,text)";
const shape = "weft.plugin_card_before_purpose(jsonb)";
const keep = "weft.keep_record_access()";
const write =
  "weft.company_record_before_purpose(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)";
const outside =
  "#-'{data,adds,companyRecordTypes}'#-'{data,companySchemas}'#-'{data,grants}'#-'{data,purposeErasure}'";

const READS = "reads a reserved type directly and answers everybody else as for a missing record";
const CLOSES =
  "refuses the next call of an open context when the permission, the role or the person goes";
const CARD = "refuses a card that names a reserved type anywhere but in its declaration";
const FIXED = "fixes a reserved type when it is declared";
const STOPPED = "closes a reserved type to everybody while its plugin is off, damaged or removed";

export const mutant = (test: string, fails: string, fn: string, from: string, to: string) =>
  ({ test, fails, fn, from, to }) satisfies RecordMutant;

export const RECORD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  template: mutant(
    "gives the permission to the owner and offers it for a custom role only",
    "owner template",
    "weft.team_templates()",
    "or (g.resource='plugin' and g.operation='read' and g.fields='{reserved}')",
    "",
  ),
  permission: mutant(
    READS,
    "seller lists",
    rule,
    "and weft.grant_covers(viewer,'plugin','read','{reserved}',null,null,null)",
    "",
  ),
  scope: mutant(
    CLOSES,
    "site grant",
    rule,
    "weft.grant_covers(viewer,'plugin','read','{reserved}',null,null,null)",
    `exists(select from weft.user_roles ur join weft.role_grants g on g.role_id=ur.role_id
      where ur.user_id=viewer and g.resource='plugin' and g.fields='{reserved}')`,
  ),
  active: mutant(CLOSES, "deactivated", rule, "and u.deactivated_at is null", ""),
  snapshot: mutant(
    "gives the permission nothing in a transaction that keeps its first snapshot",
    "kept snapshot",
    rule,
    "current_setting('transaction_isolation')='read committed'",
    "true",
  ),
  web: mutant(
    "keeps assistants out, whatever the person holds",
    "assistant",
    rule,
    "and s.credential='web'",
    "",
  ),
  session: mutant(
    "keeps assistants out, whatever the person holds",
    "other session",
    rule,
    "s.person=viewer and ",
    "",
  ),
  level: mutant(
    "gives a context only to people who can read at least one company type",
    "maker and the owner's type",
    rule,
    "weft.reserved_record(card.manifest,resource_name)",
    "true",
  ),
  state: mutant(STOPPED, "rule off", rule, "card.state='enabled'", "true"),
  integrity: mutant(STOPPED, "rule damaged", rule, "and not card.integrity_failed", ""),
  owner_off: mutant(
    STOPPED,
    "owner rule off",
    rule,
    "card.state='enabled'",
    "(card.state='enabled' or (card.state='disabled' and weft.record_web_owner(viewer)))",
  ),
  owner_damaged: mutant(
    STOPPED,
    "owner rule damaged",
    rule,
    "not card.integrity_failed",
    "(not card.integrity_failed or weft.record_web_owner(viewer))",
  ),
  owner_removed: mutant(
    STOPPED,
    "owner rule removed",
    rule,
    "card.state='enabled'",
    "(card.state='enabled' or (card.state='uninstalled_retained' and weft.record_web_owner(viewer)))",
  ),
  access: mutant(
    READS,
    "seller lists",
    "weft.company_access(uuid,text,text)",
    "return weft.record_type_open(viewer,card,resource_name);",
    "return true;",
  ),
  context: mutant(
    "gives a context only to people who can read at least one company type",
    "seller context",
    "weft.plugin_context_rights(uuid,text[],text,uuid)",
    "and weft.record_type_open(p_person,p,g->>'resource')",
    "",
  ),
  write: mutant(READS, "maker writes", write, "not weft.record_web_owner(viewer)", "false"),
  write_open: mutant(
    READS,
    "maker writes an open type",
    write,
    "and weft.reserved_record(p.manifest,p_resource)",
    "",
  ),
  owner_type: mutant(
    "gives a context only to people who can read at least one company type",
    "seller context",
    "weft.owner_record(jsonb,text)",
    "in ('owner','plugin.reserved')",
    "= 'owner'",
  ),
  mark_reserved: mutant(
    READS,
    "marks",
    "weft.pin_record_access()",
    "weft.reserved_record(p.manifest,new.resource)",
    "false",
  ),
  uses: mutant(CARD, "catalogue", shape, "named=to_jsonb(s.key)", "false"),
  uses_deep: mutant(CARD, "catalogue", shape, "'strict $.**'", "'strict $.*'"),
  uses_everywhere: mutant(CARD, "action", shape, outside, "->'ui'"),
  values: mutant(
    CARD,
    "other level",
    shape,
    `s.value->'access' not in ('"owner"','"plugin.reserved"')`,
    "false",
  ),
  subject: mutant(CARD, "subject type", shape, "or not weft.company_only(p_card,s.key)", ""),
  fixed_declared: mutant(
    FIXED,
    "declared: undefined to plugin.reserved",
    keep,
    "weft.reserved_record(old.manifest,t)<>weft.reserved_record(new.manifest,t)",
    "false",
  ),
  fixed_kept: mutant(
    FIXED,
    "kept: undefined to plugin.reserved",
    keep,
    "d.reserved<>weft.reserved_record(new.manifest,t)",
    "false",
  ),
};

export const applyRecordMutant = (admin: pg.Client | pg.Pool, name: string | undefined) =>
  applyMutant(admin, RECORD_MUTANTS, name);

export async function applyMutant(
  admin: pg.Client | pg.Pool,
  mutants: Readonly<Record<string, RecordMutant>>,
  name: string | undefined,
) {
  if (!name) return;
  const change = mutants[name];
  if (!change) throw Error(`unknown mutant ${name}`);
  const [word, table, constraint] = change.fn.split(" ");
  const found =
    word === "constraint"
      ? await admin.query<{ def: string }>(
          `select format('alter table %s drop constraint %I, add constraint %I %s', conrelid::regclass,
             conname, conname, pg_get_constraintdef(oid)) as def
           from pg_constraint where conrelid=to_regclass($1) and conname=$2`,
          [table, constraint],
        )
      : await admin.query<{ def: string }>(
          "select pg_get_functiondef(to_regprocedure($1)) as def",
          [change.fn],
        );
  const def = found.rows[0]?.def ?? "";
  // A fragment that is missing or repeated would change nothing, or something else.
  if (def.split(change.from).length !== 2)
    throw Error(`mutant ${name} does not match ${change.fn}`);
  await admin.query(def.replace(change.from, () => change.to)).catch((error: Error) => {
    throw Error(`mutant ${name} does not install: ${error.message}`);
  });
}

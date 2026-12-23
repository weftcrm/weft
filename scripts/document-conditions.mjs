// SPDX-License-Identifier: AGPL-3.0-only
// Run with Node 24. Emit the source inventory independently of the executable
// mutation set, so a new branch cannot disappear when a mutant is omitted.
import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL("../packages/core/migrations/0125_plugin_documents.sql", import.meta.url),
  "utf8",
).split("\n");
const cases = `
6 N4 replacement keeps exactly one current version on each line
21 signed workshop and case creation freeze the matched tax pack
33 evidence_bounds and check_rls
41 unique_line and two simultaneous live links
54 original_bounds and order_rls
64 N4 supersession and independent lines
72 installed, resource_match, template and policy
76 P3 optional person and second participant
82 side and step across unnamed blocks
87 M10 and purpose_parts
94 check_purpose, declared, option, multiple and subset
108 note_kind, note_protected, note_required and note_blank
114 check_generic and ordinary_open
132 upward and downward, sibling and cycle fixture
138 pending, ancestor and issued original retained
141 current and ordinary_buyer
144 legacy ordinary share on a second person's sheet
151 check_purge, stored assets and concurrent opens
169 N2, old_family and real unmerge
187 narrow, erase_tree, erase_owner, owner_id and owner_value
191 removed, M12 and close_order
208 revision_preview, access and close_contact
221 source_state, source_generation, source_plugin, source_integrity, sales_preview and source_operation
227 check_recipient, current_line, unknown line and draft preview
231 order_visibility, proof and stale order
236 M11 pack version and regime
242 labels, tax_preview, proof, buyer, date, proof_type and proof_blank
254 current_sheet and post-erasure refusals
258 N5 and independent supplier lines versus both order sheets
261 generation, plugin, copy, revision and subject
264 participants and unresolved
267 own and unresolved
271 empty, resource, M4 and anchor
274 locked, source_people and two participants
281 one_sheet and M6
285 source_people and pending_source
301 decision_kind and event_rls
308 M9 and pending_original
313 locked, later and N1
324 events decision list
333 M8, sales_settings and settings read
337 available and unavailable installation
340 settings_shape, settings_size, settings and empty configuration
342 P1, settings_provider, settings_generation, settings_state and settings_capability
346 supplier_required, supplier_list, supplier_type and supplier_length
356 N3, N3_previews and preserved issued originals
364 original and bytes
369 fiscal_owner, sales_fiscal, review_labels and fiscal_tree
374 fiscal_revision and re-verification of latest order
381 tax_review, values_shape, extra, value and length
390 stale verification, seller refusal and review replacement
396 reader_suppliers and list_generation
399 list_pending and listed
403 P5, reader_links and live link list
410 M1, M3, confirmed and order_kind
415 language and reader_preview
421 reference, M7 and stale source
425 digest and cleaned
437 check_order_hash and second issue
448 check_generic
456 ordinary issue and supplier preview confirmation
461 M2, unused, supplier_expiry, supplier_kind and accepted
469 supplier_hash and check_consume
476 ordinary_issue and line_scope
482 migration installation and independent line replacement
487 check_live_accepted and live_buyer
490 check_live_current, check_live_generation, live_line and check_live_people
493 M5 owner role removed
496 check_live_policy and check_live_recipient
498 live_state and check_live_integrity
500 pending_live and check_live_owner
505 ordinary_open and ordinary_pending
511 N6 revoke both live links
528 check_withdraw and signed workshop withdrawal
540 close_purpose and replay histories
547 migration installation and rights export
552 buyer case export
558 check_export and check_own_fields
574 access_tree, close_relation, close_grants and close_provider
579 no pending work during setup
582 access_tree, close_sites, close_membership and close_provider
589 close_move and authority restoration savepoints
610 close_move, close_relation, close_membership, close_sites, close_grants, close_provider and P2
`
  .trim()
  .split("\n")
  .map((row) => [Number.parseInt(row, 10), row.slice(row.indexOf(" ") + 1)]);
const rows = [];
const code = (s) => "`" + s.replaceAll("|", "\\|") + "`";
function add(line, pos, guard, test, mutant) {
  rows.push([line + ":" + pos, code(guard), test, mutant]);
}
for (const [offset, raw] of source.entries()) {
  const line = offset + 1;
  const sql = raw.split("--")[0];
  if (!sql.trim()) continue;
  const test = cases.find(([end]) => line <= end)?.[1];
  if (!test) throw Error("Unmapped line " + line);
  if (/^create trigger /.test(sql)) {
    const events = sql.split(/ before | after /)[1].split(" on ")[0];
    for (const event of events.split(" or ")) {
      for (const column of event.split(","))
        add(
          line,
          sql.indexOf(column) + 1,
          sql.split(" ")[2] +
            " " +
            (column === event || column.startsWith("update") ? column : "update of " + column),
          "trigger event inventory and " + test,
          "Remove this event or column",
        );
    }
    continue;
  }
  if (/^(grant|revoke) /.test(sql)) {
    add(line, 1, sql, "routine ACL inventory", "Reverse this permission");
    continue;
  }
  // Literal match strings in replace() describe the previous function, not
  // another installed branch. Scan the replacement, including $part$ bodies.
  if ([451, 455, 475, 485].includes(line)) continue;
  const body = sql.replace(
    /end if;|between 1 and \d+|using errcode|'check'|on conflict/gi,
    (match) => " ".repeat(match.length),
  );
  const marks = [...body.matchAll(/\b(if|elsif|when|where|and|or|on|check|using|else)\b/gi)];
  for (const [j, m] of marks.entries()) {
    const pos = m.index;
    if (m[0] === "on" && /^create (unique index|policy)/.test(sql)) continue;
    let fragment = sql
      .slice(pos, marks[j + 1]?.index)
      .split(/ then | returning | for update| order by |;|\$part\$/i)[0]
      .trim();
    if (fragment === "and") fragment += " " + source[offset + 1].trim().split(" or ")[0];
    let mutation = "Negate this predicate";
    if (line >= 569 && line <= 575 && m[0] === "when")
      mutation = "Replace this table name with an unmatched name";
    if (m[0] === "else") mutation = "Skip the fallback";
    if (m[0] === "using" && line === 234) mutation = "Drop the plugin join key";
    if ([482, 547].includes(line)) mutation = "Change the expected marker before installing";
    if ([577, 578].includes(line)) mutation = "Force the early return with active work";
    if (/\bcompany_id\b/.test(fragment) && !fragment.includes(" and "))
      mutation = "Force this tenant test false";
    add(line, pos + 1, fragment, test, mutation);
  }
}
console.log(
  `# Migration 0125 condition inventory

The [source scanner](../scripts/document-conditions.mjs) extracted **${rows.length} occurrences** from [0125](../packages/core/migrations/0125_plugin_documents.sql). Run ` +
    "`node scripts/document-conditions.mjs`" +
    ` to reproduce the rows. Locations use one-based line and column. Each boolean connector starts a separate row, including nested predicates. A fragment may continue on the next line. Trigger events and update columns are separate. The scanner includes joins, constraints, policies, branch fallbacks and routine permissions. It skips comments, terminators, the AND inside BETWEEN, non-join ON clauses, and old search strings in replacement calls.

The case column names the fixture or [executable matrix](plugin-document-guards.md) case exercising that path. The last column specifies a **manual mutation** for the indicated occurrence, distinct from the measured executable runs. Negate the operand following the marker, retaining its parentheses. For a multi-line EXISTS, negate the complete EXISTS. A tenant predicate can be redundant with forced RLS or a composite key, so forcing it false checks the positive case without weakening isolation. A missing migration marker is observable only during installation. A no-work fast path has no visible result when skipped, so force it with outstanding work instead. The routine and event inventory checks use PostgreSQL catalogs. For a column-specific trigger remove the named column and exercise the corresponding update.

| Location | Source | Test | Manual mutation |
| --- | --- | --- | --- |`,
);
for (const row of rows) console.log("| " + row.join(" | ") + " |");

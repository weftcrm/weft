# Plugin document guards

[Migration 0125](../packages/core/migrations/0125_plugin_documents.sql) adds two paths through the existing Sales authority. This matrix uses the [two-person letter scenario](../packages/core/test/db/letter.db.test.ts) named **freezes purchase choices and issues one preview per supplier line, bound to both people**. Each row gives the predicate, trigger or constraint, the case that should fail and the replacement used by the [mutation harness](../packages/core/test/db/document.mutants.ts). M1–M12 cover the original review cases.

Run [document-mutants.sh](../scripts/document-mutants.sh) with DATABASE_URL pointing to the disposable test server. Pass row names to select a subset. Run once per PostgreSQL version. Each process applies one change after migration in the test database. A missing or ambiguous fragment, setup error or timeout is not evidence that a guard works. The harness does not edit migrations or checksums.

The scenario first uses normal business calls. It then uses a privileged fixture to model damaged historical rows and stale authority. Savepoints isolate the cases. Disabling triggers during those fixture writes tests the read path separately from revocation. A second set of writes runs with triggers enabled to test permanent closure.

| Key | Function or table | Guard | Test case | Mutation |
| --- | --- | --- | --- | --- |
| `M1` | `plugin_document` | `and actor=viewer` | foreign order preview | Remove |
| `M2` | `quote_share_issue` | `and actor=person` | foreign supplier preview | Remove |
| `M3` | `plugin_document` | `and created_at>clock_timestamp()-interval '15 minutes'` | expired order preview | Remove |
| `M4` | `document_context` | `or (s.target->>'access'='owner' and not weft.record_web_owner(viewer))` | assigned seller cannot preview reserved order | Remove |
| `M5` | `quote_share_live` | `f.target->>'access' is distinct from 'owner'` | issuer loses owner role with grants intact | `true` |
| `M6` | `document_context` | `if not production and exists` | missing technical line | `if false and exists` |
| `M7` | `plugin_document` | `opts->>'orderId' is distinct from ctx->>'orderId'` | direct stale order source | `false` |
| `M8` | `plugin_document` | `not weft.record_web_owner(viewer) or not weft.quote_sales_on()` | seller settings change | `not weft.quote_sales_on()` |
| `M9` | `document_readable` | `weft.flow_person_ok(viewer,anchor,x) is not true` | second participant inaccessible | `false` |
| `M10` | `document_freeze` | `e->>'erase'='record' or` | record-wide purpose exclusion | Remove |
| `M11` | `document_context` | `if not exists(select from weft.plugins p` | changed pack version or regime | `if false and not exists(select from weft.plugins p` |
| `M12` | `plugin_sheets` | `document_sheet` | replacement confirmation closes existing links | Disable trigger |
| `P1` | `plugin_document` | `and not p.integrity_failed and p.plugin_id=p_options` | save damaged generation | `and p.plugin_id=p_options` |
| `P2` | `plugins` | `document_provider_removed` | delete installed provider | Disable trigger |
| `P3` | `document_freeze` | `nullif(new.payload->'values'->>(x->>'name'),'') is not null` | null person skipped | `true` |
| `P5` | `plugin_document` | `weft.quote_letter_can_write(viewer,q.id) and weft.quote_share_live(s)` | another writer sees only public metadata | `s.issuer=viewer and weft.quote_share_live(s)` |
| `locked` | `document_readable` | `not d.owner_only` | restriction frozen at issue | `true` |
| `later` | `document_readable` | `h.target->>'access'='owner'` | new restriction on issued sheet | `false` |
| `listed` | `plugin_document` | `and weft.document_readable(viewer,q.contact_id,doc)` | hidden from list | Remove |
| `bytes` | `plugin_document` | `if weft.document_readable(viewer,q.contact_id,d) is not true` | download refused | `if false` |
| `redact` | `document_close` | `purchase_current=false` | no partial issue | `purchase_current=true` |
| `owner_key` | `document_close` | `h.purchase_owners-a.keys` | erase second owner key | `h.purchase_owners` |
| `owner_value` | `document_close` | `(h.purchase->'choices')-a.keys` | erase second choice | `h.purchase->'choices'` |
| `owner_id` | `document_close` | `purchase_people=a.remaining` | erase second person ID | `purchase_people=h.purchase_people` |
| `ancestor` | `document_forget` | `weft.purpose_tree(who)` | pre-upgrade merge | `array[who]` |
| `legacy` | `document_forget` | `r.subject_id=any(tree)` | ordinary pre-upgrade asset | `false` |
| `pending` | `document_forget` | `and participants && tree` | pending preview of merged contact | `and false` |
| `current` | `document_forget` | `s.participants && tree` | production assets removed | `false` |
| `access` | `plugin_sheets` | `document_sheet_access` | new owner restriction closes links | Disable trigger |
| `generation` | `document_context` | `s.generation<>card.context_revision` | changed sheet generation | `false` |
| `plugin` | `document_context` | `s.plugin<>card.id` | mismatched installation | `false` |
| `copy` | `document_context` | `s.purchase is null` | no commercial copy | `false` |
| `revision` | `document_context` | `s.target->>'revision' is distinct from q.revision::text` | different quote revision | `false` |
| `subject` | `document_context` | `s.subject_id<>q.contact_id` | changed buyer | `false` |
| `participants` | `document_context` | `s.purchase_people is null` | missing saved participants | `false` |
| `unresolved` | `document_context` | `r.subject_id=x` | unlinked participant | `true` |
| `own` | `document_context` | `r.subject_id::text=s.purchase_owners->>k` | unresolved choice owner | `true` |
| `empty` | `document_context` | `s.purchase->'choices'='{}'` | empty commercial copy | `false` |
| `resource` | `document_context` | `weft.plugin_record_declared(card.manifest,s.resource,'read',array['value']) is not true` | undeclared sheet resource | `false` |
| `current_sheet` | `document_context` | `if exists(select from weft.plugin_sheets f` | no current binding | `if false and exists(select from weft.plugin_sheets f` |
| `buyer` | `document_context` | `(ord.document_case->>'kind' in ('person','company')) is not true` | unknown buyer kind | `false` |
| `date` | `document_context` | `ord.document_case->>'date' is null` | no local issue date | `false` |
| `labels` | `document_context` | `if jsonb_typeof(labels) is distinct from 'array'` | undeclared tax identifiers | `if false` |
| `proof` | `document_context` | `or proof is null` | empty identifiers still need evidence | Remove |
| `identifiers` | `document_context` | `or exists(select from jsonb_array_elements_text(labels) n` | code missing from proof | `or false and exists(select from jsonb_array_elements_text(labels) n` |
| `extra` | `plugin_document` | `or (p_options->'values') - array` | unknown identifier | `or false and (p_options->'values') - array` |
| `value` | `plugin_document` | `jsonb_typeof(p_options->'values'->k) is distinct from 'string'` | numeric identifier | `false` |
| `length` | `plugin_document` | `length(trim(p_options->'values'->>k)) not between 1 and 200` | blank or oversized identifier | `false` |
| `fiscal_revision` | `plugin_document` | `and p_options->>'revision'=ord.id::text` | review of stale revision | Remove |
| `settings` | `plugin_document` | `or p_options-array` | unexpected settings key | `or false and p_options-array` |
| `supplier_list` | `plugin_document` | `jsonb_array_length(p_options->'suppliers')>100` | 101 suppliers | `false` |
| `supplier_type` | `plugin_document` | `jsonb_typeof(v)<>'string'` | numeric supplier | `false` |
| `supplier_length` | `plugin_document` | `length(trim(v#>>'{}')) not between 1 and 120` | empty or oversized supplier | `false` |
| `language` | `plugin_document` | `if (opts->>'lang' in ('en','it')) is not true` | unknown language | `if false` |
| `reference` | `plugin_document` | `and (opts->>'reference')::uuid is null` | no reference | `and false` |
| `digest` | `plugin_document` | `and encode(digest,'hex')=p_options->>'digest'` | stale preview source | Remove |
| `confirmed` | `plugin_document` | `and issued_at is null and created_at>` | second issue | `and created_at>` |
| `original` | `plugin_document` | `and issued_at is not null;` | pending original | `;` |
| `order_kind` | `plugin_document` | `if opts->>'line' is not null then raise no_data_found;` | supplier as order | `if false then raise no_data_found;` |
| `supplier_kind` | `quote_share_issue` | `line_key is null or` | order as supplier | Remove |
| `check_purpose` | `document_freeze` | `b->'protected' is distinct from 'true' and b->>'component'='choice'` | purpose | `b->>'component'='choice'` |
| `check_choice` | `document_freeze` | `b->>'component'='choice'` | choice | `false` |
| `check_required` | `document_freeze` | `required_text:=true` | required | `required_text:=false` |
| `check_generic` | `quote_share_source` | `if weft.document_bound(p_quote)` | generic | `if false` |
| `check_recipient` | `document_context` | `if not exists(select from jsonb_array_elements_text(config->'suppliers') n where n=opts->>'supplier')` | recipient | `if false` |
| `check_order_hash` | `plugin_document` | `if p_mode='issue' and digest=d.context_hash` | order hash | `if p_mode='issue'` |
| `check_live_owner` | `quote_share_live` | `or weft.flow_person_ok(p_share.issuer,q.contact_id,x) is not true` | live owner | `or false` |
| `check_hold` | `hold_subject` | `perform weft.document_forget(p_subject);` | hold | `null;` |
| `check_withdraw` | `withdraw_evidence` | `perform weft.document_forget(who);` | withdraw | `null;` |
| `check_merge` | `document_close` | `perform weft.document_forget(new.id);` | merge | `null;` |
| `check_purge` | `document_forget` | `delete from weft.private_assets where company_id=tenant and id=any(ids);` | purge | `null;` |
| `check_consume` | `quote_share_issue` | `delete from weft.plugin_documents where company_id=q.company_id and id=d.id;` | consume | `null;` |
| `check_bytes` | `quote_share_issue` | `p_bytes:=d.original;` | bytes | `p_bytes:=decode('01','hex');` |
| `check_export` | `person_request` | `s.participants && visible` | export | `false` |
| `check_own_fields` | `person_request` | `(h.purchase_owners->>f.key)::uuid=any(visible)` | own fields | `true` |
| `check_live_accepted` | `quote_share_live` | `return q.status='accepted' and` | live accepted | `return true and` |
| `check_live_current` | `quote_share_live` | `and f.purchase_current and f.generation` | live current | `and true and f.generation` |
| `check_live_generation` | `quote_share_live` | `and f.generation=p_share.generation` | live generation | `and true` |
| `check_live_people` | `quote_share_live` | `and f.purchase_people <@ p_share.participants` | live people | `and true` |
| `check_live_policy` | `quote_share_live` | `and config.document_settings->>'generation'=p_share.generation::text` | live policy | `and true` |
| `check_live_recipient` | `quote_share_live` | `and config.document_settings->'suppliers' ? p_share.recipient` | live recipient | `and true` |
| `check_live_integrity` | `quote_share_live` | `and p.context_revision=p_share.generation and p.state='enabled' and not p.integrity_failed` | live integrity | `and p.context_revision=p_share.generation and p.state='enabled'` |
| `close_move` | `contacts` | `document_move` | move invalidation | Disable trigger |
| `close_relation` | `contact_relations` | `document_relation` | relation invalidation | Disable trigger |
| `close_grants` | `role_grants` | `document_grants` | grants invalidation | Disable trigger |
| `close_membership` | `user_roles` | `document_membership` | membership invalidation | Disable trigger |
| `close_sites` | `user_sites` | `document_sites` | sites invalidation | Disable trigger |
| `close_provider` | `plugins` | `document_provider` | provider invalidation | Disable trigger |
| `close_order` | `order_revisions` | `document_order` | order invalidation | Disable trigger |
| `close_purpose` | `purpose_erasures` | `document_purpose` | purpose invalidation | Disable trigger |
| `close_contact` | `contacts` | `document_contact` | contact invalidation | Disable trigger |
| `purpose_parts` | `document_freeze` | `if exists(select from jsonb_array_elements(erasures)` | ordinary field declared in parts | `if false and exists(select from jsonb_array_elements(erasures)` |
| `supplier_expiry` | `quote_share_issue` | `and created_at>clock_timestamp()-interval '15 minutes'` | expired supplier preview | Remove |
| `supplier_hash` | `quote_share_issue` | `if d.context_hash<>sha256(convert_to(ctx::text,'UTF8'))` | altered supplier preview | `if false` |
| `line_scope` | `quote_share_issue` | `and line_id is not distinct from line_key` | independent lines | Remove |
| `declared` | `document_freeze` | `and policy->'purchaseFields' ? k` | undeclared choice | Remove |
| `option` | `document_freeze` | `and b->'options' ? (v#>>'{}')` | unknown choice | Remove |
| `multiple` | `document_freeze` | `and b->'multiple'='true'` | array for single choice | Remove |
| `subset` | `document_freeze` | `and b->'options' @> v` | unknown multiple choice | Remove |
| `note_protected` | `document_freeze` | `b->'protected' is distinct from 'true' and b->>'component' in ('text','note')` | protected note | `b->>'component' in ('text','note')` |
| `note_kind` | `document_freeze` | `and b->>'component' in ('text','note')` | required person field | Remove |
| `note_required` | `document_freeze` | `and b->'required'='true'` | optional note | Remove |
| `note_blank` | `document_freeze` | `and length(trim(v#>>'{}'))>0` | blank note | Remove |
| `side` | `document_freeze` | `side:=b->>'side'` | side attribution | `side:=null` |
| `step` | `document_freeze` | `then side:=null` | step resets side | `then null` |
| `template` | `document_freeze` | `and view#>'{content,flow,blocks}'=new.payload#>'{template,blocks}'` | changed blocks | Remove |
| `resource_match` | `document_freeze` | `and view#>>'{content,flow,resource}'=new.resource` | wrong resource | Remove |
| `installed` | `document_freeze` | `and p.context_revision=new.generation` | stale installation | Remove |
| `policy` | `document_freeze` | `if policy is null` | missing policy | `if false` |
| `live_buyer` | `quote_share_live` | `and q.contact_id=any(p_share.participants)` | buyer missing from share | Remove |
| `live_state` | `quote_share_live` | `and p.state='enabled' and not p.integrity_failed` | disabled installation | `and not p.integrity_failed` |
| `live_line` | `quote_share_live` | `and f.target->>'line'=p_share.line_id::text` | missing current line | Remove |
| `source_integrity` | `document_context` | `card.integrity_failed or` | damaged provider | Remove |
| `source_state` | `document_context` | `and p.state='enabled'` | disabled provider | Remove |
| `source_generation` | `document_context` | `and p.context_revision::text=config->>'generation'` | stale configuration | Remove |
| `source_plugin` | `document_context` | `and p.plugin_id=config->>'plugin'` | wrong configured provider | Remove |
| `source_operation` | `document_context` | `(card.manifest->'documents' ? (case when production then 'supplierDocument' else 'orderDocument' end)) is not true` | missing operation | `false` |
| `supplier_required` | `plugin_document` | `or jsonb_typeof(p_options->'suppliers') is distinct from 'array'` | missing suppliers | Remove |
| `settings_size` | `plugin_document` | `or octet_length(p_options::text)>262144` | oversize company | Remove |
| `settings_generation` | `plugin_document` | `and p.context_revision::text=p_options->>'generation'` | unknown generation | Remove |
| `settings_state` | `plugin_document` | `and p.state='enabled' and p.manifest ? 'documents'` | disabled in settings | `and p.manifest ? 'documents'` |
| `settings_capability` | `plugin_document` | `and p.state='enabled' and p.manifest ? 'documents'` | no document capability | `and p.state='enabled'` |
| `fiscal_owner` | `plugin_document` | `and weft.record_web_owner(viewer) and weft.quote_sales_on()` | assigned seller cannot verify | `and weft.quote_sales_on()` |
| `cleaned` | `plugin_document` | `and created_at<=clock_timestamp()-interval '15 minutes'` | expired previews purged | `and false` |
| `removed` | `plugin_sheet_owners` | `document_owner` | withdrawal removes linked asset | Disable trigger |
| `pending_original` | `document_readable` | `weft.purpose_tree(x)` | pending merged child blocks original | `array[x]` |
| `pending_live` | `quote_share_live` | `weft.purpose_tree(x)` | pending merged child blocks open | `array[x]` |
| `pending_source` | `document_context` | `weft.purpose_tree(x)` | pending merged child blocks preview | `array[x]` |
| `fiscal_tree` | `plugin_document` | `weft.purpose_tree(q.contact_id)` | pending merged buyer blocks verification | `array[q.contact_id]` |
| `erase_tree` | `document_close` | `tree:=weft.purpose_tree(new.id)` | erase child fields through destination | `tree:=array[new.id]` |
| `erase_owner` | `document_close` | `h.purchase_people && tree or exists(` | incomplete historical person binding | `h.purchase_people && tree or false and exists(` |
| `accepted` | `quote_share_issue` | `or q.status<>'accepted'` | draft production | Remove |
| `unused` | `quote_share_issue` | `and id=(p_fields->>'preview')::uuid and issued_at is null` | already issued preview | `and id=(p_fields->>'preview')::uuid` |
| `tax_preview` | `document_context` | `weft.selected_tax_readiness() is distinct from 'ready'` | disabled pack before preview | `false` |
| `tax_review` | `plugin_document` | `weft.selected_tax_readiness() is distinct from 'ready'` | disabled pack before verification | `false` |
| `proof_type` | `document_context` | `jsonb_typeof(proof->'values'->n) is distinct from 'string'` | numeric saved evidence | `false` |
| `proof_blank` | `document_context` | `nullif(trim(proof->'values'->>n),'') is null` | blank saved evidence | `false` |
| `current_line` | `document_context` | `ord.id is not null and not exists` | line absent from order | `false and not exists` |
| `one_sheet` | `document_context` | `production and jsonb_array_length(sheets)<>1` | supplier needs one sheet | `false` |
| `anchor` | `document_context` | `or not exists(select from weft.record_subjects r where r.kind='plugin'` | unlinked buyer | `or false and not exists(select from weft.record_subjects r where r.kind='plugin'` |
| `reader_suppliers` | `plugin_document` | `if not weft.quote_letter_can_write(viewer,q.id)` | reader sees no supplier list | `if false` |
| `reader_links` | `plugin_document` | `and weft.quote_letter_can_write(viewer,q.id) and weft.quote_share_live(s)` | reader sees no links | `and weft.quote_share_live(s)` |
| `reader_preview` | `plugin_document` | `then q:=weft.quote_letter_write(viewer,p_quote)` | reader cannot preview production | `then null` |
| `revision_preview` | `document_close` | `and quote_id=target_id and issued_at is null` | order revision deletes pending previews | `and false` |
| `events` | `plugin_document` | `if p_mode in ('configure','verify','preview','issue','original')` | decisions recorded | `if false` |
| `original_bounds` | `plugin_documents` | Schema constraint or privilege | empty and oversize PDFs | `alter table weft.plugin_documents drop constraint plugin_documents_original_check` |
| `evidence_bounds` | `order_document_checks` | Schema constraint or privilege | array or oversize identifier map | `alter table weft.order_document_checks drop constraint order_document_checks_identifiers_check` |
| `decision_kind` | `plugin_document_events` | Schema constraint or privilege | invalid decision | `alter table weft.plugin_document_events drop constraint plugin_document_events_decision_check` |
| `order_fk` | `plugin_documents` | Schema constraint or privilege | missing quote | `alter table weft.plugin_documents drop constraint plugin_documents_company_id_quote_id_fkey` |
| `case_fk` | `order_document_checks` | Schema constraint or privilege | missing revision | `alter table weft.order_document_checks drop constraint order_document_checks_company_id_revision_id_fkey` |
| `unique_line` | `quote_shares_live` | Schema constraint or privilege | duplicate ordinary links | `drop index weft.quote_shares_live` |
| `order_role` | `plugin_documents` | Schema constraint or privilege | raw original reader | `grant select on weft.plugin_documents to weft_business` |
| `order_rls` | `plugin_documents` | Schema constraint or privilege | force tenant isolation on originals | `alter table weft.plugin_documents no force row level security` |
| `event_rls` | `plugin_document_events` | Schema constraint or privilege | force tenant isolation on events | `alter table weft.plugin_document_events no force row level security` |
| `check_rls` | `order_document_checks` | Schema constraint or privilege | force tenant isolation on tax cases | `alter table weft.order_document_checks no force row level security` |
| `source_people` | `document_context` | `weft.flow_person_ok(viewer,q.contact_id,x) is not true` | second person inaccessible during preview | `false` |
| `list_pending` | `plugin_document` | `and issued_at is not null and weft.document_readable` | pending preview hidden from list | `and weft.document_readable` |
| `available` | `plugin_document` | `and p.state='enabled' and not p.integrity_failed` | damaged plugin unavailable in settings | `and p.state='enabled'` |
| `sales_preview` | `document_context` | `or not weft.quote_sales_on()` | Sales off during preview | Remove |
| `sales_settings` | `plugin_document` | `not weft.record_web_owner(viewer) or not weft.quote_sales_on()` | Sales off during setup | `not weft.record_web_owner(viewer)` |
| `sales_fiscal` | `plugin_document` | `and weft.record_web_owner(viewer) and weft.quote_sales_on()` | Sales off during fiscal review | `and weft.record_web_owner(viewer)` |
| `settings_shape` | `plugin_document` | `jsonb_typeof(p_options) is distinct from 'object'` | settings must be an object | `false` |
| `settings_provider` | `plugin_document` | `and p.plugin_id=p_options->>'plugin'` | wrong provider with right generation | Remove |
| `values_shape` | `plugin_document` | `or jsonb_typeof(p_options->'values') is distinct from 'object'` | missing identifier object | Remove |
| `order_visibility` | `document_context` | `or weft.order_for(q.id,ord.id) is null` | inaccessible revision | Remove |
| `review_labels` | `plugin_document` | `and jsonb_typeof(ord.document_case->'labels')='array'` | missing review labels | Remove |
| `access_tree` | `document_access_changed` | `weft.purpose_tree(old.id)` | destination reassignment clears descendant previews | `array[old.id]` |
| `list_generation` | `plugin_document` | `and f.generation::text=config->>'generation'` | stale sheet absent in quote | Remove |
| `ordinary_issue` | `quote_share_issue` | `if weft.document_bound(q.id)` | ordinary direct action on bound quote | `if false` |
| `ordinary_open` | `quote_share_live` | `if weft.document_bound(q.id)` | ordinary share with matching fingerprint | `if false` |

## Constraints and shared checks

The executable rows above change installed function bodies or triggers. These additional checks cover schema constraints, shared authority and dispatch. The last column describes what to change for a manual regression check. It does not report an automated mutation run.

| Guard | Test | Manual change |
| --- | --- | --- |
| Company scope on checks, events and documents, forced row security and no direct business access | [Security inventory](../packages/core/test/db/security.db.test.ts) and [tool grants](../packages/core/test/db/tools.db.test.ts) | Remove the policy or grant table access |
| Full web person, action proof and team lock before a write | Tool writer check and [signature capability walk](../packages/core/test/db/quote-signature.db.test.ts) | Drop the full-person check or move the lock after a write |
| One current sheet per company, quote and line | Replacement confirmation and the other current line | Stop clearing the previous current flag or omit the line predicate |
| One live link per quote and line, including an ordinary null line | Concurrent confirmation and ordinary replacement in the letter tests | Drop the line from the index or permit duplicate ordinary links |
| One review per immutable revision | Reverify, then confirm the old preview | Reuse the old evidence identity |
| Company, revision and quote foreign keys | Migration and security inventory, current order fixture | Remove a company key from the relationship |
| Matching tax pack at revision creation | [Signed executable workshop](../packages/core/test/db/plugins.db.test.ts) and two-person case | Skip the case trigger or change its order relative to the tax snapshot |
| Quote, line and revision identity, ordering of purchase snapshots | Independent previews and changed order in the letter scenario | Include another line or use the oldest revision |
| Supplier input and output limits, plain text including Unicode line breaks | [Page validation](../packages/core/test/plugin-documents.test.ts) | Permit line or paragraph separators or an unapproved row |
| Ordinary letter fields, byte bounds, link token, lifetime, count and revocation | Letter suite including simultaneous opens and stale approvals | Skip the standard byte check or consume no open |
| Event decisions contain identifiers only | Decision list, export and original tests | Include PDF bytes or omit the issue event |
| Rights export uses the caller-visible merged tree | Two-person export and merged export in the plugin suite | Include every choice for a shared sheet |
| No matching provider, no document capability, no order, missing case or unsupported mode | Direct source refusals, empty settings and signed workshop | Continue without an installed capability or verified case |
| Access revocation follows contact relations, team roles, sites, provider and issuer | Authority savepoints and reassignment followed by restoration | Leave the asset live after revocation |
| No pending or live work, or an unrelated company, actor or generation | Ordinary letter suite, independent tenant and plugin lifecycle tests | Invalidate unrelated documents |
| New owner restriction closes previews and links while preserving originals | Restricted list and download, access change and replacement tests | Treat a replacement sheet as unrelated to its line |
| No active consent evidence on withdrawal | Generated two-person histories and signed workshop | Skip the fallback to the people on the evidence |
| Migration assumptions about the 0123 issue and 0107 export signatures | [Migration tests](../packages/core/test/db/migrations.db.test.ts), issue and export assertions | Change a replacement marker so installation fails |

The signed original uses the exact participant and sheet identities. A merge never transfers permission to read an original. Cleanup expands the destination to all merged descendants. Rights export uses the existing site-filtered tree. The preview, open and original paths also reject pending requests on descendants.

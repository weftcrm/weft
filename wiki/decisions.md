# Decisions

Technical decisions that are on `main`, with the date each one landed and the reason.

## Original ownership (0126_original_owner)

[Migration 0126](../packages/core/migrations/0126_original_owner.sql) separates uncertain ownership from the subject link. Open erasures close links in the same transaction. Queued work creates pending items. An unanswered whole-erasure review blocks reads even when an earlier item was kept. Keep restores assigned web access only. Automatic copies and exports exclude the original and the export requests review. A mail objection suppresses messages independently. A hold revokes access even after keep. Merge never transfers a historical declaration, and the survivor's erasure includes the absorbed contact's original. Whole-person erasure deletes the original with its sole subject unless the usual rights checks require a hold. Restoring an older copy replays the withdrawal and asks again.

A host proof follows the verified receipt subject. The receipt's foreign keys identify the proof and state within one company. Both records must belong to the same installation. The snapshot identifies the state resource, purpose field and proof reference. The reference must match the proof key. The state has one subject and the proof must include that subject. The subject must belong to the erasure tree and agree with any explicit owner.

The receipt ID binds the proof to the recorded session. The format and SHA-256 digest identify the JSON bytes, which the database verifies on write. The body must agree with the receipt on subject and responder and with the state on the erased purpose. A representative can answer without owning the proof. Role and majority describe the authority to answer. Text, version, answer, timestamp, channel, operator, site and message document the interaction. Service confirmation records delivery. None of these fields identifies a different proof or state. The state can change version and revocation status during withdrawal, so neither is an identity check. A proof with a parts declaration still follows its field rules. A company proof cannot use a flow's `person` block. Consent states already retain only the withdrawal metadata.

## Purpose erasure (0124_purpose_erasure)

**2026-12-23.** [Migration 0124](../packages/core/migrations/0124_purpose_erasure.sql) adds a versioned plugin declaration that says, per record type and purpose, whether the whole record, only listed parts or nothing is erased, and which person each part belongs to. Health withdrawal and a declared client's No enqueue a durable job in the same transaction as the decision. Each erasure takes its own declaration snapshot. The unit is one person, one purpose and one stored item, with one outcome: erased, kept with a reason, or review. Each item runs under its own savepoint, so one failure sends only that item to review. An erasure is done only when no item waits and every record type is accounted for. Parts of another or unknown person are held, never erased. A merge close keeps old data closed and opens owner review; only a direct No or a withdrawal erases automatically. The journal stays opaque: operation 6 stores a declaration id and operation 7 a snapshot id, and restore replays with that recorded declaration or stays closed. Quotes, orders, payments and signed sheets stay; protected sheet values become removed on request. One function, `weft.sheet_value_whose`, answers whose each sheet value is and for which purpose, and every path uses it: the immediate withdrawal, the sweep, the collection, the restore replay of operations 4, 7 and 8, and every reader of a sheet. On a sheet with owner rows or `payload.owners` (0121), the rows decide, not the declaration: exactly one row gives the person and purpose; two or more rows, or no row for a protected value, are unknown. An unknown value is not erased, no reader shows it, and its item goes to review; it never ends as done. Every reader of a sheet (the archive, a flow at opening and in print, a source sheet and so the plugin's input) also closes a value whose person and purpose wait for an erasure that is queued, running or waiting for the owner to say who withdrew, and a sheet saved before 0121 for its subject and linked people until the sweep: the stored value stays until the erasure, but nobody reads it meanwhile. The declaration decides only for sheets saved before 0121. A withdrawal erases at once only what surely belongs to the recorded withdrawer and is bound to that proof; with nobody known, nothing is erased at once. An owner row of the person and purpose is enough to collect a sheet, whatever its own purpose. Before done, the engine checks its own result: no open owner row of the person and purpose and no value of theirs still found through owner rows, otherwise review with reason `residue`. Erased values leave `payload.owners`; the saved output is emptied, as when a value is closed. Purpose files are erased without a restore window; ordinary contact files stay, with one reminder. History and undo lose protected values. One withdrawal record stays with only purpose, state, time and an opaque proof reference, so the consent answers revoked. Any write of the installed card that erases less needs owner acceptance in the same transaction: a trigger on `weft.plugins.manifest` checks it, so update, rollback, restore, a catalogue reinstall and direct SQL all pass through it. A consent state names exactly one person. On an older state bound to several people only the person named by the plugin context of the withdrawal is erased; operation 8 journals that person for restore. If the core cannot tell who withdrew, nobody is erased and each person goes to review with use stopped; the owner chooses the person by name. A queued erasure stops new use and new consent only for the same person, plugin and purpose; other plugins, purposes, the archive and manual flows go on. An owner acceptance of a weaker card is spent by that change, and rows of earlier transactions are removed. An owner ID counts as another person's only when that person is a live subject of the item; any other ID cannot be told apart. A record with no contact and no subject is collected when its value names the person.

**Reason:** The core cannot erase purpose data it cannot name. Existing plugins may install without a declaration. Erase-promising cards stay refused until the declaration is complete.

## Refused historical originals stay closed (0119_consent_history_closed)

**2026-12-22.** [Migration 0119](../packages/core/migrations/0119_consent_history_closed.sql) keeps declared originals readable only while the declaration is open, or after a yes on the card that asked about those old data, and only until the next no or withdrawal. `ended_by` cannot record that yes, because reconcile writes `ended_by` yes for any valid proof. The declaration stores `declared_yes_at` only when the answered ticket showed the declared card, and binds that moment to the receipt and respondent. The yes counts only while that respondent is still entitled. Majority is checked before any later answer. If the child turns 18, or the parent or guardian changes, the old originals close until the person entitled now says yes on a card about those old data. The server records the shown variant on the ticket. A later no, refusal, revocation or reconciliation to revoked clears that moment. An ordinary yes, a renewal, a parent or guardian yes on the ordinary card, or a manual proof never sets it. A merge or unmerge keeps the more cautious result for the whole tree, including contacts merged at any depth. A no, refusal or withdrawal anywhere in that tree clears every declared yes and closes every open declaration in the tree with `ended_by` `merged`, because the person did not answer that card. The close uses each open declaration's plugin and purpose, including a disabled, quarantined or retained plugin and a purpose no longer in the manifest. Separating the contacts does not restore the declared yes or reopen the declaration. A later declaration is refused when that merge tree, now or in the past, contains a no or a withdrawal for the purpose. A contact merged by mistake with somebody who refused keeps its old data closed after the separation. Person export includes the declared yes moment and the stored variant. Erasure removes both. A declaration already closed with a yes before this migration keeps `declared_yes_at` null, so those originals stay closed. Links already issued stay closed. Person export still includes the hidden historical originals. Erasure still finds them through the subject links. `client.hasDeclaredHistory(purpose)` returns `{ declaredYesAt, declarationOpen }` for display only. The declared card can also be shown to a parent, sole parent or guardian when the installed card provides `declaredParent`, `declaredSoleParent` or `declaredGuardian`. Without that text, the ordinary role card stays.

**Reason:** A later ordinary yes covers new data only. Plugin code must not infer reopening from the question text or from `consentStatus`. The plugin needs the declared-yes moment to see a withdrawal and a new yes between two reads.

## WhatsApp Business (0112_whatsapp)

**2026-12-22.** [Shared queues](../packages/core/migrations/0112_whatsapp.sql) are opt-in so existing mailboxes keep their recipient rules. Each WhatsApp line has its own queue. The original recipient stays in the history while current assignment or a claim determines who can reply. Sending requires a delegated line and checks for objections. Free-form replies require a customer message within 24 hours. Business-initiated messages require live consent evidence for the configured purpose.

The [channel](../packages/core/src/whatsapp.ts) verifies signed events before processing them. A send enters `uncertain` before the provider call. If the response is lost, a matching receipt can supply the provider message ID and reconcile delivery without sending a duplicate.

## Reviewed company knowledge (0111_knowledge)

**2026-12-22.** [PostgreSQL full-text search](../packages/core/migrations/0111_knowledge.sql) runs without AI or new extensions. Each source selects Italian or English. Search folds accents, matches inflections and normalizes measurements and codes. Ranking combines matching terms and proximity, with greater weight for titles.

Only explicitly published sources reach `weft.knowledge_public`. The separate `weft.knowledge_staff` entry point checks current access. Owners can review all sources. Other staff need both the specified role and site. Only owners can use `weft.knowledge_change`. Replacement or withdrawal invalidates prior revision references in the same transaction. The audit records identifiers, actor and operation without source text. There are no MCP tools.

The Linux app image includes `poppler-utils` and `util-linux`. The [PDF reader](../packages/core/src/knowledge/pdf.ts) runs `pdftotext` under `prlimit` to bound resource use. If the tools are absent or the document is a scan, enter text manually. There is no OCR.

## Meta Lead Ads (0110_meta_leads)

**2026-12-22.** The dedicated [Page webhook](../apps/web/app/api/connectors/meta/route.ts) at `/api/connectors/meta` verifies the signature over the raw body before the [plugin](../plugins/meta/src/leads.ts) reuses the bounded JSON parser. This keeps connector delegations unchanged. The worker checks live owner authority across all routed sites when claiming work and again before committing the response.

[Migration 0110](../packages/core/migrations/0110_meta_leads.sql) scopes `meta_apps`, `meta_forms`, `meta_requests` and `meta_quarantine` to the company. Signed malformed batches stay encrypted in quarantine for 30 days. Webhook delivery and recovery share a company-scoped lead ID digest. Erasure retains the digest so replay cannot recreate the request.

An eligible owner takes technical custody of new contacts awaiting assignment. Existing contacts keep their assignee. Intake sends no outbound messages, creates no consent and exposes no assistant MCP tools.

## One-touch consent (0109_consent_requests)

**2026-12-22 (#181).** [PostgreSQL](../packages/core/migrations/0109_consent_requests.sql) locks the contact and request and rechecks eligibility before consuming a ticket. Concurrent answers cannot both win. A new yes commits restricted proof, state and the exact UTF-8 JSON receipt bytes with their SHA-256 digest together. Downloads verify the original bytes, avoiding changes from reserializing JSON. A no revokes existing bindings for that purpose, including manual evidence, and stores a minimal refusal to suppress further prompts.

Only an owner with a second factor can declare an imported contact’s history. The audit records the reason. Plugins must opt in to internal display. A declaration never grants external access or supplies proof. A decision or withdrawal closes the declaration and preserves its history.

[Tablet handoff](../apps/web/app/consent/issue/route.ts) ends the operator session. The [screen](../apps/web/app/consent/screen.ts) clears five seconds after an answer and issues no review link, so the next user cannot revisit the choice. Agents have no consent tools.

## Surplus Intelligence (0108_ai_provider_events)

**2026-12-22.** The optional official `plugins/surplus` plugin (`com.weft.surplus`) binds approval to one catalog provider family and model. Owners must restrict the buyer key and remove priority and fallback keys. The [adapter](../plugins/surplus/src/provider.ts) accepts marketplace routing only, excluding BYOK routes. A fixed synthetic probe must succeed before activation.

[Structured health requests](../packages/core/src/ai/health.ts) default to off. They require separate owner approval, a closed schema and two current proofs per subject covering health processing and sharing with this provider. Withdrawal of either blocks the request.

[Weft](../packages/core/src/ai/surplus.ts) discards incomplete or mismatched replies and suspends the selection to prevent further use of an unverified route. [Migration 0108](../packages/core/migrations/0108_ai_provider_events.sql) records the suspension and creates owner bell notices in one transaction without storing request or response bodies in the notice.

## Personal data requests and offline revocation replay (0107_person_rights)

**2026-12-22.** [Migration 0107](../packages/core/migrations/0107_person_rights.sql) requires an assigned owner with a web session for export and permanent erasure. Assistants cannot perform either operation. Check current site access along merged paths so a merge cannot widen access. Audit facts identify the actor and outcome without copying personal content.

Shared originals and records, financial documents and plugin data can block erasure. [Records](../apps/web/app/records/page.tsx) lists open privacy reviews and affected modules. Withdrawal of health consent removes originals belonging to one subject and holds shared originals for review. It does not authorize erasing the entire contact.

[Recovery](../packages/core/src/restore.ts) uses `replicateRights` to append opaque journal entries to an external replica. Verify the snapshot independently against the live journal head. Run `replayRights` offline before reopening the restored system. Restore holds separately from completed erasures. If a backup still contains blockers, reopen review instead of deleting shared data.

Erasure removes local Calendar links and appointment history even on disconnected accounts. Rotating sync versions invalidates stale snapshots. Per-account event digests block reimport. Count known Google Calendar copies for manual removal, excluding linked private events and known deletions. Company-scoped SHA-256 mail suppression digests survive erasure so objections still apply. Unlinked quarantine expires independently because a sender address alone cannot establish identity.

The [inventory test](../packages/core/test/db/plugins.db.test.ts) requires a classification for every new relation in a Weft schema so new stores cannot silently escape review.

## Personal AI executor

**2026-12-22.** The [optional Compose project](../deploy/personal-ai/README.md) runs separately from Weft. Its gateway requires mutual TLS and a bearer key. No container needs the Docker socket. The executor reuses the existing [account schema](../packages/core/migrations/0103_personal_accounts.sql) through Weft and adds no migration.

Each provider has two sign-in containers separate from short operations, so a sign-in lasting up to 15 minutes leaves status and disconnect available. A company can occupy one slot per provider. The default limits across providers are two sign-ins per company and six per installation. Deploy Weft and the executor together because [connect](../packages/core/src/ai/personal.ts) requires an opaque company HMAC to enforce those limits.

Questions run in dedicated containers (`QUESTION_SLOTS` per program, default two). Each person can run one question across programs. The default 21 containers have a combined memory ceiling of 21 GiB. Other people can check status, test and disconnect while questions run. Status saves refreshed credentials with the original activity time so polling cannot prolong retention. Only Claude passes the [registry](../packages/core/src/ai/programs.ts) checks for the fixed probe. Claude also accepts questions. ChatGPT and Grok require a successful installation check before accepting questions. Gemini remains connection-only.

## Licence split by path

**2026-12-08.** The core and official plugins are AGPL-3.0-only, the three plugin packages are MIT, and `plugins/*/content` is CC0-1.0. [`license-policy.json`](../license-policy.json) sets the licence of every path, independently of package manifests, and must match [NOTICE](../NOTICE).

**Reason:** the core stays copyleft, while plugin authors get a kit, and templates and texts, that put no AGPL condition on their plugin. A path-based policy cannot be changed by editing one package manifest. See [Licences and plugins](../docs/licensing.md).

**2026-12-12.** The UCD extract is Unicode-3.0. The generated `view-characters.ts` is MIT AND Unicode-3.0 because MIT covers Weft’s code and the Unicode licence covers the UCD data used to derive the ranges.

## The licence gate bans broadly instead of parsing everything

**2026-12-08.** The gate rejects files with known stylesheet extensions in MIT paths. In the supported static forms, MIT code may not name a relative path that leaves MIT or CC0 folders, module targets must be static, and `import.meta.url`, `require.resolve` and similar forms are refused. Code built at run time (`eval`, `new Function`) is not analysed.

**Reason:** compilers accept stylesheet and loader forms that a scanner misses, so the gate refuses these instead of trying to parse them. Lifting the stylesheet ban needs a declared list of formats, a real tokenizer and tests that compile with the pinned build. The full rules are in the [licence check README](../tooling/license-check/README.md).

## Required test suites are defined in one place

**2026-12-08.** [`scripts/test-classes.mjs`](../scripts/test-classes.mjs) decides which files each suite runs, and required tests are named by file and full name.

**Reason:** a package must not be able to narrow a required suite and still pass CI. See [Testing](./testing.md).

## Database roles

**2026-12-08.** `weft_migrator` owns the database and applies migrations, `weft_runtime` is the app for sign-in, setup and password changes, and `weft_jobs` is what the `work` command connects as. None is a superuser or can bypass row-level security, and the runtime roles own nothing. `weft_jobs` has no privilege on the job tables; it calls the functions the migrations grant, and forced row-level security still binds those functions to the company of the transaction.

The runtime pool checks every new connection. It refuses an unexpected or switched role, elevated role attributes, role memberships, ownership, the right to create schemas, temporary tables or other objects, and a preset company context. In the current database it also compares grants on relations, columns and functions outside system schemas, and default privileges, with what the migrations grant. It does not enumerate every kind of PostgreSQL privilege. A connection as `weft_business` is refused by that pool.

**2026-12-09.** `weft_business` is the role the app uses for team data and for the Settings lockout reads, unlocks and threshold changes (`WEFT_BUSINESS_DATABASE_URL`, `BUSINESS_ROLE`). It is not a superuser, cannot bypass row-level security, owns nothing and has no direct table grant on Weft's schemas, including the sign-in tables. The connection check does not list privileges on system catalogs. It may execute `weft.prove_session(text)`, `weft.my_bundles()`, `weft.team_members()`, `weft.sites_for()`, `weft.roles_for()`, the four `weft.team_*` changes, `weft.manages_lockout()`, `weft.locked_accounts_for()`, `weft.lockout_settings_for()`, `weft.unlock_person_account()`, `weft.change_person_lockout_settings()`, `weft.team_access()`, `weft.role_second_factor()`, `weft.team_reset_second_factor`, `weft.team_deactivate_person`, `weft.team_reactivate_person`, `weft.team_set_role_second_factor` (all S11), and `weft.admit_person_action`, `weft.open_person_attempt`, `weft.touch_person_attempt`, `weft.finish_person_call` and `weft.fail_person_call`. It may not call the system attempt and log functions. `weft_runtime` receives none of those grants, except its own grant on `weft.session_standing(text)` (S11), which only says what a session is now (full, restricted or nothing) and proves nothing. It also loses `SELECT` and `INSERT` on `weft.sites` and `UPDATE` of `name`. `weft_jobs` loses `SELECT` on `weft.sites`.

**Reason:** The app uses a role without RLS bypass. The pool rejects connections with privileges outside the runtime role's expected grants and attributes. A misconfigured server must be refused, not trusted or silently repaired. The role that can read session tokens must not also be the role that proves a person and reads masked rows. See [`packages/core`](../packages/core/README.md).

## Forced row-level security with a transaction-local company context

**2026-12-08.** `weft.companies`, `weft.sites`, `weft.install_codes`, the two action log tables, and the six tables of slice S04 (`weft.outbox`, `weft.jobs`, `weft.pings`, `weft.schedules`, `weft.external_effects`, `weft.action_attempts`) have row-level security enabled and forced. Slice S10 adds the same on `weft.roles`, `weft.role_grants`, `weft.user_roles`, `weft.user_sites`, `weft.record_shares`, `weft.session_proofs` and `weft.team_effects`. The catalog in `weft_meta` is not tenant data and is not in that list. The sign-in tables do not; see below. The tenant key is `id` in `companies`, the tenant root, and `company_id` elsewhere. [`withCompany()`](../packages/core/src/context.ts) sets the company for one transaction, clears it at session scope afterwards, and discards a pooled connection that already holds one. [`holdConnection()`](../packages/core/src/context.ts) does the same set and clear on a connection it keeps; effect delivery uses that. See [`packages/core`](../packages/core/README.md).

**Reason:** forced policies bind the table owner too. A transaction-local setting ends with the transaction, so it cannot reach the next user of a pooled connection. Without a context, no row matches.

## Own migration runner with checksums

**2026-12-08.** Plain SQL files, applied in order as `weft_migrator` under an advisory lock, one transaction each, recorded with their SHA-256. An edited or unknown applied migration is refused. See [`migrate.ts`](../packages/core/src/migrate.ts).

**Reason:** those rules are the whole requirement and the database driver is already a dependency. A migration library would bring its own bookkeeping and locking to verify.

## Translation catalogs and a language switch that needs no JavaScript

**2026-12-08.** The app shell, the screens of slice S02 and the `/stato` status page take their texts from typed catalogs. `en.json` is the source and `it.json` translates every key. A request uses the language picked in Settings (a cookie), else the browser's, else English. The switch is a form that calls a server action, which accepts only supported languages.

**Reason:** typed keys turn a missing translation into a compile error. A server action behind a plain form works with or without client scripts, so the cookie can be HTTP-only. See [Interface languages](../apps/web/i18n/README.md).

## Plugin views are declarative and parsed fail-closed

**2026-12-08.** A view is data made of building blocks (button, list, field). On `main` there are the schema, the parser and the core's rendering of its own blocks in Contacts, Agenda and Settings. [`parseBlock`](../packages/plugin-ui/src/parse.ts) refuses the whole block on any unknown component or property, accessor or wrong type. Loading views from plugins and showing them in slots is planned (slice S27).

**Reason:** a plugin must not be able to inject markup, script or style, or change how the core looks and behaves. See [`packages/plugin-ui`](../packages/plugin-ui/README.md).

## Actions are registered, denied by default and declare their undo

**2026-12-08.** Each action is declared once, with an id, a version, a target kind, who may run it and how it is undone (an inverse action, or none with a reason). Registration fails without the undo declaration. A call is allowed only if the code registry and the database registry both admit it. Named system components can act. A person can act when the transaction proved that person's session and one of their bundles covers the call on its target. The installer issues the one-time install code and creates the first owner; a trigger on that use assigns the owner role inside the installer's pending `core.owner.created` attempt. Running inverses is planned (slice S19).

**Reason:** an action nobody declared must not run, and whether it can be undone has to be settled when it is written. See [`packages/core`](../packages/core/README.md).

## One bundle covers a request

**2026-12-09.** `weft.grant_covers()` allows a request only when one row of `weft.role_grants` matches the resource and the operation, contains every asked field, and matches the row's scope (`all`, `site` or `own`). `weft.audit_admitted()` uses that check only for a user actor. See [`0011_grants.sql`](../packages/core/migrations/0011_grants.sql). A masked team read uses `weft.visible_fields()`, which collects each field from every read bundle whose own scope matches the row. A field is not taken from a bundle that does not match that row. `own` is the assignee, or a row in `weft.record_shares`. The creator is not enough. A bundle with an empty, repeated or unknown field is refused by a trigger. `weft.team_members()` omits a person when that field list is empty. An otherwise valid person call without a pool is denied with reason `database`. Checks can deny it first as `malformed`, `unregistered`, `target` or `actor`. For an otherwise valid person call with a pool, `authorize()` proves the session and asks the database. A system call goes to `weft.admit_action` without that proof. See [`audit.ts`](../packages/core/src/audit.ts).

**Reason:** a write must not join the fields of one bundle to the scope of another. A masked team read still shows every field it returns whose own bundle matches the row. The check has to run where the row leaves the database.

**Limits:** the composition example runs on a fixture. Since S14 the contact resource is a table, `weft.contacts`, masked through these functions (see below); every later business table has to do the same. Settings edits role and site assignments, and (S11) whether a role other than `owner` requires the second factor; the `owner` role always requires it and cannot be switched off. Role definitions and bundles have no editor.

## The person is the proved session

**2026-12-09.** `weft.prove_session(token)` accepts a token that is a full session now: not expired, not deactivated, full under the S11 rule (past the second factor of an enrolled person, or no second factor needed), and at the person's current credential version, in a company that exists for the transaction. It stores that person and the session id (not the token) on `weft.session_proofs` for `pg_current_xact_id()` only. Within one company, a transaction proves one person. A repeated proof of that person returns the stored person and keeps the original session id. It does not prune. A new proof deletes visible rows in that company whose transaction id is older than the snapshot's oldest active transaction, and skips locked rows. A proof for another company is not visible under the tenant policy. Reads and team changes take the acting person from the proved session. Since S11 each read (`my_bundles`, `team_members`, `sites_for`, `roles_for`, the lockout reads) checks again, through `weft.require_full_person()`, that the session is still a full one, so a person deactivated or newly required to enrol is refused at once. Team changes can take a separate target person id. `weft.audit_admitted()` admits a user actor only when the proof names that person. Under the team lock the database checks the session, then finds and re-admits the pending attempt, then inserts the receipt, and only then applies the change. Successful completion checks the session again. A failed fact does not.

**Reason:** a caller who can pass a person id can read or act as someone else. Rechecking the session prevents a stale proof from authorizing a team write after sign-out.

**Limits:** `weft_runtime` can still read session tokens. It cannot call `weft.prove_session`. `weft_business` can prove only a token it is given. It cannot select the session table. Unlock and the lockout thresholds no longer use an owner check by the runtime role: they need a role grant (unlock: one bundle covering `update` of `user.lock` for that account; thresholds: one bundle covering `update` of `company.lockout`, from a proved full session) and run as `weft_business`, which cannot read those tokens. The runtime role cannot call `weft.unlock_account` or `weft.change_lockout_settings`.

## A team change and its log entry commit together

**2026-12-09.** `weft.team_create_site`, `weft.team_create_person`, `weft.team_set_roles` and `weft.team_set_sites` take the call id. Each takes the team advisory lock, checks the session, finds that person's pending attempt, admits the call again, and inserts one `weft.team_effects` receipt before the write. Role and site assignment then store the previous set on that receipt. Creating a site or a person leaves it null and keeps no fact body. A successful team fact needs a matching unrecorded receipt. For assignments the body is an object with the previous set under `previous`. Creation has no body. The writer then marks the receipt recorded and clears the stored set. See [`0011_grants.sql`](../packages/core/migrations/0011_grants.sql). A change refuses a call that already has a fact. A deferred trigger refuses a receipt that is not recorded, or whose attempt is still open. `team_set_roles` refuses to leave the company with no owner, and (S11) with no active owner who has the second factor. `weft.record_action()` records system calls. The business role finishes or fails a person's call through `weft.finish_person_call` or `weft.fail_person_call`. The worker recovers a person's expired lease through internal helpers; the runtime role cannot touch, close or reconcile a person's attempt.

**Reason:** a change without its fact, or a fact without its change, must not remain. Two team writes at once must not each pass a check that the other then invalidates.

## Handlers run only declared statements

**2026-12-08.** A handler does not get the database connection. It runs, by name and with bound values, the data statements its definition declares. The registry owns the transaction and its company context.

**Reason:** a handler must not be able to end the transaction that keeps its effect and its log entry together, or send SQL built at run time.

## An append-only action log, written through database functions

**2026-12-08.** Runtime roles have no privilege on the log tables. A system call reaches a fact through `weft.record_action()`, which refuses an actor that is not `system`. A person's succeeded fact is `weft.finish_person_call()`. A person's failed fact from the process that holds the lease is `weft.fail_person_call()`. It needs no session. Since 2026-12-09 it requires the identifier of the process that opened the call (the attempt keeps its SHA-256 as `owner_check`) and, while the call is pending, that process must hold the lease. The identifier must match even after the call is closed; the lease check applies only while it is pending. A valid identifier that does not match gets 42501, including for an attempt opened before migration 0012 ran on that database, which has no digest. A malformed identifier gets 22023. Both may be executed by `weft_business`. `weft.reconcile_action_attempt()` (runtime; it ignores the lease and refuses a person's attempt) and `weft.reconcile_expired_attempts()` (jobs) both call `weft.reconcile_attempt_row()` inside the transaction's company. An eligible pending attempt is recorded as failed through `weft.write_action_fact()` for that attempt's actor; the jobs function does this for a person's expired lease too. An attempt that is already reconciled returns its existing outcome and writes nothing, once the checks that apply to the caller have passed. The app calls the runtime function only for a system call whose failure recording is exhausted. The schema owner can also insert directly, within the company of its transaction. An allowed call that succeeds is committed together with its entry. For one that fails, the core tries to record it as failed, but this is not guaranteed (see the limits below). An initial denial, before the attempt commits, leaves no fact. A later refusal can leave a failed fact once that attempt has committed. No Weft role can update, delete or truncate entries. Each entry is marked to be kept for 12 months; the deletion job is planned (slice S19). A stored body, where an action keeps one, becomes invisible when it expires.

**Reason:** the log must not depend on application code writing it correctly, or be rewritten by the app.

**Limits:**

- A crash before the pending attempt commits leaves no row and no fact. After that commit, the call can still be reported as unknown: recovery is bounded, and the last reconcile is not guaranteed, even when the effect already committed. See [`audit.ts`](../packages/core/src/audit.ts).
- One jobs pass reconciles at most 100 expired attempts and skips a row another transaction holds ([`0006_jobs.sql`](../packages/core/migrations/0006_jobs.sql)). Until a pass writes the fact, the log can have none.
- The schema owner and a superuser are outside this protection: they can change or bypass it.
- Other code holding a runtime connection can call `weft.record_action()` for an admitted system action, and `weft.reconcile_action_attempt()` for a system attempt in the transaction's company. A person's attempt is refused.

## The sign-in tables have no row-level security

**2026-12-08.** `weft_auth` holds `users`, `accounts`, `sessions` and `verifications` for Better Auth 1.7.31, email and password, the second-factor tables `two_factors` and `recovery_codes` (slice S07), and `password_resets` (slice S08). Slice S09 adds `sign_in_failures`, `account_locks`, `lockout_settings`, `reset_request_events` and `audited_writes`. None of these tables has row-level security. `users.email` is unique in the database. `users.credential_version` starts at 1 and rises when a reset completes, when the person changes the password in Settings, and (S11) when the owner resets their second factor, deactivates them or reactivates them. `sessions.credential_version` is the person's version when the session is written; a trigger refuses a different value, and refuses a later change of that column. `password_resets` stores the SHA-256 of the token, not the token. `weft.install_codes` stays in the tenant schema, with forced row-level security, and stores only the SHA-256 of the install code.

**Reason:** a session is read before any company context exists, so a tenant policy cannot decide it. The tables hold no company business data, and one database serves one company. The runtime role can read and insert users and accounts, update `users.two_factor_enabled` and `users.updated_at`, and can read, insert, update and delete sessions. It can insert a sealed TOTP secret and recovery-code hashes, and can update only the last accepted step, the failed-attempt count, the lock time and when a recovery code was used. It cannot change or delete a secret or a hash. It can select `password_resets` and update only `used_at` and `revoked_at`. It can update `users.credential_version`, `accounts.password` and `accounts.updated_at`. It does not insert a reset row: `weft_jobs` issues one through `weft.issue_password_reset()`. It can select `lockout_settings` and `account_locks`. It cannot insert, update or delete those rows, and it has no privilege on `sign_in_failures`, `reset_request_events` or `audited_writes`. It counts a failure, and queues a budgeted reset request only by calling `weft.record_sign_in_failure`, `weft.record_secret_failure` and `weft.request_password_reset`. It cannot unlock an account or change the thresholds: `weft.unlock_account` and `weft.change_lockout_settings` are revoked from it. It has no privilege on `verifications`: that table exists so startup can see it, while its routes stay closed. `weft_business` has no privilege on any of these tables. It proves a session only by passing the token to `weft.prove_session()`, which reads `weft_auth.sessions` as the function owner. `weft.session_proofs` is in `weft`, with forced row-level security, and stores the session id, not the token.

## A restricted session is refused unless a rule allows it

**2026-12-08.** A session is restricted when it has not passed the second factor (`sessions.second_factor_at` is empty) and a second factor is needed (see 2026-12-09 below). [`access.ts`](../apps/web/lib/access.ts) allows that session only to read `/two-factor` (`GET` and `HEAD`), to `POST` `/two-factor/enrol`, `/two-factor/verify` and `/two-factor/recover`, to `POST` `/sign-out`, and to `POST` `/api/auth/sign-out`. It allows no server action. On an app path, a method other than `GET`, `HEAD` or `POST` answers 405. Every other page answers 403. A sign-in route that is not listed answers 404. If the session cannot be checked, the request answers 503. `second_factor_at` is set only when the session opens after a second-factor step, and a trigger refuses a later change.

**Reason:** a password alone must not reach the app when a second factor is needed. Enrolment, a TOTP code or a recovery code opens a session that passed the second factor: when the step succeeds, it opens a new session and deletes the one it came from (the session is rotated, never upgraded in place). A session is also full without that step when no second factor is needed. Denial is the default. An allowed route is an explicit exception, applied in the proxy and again in each server action and in the sign-in routes.

**2026-12-09.** Slice S11 changes who is restricted. A session is full iff it passed the second factor of an enrolled person, or no second factor is needed. A second factor is needed iff the person is enrolled, or a role of theirs has `weft.roles.second_factor_required`, or the first factor is not a password (`weft_auth.sessions.first_factor`). A password alone therefore gives a full session to a person no role requires it of and who has not enrolled. `weft.session_standing(token)` decides full, restricted or nothing on every request, and the proxy and the server actions use it. It shares one predicate, `weft.session_full()`, with `prove_session`, `require_open_session` and `require_full_person`, so the rule is the same everywhere. Each call still reads the database at its own moment: after a concurrent change (a role requirement, a deactivation, an enrolment) two re-checks can see different states, and the later one decides. The proxy queries the database for every request that carries a recognised session, rather than trusting a value kept in the cookie. Deactivating a person (`core.person.deactivated@1`) closes every session and revokes open reset links; sign-in then answers as for a wrong password and counts for nobody. Reactivating (`core.person.reactivated@1`) only clears the deactivation and raises the credential version: it closes and revokes nothing. Reset, deactivation and a change of role assignments (`team_set_roles`) refuse to leave the company without an active owner who has the second factor, and nobody can reset or deactivate themselves. The owner's reset (`core.person.second_factor_reset@1`) removes the authenticator and recovery codes and closes that person's sessions.

**Reason:** a role requirement or a deactivation made by the owner must apply to a session that is already open, so the answer is read from the database at each request and not stored when the session opens. A company must never lose its last owner who can use the second factor.

## A plugin card is refused as a whole

**2026-12-12.** S25 uses the public plan's row and the manifest and SDK contracts already in the repository. The detailed phase 2 design referenced as §I is outside the public repository. Where the public plan leaves the contract open, we kept the smaller surface:

- The closed registry in [`names.ts`](../packages/plugin-manifest/src/names.ts) reserves the four Sales capabilities and `tax.regime` from the plan. Bottega remains a consumer. Plugin releases are numeric triples. A two-comparator engine or capability selector gives an increasing lower and upper bound with a possible release between them. The plugin ID is syntactically reverse DNS, including country suffixes. The publisher is a self-declared value. Publisher authentication and name collisions between different installed plugins belong to admission.
- Only Weft defines actions, emitted events, record types and line kinds under `core.`. A card may refer to core resources, subscribe to core events and list core action calls. A view or field selector must name a line kind declared by the card. Search needs a read grant or a declared record type.
- The maintainer chose to allow `*` in all five schedule fields because a schedule grants no access. The card refuses simultaneous restrictions on day of month and day of week, and impossible dates. The daily fixture is again `0 16 * * *`. The time zone is `site` or an identifier from the pinned [IANA tzdata 2026f](https://data.iana.org/time-zones/tzdb-2026f/) snapshot in [`time-zones.ts`](../packages/plugin-manifest/src/time-zones.ts). The schema preserves both current names and backward links across Node upgrades.
- Connector URLs are HTTPS origins with dotted DNS names and ports 1–65535, or `configured-at-install`. The literal absolute path is appended by string concatenation to the origin. Each segment must be nonempty and cannot traverse upward. Manifest validation is syntactic. DNS names under services such as `nip.io` or suffixes such as `.lan` can resolve to private addresses. An ASCII punycode label can resemble another name when decoded, so the summary keeps the ASCII declaration. The later broker makes the authoritative runtime egress decision after address resolution and rechecks redirects.
- [`checkManifest`](../packages/plugin-manifest/src/validate.ts) shares the JSON Schema's shape and checks relationships within a card. One resource and operation gets one grant, and each named field stands on its own. An action's declared risk must cover every effect. The order sets a minimum, with unclassified external effects at the highest level. A single risk label cannot express mixed effects. The summary keeps every effect next to its action, and confirmation based on the complete effect set belongs to the later host. The bilingual summary distinguishes declared risks, exact field grants and versioned calls. Only calls under `core.` get a core label. It also explains declarative views and line kinds. It identifies the publisher as a declaration.
- The CLI accepts one UTF-8 JSON file, at most 128 KiB and eight containers deep. Linux walks open directory descriptors and macOS uses the kernel flag that refuses all symlinks. Parent traversal is refused. Safe error codes distinguish the underlying file problems.
- The SDK uses the existing read, create, update and action calls with an explicit token and caller-supplied transport. A create leaves record identity to the core, while an update identifies the existing record. Delete remains a card permission for the future host. The wire is plain JSON with size and depth limits. The deadline rejects the call and signals the transport, which controls cancellation. The in-process harness is exported only through `@weft/plugin-sdk/testing`. With a card present, it gates the exact resource, operation and fields or the listed action reference before the fake core handler runs. A supplied handler implements the fake reply. The live core still decides action target authorization and the person's rights.

**Reason:** every boundary needs the same meaning for a declared field, permission or capability. A valid card is the input to later admission, and its explanation makes its claims visible before that step.

## A job lease is committed before the handler

**2026-12-08.** `weft.claim_job()` takes one queued job with `FOR UPDATE SKIP LOCKED` and stores the owner and the expiry. That claim commits before the handler runs. `weft.finish_job()` completes it only for that claim's attempt count, and only while the lease is still in the future, so an earlier claim of the same owner cannot finish a later one, and a lease of 0 seconds cannot be finished. `weft.sweep_jobs()` queues an expired lease again, or marks the job `dead` after 5 claims. `runOnce()` does one bounded pass and may claim or finish nothing; finish is refused once the lease has expired. Only `core.ping` is recorded in `weft.pings`. A pass can stop after the claim. `core.ping` and the password-reset job have handlers. When it finishes a kind with no handler, that finish is failed (`no handler`). `runWorker()` repeats the pass until the process is stopped. Nothing in the app starts it. The command needs `WEFT_JOBS_DATABASE_URL`, `WEFT_COMPANY_ID`, the five SMTP settings and `WEFT_AUTH_SECRET` (at least 32 characters). A missing jobs URL or company id stops the start. A missing SMTP setting, one whose format is refused, a secret shorter than 32 characters, or an allow-list entry that is not a bare address stops it too, and that message names the setting, not its value. The user and the password are kept without being checked against the server. When the pool opens the connection it checks the role. A company id that is not a uuid fails with that fact, not with the setting name. `WEFT_MAIL_ALLOWLIST` may be absent: then every send is refused, and the command still starts. See [`packages/core`](../packages/core/README.md).

**Reason:** a handler that runs before its claim is durable can finish work the database does not know it owns, and a reused owner must not finish a later lease. One ping row per job stops a restart from recording the ping twice.

## An effect is marked sending before the provider, and unknown is not sent again

**2026-12-08.** `deliverOneEffect()` commits `sending`, with a lease, a claim token and the effect key as the idempotency key, before the provider is called. The same connection then locks the effect. The sweep can mark an expired `sending` row `unknown`. The delivery can mark its own claim `unknown` without waiting for the lease to expire. `unknown` is not claimed again. `failed` is what the adapter returns as failed. The adapter only prepares the request. This process checks the deadline again immediately before it calls the prepared start once. That check is local. A pause of the process is outside it, and the check does not decide when a provider accepts a request that has already started. The start receives the window, which has the signal and the deadline. The SMTP driver is called with the signal only. A delivery can still end `failed` or `unknown`. Resolving `unknown` with the provider is not this slice. `work --once` delivers pending effects after the pass, except with `--stop-after-claim`, which delivers none. The repeating worker still delivers after each pass when that flag is set, because it is given the adapter. One pass claims at most 20 effects. Nothing in the app starts the command.

**Reason:** a crash after the provider was called must not send the same effect again. The committed `sending` row is the record that a call may already have left. A later slice has to decide what `unknown` means with the provider.

## A schedule fires on absolute time and jumps a miss in one step

**2026-12-08.** `weft.fire_schedules()` runs in the jobs pass. A next run inside the grace enqueues one event. A next run older than the grace is a miss: `run_once_on_resume` enqueues one, `skip` enqueues none. A repeating schedule then jumps, in one step, to the first slot strictly after the clock of that poll. A one-shot schedule becomes `done`. `tz` is stored and is not used to fold local time. That folding is slice S18. A non-finite next run is refused. Paused schedules do not fire.

**Reason:** a long outage must not enqueue one job per missed tick, and must not leave the next run in the past.

## The second factor is Weft's own actions

**2026-12-08.** TOTP and the 10 recovery codes are not the sign-in library's two-factor plugin. `enrolTwoFactor()`, `verifyTotpCode()` and `useRecoveryCode()` can refuse before any action. A successful step runs `core.two_factor.enrolled`, `core.two_factor.verified` or `core.two_factor.recovery_used`, as the system component `sign_in`. A wrong code of an enrolled app runs `core.two_factor.code_refused` when the check reaches the code. A wrong code for a valid enrolment ticket runs `core.two_factor.enrolment_refused`. `weft.record_secret_failure()` locks that session, then the person's row. With both locks held, the session must belong to the person and be unexpired. A wrong current password also needs a second factor within 15 minutes. An enrolment code needs a session that has not passed the second factor. Otherwise the function raises and counts nothing. When those checks pass, and the account is not locked, the failure can count. Enrolment refuses a bad ticket or a locked account before that. The five-code lock of an enrolled app stays separate and is not counted there. The TOTP secret is sealed with AES-256-GCM under a key derived from `WEFT_AUTH_SECRET` and bound to the person. Recovery codes are kept only as SHA-256, also bound to the person. `last_step` refuses a step already accepted; the same six digits can match a later step. Five consecutive wrong verifications, on an enrolled account and a session that is still open, lock the app code; a success resets the count. A missing or used recovery code leaves no fact. Two requests at once can leave one failed fact. See [`two-factor.ts`](../packages/core/src/two-factor.ts). None of these actions can be undone. Changing the sign-in secret makes stored secrets unreadable. The owner's reset (S11) is the only way to remove a second factor.

**Reason:** every change has to leave a fact, the attempt count has to live in the database, and the new session has to commit in the same transaction as the step. A secret or a recovery code must not be readable from the database or from the action log.

## A password reset stores only the hash of its token

**2026-12-08.** A valid address follows the same queue path whether or not an account exists. An invalid address is refused before that. The page can still show that the request was sent when the queue write fails. A successful write stores the SHA-256 of the normalized address, the language and the reset-page URL, not the address. It does not read the accounts. The later mail effect carries the address in clear as the recipient. The live request is `core.password_reset.requested@2`. Version 1 stays registered for facts that name it, and the app no longer calls it. A request over the address budget is still queued, with a denied verdict. The budget uses the failure threshold and the window, not the lock duration, and it counts only admitted requests. The worker validates the job claim and the request age first. It then requires an admitted verdict when the request was queued at or after `lockout_settings.budget_since`. A request queued earlier, with no verdict, can still qualify. It requires a credential account that already existed when the request was queued, drops a request overtaken by an address or credential change, and checks the 30-minute age again under the user lock. When it does issue one, it does so through `weft.issue_password_reset()`. The database keeps the SHA-256 of the token. The token is derived from the link id and `WEFT_AUTH_SECRET`, and the link puts it in the URL fragment. The reset page moves it into the form. Completing a reset spends the link, sets the new password hash, raises `users.credential_version`, revokes other open links and closes that person's sessions, in one action. A session is written only with the person's current version, so a reset closes what a concurrent sign-in could still open. Completing a reset does not lift an account lock. The second factor is unchanged. See [`password-reset.ts`](../packages/core/src/password-reset.ts).

**Reason:** the public answer must not show whether the address has an account, and the token must not sit in the database or in a request the browser sends on its own.

## Failed checks are counted in PostgreSQL

**2026-12-09.** By default, five counted failures within 15 minutes lock an account for 15 minutes. A wrong sign-in password for the current credential holder, a wrong current password in Settings, and a wrong enrolment code can count. An unknown address, a sign-in whose credential snapshot no longer matches, and an attempt while the account is locked add no failure row. A counted failure is stored with `clock_timestamp()` after that person's row is locked. The failure that reaches the limit writes `weft_auth.account_locks`, deletes that person's failure rows, including the new one, and appends one mail effect, in the same transaction. A person acts in their own name with a proved full session and the required grant: one bundle covering `update` of `user.lock` for that account to unlock it, and to set 3 to 10 failures and 5 to 60 minutes for the window and the lock when one bundle covers `update` of `company.lockout`. The ready role `owner` has both grants, existing companies included. The actions `core.account.unlocked@2` and `core.lockout.settings_changed@2` run in that person's own name on the business pool, through `weft.unlock_person_account()` and `weft.change_person_lockout_settings()`. A person refused before the attempt commits leaves no fact; a later refusal can still leave a failed fact. Version 1 stays registered for facts that name it: [`0012_grants_followup.sql`](../packages/core/migrations/0012_grants_followup.sql) admits no new @1 call, but a pending @1 attempt can still be recorded as failed. `weft.require_company_owner()` refuses every call. The database checks that session again after it waits for the row it changes. Check constraints enforce the bounds. Failure counting and a reset request each delete up to 100 rows at least 60 minutes old from the failure table, the reset-verdict table, and the audit receipts whose attempt is not still pending. Opening a password session, setting a lock, or lifting one deletes that account's failure rows with no age limit. Old rows can remain while the database is idle, and a bounded cleanup can leave some behind. Only rows inside the window are counted. The lock notice is a mail effect. The `work` process attempts delivery only for an allow-listed recipient. In Settings, a password change needs the current password and an open session that passed the second factor within 15 minutes. The action checks the session again under its locks. Success raises `users.credential_version`, revokes open reset links and closes every session of that person. See [`lockout.ts`](../packages/core/src/lockout.ts) and [`0009_lockout.sql`](../packages/core/migrations/0009_lockout.sql).

**Reason:** the window has to be the same for every process and has to survive a restart. Two failures at once have to lock the account once.

**Limits:** Weft sends the same SQL sequence for an unknown address, a wrong password, or an account already locked when the pre-check runs. A lock that commits after that pre-check can be caught at the session insert instead. Inside PostgreSQL, an active lock returns before an insert, and a null person inserts nothing. The sign-in library's own queries can still differ. Durations are not equalized. Completing a password reset does not lift a lock. The runtime role can read session tokens, but it can no longer unlock an account or change the thresholds. Those need a role grant and run as `weft_business`, which cannot read those tokens.

## One admitted call allows one lockout write

**2026-12-09.** `weft.record_sign_in_failure`, `weft.record_secret_failure`, `weft.unlock_account`, `weft.change_lockout_settings` and `weft.request_password_reset` are `SECURITY DEFINER`. Each takes the call id. [`0012_grants_followup.sql`](../packages/core/migrations/0012_grants_followup.sql) revokes `weft.unlock_account` and `weft.change_lockout_settings` from `weft_runtime`, which keeps `weft.request_password_reset`. The person functions that replace them for `weft_business` take the call id too, and an `@2` success is accepted only when the same transaction made the lockout change. The threshold-change fact must also keep the body the database recorded; an unlock fact has no body. `weft.team_members()` lists `lock` in `hidden` for a returned member whose `lock` field the viewer has no read bundle for; it returns no lock value. `weft_auth.bind_audited_write()` locks the attempt by id and company, then checks the locked row. It must still be pending, match the action and target, and have a lease expiry still after `clock_timestamp()`. It then inserts one row in `weft_auth.audited_writes`. A second write for the same call is refused. The receipt keeps the top-level transaction id from when the write is bound, when the fact is inserted, and when the attempt moves from pending to reconciled. A deferred check accepts the commit only when those three marks are the committing transaction, the fact succeeded for the same actor, channel, action and target, and the attempt is reconciled. A fact and a close written in a released savepoint still match. A savepoint that rolls back leaves no mark. A fact from another transaction does not set one.

**Reason:** a lockout change must not commit without its fact, and one call must not write twice.

## A locked account answers like a wrong password

**2026-12-09.** A locked account normally receives `401 INVALID_EMAIL_OR_PASSWORD` on the email sign-in endpoint, the same answer as a wrong password. If the hook already saw the lock, it refuses before the session insert. If the insert still runs while the lock is active, `sessions_account_lock` raises SQLSTATE `WFL01`, and the pool maps that code to the same answer. No session opens. If the lock cannot be read, or the refusal cannot be recorded, sign-in does not succeed. A password session that opens deletes that person's failure rows. Changing the password and enrolling are refused while the account is locked. The lock leaves existing sessions open. A person who is already enrolled can still verify a TOTP code or use a recovery code from a session opened before the lock. Enrolment from that session is refused.

**Reason:** a lock must not tell the caller that the password was right.

## Mail has one SMTP driver and an exact allow-list

**2026-12-08.** [`smtp.ts`](../packages/core/src/mail/smtp.ts) is the only mail driver. Settings come only from the environment: `WEFT_SMTP_HOST`, `WEFT_SMTP_PORT`, `WEFT_SMTP_USER`, `WEFT_SMTP_PASSWORD`, `WEFT_SMTP_FROM`, `WEFT_MAIL_ALLOWLIST` and `WEFT_AUTH_SECRET`. The allow-list is exact bare addresses. A recipient that is not on it is refused before any connection, and an empty list refuses every send. The worker still starts when the list is missing or empty. An empty `WEFT_SMTP_PASSWORD`, or no `WEFT_SMTP_` setting, leaves mail off and the worker still starts. When any SMTP setting is present and the password is not empty, it does not start if a required SMTP setting is missing or `WEFT_AUTH_SECRET` is shorter than 32 characters.

**Reason:** a send must not leave for an address the operator did not name, and the process must not start when it cannot build a reset link.

## Public documentation lives in the repository and ships with each change

**2026-12-09.** Every pull request that adds or changes something a user, an administrator or a plugin developer can see also adds or updates its page under `docs/site/content/docs/` and its line in `docs/site/content/llms.txt`. English is the source; the Italian translation comes later. Pages describe only what is merged on `main`. `docs/site/content/docs/agents/` is reserved for the pages for AI agents and external apps. Once MCP exists, every pull request that adds or changes an action also documents it there for agents (what the tool does, its inputs, the permissions it needs, whether it asks for confirmation) and keeps `llms.txt` current. The site build comes in its own pull request. See the [public documentation README](../docs/site/README.md) and [CONTRIBUTING](../CONTRIBUTING.md).

## One copy of better-call

**2026-12-13.** The app and Better Auth share one copy of `better-call` 1.4.9. [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) overrides `better-call` to `1.4.9`. [`apps/web`](../apps/web/package.json) depends on `better-call` 1.4.9. The lockfile resolves only `better-call@1.4.9`. The session-cookie test in [`access.test.ts`](../apps/web/test/auth/access.test.ts) requires the app and Better Auth to resolve the same `better-call` file.

**Reason:** the app reads the session cookie with better-call's parser, the same parser Better Auth's `getSession` uses. Two installed copies are two modules, so that check fails.

## Sign-in logs keep router errors as codes

**2026-12-13.** better-call 1.4.9 writes an unhandled router error as a raw `# SERVER_ERROR:` line. Better Auth's logger cannot stop that line. The auth handler runs inside [`duringAuthRequest`](../apps/web/lib/log.ts), which sends the line through the existing `betterAuthLog`. That logger keeps the level and the approved error codes and drops the message and the other arguments.

**Reason:** the raw line can carry request data. Sign-in logging already records only codes.

## TypeScript 6.0.3 in the MIT plugin packages

**2026-12-13.** `@weft/plugin-manifest`, `@weft/plugin-sdk` and `@weft/plugin-ui` pin `typescript` at 6.0.3. That pin stays on the 6.x line on purpose, and 6.0.3 is the newest 6.x release. The root workspace, `@weft/core`, `@weft/mcp`, `@weft/theme` and `@weft/test-guards` declare TypeScript 7.1.2. The web app and the licence check install TypeScript 7.1.2 as `@typescript/native`, and install `@typescript/typescript6` 6.0.2 under the package name `typescript`.

**Reason:** the MIT plugin packages stay on the 6.x line. 6.0.3 is the newest release of that line. The core declares TypeScript 7.1.2.

## Only the trusted edge is answered, and anonymous visitors get the public pages only

**2026-12-09.** Slice S12 adds two rules that its acceptance tests needed. A visitor without a session reaches only `PUBLIC_PATHS` in [`access.ts`](../apps/web/lib/access.ts) (`/`, `/sign-in`, `/forgot-password`, `/reset-password`, `/setup`, `/stato`), with their forms and server actions, and may post `/sign-out`; any other `GET` or `HEAD` answers 303 to `/sign-in`, and anything else 403. [`edge.ts`](../apps/web/lib/edge.ts) adds `WEFT_EDGE_SECRET`: when it is set, the proxy and the sign-in route refuse with 403 and an empty body every request whose `x-weft-edge-secret` does not match it, compared as SHA-256 digests in constant time, before any session is read. On the sign-in route the check runs before Better Auth is called at all (`authIngress()`), for every method: Better Auth checks its tables and counts the client address against its rate limit before any plugin runs, so a check in its plugin alone would let a request that bypassed the edge spend the budget of the address it names, or get a 429 in place of the refusal. The plugin checks again. Next.js redirects an address with a trailing slash (308) before the proxy runs; that answer carries only the address without the slash, which is then refused, so it is documented and tested rather than moved before Next.js. It must be at least 32 characters, and it is required when `WEFT_BASE_URL` is not `localhost` or `127.0.0.1` (without it the app answers 503). Better Auth reads the client address from `x-weft-client-ip` only when there is an edge; without one, IP tracking is off.

**Reason:** the access conditions of the phase 3 plan (P2 in [section E](../docs/piano-cuore.md#e-proof-conditions-and-where-they-go)) ask that the client address be accepted only from the trusted edge, and that a request to the app's own address that bypasses the edge be refused. A network rule alone cannot be tested by the app, and a header the client can set must not decide anything unless the edge proves it set it. The browser suite runs with no edge (`http://127.0.0.1:3100`), and the public browser run gets no `WEFT_` variable, so the secret stays optional on this computer. Default deny for anonymous visitors closes every page that is not listed, so a new page is closed until someone decides otherwise.

## The disk cap is an admission policy on measurements

**2026-12-10.** Slice S13 gives an installed instance a disk cap: 5 GB on a new install, with a reserved margin of 250 MB above it and an alert at 4 GB unless the server sets another. On that date the meter treated images, the build cache, the database, files and logs as what counted toward the cap, and sampled them every 5 minutes with `deploy/test-server/weft-disk.sh`. Only `weft.record_disk_measurement()` records a measurement, and it is revoked from `weft_runtime`, `weft_business` and `weft_jobs`: the server's script calls it as the superuser of the database container, and `weft_migrator`, which owns it, is the other exception. The cap is never taken from a measurement. `weft.disk_status()` returns `unmeasured` (no server manages the budget and it has no measurement yet; everything is admitted), `ok`, `alert`, `full`, `beyond_reserve` or `stale`. On that date a measurement at or above the cap recorded when the cap was reached, and the status stayed `full` after space was freed until a larger cap was authorised. That sticky status is no longer the rule (see 2026-12-16). `beyond_reserve` is not held: it follows the latest measurement being at or above the cap plus the margin. `stale` applies only when neither cap status does: the latest measurement is older than 15 minutes, or a managed server has none. At the cap, the registry denies every action with reason `disk` before it opens an attempt, so a refused call leaves no attempt and no fact. The authorisation of a larger cap is the one exception that is always admitted. Sign-in and what it needs are admitted too, and so are the owner's deactivation of a person (`core.person.deactivated`) and reset of their second factor (`core.person.second_factor_reset`), which the database classes as sign-in: all of these go on at the cap and inside the reserved margin, and are refused beyond it. When neither cap status applies, a measurement older than 15 minutes, or none yet on a server installed by `install.sh`, makes the instance `stale`: new records and uploads are then denied with reason `disk_stale`, not `disk`, while reads and sign-in go on. An old measurement that already shows the cap reached or the margin used up keeps `full` or `beyond_reserve`. The cap changes only through `core.disk.cap_authorised@1`, run by a person in their own name whose one bundle updates the field `disk_cap` of the company (the ready role `owner` has it). It only raises the cap, never above 1000 GB, and, when a measurement exists, never above the bytes it says the disk holds (used plus free) less the reserved margin. On a managed server it also needs a measurement from the last 15 minutes. The ceiling and the capacity bound are independent. The fact keeps the cap it replaced. Nothing else raises the cap, and no measurement does. The database also checks every action attempt and every new session, whatever path writes it. This is a policy on sampled measurements, not a byte limit: it does not bound what the database or the logs write between two measurements. See [`disk.ts`](../packages/core/src/disk.ts), [`0014_disk_budget.sql`](../packages/core/migrations/0014_disk_budget.sql) and the [test server README](../deploy/test-server/README.md).

**2026-12-12.** On a shared Docker host, S13 then counted toward the cap the images configured for the `weft` Compose project, images used by its containers and installer-labelled app images, including dangling ones. Each image ID was counted once at Docker's reported size, which includes shared layers. The project's container layers, volumes and logs also counted toward the cap, along with the dedicated builder's pinned BuildKit image, container layer, logs and state volume. Those sizes no longer count toward the cap (see 2026-12-16). The state volume still holds metadata after a prune. During a build the timer still records a sample and keeps the previous build-cache size while the builder holds its lock. The installer prunes only its dedicated builder and removes only dangling app images with its ownership label. Shared build cache and other projects' usage affect host free space.

**2026-12-16.** Migration 0051 stopped counting infrastructure toward the cap, because the cap is an admission policy on the data Weft stores, not on images, layers or logs. `used_bytes` is the PostgreSQL volume plus the stored-object volume. Images, container layers, the build cache, builder images and logs stay in the sample as diagnostics and are not added to that sum. `weft.disk_status()` follows the latest sum, so a fresh measurement below the cap is no longer `full` and writes resume. The script and the function are [`weft-disk.sh`](../deploy/test-server/weft-disk.sh) and [`0051_disk_data.sql`](../packages/core/migrations/0051_disk_data.sql).

**Reason:** an instance on one server must not fill its disk. A measurement that the app or a role could write, or a cap that moved by itself, would let a fault or a caller lift the limit. So the measurement has one writer outside the app, the cap moves only by a recorded action of a person who holds the `disk_cap` grant (the ready role `owner` has it, and any role given that grant may too), and a missing or old measurement counts as no room to grow.

## A new contact is placed at the person's sites, and contacts are masked where they leave the database

**2026-12-10.** Slice S14. A contact always has one site and one person it is assigned to. A person who adds a contact gets it assigned, at one of their sites; a bundle of scope `all` (the owner's) may place it at any site. A `create` names an id that does not exist yet, so `weft.audit_admitted()` checks every `create` against `weft.new_record_scope()`, never against a record that has the target id: it answers the person's sites and the person as the assignee, and one single bundle must cover the call there, as for any other call. The id of a new contact derives from a random seed (`weft.contact_id_from_seed()`, a version 8 id from SHA-256), and `weft.contact_create()` refuses any other, so no call can aim at a contact that exists and the answer says nothing about one the person does not see. A person with no site, or with no bundle that creates contacts, is denied before an attempt opens, with no fact. `weft.contact_create()` then checks the site the form names, under the same single bundle and with every field written. The reads (`weft.contacts_for()`, `weft.contact_for()`, `weft.contact_channels_for()`, `weft.contact_notes_for()`) answer for the proven person with `weft.visible_fields()`, as the team reads do: a contact no read bundle reaches is not listed, and its page answers as for one that does not exist (404); a field no matching bundle names comes back empty and is named in `hidden`. The filters and the order of the list use only what the person sees, and the list goes on page after page from the last contact of a page, by the name the person sees on it. The scope `own` of a resource whose records live at sites (`weft_meta.resources.own_within_sites`, set for `contact`) matches a record assigned to the person only while they work at one of its sites: a salesperson moved to another site no longer reaches the contacts assigned to them at the old one. A record shared with them stays theirs: a share names one person on purpose. Notes are the field `notes` of a contact, not a resource of their own: reading them is a `read` of that field, adding one an `update` of it. Both changes (`core.contact.created@1`, `core.contact.note_added@1`) go through `weft.team_effect()`: the team lock, the session checked again, the call admitted again, and a receipt, so the change and its fact commit together. See [`0015_contacts.sql`](../packages/core/migrations/0015_contacts.sql) and [`contacts.ts`](../packages/core/src/contacts.ts).

**Reason:** a contact without a site or an assignee would be reached by no `site` or `own` bundle, so only the owner could ever see it. A create checked against nothing would let any bundle of the resource add records anywhere; a create checked against the record its id names would tell, by its answer, whether that id exists. Access to a contact follows the person's sites as they are now: an assignment made at a site the person has left must not keep reading or writing there. A filter on a field the person cannot read would tell, through the count of the list, what that field holds. Reusing the team's path keeps one lock order and one way for a person's change to meet its fact. Keeping notes as a field lets one bundle decide who reads a contact's notes together with its other fields.

**Limits:**

- Every contact change of a company waits for the team lock, as team changes do. That is enough for one company of a few people; a finer lock can come when the load asks for it.
- A contact cannot be changed, reassigned, shared or deleted yet, and neither action has an inverse (S19 brings undo for the actions that declare one). A note is never edited: a later note corrects it.
- The search reads every contact of the company the person may see, with no text index, for each page. A page goes on by name and id, so a contact added or renamed between two pages can be met twice or not at all, as in any list that goes on by key.
- Moving a person to another site does not close their sessions: the next read or change answers with the sites they have then.
- An email address is kept in ASCII: a domain written with accents is stored and shown in its IDNA form (`xn--...`), converted by Node's `domainToASCII()` label by label. Local parts beyond ASCII (SMTPUTF8) and quoted local parts are refused; they can come when a mail path that sends to them does. The check of `weft.contact_channels` is of shape only: the database has no IDNA, so it keeps an `xn--` label that does not decode, which core, the one path that writes an address, refuses. A search that is a whole address is converted the same way before it reaches the database.

## A contact status has a fixed type, and the status is a field of the contact

**2026-12-10.** Slice S15. Every status of a company has a type, `open`, `customer` or `lost`, that never changes: a trigger refuses any change of the type, the parent or the ready key of a row, whoever writes it, so renaming a status, recolouring it or moving it never changes what it means. A sub-status sits under a status of the first level, one level deep, and has its type: a foreign key from `(company_id, parent_id, type)` to the parent's first-level row enforces both, so no write can give a sub-status another type. Every company starts with four ready statuses, `new`, `in_contact`, `customer` and `lost`, which keep a key and no label, so the interface names them in its language until the owner names them; the same key and the type stay. The status of a contact is the field `status` of the `contact` resource, not a resource of its own: reading it is a `read` of that field, changing it an `update`, so a change of status follows the same scope and site rules as every other change of a contact (S14), a salesperson moved to another site included, and the ready roles get it where they get notes (every role but `warehouse`). The statuses themselves are the resource `contact_status` (fields `label`, `colour`, `position`), which only the owner's ready role creates and updates. A change of status goes through `weft.team_effect()` like the other contact changes; each real change writes one row of `weft.contact_status_changes` with who made it and its call, and a change to the status a contact has already writes none. `core.contact.became_customer@1` moves a contact to the first status of type `customer` by position, or does nothing when its status is of that type already, so a plugin (deals, S34) calls it by type and never by a label the owner can rename. A new status gets an id derived from a random seed, as a new contact does (S14). After the review of PR 4: a person changes only a contact that exists and that they see, and by default an action that changes a contact also needs a read of every field it writes on that contact, since its effect or answer may depend on the old value (a change of status, becoming a customer). The safe rule is the default: an action registered without saying otherwise, by the core or by a plugin, reads what it writes. Only an action that adds and never reveals what was there is marked append-only (`weft_meta.actions.append_only`), today only `core.contact.note_added@1`: who sees a contact and may add notes adds one without reading the notes others wrote. Plugin authors who add a contact action get the strict rule unless they mark it append-only, which a review checks. `weft.audit_admitted()` checks it before the attempt, in the transaction of the change and under the team lock, so a contact out of reading and one that does not exist get the same refusal, the detail page offers a form by the same rule, and the owner gets that refusal for a missing contact before any attempt. The history orders the changes by a sequence the row gets under the lock (`seq`), and keeps the time of the write (`clock_timestamp()`), not the start of its transaction. The detail reads the status and its history in one statement, so both come from the same moment. Moving a status takes a bundle that updates the position of every status, since the sibling moves too; the fact of a move keeps the direction, the sibling and both positions, and a move that changed nothing keeps no body. The database keeps a label the way `statusLabel()` does (the registry turns a NUL, which PostgreSQL cannot hold, into a space before binding): each control character a space, blank runs as one space, trimmed, and only blanks give a ready status its name back. Migration 0016 keeps the eight-argument `weft.contacts_for()` of S14 as an alias, so the app of S14 keeps listing contacts while the installer upgrades the database and until the app of S15 replaces it. See [`0016_contact_statuses.sql`](../packages/core/migrations/0016_contact_statuses.sql) and [`contact-statuses.ts`](../packages/core/src/contact-statuses.ts).

**Reason:** a plugin and every report need to know which contacts are customers whatever the owner calls that status, in any language. Fixing the type in the row, and checking it in the database, keeps that true for every path that writes. A field of the contact needs no new kind of grant and inherits every rule S14 set on who reaches a contact.

**Limits:**

- A status cannot be removed, and its type cannot be changed: to stop using a status, the owner renames or moves it.
- The first status a new contact gets is the first open status of the first level by position: moving another open status up changes it for every new contact.
- The history records changes from S15 on; the status a contact got when it was created, or from the migration, is not a change.
- Every change of a status, and of the statuses, waits for the team lock, as the other contact changes do.
- The eight-argument `weft.contacts_for()` stays until a later migration drops it, once no app of S14 can still be running.
- No undo exists yet (S19). The facts keep what an undo needs: the history row of a change of status, and the body of a move. A call that changed nothing has neither, so there is nothing to undo.

## Duplicates are exact keys, and a narrow grant tells of one the person cannot see

**2026-12-10.** Slice S16. Two contacts are possible duplicates when they share one key: the key of their name, of one email address or of one phone number. A name key is the name decomposed (NFKD), without combining accents, lowercased one code point at a time, split on a fixed class of separators (ASCII and Latin-1 signs, general punctuation, ideographic spaces) and its words sorted by their bytes; an email key is the address as the channels keep it (lowercase, the domain in its IDNA form, S14); a phone key is its digits, a leading `00` read as `+`, and only with at least six. Core (`duplicateNameKey()`, `duplicatePhoneKey()`, `normalizeContactEmail()`) and the database (`weft.duplicate_name_key()`, `weft.duplicate_phone_key()`, `weft.duplicate_email_key()`) make the same keys, and a test compares them on chosen and random values. Keys live in `weft.duplicate_keys`, kept in step by triggers, and are compared with `=` only. The duplicate check is the one place where a person learns something of a contact they cannot read, through the resource `contact_duplicate` (fields `exists`, `site`, `assignee`): a `read` bundle of it lets them learn that such a contact exists, and the name of its site and of its assignee when the bundle names those fields. The owner, the site manager and sales hold it with scope `all` [proposal, as the other bundles]: whoever adds contacts learns of a duplicate anywhere in the company. The check answers at most one such contact, never its id, its name or another field, and costs one unit of a budget of 30 checks in 10 minutes per person [proposal], kept in `weft.duplicate_checks` (when, never what) under an advisory lock per person; past it the check answers `limited`. A contact the person sees but matched only on a field they do not read is answered as one they do not see, and a contact's page compares only the keys of the fields its reader reads there. The check never stops the creation: the admission of a new contact is S14's and says nothing of contacts the person cannot see. A merge (`core.contact.merged@1`) needs a read of every field of both contacts and one single bundle that updates every field of both, so it is never append-only; a contact out of reach, one that does not exist, one merged already and a merge that is not allowed all answer `merge` alike before the call, and 42501 inside it. The absorbed contact is kept with `merged_into` set and reads as missing to every read, admission and key; `weft.contact_merge_moves` records each channel, note and status change that moved, so the inverse (`core.contact.unmerged@1`) moves back exactly those. Undo goes latest first for a contact.

Review round 1 changed four rules. Shares are not carried: the absorbed contact keeps its shares, inert while it is merged and back on undo, because copying them would let a person shared one contact read another, possibly at a site they do not work at. The page's hint spends the check's budget (`weft.spend_duplicate_check()`), since a person can add a contact with values of their choice and open its page; a page read again with the same keys within the window is free, and a person who reads every field of every contact spends nothing, as nothing is hidden from them; past the budget the page still reads, without the hint. The merges list gives the absorbed contact's id and name only with a merge the reader may undo. An undo needs every moved row still on the survivor as the merge left it (a channel with the same kind and value, a note, a status change); otherwise the merge is final, which is safer than moving back rows that others changed since. A moved status change keeps `merged_from`, so the history marks it. Every value of the check is first written by the same functions that write a new contact (`normalizeContactName()` and the others), and the name key's separators hold every space `\s` matches, U+1680 included. See [`0017_duplicates.sql`](../packages/core/migrations/0017_duplicates.sql) and [`duplicates.ts`](../packages/core/src/duplicates.ts).

Review round 2 made two of those rules exact. The page charges and reuses on the very set of keys it compares: the keys of the fields the reader reads on the contact, read once in the call and used for both the charge and the match, kept as a SHA-256 of the set salted with the check's id (`duplicate_checks.keys_digest`). A change to a field the reader cannot see no longer turns the page `limited`, which told them that hidden field changed; a key they come to read, or one written by a transaction that committed after their paid read, costs a new unit. An undo compares every column of every moved row, through a SHA-256 of the row as the merge left it (`weft.merge_move_digest()`, in UTC so a session's time zone changes nothing), after locking those rows, so an in-place edit of a moved note or change of status, or one being written while the undo runs, makes the merge final. The digest replaces the copy of each moved channel's value, and the undo clears it. `weft.contact_status_changes_for()` keeps the six columns of 0016, so the S15 app that still runs while 0017 is applied sorts its history as before; the merge mark comes from `weft.contact_status_origins_for()`.

Review round 3 put authority before row locks in the undo: under the lock of the team and of both contacts, `weft.contact_undo_permitted()` checks the latest merge and the person's grants on both contacts first, so a refused undo answers at once, as for a merge that does not exist, instead of waiting on a moved row while it holds the team lock; the moved rows are locked only then, and the digests compared after. Stale budget rows go for everyone, on any check of the company and on the jobs pass, and the at-rest limit of the digests is written down.

Review round 4 made the sweep stick and bounded it: past the budget, the check answers one `limited` row instead of raising, so the call commits with the sweep it ran; each sweep takes its cutoff once, removes at most 100 rows, oldest first, and reads the index `duplicate_checks_expiry` (company, time). A limited request so does a bounded, committed share of the cleanup, never the same unbounded work again.

**Reason:** the demo asks that Luca learns that Anna is already at Milano with Giulia without ever reading Anna. An exact key on a whole value can only confirm what the person typed in full, so the check cannot be used to search the company by fragments or patterns; the budget bounds guessing whole values, and the answer gives no id to follow. A separate resource keeps the hint out of the `contact` grants, so no read rule of S14 changes, and a company can take it from a role. A merge changes both contacts, so it takes what a change of each takes, and more: reading every field keeps a merge from moving values its author could not see. Recording every move makes the undo exact even after later changes to the contact that stayed.

**Limits:**

- Only exact keys: "Anna" and "Anna Bianchi", or two spellings of a name, are not duplicates. A fuzzy match would answer more about contacts the person cannot see and needs its own review.
- The name key depends on the Unicode tables of Node.js and of PostgreSQL. A Unicode version that changes a decomposition or a case mapping changes some keys on one side only; the parity test shows it, and the keys are then rebuilt.
- The budget counts per person, not per address: several people of one company can each check 30 times in 10 minutes.
- The hint names the site and the assignee as the database holds them now; it does not say which value matched.
- A merge keeps the absorbed contact's own fields (its name, source, address, site and assignee) on it, not on the contact that stays; only channels the survivor lacks, notes and the status history move. The status of the contact that stays does not change.
- A person shared only the absorbed contact loses what moved off it while the merge stands; the undo gives it back.
- S16 has no action that edits or removes a channel or a note, so today only an admin's change makes a merge final this way; once such actions exist, using one on a moved row makes the merge final.
- The page's free re-read keys on the set of the contact's keys its reader compares, not on the other contacts: within the window a person sees a hint that may have changed since, which is no more than the first answer told them.
- The digests are unkeyed SHA-256: a moved row's digest covers the whole row, id and timestamps included, and a check's digest is salted with its own id, stored beside it. Someone holding a copy of these tables, a backup included, can test a guessed key or a guessed old value (a phone number corrected since, while the merge stands). Masking is not anonymity: the tables and their backups are as sensitive as the contacts. Only the migrator role and an administrator read them; the undo clears a merge's digests, and checks leave after their window. A keyed digest, its key kept outside the database and its backups, is the later option if protection from a table export is required.
- A `duplicate_checks` row leaves after its 10 minutes at the company's next checks, whoever makes them and whatever they answer, or at the next passes of the jobs worker (`weft.sweep_duplicate_checks()`, up to 100 rows each, oldest first); a company with neither keeps its last rows until one comes.

## Relations follow contact visibility and stay on their original contacts

**2026-12-10.** Slice S17. A contact pair has one slot. The type can be symmetric or directed and may require two people. Trusted migrations declare these rules in `weft_meta.contact_relation_types`. Registration through the plugin host is future work. Type rules only constrain pairs the caller may already link.

Both contacts must be readable, and one update bundle must cover the `relations` field on both. The field registry marks `relations` as `write_only`. The database rejects it in read grants. Audit admission for a contact write requires a readable target and a matching write grant. For a strict action, it checks visibility for each requested field unless the field registry marks it as write-only.

The picker uses the same visibility and pair-write rules as the contact detail and relation write. The picker and relation pages return up to 50 eligible rows. Search requires at least two characters from the start of the full name so it can use the name index. The Contacts list supports matches within names.

Merge eligibility follows S16 contact grants and locks both rows only after authorization. Links stay attached to the absorbed contact, dormant while it is merged. Undo restores their previous visibility. Stop the S16 app before migrating and start S17 afterward because S16 rejects new connection grants.

One successful change writes one fact, indexed for both endpoints. S19 must use `weft.contact_relation_history_for()` for relation events. It excludes the event and its body whenever either contact is unreadable. The body holds the original target's counterpart, the revision to match, the type and direction to restore, and the type and direction written. Each change issues a fresh revision, including removal. An inverse requires that exact revision so a recreated link survives an attempted undo of the original.

## Activities inherit contact grants and keep their booking clock

Calls and meetings appear on the scheduler's agenda. A task has an explicit assignee and a due time. Assignment makes no new grant. While an assignee cannot read the contact's `activities` field, they see no entry, count, placeholder, title, due time, link or contact data. A share can grant access through the normal contact scope. Removing it, moving a salesperson away from the contact's site or revoking a session is effective on the next read. Creating an activity uses a strict action grant on `activities`, with audit metadata on the contact and no copy of the title or schedule in the fact body.

The company clock defaults to Europe/Rome. Each site can inherit it or hold an IANA override. The form labels its effective site zone. PostgreSQL rejects a missing wall time and picks the earlier instant if the same wall time occurs twice. Bookings store their civil time, zone and instant together. The agenda selects a civil day as saved at each item’s site and orders the results by their resolved instants. Today uses the person's common effective site clock when all their sites share one. The company clock applies for people without sites or with different site clocks. Each page uses the corresponding contact or person-and-date index and has a 50-entry continuation. External reminder delivery belongs to S24.

A merge reparents each activity and task and adds its digest to the S16 inverse journal. Every merge and merge undo requires activity reads on both contacts and one bundle that updates activities and the legacy merge fields on both. The fixed requirement keeps merge eligibility independent of hidden activities. Ready merge roles receive these grants. A custom merge role needs them even for an empty pair. It preserves the originating contact for access checks. The current contact and the origin must both grant activity reads, so moving a booking to a more broadly readable contact does not disclose it. Undo validates and restores exactly the moved rows. The digest covers activity contents and excludes task revisions. A moved task that differs blocks the merge inverse. Restoring its contents makes the inverse available again. Bookings added after the merge stay on the survivor.

The relation picker narrows the indexed name range with the caller's name-read and link-write scopes. The scope predicate is shared with `scope_matches` and uses the caller's sites, assignment and explicit shares. Its exact read and write checks still decide which rows appear and whether there is another result. The regression fixture counts the grant calls while 20,000 prefix matches are hidden.

The agenda and contact list apply the shared scope predicate to indexed candidates before the exact contact and origin checks. Both limit their results after visibility filtering. Hidden entries therefore never generate a continuation. A task may be completed, edited, reassigned or deleted on the contact through one strict audited action with a declared inverse. Its private snapshot expires with the 365-day audit body, which contains the operation and reference. Each jobs pass commits cleanup of up to 100 expired snapshots before claiming work. Revision markers remain so an expired newer change cannot make an earlier one current. Undo applies current contact and origin grants and checks the latest revision, including after deletion.

## S19 record history and undo

Visible contacts and status definitions have paged history for their own facts. History shows action, outcome, visible actor name and time. The private audit body supplies inverse inputs. Both endpoints must be visible for relation history, and a task event also follows its origin. The owner-only security search is a separate audited read with a written reason on every request. It returns fact metadata under the current field mask for an explicit list of known record kinds. The search recognizes absorbed contacts through their own grants and shows failed calls for readable targets even when those calls left no effect row.

The phone demo replaces one existing selected phone channel. Channel creation, deletion and bulk contact editing stay outside that operation. Undo reuses the declared inverse as a new audited action. The database derives its inputs and checks saved contents under the team lock. A successful inverse produces its own fact and can in turn be reversed. Actions declared without an inverse stay in history. S19 captures post-change evidence for status labels, redo of a merge and task changes. An older status label change or merge undo whose fact lacks comparable post-change evidence stays visible without an Undo button. Older task changes still use their exact recorded revision, and older status transitions, relation changes, status moves and merges use their existing evidence. History merge inverses require company-wide activity reads so eligibility stays independent of hidden earlier origins.

Merge redo compares current contact values, including the status, along with channels, notes and activities. The append-only status timeline does not enter the digest. A status change can block redo and reversing that change can make redo available again.

The daily jobs pass deletes facts at their twelve-calendar-month deadline with their bodies, reconciled attempts and receipts. Pending calls stay available to finish or reconcile. A team receipt referenced by a status transition or merge keeps only the company ID, call ID and recorded marker. The transition and merge rows themselves are contact data. They retain attribution and keep the links needed to move the contact's history when a merge is reversed. The worker commits batches of at most 100 before job dispatch. It drains a backlog on successive passes and schedules the following sweep at company-local midnight. Undo honors earlier body and snapshot deadlines.

## S20 record-type contract

A type holds immutable numbered schema versions. Creation pins a record to an explicitly chosen published version. Edits validate against that exact schema. A read returns saved values and the pinned version directly. The core leaves contact fields and asynchronous index creation to S21 and S22.

The database implements a restricted profile of JSON Schema 2020-12. The root must declare the draft URI and an object. Each object declares `properties` and `additionalProperties: false`. Supported types are object, array, string, number, integer, boolean and null. The supported keywords are `type`, `properties`, `required`, `additionalProperties`, `items`, string `enum`, `minLength`, `maxLength`, `minItems`, `maxItems`, `minimum`, `maximum`, `title` and `description`. The allowlist rejects unsupported keywords at any depth, including references and regex patterns. The server sends the original JSON text to PostgreSQL. Server and database checks use source number tokens and preserve exact decimal values. PostgreSQL validates every write against the pinned schema.

The editor and both write boundaries count compact UTF-8 JSON before saving. The count excludes whitespace outside strings and uses the JSON encoding of decoded strings and plain decimals without trailing fractional zeros. Every submitted object member counts, including a repeated key. The database limits the original input to eight times the byte budget after normalizing line endings to LF and limits JSON nesting to 24 nodes along a path. Numeric absolute values must be below 10¹⁵, with at most 15 decimal places after applying any exponent. Exponent tokens must be within −15 to 15. The database checks numbers from the source before rendering a decimal or parsing a JSONB document. Oversized numbers receive the invalid JSON answer. Database program and stack limits receive the ordinary size-limit answer.

An additive change must add one or more optional root properties, leaving every existing property's schema and all other root keywords structurally equal. In particular, changing types, removing fields, changing required properties, changing enum values or tightening or widening limits is refused. Object key order is irrelevant. Array order, including `required`, stays fixed. Narrowing the first version to this profile keeps the additive decision mechanical.

Limits live in `weft.record_contract_limits()`. A type or version withdrawn through undo keeps its slot and ID. A version with live records cannot be withdrawn. Type management requires company-wide data reads so that the presence of a pinned record cannot cause a refusal that reveals hidden data. Record deletion clears data and keeps the site's and assignee's scope for the record's history. A link survives deletion as an association between record identities. A viewer needs both endpoint grants to see it, including when one end has been removed. Link writes require company-wide data and link reads, plus current link update permission on both sides. The quota counts both ends. The demo lists at most 50 selectable sites and takes the other record’s ID for linking.

S20 actions use the S19 audit and inverse path. Inverse data stays in the 365-day body. Inverses compare current content and grants under the team lock. Link facts check both endpoints while their private body can identify them. Once that evidence expires they are withheld. The existing retention sweep also clears S20 fact content, reconciled attempts and effect receipts. Removed record identities contain no saved payload.

## S21 contact custom fields

A company has at most one contact schema. It uses a reserved S20 record type and occupies one of the existing type slots. It stays out of the general record editor. An owner with S20 type-management permission publishes a closed object schema by adding one or more optional root properties. The initial outline has an empty properties object. Property keys use lowercase ASCII identifiers, and a property title supplies its form label. Changes to existing definitions, including labels, removal and narrowing, follow the S20 additive refusal. Published definitions are permanent in this slice. Values can be edited, cleared and restored.

A sparse per-field value pins the S20 version chosen on its first save, even after clearing and saving again. This lets a contact use a newly published field without repinning older values. The unwrapped JSON value uses the S20 byte, depth and number limits. The database validates it under the pinned schema using a one-property object. The browser and server use the shared compact byte counter. The S20 schema limit applies to the whole definition and includes nested properties.

New fields in a publication share one access choice. The team bucket covers ordinary contact update grants for sales, site managers and owners, with site-scoped reads for read-only people. The private bucket is granted to owners in the ready roles. Field visibility uses the current contact mask and requires a native contact read. Custom-only grants do not open custom values for an otherwise unreadable contact. A hidden field supplies no label, value, history or undo. Contact search, duplicate probes and the native projections do not carry custom values. No custom indexes are created.

Values stay with their original contact through merge. The survivor keeps its own values, including when both contacts have a value for the same field. The absorbed contact and its custom history become readable again after unmerge, subject to current grants. This keeps merge eligibility independent of hidden values and preserves exact undo without copying private data onto a different contact. Value edits and clears use strict actions and content-checked S19 inverses. The visible custom history entry shows the saved value while its private audit body is live. Actor search stays fact-only. Existing retention removes the body and eventually the reconciled audit rows.

## S22 builds indexes in isolated generations

S22 takes the narrower interpretation of custom indexes. It indexes scalar text contact fields and searches by exact case-sensitive value. Search and build management require the Settings grant and company-wide reads of the field and contact names through the shared field mask. This lets a query narrow by company, active generation and exact key before any per-contact grant checks. People with only site, assignment or share access get no search tool or build status. A direct search for a hidden, unavailable or missing index returns the same empty result. The limit is 50 live matches.

An active unique field requires those company-wide reads in addition to the ordinary scoped write grant. A scoped writer receives the same denial for any edit, clear or undo, before a conflict check. An administrator sees a generic duplicate reason with no values, contact IDs or counts. Each saved string reserves a value across all pins of its field in the company. Cleared slots have no key. Absorbed contacts keep their reservations on their original identities so merge undo does not introduce a new conflict. Their keys are absent from the live search index. A history inverse that would restore a reserved value is refused generically and works again when the value is free and the saved contents still match.

The worker takes the session advisory lock before claiming `core.index.build` through S04. On contention the build stays queued with its attempt count unchanged and the worker can still claim ordinary jobs. The claim snapshots salted keys under the team lock. A lease-checked function exports bounded pages from the protected snapshot. The indexer login copies them into its disposable `weft_index.keys` table in its own transaction and runs concurrent CREATE and DROP in autocommit. The names come from the generation UUID. Each DDL statement has a two-second lock timeout and the pool's ten-second statement timeout. S04 reclaims expired leases at most five times. A retry can reuse a valid partial index and drops an invalid one before rebuilding. Cleanup drops indexes concurrently and deletes up to 1,000 keys from each table per batch.

The DDL owner can attach executable objects to its table. Only statements running as that login touch it, including staging copies, builds and cleanup. The functions that stage and export the snapshot, activate a generation and clean protected rows are owned by the migrator and only access protected data and catalog metadata. Business writes and searches use `weft_index_data.keys` under tenant RLS. Its shared B-trees serve ready generations for search and enforce active reservations. The concurrent builds validate the separate disposable snapshot. Activation independently checks the protected snapshot under the unique constraint, so a change to the worker's copy cannot admit duplicate live values. Neither a business write nor a search evaluates any object on the DDL table.

Only one generation can build per field. A new schema publication supersedes an unfinished build pinned to an earlier version. A write to the field or a merge that affects the staged keys supersedes that snapshot. These outcomes keep the earlier active index. Activation and live maintenance serialize with the team lock. A build request is audited as a settings action without a body. The replacement is another build request. The database quotas are eight indexed or pending fields and two builds in flight per company. The S21 runtime grants and RPC contracts stay intact. Older workers handle their ordinary jobs while leaving index builds queued. The S22 worker needs its own indexer URL after provisioning and migration.

## S23 stores files behind the contact

S23 takes the narrower reading of a file on a contact. A file is a PDF, JPEG or PNG whose type comes from its first bytes, not from the client. HTML and SVG are refused and nothing is shown inline. A photo on a contact is a named attachment in the File section, not a preview. The browser demo attaches a fictional PDF. One file is at most 8 MiB (8,388,608 bytes). One contact holds at most 10 published files. The instance disk budget governs total storage. The cleaned name is at most 120 characters. A download link lasts 7 days from the instant it is created. A removed file stays for undo for 365 days from the instant of removal, then its row and its bytes go, 100 at a time. A file holds at most 20 active links. The contact lists every usable link for revocation. A file stays invisible until its bytes are published. A signed-out download is 404 Not found. Retention runs without SMTP. The app mounts its company directory and a separate temporary upload volume. Retention cleans both volumes.

The path is the company id and the SHA-256, or a random id for a temporary upload. A user file name never becomes a path. The upload is written to a temporary name. The row stays invisible and outside the quota until the bytes are published. The disk cap is checked before a byte is written. The size is the number of bytes received. A `Content-Length` already over the limit plus 65,536 bytes of overhead is refused before the body is read. A smaller or missing length is still counted.

The raw token is 32 random bytes, shown once in the URL fragment, and never stored or logged. The database keeps the SHA-256 of that token string. Every use checks the hash, the expiry and the revocation, and still requires a signed-in person who can read the contact's `files` field. The link is not a bearer. A person who cannot read the contact, a revoked or expired link, a revoked session, a signed-out visitor and a missing file all answer the same: no row, and HTTP 404 with the body `Not found.` Creating, removing and revoking a link are updates of `files` on that contact, and each one requires a current read of the contact and of `files` before any file-specific result. The browser demo has Giulia attach and download, and Marco revoke. Revocation has no undo. Restoring a file never revives an old link.

Removing a file keeps history and can be undone while the saved contents match, the retention window is open and the contact still has room. Undo is bound to the file's lifecycle revision. Restoring does not ask the disk cap's upload kind again; it checks the live files on the contact. At the cap, adding, removing, restoring and revoking are refused as record writes, and adding is also refused as an upload. The bytes are deleted by `retain`, which does not need mail settings and sweeps stored objects and temporary uploads (`WEFT_FILE_ROOT`, or `/var/lib/weft/files` when that directory exists). An empty file is refused as empty before the size limit. Deleting a contact does not delete its files. A capability list shows every usable link on the contact, newest first. It omits token hashes. Closed links are pruned when another link is created. The browser suite has no admin connection, so expiry is proved in the database test. An upgrade adds `files` to a ready role only when that role's fields are still the ready set without it. `weft_business` can call the contact file functions and cannot read `weft.files`. `weft_jobs` can reap bytes and cannot download a file. Grants for these functions land in `0025_file_grants.sql` after the old app and worker stop. The Files section becomes available when `0026_file_lifecycle.sql` finishes.

## S24 notifies an assignment and stores only ids

S24 takes the narrower reading of each open point of the plan row (in-app bell, email through the outbox, per-person preferences).

- **The event.** The one kind is `task_assigned`: a write that makes someone the assignee of a task, which is creating a task, reassigning it, or an undo that restores a task or its previous assignee. The database raises it with a trigger on `weft.activities`, in the transaction of the write, so no write path can skip it. The actor is the proved person of the transaction. Nobody is notified when there is no proved person, when the actor assigned the task to themselves, when the assignee is deactivated, or when the assignee cannot read the task at that moment through the shared contact visibility (`weft.visible_fields` and `weft.activity_origin_visible`). Giulia may assign a task on Anna (Milano) to Luca (Torino), who cannot read Anna: Luca gets nothing, not even an empty entry. Moving tasks in a merge changes no assignee and notifies no one. Other events (a contact assigned, a mention) are not in this slice.
- **What is stored.** A notification holds the recipient, the kind, the task id, the actor id, when it was made and when it was read. It holds no title, name or time. The bell renders the text when it is read, through the same visibility.
- **A notification that no longer holds is not there.** It holds while its task exists, is still assigned to the recipient and the recipient can read it (`weft.notification_visible`). One that fails this is left out before the page is cut, so it gives no row, time, id or kind and takes no place in a page. It is not counted. Marking one or all read, opening it and reading it by id leave it unchanged and answer as for a missing id. A person who gets access back finds it as it was, unread. A write that takes a task from someone (a reassignment, or an undo that gives the task back to its previous assignee) also removes that person's notifications of it in the same transaction.
- **Defaults.** `weft.notification_defaults()` is the one place: in the bell on, email off. Email starts off because an email leaves Weft; the person turns it on.
- **Preferences.** One row per person and kind: in the bell, by email, and the language of the emails (English or Italian, chosen in the form, preselected with the interface language). They are personal state like the language cookie, not audited actions. `weft.notification_preferences_set` takes the person only from the proved session and has no person argument, so nobody else, the owner included, can change them. For `task_assigned`, turning both channels off makes no notification at all. Turning only the bell off keeps a row that is not shown in the bell, so the email's link still opens. An `assistant_confirmation` does not read those rows for the task choices. `weft.request_confirmation` always inserts it in the bell. The insert trigger in [0056_confirmation_delivery.sql](../packages/core/migrations/0056_confirmation_delivery.sql) then queues its mail and marks the row emailed.
- **Email is queued with no address and decided twice.** It goes only through the S04 outbox (`weft.append_effect`), in the same transaction as the event. The payload is only `{kind, template, event}`: it holds no address, language, notification id or record value. The effect key is random. `weft.notification_emails` links the effect to its notification and goes with it, so retention and deletion leave nothing personal in a finished effect. The decision to queue and the save of the person's choices both take one advisory lock per person (`weft.notification_person_lock`), so they run one after the other. A save made while an assignment is being written waits for that assignment's commit. An assignment written during a save reads the saved choice.
- **The delivery check is the point of authorisation.** When the worker prepares a notification email (after its claim and its lease check), it asks `weft.notification_mail_target(effect, owner, claim token)` through the delivery's gate: on the connection that already holds the effect, never a second one, in a transaction the delivery keeps open until it has started the driver's send, and rolls back while that send runs. Started means the driver has been entered and has begun to connect: the relay may still be connecting, negotiating TLS or waiting for DATA when the locks are released. Only the jobs role may call it, and it answers only the claim that holds the effect now (sending, this lease owner and claim token, lease not expired), checked again under its locks and once more, in a statement of its own, after the row locks below: waiting for a row lock may outlast the lease, and PostgreSQL does not check again a row it already qualified once that lock is granted. It takes the team's lock shared (every write of the company takes that lock exclusively first, through `weft.team_effect`), then the person's lock, then checks everything in one statement, so in one snapshot taken after both locks, and locks the notification's row and its email link (key share), so retention, which skips a locked row, cannot remove them between the check and the start of the send: the effect was queued for a notification with the exact payload above, the notification exists, the recipient is active, still the assignee, still reads the task and still has email on. Otherwise nothing leaves and the effect is failed, never sent later. A payload of this kind queued by any other producer has no link and sends nothing.
- **What a confirmed save or revocation means.** A save of the choices, a change of the team (sites, roles, deactivation) or a change of the task or its contact (a reassignment, a removal, a merge) that answered success before the check is seen by it, and no email of that notification starts afterwards. One asked after the check waits until the driver's send has started, then applies: that email started before it, though its relay may still be connecting. No lock is held during the SMTP exchange, so no write waits for a relay. Each delivery holds the team's lock (shared) only while it waits for its other locks, checks and starts the send, and a second delivery for the same person waits for the first one's start, not its send, however many emails are being delivered for one person.
- **The lock budget of a delivery.** `lock_timeout` is 2 seconds on `weft.notification_mail_target`, and it applies to each acquisition: the team's lock, the person's lock, the notification's row and its link, so the check waits 8 seconds in all at worst, 6 of them while it holds the team's lock (shared). Past any one of them its question fails, no SMTP starts, and that effect is never tried again: S04 has no way to put a claimed effect back, so contention costs an email and never sends one twice. The effect is then failed when the lease still allows `finish_effect`, and otherwise S04 may leave it unknown. So a write of the company waits for a delivery at most those 6 seconds plus one check and the start of the send, below the 10-second statement timeout of the app's pools; in practice a lock is held for milliseconds. Once started, the send is bounded only by the S04 lease, as for every other mail. The S04 fencing is unchanged: the effect lock, the lease checks and the deadline before the start all hold as before, and the gate's transaction is rolled back before the outcome is written.
- **A form sent twice.** Replaying the create form after a lost answer makes a second task, because the task's action call id is new on each request. A stable operation key for the create form belongs to S18's action path and is a follow-up (below). S24 does not guess a replay from the data: two tasks are two notifications and two emails, however alike, since Marco may mean two tasks with the same title on the same contact.
- **Limits** (`weft.notification_limits()`, mirrored in `NOTIFICATION_LIMITS` and compared by a database test): a page of the bell holds 50 entries, newest first; a person keeps at most 200 notifications, the oldest going first; at most 10 emails a person in any rolling hour, counted in a table of their own so removing a task (or undoing its creation) frees no room; past that the notification stays in the bell and no email is queued. A bulk reassignment therefore queues at most 10 emails per person per hour. The header shows `99+` past 99.
- **Retention.** Retention removes, 100 at a time, notifications read more than 30 days ago and any made more than 90 days ago, oldest first, skipping a row another transaction holds. The worker's check before an email holds its notification's row until it has started the driver's send, so retention removes a notification either before that check (and nothing is sent) or after that start, never between them. The link to their email goes with them. Both the worker pass and the `retain` command run it. `retain` needs no mail setting, so retention runs on an install with mail off. Deleting a task removes its notifications in the same transaction.
- **Rollout.** `0027_notifications.sql` creates the tables and functions, grants nothing and creates no trigger, so an S23 app and worker keep accepting fresh connections and run unchanged. `0028_notification_grants.sql` grants the functions and creates the triggers once both are replaced. Until then the S24 app hides the bell and says notifications are unavailable, and the S24 worker's retention pass does nothing. The test server's installer stops every process that connects as `weft_jobs` (the work command and the retain command) before the migrations, and starts them again from the new image after 0028. CI checks, over an S23 install without mail, that its retain container ended before migration 0028 was applied.
- **Reading is a GET, opening is a POST.** `/notifications/<id>`, the link of the email, shows the notification and changes nothing, so a link preview cannot mark it read. Its "Open" button and the one in the bell post the form that marks it read and goes to the contact. Opening first asks whether the notification holds for the person: one that does not answers at once, as a missing id does, and never waits for its task. It then locks the task's row, as a merge, a reassignment and a removal do, and in one statement checks the session again (one closed while Open waited is refused with 42501), checks that the notification still holds, marks it read and reads the contact, so it never answers a contact the check did not find readable. A POST from another origin is refused by Next's check of the Origin header and changes nothing. Each action of a row is named for screen readers with the row's text, its contact and its time. Rows of a list still alike in every word (two tasks of one title, for one contact, in one minute) are numbered among themselves, "1 of 2 alike", so no two actions share a name.
- **Back to the link after signing in.** A signed-out visitor sent to sign in from `/notifications/<uuid>` keeps that path in a cookie (`weft-next`, 15 minutes, HttpOnly, SameSite=Lax, Secure on https). Sign-in, the second factor and the page of recovery codes end there instead of the home page, and use it up. Only that exact path shape is written or followed, so the cookie cannot send anyone to another site or page.
- **The app's address.** The worker reads `WEFT_BASE_URL` with the app's own rule (`readAppOrigin`, compared with the app's `readBaseURL` by a test): https, or http only on this computer, and no user name or password.
- **Follow-ups.** First, a stable operation key for the create form of an activity (S18): a replayed request would then return the first call's answer instead of making a second task, and two deliberate creations would stay distinct. Second, the reset and lock emails of S08 and S09 still carry the address in their effect payload, which no retention removes yet.

## S24b keeps one validator at every boundary and the theme with the owner

The contrast validator and the derivation rule of `design/identity/source` exist three times: in Python (the reference), in `packages/theme` (editor, Server Action, core) and in SQL (`0029_appearance.sql`), where a check constraint on `weft.company_themes` runs it, so no client can store a theme that fails. Unit and database tests pin the TypeScript and SQL copies to the Python values; a change to the rule changes all three in one pull request.

Only the Owner role changes the company theme, for now: the owner decided it, and DESIGN.md, the plan and the docs say so. Only the ready role Owner gets the `company_theme` bundle; Weft has no admin role, and the owner is the role that already sets roles and the disk cap. A separate right that the owner can give to other roles can be added later without breaking anything: the theme is already its own resource (`company_theme`) with its own bundle, checked by `grant_covers` in the Server Action, the core and the database, so a later change only has to let the owner give that bundle to other roles; the action, its audit, its undo and the stored themes stay as they are. The browser demo has Marco give Giulia the Owner role before she applies "Caldo". A person without the right gets `denied` whatever the theme holds: the Server Action and the core check the right before naming a malformed setting, and the database checks it again inside the action.

The light/dark/system mode and the single-key switch are personal state, like the notification choices of S24: not audited, changed only by the person through `weft.person_appearance_set`. The server writes `data-mode` when the choice is light or dark; for system, a small inline script reads `prefers-color-scheme` before the first paint and follows its changes. A page where no script runs still follows the device: `tokens-system.css` repeats the dark tokens under `@media (prefers-color-scheme: dark)` for `[data-mode-choice="system"]` without `data-mode`, so an explicit light or dark choice always wins. A unit test rebuilds that block from `tokens.css`, so the two cannot drift. Where only the head script is blocked and the app's scripts run, `RootAppearance`, which owns the root's attributes, follows the device's changes itself for the system choice.

Badge colours move to the palette of DESIGN.md. While an S24 app may still run, `0029` stores `grey` and `orange` exactly as the S24 app saved them, so the S24 reader keeps finding its own keys. S24b reads `grey` as `gray` and `orange` as `amber` wherever it shows them, in badges and in the colour select of Settings, and `0030` moves the stored keys once the S24 app is gone. The undo of a status change follows the palette in force: while the palette still holds `grey` (between `0029` and `0030`), it is exactly the undo of S24, which compares the keys as stored and puts back the key it recorded, so the running S24 app never receives `gray` and an edit from `orange` to `amber` stays undoable, the two being different colours there. After `0030`, undo compares the status with its record under either key, is not offered when the two keys are one colour, and puts back the key of today, so an S24 edit can still be undone across the upgrade.

The company theme carries a revision, a uuid that every change replaces. The editor sends the revision it was opened from; `weft.company_theme_set` takes the team lock, locks the theme's row and refuses with `WFT01` when the revision is no longer the current one, so two owners editing at once cannot overwrite each other unseen: the second gets "someone else changed the appearance" and the theme in use. The audit fact of a change holds, in the one `previous` array that every team change uses, the five values the change replaced and then the five it applied, the previous values read before the write and the applied values taken from the row the write returns. Undo puts back the first five, against the current revision.

A session that is already open takes a new company theme at its next client navigation to another path, without a reload: for a signed-in session, the root element requests `GET /appearance` when client navigation changes the path, which answers the attributes the server would write into a new page (no-store, no referrer), and draws them. A visitor makes no such request. What the server renders last wins: each new rendering of the layout (after a Server Action, for example) starts a new generation and aborts the read in flight, and an answer of an older generation is dropped, so a slow read never draws an older theme over one just saved. When the appearance cannot be read (before `0030`, a missing grant, a failed query), `/appearance` answers 503 `{"unavailable": true}` and the layout tells the page so; an open page then keeps the last appearance it drew instead of the default, so single-key shortcuts that a person turned off stay off. A new page still draws the default, as it must draw something.

The editor previews two sample screens, Contacts and Agenda, with the result of the contrast check below the sample screen and a summary of every pair it checked after that result. The samples are drawn with the app's own classes (rows, badges, links, type scale and radii), not with the real view components. The real Agenda and Contacts screens hold their own GET forms (the day of the agenda, the filters of the list) and links that would leave unsaved changes. Showing the real views needs them split into presentational parts that take fixture data; that is deferred to a later slice, with the Deals screen, which waits for deals. Ratios are shown cut, never rounded, to one decimal (`cutRatio`), so a 4.49:1 that fails never reads as 4.5:1. Apply, ⌘↵ and the confirmation stay off while the colour code is not a colour.

No accessibility dependency was added. `axe-core` (MPL-2.0) would pass the licence check of `apps/web` without a change to `license-policy.json`, but the rule is to prefer no new dependency, and the checks the slice needs fit in a small helper of the browser tests: contrast of rendered text against its composited background (opacity included), names of controls, focus visibility, forced colours, horizontal overflow, and the ARIA structure (required children and parents of `listbox`, `menu`, `tablist`, `radiogroup`, `list` and `tree`, ids named by `aria-controls`, `aria-labelledby`, `aria-describedby`, `aria-owns` and `aria-activedescendant`, and a combobox that says it is expanded must control a list that is shown). A probe test injects one broken example of each and checks that the helper names it. The command bar's empty answer is a status message outside the list; the list is hidden while it has no option. The fonts are the Fontsource variable builds, served by the app; their OFL notices are in `NOTICE`.

Plugins get no new surface: core view blocks inherit the company theme and the viewer's colour mode, plugin views use the same declarative block contract for future rendering by the core, and nothing in this slice lets a plugin add CSS or scripts (S27 keeps that rule).

## S26 Plugin lifecycle

Installing a validated card enables it. A disabled installation can be enabled
from its stored card or by replaying the same card. Remove an installation
before changing its card. A removed card can be restored by the same plugin ID
and publisher, including a different version. The host does not run schema
migrations in this slice. Publisher is a self-asserted manifest identifier.
This is a known limit until official release verification in S31. General
signing covers third-party publisher authentication later.

The database statement clock sets the 720-hour deadline. The instant exactly
720 hours after removal is still eligible. Tests move the stored deadline to
exercise both sides without waiting. The S04 writer supplies audit timestamps.
Both the bounded worker sweep and a fresh install after the deadline can purge
an expired installation. Fresh installs use a new installation ID. Purge
cascades to owned data and cancelled intents. The audit survives with its usual
retention. A purge during installation names the installing person and uses
the web channel. The periodic sweep names the retention worker.

S25 validates and normalizes uploaded JSON with its stable issue codes. All
person-initiated transitions use `weft_business` and an open session. SQL
independently checks the identity envelope and the normalized object, array
and entry shapes in declarations consumed by S27 and S28. S25 continues to
enforce the full semantic manifest contract. The ready Owner role holds the
S03 management bundle. All three tables use forced tenant policies. Migration
0032 creates the schema and bundles, and 0033 grants the entry points.

The six lifecycle actions are registered in SQL and the core. The transition
chooses the registered action under lock. A successful transition uses the
S23 team-effect receipt and the S04 writer, with the identity in
`previous: [plugin ID, version, publisher]`. The tuple holds the identity
recorded after the transition. A restore records the version it installs.
A refused request by a proved person opens a private failure-only attempt and
writes one failed fact without an audit body. The caller cannot supply the attempt or its actor, outcome,
body or time. A denied caller receives a refusal independent of whether the
plugin exists. Its failed fact uses an opaque target. Invalid manifests are
refused before the lifecycle runs. A replay that changes nothing creates no
fact.

The active declaration lookup is the seam for S27 slot rendering and S28
action and event access. `plugin_data_put`, `plugin_search` and
`plugin_job_queue` are seams for S27–S29 with no production caller yet.
Search stays behind the management right until the grants slice. The worker
can queue an intent while the job is declared and its installation is enabled.
Disable and remove cancel queued intents under the same row lock as enqueue.
S29 can add execution.

The PostgreSQL 19 lockout regression was in the product read. The SQL join
could skip the session check when no current account lock matched. Migration
0031 proves the session before scanning locks, including on an empty scan.

## S27 Declarative UI slots

The public plan points to design §I.3. The public checkout contains the plan
row, DESIGN.md and the S02 block contract. S27 uses the existing contact slot
as the only accepted slot, including for path-only declarations. A card
accepted in S25 or S26 with another slot must be edited before upload or
restore. The core and S25 validator share the registry through the MIT UI
package. The v2 `view` reference stays a required string and the host never
reads the file. Optional inline `content` carries both locales and a flat
list of blocks within the single-file flow and the depth limit. A path-only
or line-kind declaration stays a reference. There is one renderable tab per
plugin and up to eight tabs ordered by plugin ID. The UI shows the plugin ID
with its tab label and panel.

S27 renders the static blocks passively. Buttons and fields are disabled.
There are no URLs or record bindings. The live read first uses the S14
contact read and then discovers declarations using the S26 active projection
under the proved session. The response carries only validated static UI
content. The same S25 rules validate the manifest and the stored declaration.
The SQL projection matches the requested slot exactly. A stored declaration
with another slot is omitted before rendering, and an uploaded card naming
an unknown slot receives `unknown_slot`. S28 can add context tokens and
per-request grant checks at this boundary.
S29 can add code execution through its own runner.

The format-2 validator now uses the Unicode `u` flag for patterns and counts
string lengths in code points. Both follow JSON Schema. The outer properties
of a conditional object are required before choosing a branch. A failed
`propertyNames` check returns `pattern` outside capability maps and
`capability` within those maps. The standalone S02 block parser retains its
contract and supplies the semantic checks that JSON Schema cannot express.
Parity fixtures pin their shared block shapes.

Plugin view text uses character ranges frozen at Unicode 17.0. The CLI
and server therefore classify newly assigned characters and combining
marks the same way, even with different Node Unicode versions. Code
points unassigned in that snapshot stay refused until the ranges are
updated. A run of combining marks is limited to three. The slot clips
glyph ink at its boundary and clips plugin text separately from its
attribution. S27 refuses zero-width joiners and non-joiners (U+200D and
U+200C), including joined emoji and text in scripts that require those
characters. A later slice can revisit that limit.

The browser reads the slot outside the cached contact page with a private,
no-store request. It hides the views before history snapshots, keeps the
selected plugin ID, and restores tab or panel focus after a successful read.
It revalidates on navigation, history restoration and return to a visible
document. A visibility refresh keeps the current static view and focus
while the request runs. The live region announces a changed result.
A document left continuously visible receives the new state on its
next such read. S28 must enforce grants on each server request independently
of browser revalidation. The slot shows short loading and unavailable
messages. The slot requires JavaScript. The server still renders the
contact's existing details.

## S28 Context token and grants

The public plan cites phase 2 §C.2 and §I. The public checkout contains
the plan row and the S14, S25, S26 and S27 contracts. S28 uses a narrow
operation allow-list based on those contracts. It admits a named contact
read with fields `name` and `phone`, and an event projection of
`core.contact.created@1` with payload field `contact_id`. The dispatcher
asks `weft.plugin_event_for` as `weft_jobs` about one successful S04 fact.
The principal is each enabled tenant installation and the grants the owner
approved at install. Both the installed read grant and the subscription
must name the field. The fact supplies the target, independent of the
author's session or user grants. The S04 contact writer and S26 plugin
transitions share a tenant lock through commit. PostgreSQL records their
order under that lock, so the current enabled interval must begin in an
earlier transaction than the fact. Facts before this migration have no
order and are outside dispatcher projection. When S29 delivers or replays
an event, it must resolve recipients against this boundary and their
current grants again.
A separate person-bound event projection also requires S14 row visibility
and checks both declarations at every hop. The temporary Saluti host
integration matches the installed plugin ID and publisher. The other S27
views use static blocks.

The core generates a random 256-bit bearer. Its SHA-256 digest indexes the
private, forced-RLS context table, which holds the company, proved person
and session ID, operation, target, chain, revisions, field ceiling and
PostgreSQL deadline.
Only the digest crosses the database boundary. The bearer stays out of
browser responses and audit facts. The host re-proves the session for every
operation. The database validates the context and projects the fields in
one statement. Missing records, denied fields, invalid tokens and revoked
contexts share one refusal. The contact-tab request uses a visibility check
for slot discovery and a separate scoped context for its data projection.

Issuance takes the live intersection of the user's read rights and the
declared grant at every enabled chain hop.
Delegation takes a verified parent, appends one distinct plugin, and caps
both its deadline and fields at the parent's. The maximum chain length is
eight and token lifetime is 30 seconds. A nonblocking per-person lock
serializes the limit of 32 live contexts. Unique numbered slots cap the
tenant at 2,048 rows. Issuers skip contended slots and may reuse expired
ones. The host retries lock contention once and gives the slot a distinct
retry status if contention persists. The Saluti route releases its token
after use and logs a release failure separately. The retain pass
deletes up to 100 expired contexts. Uninstall deletes rows containing that
plugin anywhere in the chain. Issuance takes nonblocking shared locks on
the installation rows to order inserts with that cleanup. A request still
needs one user bundle for its entire contact projection. An installation revision changes
on a state or card change. Rechecking the revisions prevents an old token
from reviving after re-enablement, restoration or a reversal of a card change.

S29 must require a checked context token before allowing plugin processes
to reach the S26 `plugin_data_put` or `plugin_search` seams.

Migration `0035_plugin_context` adds business- and jobs-role grants. Stop
the S27 app, `work` and `retain` before applying it. Saluti 1.0 remains
installable with its static content
and receives data refusals. Remove and restore it from Settings to use the
Saluti 1.1 contact declaration.

## S29 Code-plugin runner (OC2 = A)

The engineering entry point is `@weft/core/plugin-runner`. The app and
standard jobs worker never start it. A dedicated Linux host must provide
systemd, Docker with the systemd cgroup driver and built-in seccomp, unified
cgroup v2 with `cgroup.kill`, and the configured `weftplugins.slice`.
The privileged launcher probes the kernel limits before accepting an
exclusive core connection. It checks each live container's namespace,
read-only root, temporary mount, rlimits, cgroup and privilege settings.
Its fixed control protocol admits a lease and a validated artefact digest
only. The launcher forwards attach pipes as bytes and labels the broker
stream separately from launcher messages. Each active broker parses
plugin frames under its own UID from a range of four reserved UIDs. It
has no capabilities, supplementary groups, or access to either socket.
The launcher waits for the broker scope to empty before reusing its UID. The core
also runs without root. The broker scope has 128 MiB memory, one CPU and
32 tasks. The defaults for all plugin containers together are 256 MiB,
two CPUs and 128 tasks, with swap disabled. The per-container defaults are
128 MiB, one CPU, 64 tasks, a 16 MiB temporary mount and a 2/3-second soft/hard
CPU rlimit. Configuration can tighten the engineering defaults. A missing
or mismatched limit stops launch.

The supervisor runs at most four containers and allows one active work
item per installation. A concurrent fact for a live recipient returns
`busy` so its dispatcher can retry. Each invocation gets a fresh process. The launcher
verifies a private copy of the exact digest, mounts it read-only and sends
no token until the cgroup probe passes. Per-work and per-call deadlines end
the whole container using the kernel cgroup. The core rechecks the context
for every request. A bounded liveness check also stops a revoked idle
handler. The core closes a silent launcher channel after 20 seconds and
returns `launcher_timeout`. Before issuing a new core lease, the launcher reaps orphaned
runner containers and empty scopes. A kernel file lock protects the
launcher socket and can be acquired again after its holder dies.

The host broker currently shares the engineering host's network
namespace. S30 must assess the broker's access to loopback and other
host services before user-facing execution.

Person calls keep the S28 user and session context. During a brokered
invocation PostgreSQL binds the code digest at first use after checking the
S28 token, installed ID, publisher and version. Subsequent use must present
that digest. The dispatcher issues a distinct 30-second
installation principal, with no acting user and a chain of one
`plugin_id@digest`. PostgreSQL binds it to one committed fact, the current
enablement sequence and the card revision. Delivery spends the token's
delivery right once. While the handler runs, callbacks present the same
token and use installation permissions. Each replay obtains a new token
and rechecks `plugin_event_for`. Revocation or a new enablement sequence
invalidates earlier tokens immediately. The current allow-list has no
cross-plugin action to delegate. A failed token release logs a fixed error
and leaves the delivery outcome and subsequent recipients intact.

The one mutating action creates an installation-owned S26 record under
one explicit create bundle. Its scalar values have exact field paths.
The idempotency receipt, record and S04 fact share a transaction. The
receipt includes the fact and the exact input. Each retained installation
keeps up to 2,048 receipts and then refuses new keys. S26 retention purges
receipts with the installation. The S04 audit body identifies the
installation, the event fact, the resource, the record key and the acting
person field. The latter is empty for an installation event. The existing management write and search
seams are outside the process RPC allow-list.

Stop the S28 app, `work` and `retain` before applying migration
`0036_plugin_runner`, which adds grants for `weft_business` and
`weft_jobs`. Restart them after migration.

## S30 Barrier gate on the target

Production takes the image ID and resource ceilings from the approved report.
The runner fingerprint covers the execution boundary, context SQL, protocol,
fixture, native command and lockfile. Trust comes from the target's root-only
Ed25519 private key and the reviewed PR enrolling its public key before the
run. The signed evidence provides the full result set. CI checks the measured
source and ancestry, including that the signing key was active at the tested
commit. Rotation retains the former public key as retired and makes older
evidence stale. CI uses a separate fixture key. No target key or report is
committed by the implementation PR. The launcher checks live host facts, UID
range and both groups. Settings shows the release-evidence result. The fingerprint now includes the assistant-read broker and the MCP plugin tools. When `packages/core/src/plugin-runner/assistant-read.ts` is present, it also includes migration `0065_plugin_assistant_read`. When `packages/core/src/plugin-runner/mcp-tools.ts` is present, it also includes migration `0066_plugin_mcp_tools`, `deploy/test-server/compose.plugins.yaml`, the launcher installer and unit, `deploy/test-server/install.sh`, `packages/core/src/grants.ts`, `packages/mcp/src/protocol.ts`, `packages/mcp/src/server.ts` and `plugins/vendite/release`. When `packages/core/src/tools/mcp-name.ts` is present, it is included too. A target measured before that change reports `barrier_report_stale` until it is measured again.

The broker opens in its own network namespace before credentials are
lowered. It has only the loopback interface and the inherited pipes. The
native probes verify the brokers' network namespaces differ from each
other and from the host. The production launcher also retains the live
kernel checks from S29.

## S31 Official plugin integrity

The core release is the trust anchor. The build scans the explicit file
inventory beside each official `release/` directory and emits a sorted
SHA-256 inventory into the core. Builds and tests use the same local package
reader. The runtime package contains shipped files. Workspace dependencies
and test sources live alongside it. Vendite's placeholder becomes eligible
once it has a release directory and its inventory. The S29 engineering
runner discovers the compiled `plugin.mjs` entries automatically.

The host copies the complete tree to a private stage whose name includes the
package digest and verifies every copied file. The declarative host uses
the verified manifest in memory. The runner publishes the verified bundle
at the existing S29 content address. The launcher checks its separate
private copy before mounting it read-only. The verifier hashes each completed
private copy even if it cannot read another entry. A complete copy captured
during a rewrite can prove a mismatch. When the bytes cannot prove a mismatch,
Weft logs the stable reason and relative entry and leaves the plugin state
as it was. An extra file fails the inventory check on the next load.
The host caches a successful check by the compiled digest and the source
tree's file set, inode, size and timestamps. Every load checks this identity.
Four fresh verifications can run per process, with eight slots in the
500 ms waiting queue. Cache hits use only the metadata check. At startup the web
host and engineering runner sweep private stages older than one hour.

Integrity uses local bytes and the compiled digests. S25 admission and
the S26/S28 authorization rules still apply. The verified official ID and
publisher pair gets this check. Third-party declarative cards retain S26's
admission path. A different uploaded card is an admission conflict when
the bundled files pass. A previous installed card yields
`release_mismatch`. The owner removes and restores it through S26 retention.
An actual file mismatch yields `integrity_mismatch`. A verification outage
yields `integrity_unavailable` and does not change plugin state or audit.

The lifecycle checks under S26's team lock. A load refusal quarantines only the installation revision examined by the trusted host. The update cancels queued jobs and preserves data. The S04 failure fact and the state change commit together. The owner sees the failure in the current locale. Stop the old app, `work` and `retain` before applying `0037_plugin_integrity`. The migrator refreshes the official identity allow-list from the compiled release. S31 reuses `weft_jobs` for the verifier's official card lookup and quarantine. This keeps those grants out of the sign-in role and uses the existing provisioning for the jobs role. The web now holds a jobs credential that can also claim and finish jobs and effects. A separate verifier role would narrow that access and require its own provisioning and deployment. The database-backed web process checks `WEFT_JOBS_DATABASE_URL` before listening.

## S32 Vendite skeleton

Sales is an official code plugin, not a second runner or a second integrity
check. The package `plugins/vendite` is AGPL-3.0-only. Its `content/` texts
are CC0-1.0. The card declares four capabilities at version 1 and four read
actions. The code entry answers `vendite_not_ready` for those actions and
`invalid` for any other operation, including one of 120 bytes and one of 121
bytes. It does not create products, prices, tax, deals, quotes or orders.

Default installation runs when a plugin manager loads the app with a full
session, including the first owner after enrolment and an upgrade of an
existing company. It is not part of owner creation, because that session is
not a full session yet. The S31 copy check runs first. A mismatch records
`core.plugin.integrity_mismatch` through the existing audit writer and does
not store the package. `0039_plugin_install_barrier` adds `weft.plugin_install(text, boolean)`. A false flag inserts, restores and re-uploads as disabled, and turns an already enabled match off. The one-argument `plugin_install` still passes true. Sales default installation uses that one-argument call. A verified card is installed through `plugin_install`.
On that default path, when the barrier is not `barrier_ready`, the same transaction writes
the barrier code on `vendite.settings` / `gate` and then disables the plugin.
A later ready report enables it only when that marker is still a barrier
code. A person's disable writes `user` first, so a later ready report does
not turn Sales back on. Disable and enable keep every `plugin_data` row.

The menu slot is `app.menu`. The core maps `com.weft.vendite` to `/vendite`
and uses its own Italian and English labels. The link is rendered only when
the plugin is enabled and the barrier is `barrier_ready`. `reconcileVenditeMenu` reconciles once per shell render. When the official plugin is already enabled and that reconcile saw `barrier_ready`, the menu slot read reuses that result and does not stat the report again. A failed reconcile still falls through to `venditeMenu`, which reads the barrier on its own. `plugin_disabled`
is the answer at the page action and at `POST /vendite/action` whenever the
plugin is not enabled. The page does not start the runner. `venditeAction`
starts the S29 target runner only after the barrier is `barrier_ready` and
the plugin is enabled. There is no test flag that production can set to skip
that check. Enabling any official plugin that has `plugin.mjs` returns
`denied` while the barrier is not ready. Saluti has no code entry, so its
enable path is unchanged.

`0038_vendite_settings` adds `weft.plugin_data_get` so a disabled plugin's
record can be read by a plugin manager. It is outside the barrier
fingerprint. Committing the generated official inventory, and the runner and
plugin host edits this slice needs, changes the S30 fingerprint. A target
measured before this commit can report `barrier_report_stale` until it is
measured again. That keeps coded plugins off. No manual integrity list is
required: the release build includes every official plugin that has
`release/` and `release-files.json`.

Stop the old app, `work` and `retain` before applying `0038_vendite_settings` and `0039_plugin_install_barrier`.

## S33 catalog and tax packs

Products, variants, price lists and the selected tax regime are core `catalog` records in [`0040_catalog_tax.sql`](../packages/core/migrations/0040_catalog_tax.sql). They are not Vendite actions. Money is integer cents and the only currency is `EUR`. A price list stores whether VAT is included; included is the default. Tax is half-up basis points from the selected regime category. The company selects exactly one regime. There is no default regime, and a price preview runs only when `weft.tax_readiness()` is `ready`. Readiness is `missing`, `disabled`, `unverified` or `ready`.

[`plugins/tax-it`](../plugins/tax-it) and [`plugins/tax-sm`](../plugins/tax-sm) are data-only providers of `tax.regime` version 1. Italy ordinary VAT is 2200 basis points from 2013-10-01 and has no unverified mark. San Marino ordinary import tax is 1700 basis points from 2011-11-22, is not VAT, and ships with mark `unverified` until `core.catalog.regime_checked@1`. Vendite `requiresCapabilities` is `tax.regime` `^1`. `weft.tax_capability_refusal` answers `capability_missing` unless that selector is satisfied and a provider is present. The four Vendite actions still answer `vendite_not_ready`. Quotes and orders are not in this version. Deals are S34.

The licence gate admits `plugins/*/content` only when the file is inert. A purpose document must match `tax.regime@1` with purpose `tax-regime`. Generic records, documents over 16384 bytes, executables, shebangs, hidden files and package or build manifests are refused. The database document limit is 32768 bytes and is separate from that gate.

A price list and a price can be saved before a regime is ready. Only the line preview calls `weft.tax_line` when readiness is `ready`. `weft.tax_regime_store` returns `regime_conflict` when another pack already stores that regime id. The document stays through disable and retention and is deleted on purge. `weft.tax_provider_present` is true only for an enabled pack that provides `tax.regime` version 1 and has that document. `0040_catalog_tax` grants 16 functions to `weft_business`. Stop the old app, `work` and `retain` before applying it. An old process refuses those grants on its next connection.

## S34 deals

**2026-12-15.** A won move runs `core.contact.became_customer@1` in the same transaction as `core.deal.moved@1`. [`deal_move`](../packages/core/migrations/0042_deals.sql) writes only the deal stage. The sixth returned value is `t` when the destination type is won and the contact is not a customer yet. The move action then follows with the customer action. The deal row stores `contact_id` and never writes the contact. Follow-up actions stay inside the core. Undoing the move restores the previous stage and leaves the customer status. A second won deal does not change the status again. The list shows a deal when a deal read grant covers the title, evaluated with the site and assignee of that contact, not an absorbed one. Warehouse sees contacts and has no deals. `0042_deals` grants 10 functions to `weft_business`.

**Reason:** the customer change and the stage change commit together, or neither does. A denied customer follow rolls the move back. The contact status is the contact's own field, so undoing a stage does not undo it.

## S35 draft quotes

**2026-12-15.** [Migration 0043](../packages/core/migrations/0043_quotes.sql) binds each line kind to its first provider and publisher. The enabled provider must still declare the kind at the registered capability version. This prevents a reused plugin ID from taking over old lines. Unavailable kinds still display their stored text.

S35 required enabled Vendite for quote changes. S41 generalises this check to the selected provider. The live barrier still applies to direct actions and undo.

## S36 quote money

**2026-12-15.** [Migration 0044](../packages/core/migrations/0044_quote_money.sql) stores amounts as integer euro cents. Tax rates and discounts use basis points. This keeps fractional percentages exact without floating-point arithmetic. Multiply the unit price by quantity first. After each discount, round the remaining amount half up to the nearest cent. For example, 10% off €0.05 leaves €0.045, which rounds to €0.05. Rounding the discount first would leave €0.04.

A new draft needs a ready tax pack. It saves the regime, pack ID and version, currency, rounding, discount rule and document percentage. Both the price preview and the draft use the company’s local date. The draft keeps the categories and rates in force when it was created. Each priced line takes the current unit price and VAT mode from its list and the rate from the draft. It saves those values, the category, line discount, net, VAT and gross. A list change affects the next line. A pack change affects the next draft. Older drafts stay unpriced because their original prices and rates are unknown.

The line discount runs first in all three modes. For VAT-inclusive prices, round the net and take VAT as the difference. For VAT-exclusive prices, round VAT and add it to the net. Text lines contribute nothing.

- `none` allows only line discounts.
- `before_tax` (default) applies the document percentage to each discounted line before calculating VAT.
- `after_tax` applies the document percentage once to the gross total. [Quote totals](../packages/core/src/quotes.ts) subtract the rounded amount due from the gross total to find the discount. Each VAT rate gets a share proportional to its gross amount. Allocate whole cents first, then give spare cents to the largest fractional remainders, breaking ties in favour of the lower rate. Recalculate net and VAT from each rate’s discounted gross. This preserves the exact amount due regardless of line order.

Migration 0044 changes the [function grants](../packages/core/src/grants.ts) for `weft_business`. The role can call the new versions of `quote_create` and `quote_line_add`, which accept discounts and, for lines, a tax category. The old entry points become internal so writes cannot bypass the new checks and receipts. The role also gains `quote_document_for`, `quote_rule` and `quote_rule_change`. `quote_document_for` reads lines and amounts in one statement so totals still match the displayed lines during concurrent removals. The old app would reject the new grants on connection, so stop it before migrating.

## S37 quote numbering

**2026-12-15.** [Migration 0045](../packages/core/migrations/0045_quote_numbering.sql) gives a quote its number when it is created, in the same transaction. A failed creation rolls the number back, so the series stays gap-free. Numbering at a later step, such as sending, would leave drafts that are never sent without a number.

Allocation locks the counter row of the company, series and year with a row lock in the creating transaction. Concurrent sessions wait for each other and get consecutive numbers. The year is the creation year in the company's time zone.

The database defines the document key once, in `weft.document_key()`: NFKC, no Unicode whitespace, U+0130 written as i with a combining dot, then lowercase. [Core](../packages/core/src/numbering.ts) calls it instead of copying it, because JavaScript and PostgreSQL lowercase U+0130 differently. `weft.document_numbers` reserves each displayed number by that key per company, so one number identifies one document across both series and every format.

All revisions of a quote share the reservation of its first revision. Revisions are linked by `revision_of` and `lineage`, never by their printed number.

## S38 quote print

**2026-12-15.** [Migration 0046](../packages/core/migrations/0046_quote_print.sql) reserves a print before the PDF is stored. [`printQuote`](../packages/core/src/quote-print.ts) stores the bytes, reads the stored object back, and publishes only when the digest and size match. Publication is the audited action `core.quote.printed@1`. A failed or thrown check releases the reservation at once. `weft.quote_print_reap`, granted to `weft_jobs`, deletes reservations still unpublished after one hour and queues their bytes only when nothing else names them.

**Reason:** a fact must name bytes that are still in the store. The reservation is written before the bytes go to disk, so the file sweeper keeps them. The read-back refuses a missing or damaged object, including one an earlier print stored, and no fact is recorded for it.

**2026-12-15.** A character the IBM Plex Sans files cannot draw is refused before anything is reserved. [`printCoverage`](../packages/core/src/print.ts) reads that coverage from the font files with fontkit. The same refusal applies when either print-settings box is saved. The PDF never drops the character.

**Reason:** a missing glyph would print a document that is not the quote. The font files say which characters they contain, so the check does not keep a second list.

**2026-12-15.** Page size, type sizes, colours and labels live in [`plugins/vendite/content/print/quote.json`](../plugins/vendite/content/print/quote.json). That file is CC0 content, admitted only as `print.template@1`. The demo sample is admitted as `print.sample@1`. The labels say Tax, in English and in Italian, and never VAT.

**Reason:** the template is data, not code. A tax pack may compute a tax that is not VAT, so the printed word stays neutral.

**2026-12-15.** PDFKit 0.21.0 draws the layout with compression off. `CreationDate` and `ModDate` are the revision date, and the font subsets come from that input. The renderer does not read a clock, a random source or the locale of the machine.

**Reason:** the same input then yields the same bytes, so two prints of one revision can share one stored object and one sha256.

## Workspace palette and compact navigation

**2026-12-15.** The running app uses the `WORKSPACE` palette in [`tokens.py`](../design/identity/source/tokens.py), aligned with the public site. The original `COLOR` palette stays the contract for saved company themes, shared by Python, TypeScript and PostgreSQL, so saved themes and the database check do not change. For a custom theme, `workspaceTokens` in [`packages/theme`](../packages/theme/src/company.ts) checks custom text against tint, active tabs and soft panels and moves it toward black or white when needed. The chosen fill and label stay as saved.

The compact navigation choice is per device, kept in browser storage, and never in the database. Dark checked rows use `bg/select` `#161930`: on the active-tab colour `#303452` the checkbox fill `#4F5BD5` reaches only 2.18:1, and on `#161930` it reaches 3.1:1.

## S39 quote acceptance

[OC3](../docs/piano-cuore.md) assigns acceptance to the salesperson. The signed sheet belongs to the revision. S23 streams the upload, detects its type and stores the bytes under the company and SHA-256. The runtime issues a single-use receipt bound to the person and revision. The business role can consume it only through the quote action. One `core.quote.accepted@1` fact records both the upload and acceptance, including the number, revision, receipt ID, hash, byte size and media type.

[Migration 0047](../packages/core/migrations/0047_quote_acceptance.sql) takes the same row lock as revision and rechecks the draft status, the presence of a line and the saved tax snapshot used to calculate totals. Drafts created before 0044 without that snapshot cannot be accepted. Database triggers prevent updates and deletes of the accepted row and changes to its lines. The S23 cleaner retains the bytes of signed sheets. The download checks the same read permissions as a stored print and verifies the hash. It stays available while Sales is off.

## S40 orders

[Migration 0048](../packages/core/migrations/0048_orders.sql) locks the immutable accepted quote. Each order revision stores its own lines and tax snapshot. A unique company, source revision and order revision tuple prevents duplicate creation or branching. The first revision uses the signed amounts even if the current pack changed. An amendment preserves the stored money of every retained line and the signed document discount. Only added lines take the current price, VAT mode, category rate and discount rule. The current snapshot supplies the amendment form and is checked again on save. A final discount applies once to the subtotal of lines governed by the after-tax rule. Lines governed by another rule keep their saved net and VAT. Both creation and amendment require tax readiness.

The registry targets the source quote for access and history. The creation action follows with the existing deal move, which requests the customer change when needed. Without a linked deal it requests the customer change directly. The order number, snapshot, changes and success facts commit together. The order references the exact deal move by company, deal and sequence under the deal lock. The deferred foreign key checks the follow at commit. That move has no history inverse. A deal already won needs no new move. Each amendment receipt includes the operation and the full added or removed line.

## S41 Sales replacement

**[proposal]** The owner explicitly selects one enabled provider per company and Sales capability in Settings. [Migration 0049](../packages/core/migrations/0049_sales_bindings.sql) preserves the default Sales assignments on upgrade. A second installation cannot silently take over. A disabled provider keeps its assignments until replaced. A manager re-enables consumers after a manual shutdown. Automatic barrier recovery restores only eligible consumers suspended by that outage, with lifecycle facts. The first-install default does not repeat after a purge.

The [binding check](../packages/core/src/sales-bindings.ts) uses the core version-one reader under the lifecycle lock. A replacement must declare the matching record type and read fields in [its manifest](../docs/site/content/docs/developers/plugins.mdx). The official package retains its built-in reader. Saved text keeps external line kinds readable. A document switch verifies saved lines, order revisions and signed object hashes before changing the assignment. Record ids, numbers, stored bytes and audit facts stay in place. The code-plugin barrier continues to apply to writes.

Deal writes require `sales.deals`. Products, variants, lists and prices require `sales.products`, including for core catalog actions. Both need a ready barrier. Tax pack setup remains available before Sales installation.

## S43 delegated credentials

**2026-12-16.** Delegated access uses a separate login, `weft_assistant`, the sixth database role. It is not a superuser, cannot bypass row-level security, and owns nothing. The web app and the workers do not connect as it. `weft.bind_assistant` checks the token with the read-only verifier and stores the person, the credential and the connection on `weft.session_proofs` for the current transaction only. A transaction keeps one proof. Reads and changes take that person, then check the person's grants, including again at the writer. History records the person and the credential. Disabling access or an administrative authenticator reset revokes affected connections at once. A password change, a password reset or authenticator lockout invalidates existing credentials at commit. Recovery does not reactivate them. A read already in progress may finish on its original snapshot. `retain` and `work` remove invalid credentials and record the revocations. The MCP process lists twenty-one core read tools at both access levels. A write credential also lists twelve ordinary changes and five confirmation requests. While the official Sales plugin `com.weft.vendite` from publisher `weft` is enabled and the barrier is ready, it also lists four Sales changes and eight Sales confirmation requests, so the person approves thirteen requests. Sales tools are extra and follow [MCP Sales](#mcp-sales). See [MCP writes](#mcp-writes). The app serves the connection screen, client registration, token exchange and revocation. The edge forwards `/mcp` and the protected-resource path to the MCP process, and forwards `/oauth` and `/confirm` to the app. See [assistant credentials](../docs/site/content/docs/self-hosting/security.mdx).

**Reason:** the login that can read session tokens must not also be the login that acts for a person. A delegated credential is proved inside the transaction, then checked against the same grants as that person.

The 2026-12-09 session proof still applies to a browser session on `weft_business`. It is not the only way a transaction stores a person: `weft_assistant` stores one too, and a second credential in that transaction is refused.

## S44 assistant tool catalogue

**2026-12-16.** Each core action version is classified once, as exposed, confirmable or excluded. [0053_credentials.sql](../packages/core/migrations/0053_credentials.sql) adds the class column, the excluded default, and the exposed and confirmable lists. [0054_tool_catalogue.sql](../packages/core/migrations/0054_tool_catalogue.sql) inserts `core.contact.status_changed_many` as confirmable and moves `core.contact.file_removed` to excluded. [catalogue.ts](../packages/core/src/tools/catalogue.ts) describes those classes. No transport or dispatcher reads that module.

Follow paths live in `weft_meta.assistant_follows`. A path names a reviewed root, a parent and a child action version. [0055_confirmations.sql](../packages/core/migrations/0055_confirmations.sql) reads that row when a confirmed child step opens, and refuses a child that is not on the path. The path still grants no permission.

When an attempt carries a confirmation, `weft.team_effect` first selects a pending attempt whose lease is still open. An attempt whose lease has already expired is not selected, so the function raises `a change of the team runs only inside its admitted call`. After that select, it locks the review and marks the matching step checked. The step must already be claimed, the review must be `bound` to the same web session, and the arguments must equal the stored step, including an empty object. SQL `NULL` is refused (`assistant_excluded`). A step that is then missing, past `bound_until`, or whose lease expires after the select raises `confirmation unavailable`.

**Reason:** the catalogue can name what a later assistant may call. The confirmation row, not the catalogue module, is what allows one reviewed call to run.

## Delegated write review

**2026-12-16.** `weft.request_confirmation` runs as security definer. It was granted only to `weft_assistant` until [`0060_assistant_writes.sql`](../packages/core/migrations/0060_assistant_writes.sql) revoked that grant. `weft.assistant_request` is the entry point for a new invitation. `weft.request_confirmation` still requires the current proof to be an assistant write credential, stores the plan snapshot and the handler input, and returns only the request id. `weft.review_confirmation` is granted only to `weft_business`. A null decision opens the page. Only a review that is still `pending` inserts a nonce for that web session. An approved review returns no nonce. The nonce is stored as SHA-256 and expires at 10 minutes or at the invitation, whichever is sooner. A decision deletes that nonce and every other nonce for the request, so one pending review accepts one decision. The page at [`apps/web/app/confirm/[id]/actions.ts`](../apps/web/app/confirm/[id]/actions.ts) sends the request id, `approved` or `denied`, the nonce and the digest. A retry after approval sends the request id and `retry`, then calls `executeConfirmation`, which requires a web session and runs only while the review state is still `approved`. The server action ignores any other form field.

**Reason:** the browser must not choose the action, the target or the handler input. Those were stored when the assistant login asked for review. The person only accepts or refuses that snapshot, with a nonce bound to this session and this page.

**2026-12-16.** Delivery of that review is pinned to three push hosts: `web.push.apple.com`, `fcm.googleapis.com` and `updates.push.services.mozilla.com`. Enrolment refuses any other endpoint, and `weft.push_devices` rejects it. `weft.claim_push` only extracts the host name. The worker refuses any other host before it connects. The worker resolves the host after it releases the database connection, accepts only public addresses, and posts once on a new socket with no redirect. The push body is a title and the request id. The mail effect payload is only `kind` and `template` (`assistant_confirmation`). `work` runs push beside SMTP, and still starts when mail is off.

**Reason:** a review link must not be posted to an arbitrary URL, and a mail outage must not stop the phone notice.

## S47 OAuth grants

**2026-12-16.** [0057_oauth.sql](../packages/core/migrations/0057_oauth.sql) stores public clients, authorization grants and refresh-token digests. `weft_runtime` alone may execute `weft.oauth_register`, `weft.oauth_redeem`, `weft.oauth_rotate` and `weft.oauth_revoke`. No login role receives an issuance function. A code binds to one client, one callback, the resource ending in `/mcp`, and an S256 challenge. On refresh, omitting `resource` keeps this installation's `/mcp` audience; a supplied value must match it. A second use of a still-valid code, or of a spent refresh token with a matching proof, disconnects the assistant and inserts one `assistant_reuse` bell row. A failed proof leaves the connection. Access and refresh values are stored only as SHA-256 digests. Approval ends after 90 days or 30 days without use, and refresh does not count as use. Each installation holds at most 300 clients, 60 new registrations in a rolling hour, and 10 from one source address in that hour.

[`oauth.ts`](../packages/core/src/oauth.ts) publishes that protocol for a public client: `token_endpoint_auth_methods_supported` is `none`, the only code challenge is S256, and registration is dynamic. The web server mounts `createOAuthResponder` for registration, token, revocation and the authorization-server document, and writes that reply's status, headers and body. `createOAuthBackchannel` still wraps the same reply as a Fetch response for tests. The edge sends MCP and the protected-resource document to the MCP process. Both Caddy logs delete `request>uri`. See [assistant credentials](../docs/site/content/docs/self-hosting/security.mdx).

**Reason:** a public assistant client cannot keep a secret, so the proof is S256 and the resource is fixed to this installation's `/mcp` audience. The database must be able to redeem a code before a browser consent screen exists, and the edge must not write a code or a token into a log line. Issuance stays out of every login role so only a later browser issuer can create a pending grant.

**2026-12-17.** [`apps/web/server.ts`](../apps/web/server.ts) admits an anonymous `GET /oauth/authorize`, one with no session cookie, on the `authorize` route: 16 a second, 12 in flight, and 4 a second and 4 in flight from one network. A request that is admitted still waits until `1000 / 16` milliseconds after the previous anonymous authorize lookup. Each waiter already holds its admission slot, and its deadline is already running. A lookup that is not behind another starts at once. Closing the response before the lookup runs removes that waiter from the queue and does not spend the next interval. The following lookup keeps the interval of the last lookup that did run. [`authorize-pacing.ts`](../apps/web/lib/authorize-pacing.ts) implements that queue. The OAuth body stays unread until the handler admits the request. A refused request (HTTP 429) waits one turn (`setImmediate`) when the request is not complete, then answers without reading more body bytes. [`apps/web/server.ts`](../apps/web/server.ts) does that for OAuth, and [`packages/mcp/src/server.ts`](../packages/mcp/src/server.ts) does it for `/mcp`. A finished MCP post can keep the connection. An unfinished upload closes it.

**Reason:** the framework shares its event loop with sign-in. Starting every admitted lookup in one turn would let a burst occupy that loop before the rate window moves.

## Browser consent

**2026-12-16.** [0058_consent.sql](../packages/core/migrations/0058_consent.sql) grants `weft_business` `weft.assistant_settings`, `weft.assistant_policy(uuid, boolean)`, `weft.assistant_disconnect(uuid)`, `weft.assistant_language(text)` and the consent functions `weft.oauth_continue`, `weft.oauth_review`, `weft.oauth_consent_lock` and `weft.oauth_consent_issue`. `assistants_enabled` stays false until an owner sets it. Only an owner may change the company flag or a role's `assistants_allowed`. Settings reads those rows and hides the sections when PostgreSQL answers `42501` or `42883`. A person lists only their own live usable connections. An owner lists every person's. Disconnect calls `weft.revoke_assistant`.

The web app mounts [`createOAuthBrowser`](../packages/core/src/assistants.ts) on `GET /oauth/authorize`, `GET /oauth/continue/[rid]` and `POST /oauth/consent`. The page [`/oauth/consent/[rid]`](../apps/web/app/oauth/consent/[rid]/page.tsx) posts the request id, the nonce, the level (`read` or `write`) and the authenticator code. It does not post a token. `/oauth` responses send `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. The test-server edge forwards `/oauth` and `/confirm` to the app and forwards `/mcp` to the MCP process. See [MCP reads](#mcp-reads).

**Reason:** the owner must be able to turn assistants on, and a person must be able to disconnect. The consent form must not be framed or cached, and a rolling install must keep Settings working before `0058_consent` exists.

## MCP reads

**2026-12-16.** [`packages/mcp`](../packages/mcp) is a separate process. It connects as `weft_assistant` and serves `POST /mcp` plus `GET /.well-known/oauth-protected-resource/mcp`. [`0059_assistant_reads.sql`](../packages/core/migrations/0059_assistant_reads.sql) records an admitted request on the person and on the connection. The person limit is 240 hits in one minute. The connection limit is 120 hits in one minute and 2,000 hits in one hour. A request over either limit is not stored. `tools/list` at read access returns the twenty core tools in [`reads.ts`](../packages/mcp/src/reads.ts) plus `confirmation.result`. Ten further Sales reads in that file are listed only while the official Sales plugin is enabled, as [MCP Sales](#mcp-sales) records. A read-only token answers 403 for the seventeen core write and confirmation tools in [`operations.ts`](../packages/mcp/src/operations.ts), and for a Sales write that the same gate has made available. On protocol `2026-07-28`, a name outside the available set, including a Sales tool while the plugin is off or `contact.file_remove`, answers HTTP 400. On `2025-11-25` and `2025-06-18`, the same name answers HTTP 200 with JSON-RPC `-32602`. The process also caps `/mcp` at 50 new requests a second, 32 in flight, 10 a second from one network and 4 in flight from that network, and 4 in flight for one token. The body limit is 256,000 bytes. Compose starts this process and the edge proxies only `/mcp` and the protected-resource path to it. Paths under `/mcp/` answer 404. A new company keeps `assistants_enabled` false, so a token cannot read or change records until an owner turns assistants on.

**Reason:** assistant reads must not share the web server's database pool, and a burst must be limited per person and per connection before a query runs.

## MCP writes

**2026-12-16.** [`0060_assistant_writes.sql`](../packages/core/migrations/0060_assistant_writes.sql) adds `weft.assistant_write`, granted only to `weft_assistant`. It requires an assistant write credential. One person shares 30 writes in one minute and 10 of one bucket in ten minutes, across connections. `contact.mark_customer` uses the `contact.status_set` bucket. `history.undo` uses the bucket of the undone fact when that fact is one of the ordinary contact changes listed in the function, and otherwise uses `history.undo`. Crossing the status bucket raises `use_bulk_tool`. Any other overflow raises `slow_down`, which the MCP process returns as HTTP 429. The same migration stores request-key digests on `weft.assistant_request_keys` with forced row-level security. A key can be claimed before its invitation is inserted in the same transaction. It is reusable ten minutes after the confirmation ends. Without a key, identical arguments share one request until that window.

[`operations.ts`](../packages/mcp/src/operations.ts) runs twelve core ordinary tools immediately and five core confirmation tools only after a person decides in Weft: `contact.merge`, `contact.unmerge`, `contact.status_bulk`, `person.roles_set` and `person.sites_set`. [`writes.ts`](../packages/mcp/src/writes.ts) treats an echoed `requestState` as a poll of `weft.confirmation_result`. It does not create, approve or execute a request. A `2026-07-28` client that declares `elicitation.url` receives `input_required`. Without that declaration, that version and `2025-06-18` return a tool result with `status` `confirmation_required`, the confirmation id and the review URL. `2025-11-25` returns error `-32042` with the URL. The MCP process imports registry entry points from `@weft/core/mcp-writes`. The OAuth module stays on the transport-only import.

**Reason:** a client must not be able to approve its own write by echoing state, and a write credential must have its own sliding limit separate from the read counters.

## Personal MCP keys

**2026-12-16.** [`0061_personal_keys.sql`](../packages/core/migrations/0061_personal_keys.sql) adds `weft.assistant_key_forms` with forced row-level security. A form expires in ten minutes and is bound to the session that opened it. One person may hold ten open forms. Cancel deletes the form only for that session. `weft.assistant_key_issue` accepts level `read` or `write` and an integer of 1 to 30. The deadline is the issue time plus that many periods of 24 hours. The app shows the bearer once. The database stores a 32-byte SHA-256 digest on `weft.assistant_tokens` with audience `mcp`, `read_only` when the level is `read`, and no refresh token. The connection kind is `key`. Issue uses the same authenticator, lockout and `last_step` as sign-in. Five failures set `locked_at`. A later issue returns `not_enrollable`, and an existing key then fails reads with `42501`. `weft.assistant_key_form`, `weft.assistant_key_cancel`, `weft.assistant_key_lock` and `weft.assistant_key_issue` are granted to `weft_business`. `weft.sweep_assistants`, granted to `weft_jobs`, also deletes expired forms, 1,000 at a time. History and notifications expose kind `key` only when the viewer can see that person. `weft.review_confirmation` adds display data and leaves the approved snapshot and its digest unchanged.

**Reason:** the bearer must not be recoverable from the database, and a key form must not consume an OAuth request slot.

## MCP Sales

**2026-12-16.** Sales tools are gated on each request. [`dispatch`](../packages/mcp/src/protocol.ts) calls `salesAccess` on every `tools/list` that has no cursor and on every `tools/call` whose name starts with `catalog.`, `deal.`, `quote.` or `order.`. [`weft.assistant_sales_enabled`](../packages/core/migrations/0062_assistant_sales.sql) is true only when this company has plugin `com.weft.vendite` enabled and that plugin's publisher is `weft`. A replacement capability binding does not turn the tools on. While the function is false, those names are omitted from the list. A call uses the same unknown-tool result as any other missing name: HTTP 400 on protocol `2026-07-28`, and HTTP 200 with JSON-RPC `-32602` and message `Unknown tool or invalid parameters` on `2025-11-25` and `2025-06-18`. While the function is true, the ten Sales reads are listed at both access levels. The four Sales changes, `deal.create`, `deal.move`, `quote.create` and `quote.line_add`, are listed and callable only for a write credential when [`salesBarrierReady`](../packages/core/src/quote-gate.ts) returns true. That function returns a boolean and is true only when the barrier status is `barrier_ready`. A read token still receives HTTP 403 for a write that the gate has made available. The check runs again on the next request, so disabling the plugin hides all twenty-two names on the next list or call. [`server.ts`](../packages/mcp/src/server.ts) passes [`salesDiscoveryBarrier`](../packages/core/src/quote-gate.ts) only for a `tools/list`. That function stats the barrier report, treats a missing file as not ready, and reuses one answer for up to three seconds while the report's modification time is unchanged. A `tools/call`, and a confirmed writer, use [`salesBarrierReady`](../packages/core/src/quote-gate.ts) and read the live report.

The MCP schemas for `quote.create` and `quote.line_add` have no discount field and reject any extra property. Sending `discountBps`, `discount` or `discount_bps` is invalid input and returns `Invalid arguments or expired cursor.` The stored draft and a priced line created through MCP have `discount_bps` 0.

The SQL writer also refuses a discount that the line would inherit. In [`0062_assistant_sales.sql`](../packages/core/migrations/0062_assistant_sales.sql), `weft.quote_create` and `weft.quote_line_add` raise `assistant_excluded` with errcode `42501` when the current proof credential is not `web` and `p_discount` is not 0. After the line insert, a priced line on a locked draft whose `discount_bps` is not 0 raises `assistant_excluded` with detail `discount_web_only` and rolls the line and its effect back. Both the `assistant` credential and the `assistant_confirmed` credential take that path. MCP maps that detail to the tool error `discount_web_only`. A priced line inherits the document discount, so refusing only a non-zero line argument would still apply a discount that was set in the app.

**2026-12-17.** The same write gate lists eight Sales confirmation tools: `quote.cancel`, `quote.line_remove`, `catalog.price_set`, `catalog.regime_select`, `catalog.numbering_set`, `catalog.quote_rule_set`, `order.create` and `order.revise`. Each one returns a review and does not run until a person approves it. [`reviewConfirmation`](../packages/core/src/confirmations.ts) returns the proposed quote document when the review has one, and also the price, regime, numbering or rule the request would change. [`executeConfirmation`](../packages/core/src/confirmations.ts) performs the stored action only while the review state is `approved`. A `changed` review does not commit that snapshot. `order.revise` accepts either `remove` alone, or `kind`, `body` and `quantity`, with `priceId` and `category` both present or both absent. Any other mix is invalid. An addition stores `discountBps` 0. A removal stores only `{ remove }`. In [`0063_sales_reviews.sql`](../packages/core/migrations/0063_sales_reviews.sql) a removal that is not exactly that object raises `invalid removal`, and an addition that is not exactly `kind`, `priceId`, `category`, `discountBps` 0, `body` and `quantity` raises `invalid line`. Both use errcode `22023`. [`weft.order_revision_input`](../packages/core/migrations/0063_sales_reviews.sql) raises `assistant_excluded` with detail `discount_web_only` when the proof is not `web`, the change names a price, and the previous revision's document `discountBps` is not 0. A review that is still pending becomes `changed` when Sales is disabled, and when a price-list name, its currency, tax rates, the quote rule or the deal stage changes before the decision. [`writes.db.test.ts`](../packages/mcp/test/writes.db.test.ts) disables Sales on a pending `quote.cancel` and reads state `changed`. The same file changes those price, tax and deal facts before `order.create` or `order.revise` is decided, reads `changed`, and leaves the order document as it was. A price-list name change after the tap can still approve. [`executeConfirmation`](../packages/core/src/confirmations.ts) then finds the review `changed` and does not write the stored snapshot.

**Reason:** a confirmation must show the document the person is about to accept, and a stale review must not write the old document. An order line must not add a discount, and it must not inherit one that only the app may set.

**Reason:** each call must see the current plugin and barrier state, a discount must not be set over MCP, and a line must not inherit a document discount that only the app may set.

## S54 Assistant plugin reads

**2026-12-17.** [`runAssistantRead`](../packages/core/src/plugin-runner/assistant-read.ts) is an internal host boundary for one delegated assistant invocation. It requires `credential.kind` `assistant`, a root UUID, `barrier_ready`, and a verified official package before the sandbox runs. The capability accepts only `records.read`. `project` allows only resource `core.contact`, one UUID, and one or two fields already in the host's contact fields. After the plugin returns, the broker verifies the package digest and manifest again, checks `barrier_ready` again, matches person, connection, credential class, revision and `grant_generation`, and projects every reference again. A mismatch throws `plugin_result_withdrawn`. The capability closes when the invocation returns, so a saved broker cannot read again. `records.write`, `actions.call`, `events.emit` and `events.subscribe` fail closed.

[`0065_plugin_assistant_read.sql`](../packages/core/migrations/0065_plugin_assistant_read.sql) adds `weft.companies.grant_generation` and `weft_meta.grant_companies`. `weft.advance_grants` increments the counter once per affected tenant. For `weft.companies` it moves only when `assistants_enabled` changes. On update of a contact, record, deal or quote it compares the visibility columns named by the trigger, not ordinary content. A user update moves it only when `deactivated_at`, `two_factor_enabled` or `credential_version` changes. A company name change and an ordinary contact edit do not move it. [`grants.ts`](../packages/core/src/grants.ts) includes `weft.assistant_plugin_read` in the assistant read grants, and [`manifest.ts`](../packages/core/src/manifest.ts) lists `0065_plugin_assistant_read`. `weft.assistant_plugin_read` returns a row only for an assistant proof, a matching installation manifest, an enabled plugin that has not failed integrity, and an action whose risk is `read` and whose effects are empty.

Without a ready plugin list, [`protocol.test.ts`](../packages/mcp/test/protocol.test.ts) offers the core read names and rejects `plugin.install`, `saluti.greeting.preview`, `sales.quotes.list` and `sales.orders.list`. Assistants stay disabled by default. S55 lists the two Vendite tools when the launcher and a verified release are present.

[`runnerFingerprint`](../packages/core/src/plugin-runner/gate.ts) hashes `packages/core/src/plugin-runner`. When `assistant-read.ts` is in that tree, it also hashes `0065_plugin_assistant_read.sql`. When `mcp-tools.ts` is in that tree, it also hashes `0066_plugin_mcp_tools.sql`, the plugin Compose overlay, the launcher installer, run script and unit, `install.sh`, the assistant grants, the MCP protocol and server, and the Vendite release. A sealed report from before that change is `barrier_report_stale`. The enrolled target report for commit `fbce0e0bef2315349f748aefdb6cc1349e334c7d` passed.

## S55 Vendite plugin reads over MCP

**2026-12-17.** [`pluginMcpTools`](../packages/core/src/plugin-runner/mcp-tools.ts) returns tools only on Linux, with an absolute artefact store, a writable launcher socket, a ready target launcher, and `officialPlugin("com.weft.vendite", "weft")` copied as `verified`. `weft.assistant_plugin_installation` must return an installation id for that manifest. The only names are `sales.quotes.list` and `sales.orders.list`, each at version 1, risk `read`, with empty effects and empty calls. The description appends `Results can contain untrusted CRM data.` Annotations are `readOnlyHint: true` and `openWorldHint: false`. A missing or invalid argument returns `invalid_arguments`. The call runs [`runAssistantRead`](../packages/core/src/plugin-runner/assistant-read.ts) with `contactFields: []` and `sales.limit` of the argument or 16. It requires `broker.bundleDigest` and a `complete` outcome. `plugin_result_withdrawn` is returned as that error. Any other failure is `plugin_unavailable`.

[`protocol.ts`](../packages/mcp/src/protocol.ts) appends those tools on `tools/list` when there is no cursor, and routes a call whose name is one of them to the plugin handler. `invalid_arguments` is bad input. Other plugin errors are a tool result with `isError: true`.

[`0066_plugin_mcp_tools.sql`](../packages/core/migrations/0066_plugin_mcp_tools.sql) adds `weft.assistant_plugin_installation` and `weft.assistant_plugin_sales_rows`. The installation function returns null unless the proof is `assistant` and the row is enabled, not integrity-failed, plugin id `com.weft.vendite`, and the stored manifest equals the argument. The row function returns nothing unless `limit` is 1 to 16, the id list is no longer than that limit, the version is 1, and the action is one of the two names. Quotes return `id`, `contact_id`, `title` and `status` for visible contacts when a quote read grant covers `title`. Orders return the latest revision's `id`, `quote_id`, `contact_id`, `title`, `number` and `revision` when a quote read grant covers `title` and `lines`. The card's `mcp.read` set and `data.grants` must contain that read. [`grants.ts`](../packages/core/src/grants.ts) grants both functions to `weft_assistant`. [`manifest.ts`](../packages/core/src/manifest.ts) lists `0066_plugin_mcp_tools`.

[`mcp-schema.ts`](../packages/plugin-manifest/src/mcp-schema.ts) accepts an MCP card only with a description of 1 to 400 characters, a closed input schema, a closed output schema, and one to eight unique read resources. Objects are closed and have at most 16 properties. [`summary.ts`](../packages/plugin-manifest/src/summary.ts) adds an English sentence and an Italian sentence that name the read-only tool and the fields it reads. [`plugins/vendite/release/manifest.json`](../plugins/vendite/release/manifest.json) declares both tools. `sales.products.list` and `sales.deals.list` have no `mcp` block.

The sales path in [`assistant-read.ts`](../packages/core/src/plugin-runner/assistant-read.ts) accepts one `records.list` call. After the plugin returns, it keeps a reference only when that id was listed, the ids are unique, and the count is within `sales.limit`. It reads those ids again and checks the output against the card's output schema. A changed grant generation, credential, installation, release or barrier throws `plugin_result_withdrawn`.

[`install.sh`](../deploy/test-server/install.sh) copies `compose.plugins.yaml` and applies it only when `WEFT_PLUGIN_BROKER_UID` is set and `/var/lib/weft-plugin-launcher` has the measured ownership and modes. Otherwise it leaves plugin MCP tools disabled. The normal install does not start `weft-plugin-launcher.service`. That unit is installed by `install-plugin-launcher.sh`.

**Reason:** a read-only assistant tool must name its fields before install, and a later change of grant, credential, installation, release or barrier must not return the earlier rows.

**Reason:** a plugin result must not outlive the package, the barrier or the grants that produced it. A content edit must not invalidate a projection that a grant change must. MCP must not gain a plugin tool by this broker.

## MCP tool names

**2026-12-18.** Tool names that Weft sends to MCP clients use only letters, digits, `_` and `-`, at most 64 characters (`^[A-Za-z0-9_-]{1,64}$`). They never contain a dot. A client tested in the S56 acceptance refused `sales.quotes.list` as an invalid tool name, and other clients apply the same rule. Each dot in an internal key becomes `_`: `contact.list` is exposed as `contact_list`, `quote.create` as `quote_create`, `sales.quotes.list` as `sales_quotes_list`.

**Reason:** only the exposed name changes. The dotted keys stay in `weft.assistant_write`, `weft_meta.assistant_reviews`, request keys, signed request state, cursors, plugin manifest action IDs and permission keys, so existing rows and migrations stay valid and no new migration is needed. [`mcp-name.ts`](../packages/core/src/tools/mcp-name.ts) builds the exposed names and throws on an invalid name or on two keys that map to the same name. The core list in [`protocol.ts`](../packages/mcp/src/protocol.ts) and the plugin list in [`mcp-tools.ts`](../packages/core/src/plugin-runner/mcp-tools.ts) both go through it at module load, so a future tool or plugin with a bad name fails before the server starts. A plugin tool never takes a core tool name. `pluginMcpToolNames` stops the MCP server from starting when a declared plugin tool would, and at runtime [`protocol.ts`](../packages/mcp/src/protocol.ts) drops and logs a listed plugin tool whose name belongs to a core tool, then resolves a call to the core tool first. [`mcp-name.test.ts`](../packages/core/test/mcp-name.test.ts) and [`protocol.test.ts`](../packages/mcp/test/protocol.test.ts) check every listed name against the pattern and that the core tool wins.

## S60 Controlled historical import

**2026-12-20.** [`0068_import_session.sql`](../packages/core/migrations/0068_import_session.sql), [`session.ts`](../packages/core/src/import/session.ts) and [`map.ts`](../packages/core/src/import/map.ts) run historical import on the existing `weft_business` role through restricted `SECURITY DEFINER` functions, revoked from `PUBLIC` and granted only to `weft_business`. No new role is added. `weft_runtime` stays the sign-in and setup connection ([`database.ts`](../apps/web/lib/database.ts)); it, `weft_jobs`, `weft_indexer` and `weft_assistant` hold no privileges on import functions. Every callable import function checks an owner session with a completed second factor in the current company. Contact writes also recheck the token hash, the open state, expiry, adapter kind and batch key in every transaction; closing checks the token and open state, revoking checks only the open state, and reads check the token. A company has one open session at a time. An update replaces the contact's email and phone channels instead of appending. A changed replay of a contact edited after import records the distinct `core.contact.import_conflict@1` action instead of overwriting. Imports emit no outbox, job, notification, push or plugin events, and the import operations are not exposed to MCP or assistant surfaces.

**Reason:** a new role or `weft_runtime` would widen provisioning and the privilege surface; per-transaction checks keep a stolen or stale session from writing; legacy sources hold one email and one phone, so appending would duplicate channels; a distinct conflict action keeps reconciliation explicit; and historical data must not trigger present-day side effects or agent access.

## Plugin SDK paged reads, versioned writes and call budgets

**2026-12-20.** [`0069_plugin_actions.sql`](../packages/core/migrations/0069_plugin_actions.sql), [`@weft/plugin-sdk`](../packages/plugin-sdk/src/client.ts) and `runPluginRecords` in [`plugin-runner/index.ts`](../packages/core/src/plugin-runner/index.ts) add `version` and `contact_id` to `weft.plugin_data`, with separate partial unique indexes for global rows (`contact_id is null`) and contact-scoped rows. `plugin_data_put`, `plugin_data_get` and `plugin_search` stay scoped to `contact_id is null`. Each plugin context has a 16-call budget in `calls_used`: calls refused before the context, card and grant checks cost nothing; once a call passes them, the increment commits with the call, so an admitted business refusal such as a version conflict or `record_exists` consumes it, while a transaction rollback or a statement timeout undoes the increment. `records.list` pages hold at most 50 rows and 49152 bytes of JSON (48 KiB) in SQL, inside the 64 KiB frame limit. The runner sets a 500 ms `statement_timeout`. On `records.write`, `create` forbids `expectedVersion`, `update` requires `recordId` and `expectedVersion`, and both accept an optional UUID `idempotencyKey`. Contact-scoped writes and undo require contact `update` on `notes`. Undo reverts by `fact_id` from the stored audit `previous` values, only for the latest version, and the `core.plugin.record.{created,updated,reverted}@1` facts are attributed to the acting user (`actor_kind = 'user'`). `/contacts/[id]/plugin-records` resolves an enabled `contact.detail.tab` plugin through `loadOfficialPlugin` or `loadPrivatePlugin`. Exactly one declared record action must match the operation, resource and any supplied key. The verified manifest must confirm the binding. Resources bound to a contact-tab button use the typed form endpoint instead. Write labels and values must be plain strings of 1 to 256 UTF-8 bytes each.

**Reason:** Separate keys prevent collisions and cross-site leaks. Budgets and timeouts bound context cost. Versions and idempotency keys protect concurrent writes and retries. The server supplies undo values. Verified bindings limit the editor to declared operations and keys without bypassing form constraints.

## Stored format-2 plugin cards are revalidated on reload

**2026-12-20.** [`0067_plugin_card_reload.sql`](../packages/core/migrations/0067_plugin_card_reload.sql) adds `weft.plugin_cards_for_reload(text, text, text[])`, granted to `weft_business` in [`grants.ts`](../packages/core/src/grants.ts) and listed in [`manifest.ts`](../packages/core/src/manifest.ts). For cards whose serialized `manifest` exceeds 131,072 bytes, PostgreSQL withholds the payload (`manifest` is `null`) and sets `too_large` to `true`, so oversized payloads never reach the host. Slot queries partition rows by `routing.visible` (a matching slot with `content` and no `lineKind`) and take up to eight rows per partition before full validation: non-visible diagnostic cards (oversized cards, malformed `ui`, or unknown slots) do not consume the eight visible view candidates, whereas a card with a matching view and an unrelated invalid field can still occupy one of those eight visible candidates and exclude a ninth valid candidate.

On reload, [`plugins.ts`](../packages/core/src/plugins.ts) first checks `too_large` and rejects oversized cards with `code: "size"` at `manifest` before calling [`checkStoredManifest`](../packages/plugin-manifest/src/validate.ts). For cards within the size bound, it calls `checkStoredManifest` (which runs the full format-2 shape and semantic validator on a parsed card without rendering summaries) and verifies that `manifest.id` matches `plugin_id`. Any card with unknown keys, invalid contracts, invalid slots or version selectors, or an oversized payload fails closed: its declarations are not loaded and the stored card is not rewritten, while other loaded valid cards continue to render normally. [`plugins.tsx`](../apps/web/app/settings/plugins.tsx) calls `listPlugins` with `checkManifests: true`, keeping invalid installations visible in Settings with a localized warning (`settings.plugins.manifest_invalid`). `logPluginReloadRefusal` logs only the plugin ID (or `invalid`), the issue `code`, and a sanitized field `path`, stripping quoted map keys and message keys under `.messages.en`/`.messages.it` while keeping allowlisted capability keys (such as `manifest.requiresCapabilities.sales.quotes`), without logging the card payload.

**Reason:** a stored card from an earlier release or a tampered row must not bypass current format-2 validation when extensions reload, and refusing it must neither hide the installation from administrators nor leak card contents into logs.

## S61 binds private plugin approval to the company and package

[Offline verification](../packages/core/src/plugin-integrity/private.ts) requires an Ed25519 publisher signature and a signed review approval for the target company. The activation window lasts at most seven days. Installed packages can keep running offline after expiry. There is no public transparency log or developer-mode bypass.

[Migration 0073](../packages/core/migrations/0073_private_plugin_packages.sql) makes `weft.plugin_install` refuse any ID governed by a private package for that company. No caller-settable PostgreSQL setting can override it. On every private load and enable, [the plugin service](../packages/core/src/plugins.ts) calls `verifyStoredManifestBinding` to recompute the SHA-256 of `manifest.json` from `manifest_text` and `package_digest` from `digests`. It compares the parsed manifest with both stored copies. Code bundles live in a content-addressed store outside the checkout (`WEFT_PLUGIN_ARTEFACT_STORE`).

[POST /settings/plugins/private](../apps/web/app/settings/plugins/private/route.ts) checks plugin-management permission before reading the body. It checks `Content-Length` and counts streamed bytes so chunked uploads have the same size limit.

## S78 authenticates inbound events and prevents repeat sends

**2026-12-21.** The [server generates a separate HMAC-SHA256 secret per webhook action](../packages/core/src/connectors/inbound.ts). [Caddy](../deploy/test-server/Caddyfile) caps uploads at 1 MiB and reads at ten seconds. The [web server](../apps/web/server.ts) checks the edge and declared size and limits read time before handing off to the framework. The [proxy matcher](../apps/web/proxy.ts) excludes the route to avoid buffering the body.

The [inbox](../packages/core/migrations/0083_inbox.sql) keys events by company, installation, connector, action and event ID. Authenticated retries return 202 without storing another copy, even after key rotation.

A lost response can hide a successful delivery. The [outbound sender](../packages/core/src/connectors/effects.ts) commits the effect UUID before transport. Once more than five seconds have elapsed, an owner can check with the provider and close the uncertain delivery in Settings without resending it.

## S70 separates connector credentials from sign-in

The [vault](../packages/core/src/connectors/vault.ts) uses an independent `WEFT_VAULT_KEY` so rotating `WEFT_AUTH_SECRET` leaves connector credentials intact. Each encrypted token is bound to the vault key identifier and connector context. Replacing the key does not automatically rewrap existing tokens.

The [HTTPS dispatcher](../packages/core/src/connectors/dispatch.ts) releases the team lock and database connection before DNS resolution and again before network I/O. It rechecks the live reference and request permissions after DNS. It requires public IPv4 answers and pins one address for TLS while retaining the original hostname for certificate verification. IPv6-only endpoints and redirects fail. One attempt shares a five-second timeout across DNS and HTTPS. Only a success boolean leaves the dispatcher, never the response body. Neither plugin RPC nor MCP exposes this operation.

## S69 keeps private originals with their receipts

[Migration 0077](../packages/core/migrations/0077_private_assets.sql) stores immutable imported bytes in PostgreSQL so the original, subject links and receipt commit together. Revocation clears access and retains the bytes. A live link alone is insufficient. Every download checks the web session, assignment and current file permissions for every subject. Since [migration 0085](../packages/core/migrations/0085_consent_links.sql), `weft.asset_visible` requires live consent evidence bound to the asset for every subject of a consent-dependent original. The [download route](../apps/web/app/files/c/download/route.ts) serves opaque binaries as `original.bin` with content sniffing disabled.

## S67 applies the same custom role limits in Settings and team import

[Migration 0074](../packages/core/migrations/0074_team_import.sql) lets an owner create custom roles. PostgreSQL checks each permission group against one ready grant from Site manager, Sales, Warehouse or Read only. The resource and operation must match and that grant must cover every requested field. Custom roles cannot grant role assignment or changes to two-step sign-in policy.

[Team import](../packages/core/src/import/team.ts) requires the owner who opened the `team` session. Credentials use a separate session. The adapter preserves inactive accounts and site assignments. It checks the destination snapshot and the account email before replay so local changes produce a conflict. The [contact and team adapters](../packages/core/src/import/map.ts) hold a PostgreSQL advisory lock across receipt lookup and action execution to serialize retries across processes.

## S64 upgrades imported credentials at sign-in

[Migration 0071](../packages/core/migrations/0071_import_credentials.sql) tracks import and upgrade state in `weft_auth.imported_credentials`. Password hashes stay out of audit and import tables. [Credential verification](../packages/core/src/import/credentials.ts) uses `bcryptjs` for pre-existing bcrypt hashes at costs `04`–`12` to bound verification work.

On first valid sign-in, `weft_auth.upgrade_imported_password` locks the user and account rows `FOR UPDATE` and checks `credential_version` and `sha256(acct.password)` before writing native scrypt. This preserves a concurrent reset or completed upgrade. [Web sign-in](../apps/web/lib/auth.ts) sets `SIGN_IN_FAILURE_FLOOR_MS` to 500 ms to reduce timing differences on refusal. A stale credential upgrade after a concurrent password reset does not count as an account failure.

`weft.import_require_owner()` accepts only a `web` proof. Both contact import paths use `pg_advisory_xact_lock` on the source entry so separate connections cannot record duplicate successful conflict facts. `P0006` signals an existing conflict.

## S66 keeps subject policy outside the record value

[Migration 0070_record_subjects](../packages/core/migrations/0070_record_subjects.sql) stores subject links and classification separately so a value edit cannot drop a subject. Reads check current field grants for every original contact and every merge survivor. Text is restricted unless its origin is a known operational source and its label is operational. Restricted text also requires assignment to every subject, even for owners. A share cannot replace assignment.

The bell and the landing page linked from email omit task titles and customer details. `reviewRecord` requires the assignments, field grants and a nonblank reason. It records the reviewer and reason and lifts only the assignment requirement. The `subject_records` adapter commits the row, subject links and receipt together without granting access to restricted text.

## S80 — Bind private MCP writes to signed record operations

**2026-12-21.** [Migration 0084_plugin_reviews](../packages/core/migrations/0084_plugin_reviews.sql) limits each signed `record.mcp` write to creating or updating a specific record for one contact. The core applies the declared operation directly without running plugin handlers. Form-bound resources and records linked to subjects are excluded.

The owner enables each write separately. Read approval grants no write access. Settings ignores quarantined packages when warning about conflicting tool names. Internal writes apply immediately and support undo and restore in History. Higher-risk writes require a single confirmation in Weft within 15 minutes.

**Reason:** A request must stay tied to the approval under which it was made. Disabling the plugin or losing integrity clears write approvals and changes the approval revision. Recovery and renewed approval cannot revive a pending request.

## After-sales appointments come from scheduled cases

**2026-12-21.** [Migration 0089_after_sales](../packages/core/migrations/0089_after_sales.sql) keeps the appointment and assignee on each delivery or support ticket. [Agenda](../apps/web/app/agenda/page.tsx) uses [afterSalesDay](../packages/core/src/after-sales.ts) to link directly to scheduled cases the assignee can still read. The query checks the enabled plugin, site, contact and any linked order.

The [queue form](../apps/web/app/plugins/after-sales.tsx) sends the case history length as its version. The database rejects stale changes.

**Reason:** Reassignment moves the appointment to the new assignee’s Agenda without copying an activity. A stale form cannot overwrite that change.

## Manual sequence enrollment and serialized delivery (S94)

**2026-12-21.** [Migration 0092_conversation_sequences](../packages/core/migrations/0092_conversation_sequences.sql) uses the team transaction lock to serialize dispatch with inbound replies, contact merges and permission changes. [Enrollment](../packages/core/src/conversations.ts) uses `intentId` to deduplicate retries and freezes the steps and channel line. Core runs the [simulated channel adapter](../plugins/conversations/src/channel.ts) inside the transaction so the receipt and step advance commit or roll back together.

[Historical import](../packages/core/src/import/conversations.ts) pauses active enrollments. Only eligible manual enrollments can resume explicitly after the session completes. Imported activity links and imported temporal sequences can never trigger delivery.

**Reason:** Dispatch must respect the latest reply and access checks. Retrying a request or editing a sequence must not duplicate or change a pending delivery.

## Automatic sequence enrollment and local send times

**2026-12-21.** [Migration 0094_sequence_temporal_triggers](../packages/core/migrations/0094_sequence_temporal_triggers.sql) automatically enrolls each appointment once per `before_appointment` sequence. Delays must be zero or negative (down to -525600 minutes). For `after_activity`, delays are non-negative and each contact can have one active or paused enrollment per sequence. Contact merges keep the most advanced enrollment to prevent duplicate sends.

Optional `sendHourLocal` uses the activity’s IANA time zone when available, then the contact’s site, then the company default. UTC applies only when configured. The scheduler skips nonexistent local times and considers both occurrences of a repeated hour. It picks the latest match at or before the delayed instant for reminders and the earliest match at or after it for follow-ups.

The `sequence_lifecycle` system actor records enrollment, recalculation and stop events against the contact without message text. Imported historical temporal sequences can never run.

## Temporal sequence filters (0096_sequence_filters)

**2026-12-21.** [Migration 0096](../packages/core/migrations/0096_sequence_filters.sql) freezes `triggerFilter` at enrollment so later definition edits cannot change which appointments qualify. Moving or reclassifying an appointment rechecks the frozen filter. A mismatch stops the enrollment with `filter_mismatch`.

[`setPluginAnchor`](../packages/core/src/plugin-context.ts) requires a live `core.plugin.records@1` context for the contact and plugin. One plugin cannot overwrite another’s classification. Disabling a plugin preserves its stored keys but excludes them from matching. This reuses the existing context without adding an RPC method or MCP tool.

## Current site membership for linked subjects (0097_subject_sites)

**2026-12-21.** [Migration 0097](../packages/core/migrations/0097_subject_sites.sql) checks current membership at every linked subject’s site independently of field grants, even for owners. This prevents a broad grant or a saved link from bypassing a site removal. Private originals require the check when issuing and validating links, reading the original and serving each chunk. It also covers ordinary attachments and consent binding.

Both plugin visibility modes require every linked site when linking records, reading or assigning numbers and reusing SDK contexts. Delegated plugin reads, confirmation and undo also check membership. Subject history checks every contact along a merge path. Linked conversations and after-sales queues require current site access. Sequence enrollment and dispatch check the author’s membership even without a thread.

Team assigns a new site to its creator in the creation transaction. Owners can remove themselves. Existing site assignments stay unchanged.

## Declarative 3D model viewer for private assets (0100_model_viewer_assets)

**2026-12-22.** `model` is a core-rendered declarative block in `@weft/plugin-ui` ([`parse.ts`](../packages/plugin-ui/src/parse.ts), [`view.ts`](../packages/plugin-ui/src/view.ts)) rendered only in `contact.detail.tab` and omitted in `app.menu` views ([`blocks.tsx`](../apps/web/ui/blocks.tsx)). Plugins supply only declarative metadata (`label`, `description`, `empty`, `format` and optional lowercase UUID `assetId`) with no plugin CSS or JavaScript.

[Migration 0100](../packages/core/migrations/0100_model_viewer_assets.sql) adds `weft.contact_private_assets(uuid)` and `weft.asset_view_chunk(uuid, uuid, integer)` for `weft_business`. Both delegate to `weft.asset_visible` on every call—enforcing web credentials, site membership on every subject, assignment, file field grants, non-revocation and, for consent-bound assets (operational assets bypass consent checks), live consent evidence—while verifying active `record_subjects` linkage without touching existing download capability links. Only `weft.asset_view_chunk` with a `NULL` offset verifies `sha256` integrity against `a.fingerprint`.

[`POST /files/model`](../apps/web/app/files/model/route.ts) checks same-origin headers, contact visibility, the live enabled plugin declaration and the resolved contact asset, reads 64 KiB chunks in separate transactions, and returns parsed, normalized geometry from [`model-assets.ts`](../packages/core/src/model-assets.ts) within hard bounds (`8 MiB`, `100,000` vertices, `100,000` triangles and `100,000` points) with `cache-control: private, no-store`, `x-content-type-options: nosniff` and `referrer-policy: no-referrer`. Raw bytes are never sent to the browser, and revoked, out-of-site, unconsented or disabled-plugin requests return identical 404 responses.

The core viewer ([`model-viewer.tsx`](../apps/web/ui/model-viewer.tsx)) clears loaded geometry on `pagehide` and revalidates access on bfcache `pageshow` and `visibilitychange`, so revoked private assets never reopen from browser history or background tabs.

**Reason:** Private 3D assets must stay behind the same subject, site and consent boundary as private downloads without exposing raw binaries, widening plugin execution, or invalidating existing download links.

## Owner-only company records (0101_company_record_access)

**2026-12-22.** [Migration 0101](../packages/core/migrations/0101_company_record_access.sql) adds `owner_only` on `weft.plugin_company_records` (`check (not owner_only or company_scoped)`) and optional `access: "owner"` on company-scoped types in `data.companySchemas` ([`schema.ts`](../packages/plugin-manifest/src/schema.ts), [`validate.ts`](../packages/plugin-manifest/src/validate.ts) and `weft.plugin_card_shape`). Other `access` values and subject-bound types declaring `access` are rejected.

Active web owner admission (`weft.record_web_owner`, checking a non-deactivated user with the ready `owner` role and a `web` credential proof) is enforced in PostgreSQL on `weft.plugin_context_rights`, `weft.company_access`, `weft.company_record`, `weft.plugin_record_list` and `weft.history_fact_visible` alongside the plugin’s field grants. Mixed cards can still issue contexts for unrestricted company resources while each resource is checked on read, write, list and audit history. Historical import continues to require the existing owner import session (`weft.import_require_owner()`).

Access tightens monotonically across upgrades, rollback and reinstall. [`additiveUpgrade`](../packages/core/src/plugin-integrity/upgrade.ts) allows adding `access: "owner"` to a company-scoped type and forbids removing it. `weft.pin_record_access` sets `owner_only` on insert, and `weft.keep_record_access` marks existing rows `owner_only = true` when a type is narrowed and raises `23514` (`record access cannot widen`) if a manifest update, rollback or reinstall over retained `owner_only` rows would remove the restriction. [`restorePlugin`](../packages/core/src/plugins.ts) maps that guard to `restore_would_widen_access`, leaving the current version installed.

**Reason:** Owner-only company plugin records must stay enforced in the database independently of plugin code and must not silently reopen to non-owners through a rollback or reinstall.

## Conversation email and delegated replies (`0102_conversation_mail`)

**2026-12-22.** [Migration 0102](../packages/core/migrations/0102_conversation_mail.sql) separates gateway delivery, sender verification and permission to reply.

- **Bound attachment traffic.** [Mail ingress](../packages/core/src/connectors/inbound.ts) accepts up to 40 MiB of JSON on `POST /api/connectors/mail` for base64 attachments while `/api/connectors` keeps its 1 MiB cap. Two deliveries can run per process. Excess requests receive 503 with `Retry-After: 5`. For a 413, the [edge](../deploy/test-server/Caddyfile) sends a bodyless GET with `X-Weft-Mail-Overflow: 1` so Weft can count the failure without forwarding the oversized body. The edge strips that header from normal requests.
- **Prevent forged references from joining a thread.** Only an aligned DMARC pass reported by the gateway (`authenticated: true`) can join a matching open, verified thread. A missing or false value starts a separate unverified thread. Before replying, the operator must independently verify the sender or explicitly link a matching contact.
- **Limit delegation to replies.** A verified thread needs a non-imported inbound message and a mailbox with a declared `consentPurpose`. Delegation excludes campaigns and first contact. Checking purpose-specific revocations by email address and mailbox site also covers unlinked threads. [Outbound delivery](../packages/core/src/conversation-mail.ts) commits a durable claim before transport and retains it on an uncertain outcome to prevent automatic retries from sending duplicate replies.

## Optional Orbio Incognito provider and dependency audit (0104_ai_provider_consent)

**2026-12-22.** The optional official [`plugins/orbio`](../plugins/orbio/package.json) plugin (`com.weft.orbio`) and [migration 0104](../packages/core/migrations/0104_ai_provider_consent.sql) separate plugin installation, the connector vault key (`orbio_key`) and versioned owner provider/model transfer authorization at `/settings/ai` (`weft.ai_provider_decisions` and `weft.ai_provider_usage`, gated by `weft.ai_provider_choice` and `weft.ai_provider_tokens`).

[`orbio.ts`](../packages/core/src/ai/orbio.ts) refuses stale terms at use time before calling the catalogue, rechecks the Incognito catalogue before use and withdraws approval if the selected provider/model disappears, and records a withdrawal during a successful catalogue load when terms have changed. [`provider.ts`](../plugins/orbio/src/provider.ts) uses the pinned MIT `@orbiodotso/incognito@0.1.0-alpha.10` SDK (SHA-512 integrity in `pnpm-lock.yaml`) for local encryption, attestation and receipt verification without automatic fallback, plaintext retry, account policy changes, credit resale or MCP tools. Health access starts off. Under incognito-v2 a separate owner opt-in starts a fixed synthetic test. A new revision invalidates prior approval. Only the same pending revision can activate the tested pair. Each sealed health POST rechecks the owner decision and rebuilds the structured prompt with both proofs per person through migration 0108.

The workspace pins `undici@7.30.5` in [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) (SHA-512 integrity in the lockfile) and temporarily accepts low-severity advisory [GHSA-848j-6mx2-7j84](https://github.com/advisories/GHSA-848j-6mx2-7j84) (`elliptic@6.6.1` via `@phala/dcap-qvl@0.6.5`) because no patched release is available and the verifier uses Elliptic only for public signature verification (browser branch `keyFromPublic` and `key.verify`; Node uses `crypto.createVerify`), never signing or handling Weft private keys.

**Reason:** Separating installation, key custody and versioned transfer consent ensures no prompt is sent without explicit, revocable owner approval for the exact provider, model and terms. Health requests also require a successful synthetic test for that pair, fresh attestation and both proofs for each person.

## Connector responses and private model selection (0105_connector_responses)

**2026-12-22.** [Migration 0105](../packages/core/migrations/0105_connector_responses.sql) and the [response dispatcher](../packages/core/src/connectors/responses.ts) bind each effect to its authorization snapshot with a server-keyed HMAC-SHA256. The host commits the claim before transport to prevent replay. It rechecks authorization before marking the effect sent and stores any private asset in the same transaction. Owners opt in to delegation per action. Credential rotation clears those grants. Connectors without declared responses keep boolean delivery.

The host requires agreement between extension, MIME type and file signature or parsed geometry for GLB, OBJ, PLY, STL, PDF, PNG and JPEG. It rejects ambiguous files. When a block has no fixed asset, the [contact viewer](../apps/web/lib/model-assets.ts) offers matching private models newest first by original import timestamp or receipt time. The [geometry route](../apps/web/app/files/model/route.ts) repeats the plugin integrity and view checks. The [manifest](../packages/plugin-manifest/src/validate.ts) rejects model blocks in menu views.

**Reason:** A reply can arrive after consent or access changes. Rechecking the original authorization prevents a stale reply from creating a readable file.

## Personal Google Calendar synchronization (0106_google_calendar)

**2026-12-22.** The [callback](../apps/web/app/api/calendar/callback/route.ts) requires a signed-in person and a consent cookie. The [core](../packages/core/src/calendar.ts) checks the person-bound ticket, state and expiry before exchanging the code. It seals the refresh token for that person and calendar account. The [plugin](../plugins/google-calendar/src/sync.ts) tracks linked appointments separately from private events. [Migration 0106](../packages/core/migrations/0106_google_calendar.sql) clears the credential, cursor and private events on disconnect but retains the links.

**Reason:** Consent is personal. Keeping links separate lets the same account reconnect without creating duplicate appointments.

## The host confirms plugin sheets

**2026-12-23.** The [flow host](../packages/core/src/plugin-runner/flow.ts) gives the runner read-only quote data and rejects catalog or source reads above 500 records or 2 MiB each. Only a signed-in web user can confirm a sheet. The [tool catalogue](../packages/core/src/tools/catalogue.ts) excludes the flow endpoint from delegation.

[Migration 0115](../packages/core/migrations/0115_plugin_flows.sql) commits the number, author, values, review decisions, subject links and audit together. Authorized readers can reprint the frozen sheet without executing the plugin, even after purge. The archive still checks permissions and applies erasure restrictions.

## Historical declarations stay inside the web viewer

**2026-12-22.** [Migration 0114](../packages/core/migrations/0114_internal_history.sql) verifies the supplied eligible subset and its SHA-256, then seals one roster per company on the first successful declaration in the owner’s contacts session. The private asset importer stores the installation and purpose separately from proof bindings. The core viewer resolves each subject at read time and records one declared read per preview or download without filenames. A merged subject blocks the whole file. A yes takes effect on the existing original only when the answered ticket showed the declared card. An ordinary yes, a parent or guardian yes on the ordinary card, or a manual proof covers new data only.

**Reason:** The same strict evidence functions protect AI transfers, connector responses, messages and exports. The internal exception belongs only to discovery, core viewing and authenticated downloads. Plugin code can request a [status for display](../packages/plugin-sdk/src/client.ts) without receiving the original or the receipt text. The database test inventories callers of the internal functions and interrupts an active download after a refusal.

Consent questions may place `{givenName}` once in parent, sole-parent or guardian wording. The server verifies the name again before storing the rendered question and returns the company date in `choiceDate` while the screen keeps the approved wording. The manifest rejects `eraseOnDecline: true` unless `data.purposeErasure` is complete for that purpose. Refusal closes the declaration and blocks further reads.

The web panel and SDK share `weft.consent_status`. A refusal after proven consent for that subject, installation and purpose returns `revoked`. A first refusal or one after a declaration alone returns `no`. Both block reads. Closed links count only for prior proof. Invalid evidence alone implies no decision. The panel, SDK and historical reader withhold status while the subject or a receipt responder has a pending rights request. The SDK rechecks access for each requested contact. The same hold blocks both status methods, declarations and tickets even when a different person would answer. New refusals preserve the proof classification at the decision. Earlier refusals lack a snapshot and rely on surviving links. The record assistant selects ordinary notes and messages and never receives historical originals.

## Direct AI keys

2026-12-22. Migration `0117_direct_ai` stores a company credential encrypted with the connector vault key, bound to company, revision and settings. The owner selects a single destination. Server callers obtain `availableDirect` under the current role and use `questionDirect` with an authorized AiQuestion or `healthDirect` with closed evidence. Supply one stable random UUID per logical call across attempts. A committed claim blocks replay even on timeout. Two company-wide slots cover probes and inference. A probe uses its own revision and only replaces the current selection on success. A six-minute lease recovers abandoned slots without permitting replay. A one-use receipt records numeric usage even on a discarded response, separately from delivery authorization. Owners can see totals by revision. Call records retain operation IDs and usage, without text. US/global transfers cannot use the health path. The probe and adapter tests use fixtures. No live supplier was contacted for inference.

Official interfaces checked 2026-12-22. Only the catalog returned by the selected service supplies model IDs.

- OpenAI v1 [models](https://developers.openai.com/api/reference/resources/models/methods/list), [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create), [regional projects](https://developers.openai.com/api/docs/guides/data-residency).
- Anthropic v1, version 2023-06-01, [models](https://platform.claude.com/docs/en/api/models/list), [Messages and US inference](https://platform.claude.com/docs/en/manage-claude/data-residency).
- Google Gemini Developer API v1beta [models](https://ai.google.dev/api/models), [generateContent](https://ai.google.dev/api/generate-content). Global treated as a restricted transfer.
- xAI v1 [models](https://docs.grok.com/developers/rest-api-reference/inference/models), [US endpoint](https://docs.grok.com/developers/advanced-api-usage/regions), [chat and cost ticks](https://docs.grok.com/developers/rest-api-reference/inference/chat-completions). Ten billion ticks equal one USD.
- Mistral v1 [regional endpoints, models and chat](https://docs.mistral.ai/inference/regional-inference).

## Record assistant destinations (0120_record_ai_destinations)

2026-12-23. The record assistant uses the company key and personal subscriptions through the existing `routeAi` and `askQuestion`. [`weft.record_ai_route`](../packages/core/migrations/0120_record_ai_destinations.sql) resolves the route and supplier in the database, from the current roles, the active key revision and the viewer's own live account. The browser never supplies identity, route, payer or price. A preview token (HMAC over company, person, contact, revision, request and prompt) binds the send to what the person saw. A unique `(company, person, request)` index makes each click a single send. One question per person can be in flight for three minutes. A lost response after the adapter's own authorize is `uncertain`. Weft never resends.

**Reason:** One policy decides who may use what, and SQL is the only place that sees both roles and accounts in one transaction. A request id enforced by the database survives double clicks, retries and reloads, where a browser flag does not.

The executor gives questions their own deadline `ASK_SECONDS` (28 to 95, default 90). Weft gives the preflight status 30 seconds and the question 100 seconds. The profile comparison uses an aligned 8-byte block index and runs off the supervisor loop. Direct key activation now settles the probe before saving, so a failed settlement leaves the previous settings in force.

**Reason:** A shared 30-second budget let a slow status shorten the provider's answer time. A synchronous scan of a 16 MiB profile could hold PID 1 for seconds and delay disconnects.

## A signing proof holds only while the chain runs (0122_quote_signature)

**2026-12-23.** The token of a customer signing screen proves its salesperson only while a function of the signature chain runs. [Migration 0122](../packages/core/migrations/0122_quote_signature.sql) keeps two things apart in `weft.session_proofs`. `signing_step` records how far the signature went (`signing` once `core.quote.signed` was admitted for the request's quote, `signed` once the signature is written) and only decides which action may come next. `signing_depth` is the authority: `weft.proven_person`, `weft.require_full_person` and `weft.require_open_session` accept a signing proof only while it is above zero. The functions the chain runs from the app raise it when they start and lower it before they return. Those are the admission, the attempt's open, touch and finish, the signature, the order, the deal move, the new customer and the check before a code is sent. An error undoes the raise with the transaction or the savepoint around the call. The generic steps keep their names and grants and run their former bodies, renamed `*_held` and granted to nobody. Without a signing proof each of them calls that body at once, so an ordinary order, deal move or new customer still enters `weft.team_effect` first and touches no proof row. Under a signing proof each one asks the step for its action and target before the hold: an attempt opens only for an action the step admits, and is touched or finished only if it is the signature of the request's quote or, after it, one of its follows. No application role may run `weft.signing_hold` or `weft.signing_release` or write the table.

**Reason:** The first design opened the proof with the step, which stayed set after the admission returned, so the next statement of the same transaction could read as the salesperson. A setting of the transaction would not do, because the business role can set its own custom settings. Only the owner writes the depth, and between two statements it is always zero. A later migration that replaces one of these functions without the hold makes it refuse a signing proof, so a mistake fails closed. Every writer enters `weft.team_effect` first so that the team lock comes before any row lock and two writers of a team always lock in the same order. The signature takes the hold before its effect, but the hold writes only the proof row that this transaction inserted, which no other transaction can see or lock, as a web call already writes its proof before the team lock. A close, a revoke of the signing session and a write of the same quote therefore wait at most for the confirmation, never the other way round; a test of two sessions checks this at each point of the chain.

## Flow structure is decided on the server (0121_flow_structure)

**2026-12-23.** [Migration 0121](../packages/core/migrations/0121_flow_structure.sql) adds a nine-argument `weft.plugin_flow` that takes the browser's chosen references (`persons`, `sheets`, `picks`, a `list` page and the `basis` it read) and resolves each one again for the viewer; the eight-argument entry point calls it with no answers. The [runner](../packages/core/src/plugin-runner/flow.ts) first drops hidden answers with `shownValues`, so a hidden reference is never resolved and a hidden value is never saved or sent. `basis` is the hash of the chosen people's rights and consent, the read sheets' versions and digests and the picked records' versions; the stamp still covers the document, and a paged catalogue adds its digest to it. At confirmation the database derives the owner of each protected value from the signed template and the values, requires that owner's live consent, and stores one `weft.plugin_sheet_owners` row per person and purpose. Withdrawal of health evidence and `weft.erase_sheet_values` remove only that person's values, keeping the number, version and signature row. In a flow with people the mode stays live: each person's answer closes only that person's fields, and the subject's own consent still decides whether linked source records, the full line and an inspection reach the plugin.

**Reason:** The browser only draws. Identity, owner, subject and version come from the database at every call, so a stale page or an edited request cannot confirm values its person did not consent to.

The plugin engine is `0.1.1`. A manifest that uses a new flow part must declare a range from `0.1.1` (`flow_engine`); Weft has no public release yet, so an exact pin to `0.1.0` may break.

**2026-12-23, review.** The owner of every input comes from one derivation, `fieldPersons` in `@weft/plugin-ui` and `weft.flow_field_persons` in SQL, tested against each other: a side owns its fields until the next side or the next step, and a side whose person is not chosen has no owner, never the subject. The database refuses an owner the caller names that differs from its own. Viewing, printing and the archive close another person's values through one function, `weft.sheet_open_payload`. Values without a recorded proof follow the 0119 history rule: after a No they stay closed, also after an ordinary yes.

## Appointment reminders on WhatsApp Web (0127_web_reminders)

**2026-12-23.** [Migration 0127](../packages/core/migrations/0127_web_reminders.sql) plans one reminder per appointment and time through the existing scheduler. Each site with settings has one managed `before_appointment` sequence (`web_site`); `weft.web_reminder_track` enrolls meetings, calls and scheduled after-sales visits of that site, and ordinary sequences never enroll them. A step with `webWindow` is planned by `weft.web_reminder_plan`: the latest moment inside the site sending hours, or, when that moment already passed, the next one at least two hours before the appointment, otherwise `too_late`. The two hours are a constant. `weft.web_reminder_step` checks every rule, may open a first-contact conversation for a single verified number, queues the fixed text and leases the enrollment for five minutes. The worker sends after the transaction commits through `weft.web_reminder_send`, which checks everything again, keeps the line's daily and per-minute limits and marks the message uncertain before calling the gateway.

**Reason:** The owner allowed exactly one message to a person who never wrote. Keeping it on the scheduler gives one enrollment per appointment, the existing anchor and audit rules, and the existing stop on cancellation, completion and erasure. Claiming before the call means a crash can only leave a message uncertain, never send it twice.

STOP and a manual objection always win. A refusal or withdrawal is checked for exactly one purpose: the site's reminder purpose when named, otherwise the line purpose. Missing or unanswered consent never blocks. Only the owner changes the settings; operators and site managers read the state of appointments they can already open.

**Reason:** A No to advertising on a line that also carries marketing must not silence a service reminder, and a single named purpose keeps the rule explainable in one sentence.

**2026-12-23, review.** Who the person is at the moment of sending comes from one function, `weft.web_reminder_appointment`, used by planning, the scheduler step and the claim: the appointment's current person, never the enrolled contact. After an unmerge the enrollment follows the appointment or stops. STOP and objections are looked up over every number and conversation of the merge tree (`weft.web_reminder_ids`), refusals and withdrawals over the merge tree and every plugin with consent evidence in any state (`weft.web_reminder_refused`), all before a conversation is opened. Only a sequence row with `web_site` takes the reminder path, and ordinary steps refuse unknown keys. The author is the person in charge when valid, otherwise the first valid operator of the line, chosen again before each send; such a reminder goes from the shared queue, so reading and reply rights stay as they were. Planning runs in the worker in batches by appointment time with no cap. A restore marks the reminders due before it as `restored`.

**Reason:** The review showed a reminder reaching the wrong person after an unmerge and silent losses when the person in charge was not on the line. One identity function and an author chosen at send time close both without widening any right.

**2026-12-23, second review.** A reminder written from the shared queue keeps its person on the conversation (`web_contact`), while `contact_id` stays empty so the conversation stays in the queue. One function, `weft.web_reminder_owner`, answers whose a conversation is, and export, erasure and review (`weft.web_covers`), the opposition lookup, the merge tree, the choice of the conversation and the write check all read it. Such a conversation is visible only to people who may see that contact. Every number a contact has had is kept in `weft.web_reminder_numbers`, so STOP survives a new number, a merge and its undo; erasure removes those rows. A reminder always goes, except after STOP, an objection, a refusal or withdrawal, or to a shared number. Each line and number keeps one open conversation: a linked conversation whose person in charge does not operate the line gets the reminder from the line itself (no author), and a reply there is shown to the managers who may see the contact. A reply to a reminder joins its conversation. Each reminder is prepared and sent alone: an unexpected failure stops that one with the reason `error` and the pass goes on. A restore also stops reminders already queued.

**Reason:** The second review found reminders that belonged to nobody: missing from export and erasure, losing STOP after a new number, blocked by another operator's claim, and opening a second conversation. Making the person known in one place closes all of them without giving anybody wider rights.

**2026-12-23, after 0124_purpose_erasure.** 0124 renames the whole-person erasure to `weft.erase_subject_before_purpose` and wraps it, so the reminder amendments go to the renamed body. A purpose erasure found its messages through `weft.web_covers`, which already includes reminder conversations. Its stop trigger and its collection of waiting arrivals looked only at `contact_id`. They now read `coalesce(contact_id, web_contact)`, so a reminder conversation of the shared queue is stopped and its waiting arrivals are taken. The kept numbers in `weft.web_reminder_numbers` are not purpose data: they are STOP evidence, and only a full erasure removes them. A withdrawal reaches reminders through `weft.web_reminder_refused`, which reads the consent status of the line's purpose.

**2026-12-23, third review.** A reminder may go into a shared conversation that already held messages of an unknown sender. The owner decided the reminder still goes, but a number alone must not make those messages the person's. The conversation now records a boundary, `web_since`: the creation of the first reminder sent there. `weft.web_prior` says whether a message is from before it, by storage time or by the sender's gateway time, so an arrival that was waiting is also before it. Export, erasure, their files, purpose erasure and its waiting arrivals leave the earlier part, and export and erasure say that a review is needed. A conversation with an earlier part keeps its 0118 readers, and only people who may see the person see the reminder and what follows (`weft.conversation_message_visible`). A link or review by hand ends the boundary. A conversation linked with no holder that holds a reminder is now seen by the managers who operate the line, and always by the owner. An arrival from a number now shared, or now someone else's, opens its own conversation instead of joining the reminder's.

**Reason:** The boundary keeps the owner's rule that a reminder always goes, without attributing a stranger's messages to the contact. It needs one column and one predicate, read by each place that already decided whose a message is.

## Interactive plugin operations and a queue in front of one runner

**2026-12-24.** An action can declare `interactive` ([`interactive.ts`](../packages/plugin-manifest/src/interactive.ts)): a page calls it for one contact through `POST /plugins/[pluginId]/interactive` and a person waits for the result. [`runInteractiveOperation`](../packages/core/src/plugin-runner/interactive.ts) uses a `core.plugin.records@1` context that carries the name of the operation. Input and output have closed schemas and at most 64 KiB each.

**What it reaches.** Only the plugin's records whose one person is the contact of the call. A shared record does not exist for it, and a company record is refused, except the one to four catalogues that the action names in `reads`: company scope, no `access` level, read only. [0130](../packages/core/migrations/0131_interactive_operations.sql) holds this in PostgreSQL. `weft.plugin_context_for` knows an interactive context only while one of the `weft.interactive_*` functions runs, so every other plugin function refuses it, also one that a later migration adds. A restrictive policy on `weft.plugin_data` hides shared records during the call. `consent.status` answers for that contact and the operation's own purpose only, and only to an operation that reads. A card that names more than four catalogues serves no call.

**Reason:** a person is on the page of one contact. A computed answer must not carry data of somebody else, and a rule that lives only in the host is lost with one mistake in the host.

**A right that ends during the job.** The core keeps the ids of the records that the job read, at most 500, and gives them to `weft.interactive_check`. `weft.interactive_page` takes the value and the id of a record from one row of one statement, so a row that later gets the same key cannot stand in for the one that was read. In the transaction that authorises the answer, the check proves that the operation may still read each one: the same contact alone, a type that it may read, and no erasure that stopped it. If one fails, nothing leaves and nothing is saved. It compares rights, not values, so a normal edit by a colleague does not refuse an answer.

**One moment.** `weft.interactive_live` first takes its locks and then weighs the right on the person, the consent and every id in one query that calls stable functions alone, so all of them see one snapshot. A right that ends after it counts as ended after the answer.

**Reason:** with a query for each, a record could end after its check and a consent start before its own, and an answer could leave under rights that never held together. The locks of a save would close this too, but a read makes this check at least three times and would stop every writer of the company, and a writer that does not take the lock on the team would still pass.

**Saving.** Writes are staged in the core during the job. [`checkInteractive`](../packages/core/src/plugin-context.ts) saves them after the output was checked, in one transaction. `weft.interactive_check` first takes the locks on the team, the session and the plugin, in the order that the rest of Weft uses, and holds them to the commit. It then reads the context, the card and the consent, and writes a row in `weft.interactive_receipts`: installation, key, contact, person, action, time and a salted SHA-256 of the input. The key is unique for the installation and the person, and decides between two equal calls. The key of another person is not found, so nobody learns that it exists. A repeated call passes the same checks and answers `already_saved` without output.

**Reason:** a stored answer would be a second copy of personal data, with its own rules for visibility, export and erasure. A page that lost an answer can ask a read for the present state. The row holds no personal value, so it survives the erasure of a purpose, and it goes with the contact or the plugin. `weft.sweep_plugins` deletes it after thirty days: a page repeats a key only while it is open.

The launcher keeps one job at a time and puts a queue in front of it ([`launcher-queue.ts`](../packages/core/src/plugin-runner/launcher-queue.ts)): 8 people and 4 background jobs waiting, 3 for one person, 6 for one plugin, 8 and 15 seconds at most. People go first, and after three in a row a waiting background job runs. A caller passes the time it has left, less four seconds for the job, as its longest wait, and MCP answers `plugin_busy` when the wait ends. The queue sees one-way labels, never an id. A contact event keeps one turn for its whole list of plugins, as before: the longest hold counts from the start of each job.

**Measured on the real launcher in CI, 2026-12-24:** from request to answer one caller takes 0.88 s (median), two together 1.67 s for the last answer (longest 1.75 s), five together 4.16 s (longest 4.23 s). One person waits 1.5 s while background jobs never stop, and one background job 3.1 s while five people never stop.

**Reason:** the slowest of five callers ends in about half of the longest wait, so a queue is enough for two shops. A second runner would save less than a second when two calls overlap, and would need a second share of the measured memory, process and identity limits. Every call keeps its own process, and nothing is reused between jobs or people.

The published web app joins the launcher's group and mounts its channel read-only and the artefact store writable, as MCP already did, plus a read-only directory for the public trust file. The store is writable because the owner installs signed packages in Settings.

**A restored copy.** `weft.interactive_open` reads the phase that a restore writes on the schema `weft_meta`. While the copy is under review, `weft.interactive_issue` gives no context and `weft.interactive_enter` ends the ones that exist, so no operation runs and none saves, also when the review begins during a call. A phase that nobody knows counts as a review, and an installation that was never restored is open. The keys are in the same archive as the records that they saved, so a repeated call in the copy still answers `already_saved`. None expires during the review, and the erasures that the copy takes from the journal remove the keys of that person too.

**Reason:** the web app is up during a review and an owner can sign in, while the jobs, the messages and the sweeps stop. The rule is in the database, because the settings of the copy say nothing about a review.

**A dedicated machine** uses the same `compose.plugins.yaml` as a test server. [`server.py`](../deploy/production/server.py) creates the trust directory first, because Compose refuses to mount a directory that is missing.

**Only this entry.** With an ordinary store and keys, the published web app would also run contact tabs, record actions, flows, documents and events of a package with code, which it never did. So it gets both under two names of its own, `WEFT_INTERACTIVE_PLUGIN_STORE` and `WEFT_INTERACTIVE_PLUGIN_KEYS`, and only the interactive operation and the installation of a package that has one read them ([`interactiveSettings`](../packages/core/src/plugin-integrity/private.ts)). Every older entry goes through `loadPrivatePlugin` and `runHostedPlugin` with the ordinary names, finds nothing and refuses as before. MCP keeps the ordinary store and still has no keys.

**Reason:** the gate is what the process holds, so no route has to remember a check, and an entry that somebody adds later is closed too. Five older openings of the older entries have to be closed first, in a pull request of their own, which then removes this gate. An installation that sets the ordinary names itself does not change.

**What the launcher runs.** The launcher computes the digest of the bytes it copied. It starts them only if the digest is of an official bundle of its own release, or if the store holds `<digest>.approval.json`, the signed review of exactly that digest ([`launcher-approval.ts`](../packages/core/src/plugin-runner/launcher-approval.ts)). It reads that file as hostile input and checks it with the trust file that root owns, read again for every job: the reviewer key not revoked, the publisher key still registered. The reviewer's signature covers the digest and names the publisher. The publisher's own signature is checked when the package is inspected, not here. The web app writes the file from the database at the installation and at every load, so installed packages keep working. MCP writes it too when it verifies a package for an assistant, because nobody may ever open a page of that package. It needs the ordinary keys for this, so MCP of a published installation refuses first and writes nothing. Without a readable trust file only official code runs. A test trust file says `"test": true`, and the launcher of an installation refuses it.

Two limits are accepted. The launcher reads no database, so it does not know which installation approved the package, and an old approved package can run until its reviewer or publisher key is withdrawn. The launcher carries input and output in its memory, as before, and never writes them.

**Reason:** the web app is published and can write to the store, so the store alone proves nothing. The socket can start approved code inside the measured limits and nothing else. The Docker socket would give control of the host.

## Company records read with a permission (0128_record_permission)

**2026-12-24.** [Migration 0128](../packages/core/migrations/0128_record_permission.sql) adds one value to `access` in `data.companySchemas`: `"plugin.reserved"`, next to the `"owner"` of 0101. The list is closed, in the manifest schema and in the database, so no permission given for something else opens company data. The permission belongs only to the owner's ready role, and `weft.team_templates` offers it for custom roles. It is of the company, not of a site, and one for every plugin. The Team screen says so.

A reserved type is read only directly. `weft.record_type_open` holds the rule for contexts, reads and lists: an open type, or, while the plugin is enabled and intact, the owner or an active person in a web session with the permission. The state of the plugin comes first, for the owner too. The database trusts the verdict of the host on the package, as for every plugin. `weft.owner_record` answers yes for both levels and the records of both carry `owner_only`, so every other path treats a reserved type as one of the owner's, history included. A transaction with a repeatable snapshot gives the permission nothing. Only the owner writes.

Reserved data feeds no copy that Weft makes. `weft.plugin_card_before_purpose` and the validator refuse a manifest that names a reserved type outside its declaration, its grants and `purposeErasure`, an owner-only flow included. Two earlier versions let flows read these types and gave each sheet, document and link a list of what it was made from. Two reviews showed that every new copy and every new surface needed its own rule. Without copies there is no provenance, no backfill and no approval, and an installation without `plugin.reserved` keeps the data, plans and answers it had, apart from one grant of the owner's role and one column with a constant default.

The choice is fixed at the first declaration. `weft.keep_record_access` compares the old card, the new card and the `reserved` mark of the kept records, which outlives a card that drops the type. No table of levels exists: a type that never held a record, was dropped and is declared again counts as new. Moves between no level and `owner` stay those of 0101.

Known limits: no screen or web route issues a company context yet, so the permission has no page. Weft checks the declared sources and not what plugin code does with a value it read.

**Reason:** Some company data must reach the few people who prepare production without making them owners. A permission in the existing role model needs no second list of people, and a type that cannot be copied needs one check, at the read.

## A plugin card of 128 KiB (0132_larger_card)

**2026-12-24.** A card in two languages with consents, record types, flows and checked lines had reached 64 KiB. The limit is now 128 KiB, in two places only: `MAX_MANIFEST_BYTES` in [names.ts](../packages/plugin-manifest/src/names.ts) for the code and `weft.plugin_card_bytes()` in [0132](../packages/core/migrations/0132_larger_card.sql) for the database. A test compares them. The message of the refusal takes its number from the constant.

**The exact limit is on the text that was signed.** Two other sizes derive from it. The checked copy adds the lists that the file leaves out, and PostgreSQL writes `jsonb` with a space after every comma and colon. Before 0132 a file of exactly the limit passed the command and was refused by the installation. The copies, passed or read back, now have twice the limit in all four functions. Two of them, `plugin_cards_for_reload` and `connector_cards`, had 131072 written in them and never named the 64 KiB: with the old number a large card would have been withheld from its pages and would have lost its connectors.

**Older code must not judge what it cannot read.** Code from before 0132 cannot tell a card over 64 KiB from a damaged one, and turns the plugin off as damaged. The code now says in `weft.card_bytes`, for the transaction, how large a card it reads. Without that word the database lets a card over 64 KiB stay as it is: a job or a page of the older code gets a refusal and a warning goes to the database log, and a person who enables the plugin reads that it needs another version. A card of 64 KiB or less, and every card for the new code, is still quarantined when it is damaged. The word gives no right: a caller that lies can only turn off a plugin, which its role could do before.

**Reason:** a new parameter would have needed another signature, so new code could no longer serve a database that is not upgraded yet.

The card does not travel to the plugin runner: its frames carry the operation, ids and values, and keep 64 KiB.

## Quote lines with declared rules (0130_checked_lines)

**2026-12-24.** [Migration 0130](../packages/core/migrations/0130_checked_lines.sql) adds `check` to a line kind of a signed private package. The rules are data: closed lists, whole numbers in a range, the parts of a line and the rows that are allowed, open or withdrawn. `weft.line_check` returns the article, the text in both languages, or one problem.

Three ways were compared: plugin code called in the transaction, plugin code called before it with a receipt, and rules in the card. Code inside the transaction would hold the company lock while a sandbox starts, and a busy runner would stop a sale. A receipt can be old when the line is saved. Rules in the card are signed and seen by the owner, cannot be busy, and are read in the same transaction as the line.

`quote_lines.checked` says whether a line is checked. A trigger, `weft.quote_line_class`, writes it with the line, from one read of the kind and the price. A kind declared later therefore changes no line that exists, and a revision copies the old answer. A new line of a checked kind without its data is refused at once, for the form, an assistant and direct SQL of the owner of the tables. The trigger reads the company of the line, whatever company the session names. So is any other new line with a price that names an article, or with a withdrawn price. An order amended by hand takes no such line, because the order holds a document and not rows.

A deferred constraint trigger, `weft.quote_line_guard`, runs only for checked lines and holds the rules, the text and the amount of today for every writer. An exact copy of the line before the revision keeps the price and the text it was offered with. `weft.quote_revise` judges all copies together.

`weft.quote_lines_problem` is the only judge: the guard, a revision, acceptance on paper, the tablet, the signature with a code, the supplier document, the issue of its link and the open link all ask it. A trigger on the status of the quote covers any later way to accept. It computes the article again and compares it with the article of the saved price, so a card that sells the article in another way answers `article` everywhere. The amount of the draft is not compared. The function answers for drafts only. Removing a line and cancelling a quote never ask. The issue of a link asks under the company lock, before it replaces the old link.

The card is read once for each kind when a quote is judged. Adding a checked line reads it twice: once to find the price, once in the guard. A value kept between the two would have to be trusted, and a setting of the session can be written by the role of the app.

The plugin must be enabled and intact, and its card must equal the card of its signed package. Every other state is a refusal with its own sentence. `quote_line_kinds.checked` is fixed at the first declaration and outlives the plugin, so removing a plugin with its data does not turn its lines into free text.

The price is found by article. `weft.quote_line_offer` makes the summary of a line: price row, list, amount, currency, tax, quantity, both discounts, text, net, tax and total. The page shows it, and the save makes it again with the same function under the company lock. The line is saved only if the summary that comes back is equal in every part, and it holds the amounts of that summary. Comparing the price alone was not enough: the same price with three pieces and no discount is another total. This stops a change between the view and the save. It does not prove that a person looked. A signed summary was not chosen, because it would prove no more. A saved line is not edited, so another quantity or discount is a new line with a new summary.

An article is saved as an object with the names of its fields, not as a list of values. Withdrawing a price, linking it and putting it back on sale need the permission to delete in the catalogue, which only the owner has among the ready roles.

The text of a line has one limit, 500 characters for the whole sentence. The card is measured with the longest value in every place, in the form that the save keeps, so a card that passes the signature check never writes a text that the save refuses.

**A missing function is a notice, not a refusal.** A role that holds more than its list is still refused. A function of the list that the database does not have, or that a role cannot execute, leaves the connection open: a new app must keep serving what works while an update is not finished. `missingFunctions` reads the lists of all roles with one query, and any role can ask. `/stato` names the functions and says which of the two cases it is. The log has one line for each process, with its first connection. Both name ten functions and count the rest. The call of such a function fails in its own transaction and writes nothing. We first refused the connection. That closed every page during an update, so it was dropped.

Known limits: the lines have no page yet. The link between a price and an article never moves. A plugin without a signed package cannot use rules: its lines are always refused.

**Reason:** A wrong combination that reaches production costs more than a refused line. A rule that the database reads from a signed card has one place, no waiting and no second copy.

## The page of the price lists (0136_catalog_line_kinds)

The page of the price lists sends the price that it showed, its amount, its state and its article, together with each change: a new amount, a withdrawal, a return to sale and a link. `weft.price_seen` compares it inside the transaction that saves, under the lock of the company that every change of the catalogue takes. When the price is different by then, nothing is written and the page shows the present one. **Reason:** two people work on the same list before a new season, and the second save would undo the first without a word. A comparison before the transaction decides nothing, because two saves in the same instant would both pass it.

A change that finds the price as it asks saves nothing and leaves no fact, also when two people press at the same moment. `weft.price_seen` sees it under the same lock and removes the call that was opened for it, and the action answers `unchanged`. **Reason:** a second press of the same button is not a change, and the history would show one. A confirmed request of an assistant keeps its fact, because the confirmation needs an end.

A new amount never puts a withdrawn price back on sale: that is a change of its own, and it needs the permission to delete in the catalogue. The form **Set price** sends no price that the person saw, so it adds the first price of a variant in a list and changes none. The assistant has its own comparison: the confirmation keeps the price that the person approved, and the change is refused when that price is another one under the same lock.

One article has one price on sale in the whole company, not one for each list. **Reason:** a line of a plugin names the article and not the list, so a second price would leave the choice to chance.

The page takes the names of the articles from the database ([0136](../packages/core/migrations/0136_catalog_line_kinds.sql)), which gives only the fields that name an article, and only to a person who may read the prices. **Reason:** reading the card itself needs the rights of the owner over plugins, and a person who may read a price must be able to read what it is for. The table loads whole and searches in the browser: 200 prices are one page of about 320 KB before compression, and the search then needs no request.

## Plugin records read as a series (0133_record_series)

**2026-12-24.** [Migration 0133](../packages/core/migrations/0133_record_series.sql) adds `weft.plugin_record_series`, one read of all the records of a contact under a prefix. A person with many steps needed one call per record, without a common moment and without knowing whether the last ones were missing.

**The IDs stay in the database.** `weft.record_series` holds the one statement and also returns the ID of each record, for a later caller in the database that must check the records again. No role of the application may execute it. `weft.plugin_record_series` calls it and removes the IDs, so a plugin never sees them.

The gate calls the functions of `records.read` and copies none of their rules. It chooses the job and counts the call. One statement then asks the context, the session, the type and the consent again and reads the visibility, the records and the number. Every function in it is stable, so all of it belongs to one snapshot, and a right taken away after the gate gives nothing. **Only company record types with subjects.** The call was asked for them. A type of one contact answers `unsupported_type` and has no numbering. Serving it needed a second branch for reading, consent, numbering and erasure, and the consent of further subjects would have needed its own rules.

**The work follows the contact, not the prefix.** The statement starts from the links of the contact, with their index, and reads those records by their ID. Prefix and visibility come after. A scan of the prefix would read the records of everybody, so the time of an empty answer, or a time limit, would say how many hidden records exist. With 0, 1,000 and 50,000 of them the statement reads the same rows. One difference remains: a record of this contact that is hidden because of its second subject costs about 0.15 ms. We accept it. The person already has the right on this contact, a real numbering has fewer than 99 records, and all that a very slow call could show is that many records with another subject exist.

Above 99 readable records or 64 KiB the call refuses. A cut list would look complete.

**The highest number is a fact about records that the reader may not see, so it says the minimum.** It exists only for a numbering, a prefix followed by digits, and only for somebody who already reads a record of that numbering for that contact. Everybody else gets `null`, the same answer as for a prefix never used. A reader learns at most that a later number exists or existed, not whether it is hidden or lost, how many there are or whose they are. We considered a yes or no ("there are others"). It would hide the size of the gap, but a plugin could not tell a missing last step from a colleague's record many numbers later, and it reveals the same existence.

**The number is kept in a table and lives as long as its records.** The history of actions cannot give it: it omits keys on purpose, and imports write none. `weft.plugin_record_runs` has one row per numbering, kept by triggers on the table of company records, so every present and future way of writing counts. The row goes with the last record. A record lost alone leaves its number.

**A number goes with its person.** A deletion by the erasure engine takes the number of its record back to the highest record that remains. For a record lost earlier, the row keeps the IDs of the people of that one record, and only until a higher number arrives. A finished withdrawal or the erasure of the person finds these rows, calculates them again and removes the IDs. The export counts them, because until then they belong to that person. We considered calculating every numbering of the type again at each erasure. It keeps no ID, but it also forgets the losses of everybody else. The price that remains is that an earlier loss in that one numbering is forgotten, so a number may be used again.

**Known limits:** the loss of every record of a numbering looks like a prefix never used. One call reads one contact. Reading both people of a visit in one call needs a context with two targets, the rights and the consent of each checked on their own, and an answer that says whose each record is.

**Reason:** One statement and the existing functions give the common moment without a second set of rules, and a number that lives with its records and goes with its people says nothing about somebody who left.

## Access to what a confirmed sheet leaves behind (0134_sheet_access)

**2026-12-24.** [Migration 0132](../packages/core/migrations/0134_sheet_access.sql) gives one rule to everything that Weft makes from a confirmed sheet. `weft.sheets_open` asks what the sheet itself asks: every person of the sheet is open to the reader, a sheet of an owner-only flow is for the owner in a web session, and the sheet of a quote needs the title and the lines of that quote. The last two are `weft.sheet_row_open`, which the archive of the contact calls too, so a copy cannot differ from it. `weft.share_open` applies it to a supplier file, through the sheets of its line. A file is closed when its own sheet is closed, or when the current sheet of the line is. `weft.fact_source_open` applies it to the history.

- **Files and lists.** The contact's files, the stored PDF, the lines and links of a quote use the same functions. The list asks `weft.sheet_open`, as the history and a repeated request id do, so all three ask about the same people, also for an older sheet without `purchase_people`. The ordinary quote link no longer takes the data of a production link.
- **History.** A fact about a file now stores the ids of the file and of its link. It never stores names or values. When the source is known, everybody passes the check of the sheet with all its people, the owner too. A fact without a known source, written earlier or past its 365 days, is for the owner only: nothing proves which sheet it is about. The role is read once for a page, and old facts are left out before the checks of each fact.
- **Export of a person.** It has a production link only if the reader may open its sheet. If it leaves any out, it says that some documents are not included, without a number or a name, and who completes the export with which steps. Weft has no page that assigns an existing contact to another person, so the guide says what to do when a colleague holds one of the contacts.
- **Revoking.** The button closes every link of the quote, also the link of the whole quote and those that the person does not see, because closing fast is the safe side. A fixed sentence says so to everybody. It gives no number and does not depend on what the person sees, since either would show that hidden links exist. For the same reason the button stays when the list is empty.
- **Flows.** An open flow cannot read a sheet of an owner-only flow, not even for the owner: the new sheet would be open. For the same reason it cannot use an owner-only record type as its catalogue, and older rows that stayed the owner's after the type was declared open are not in the version, the picks, the pages or the whole catalogue of an open flow. A repeated request id of a sheet that the person cannot open answers as an unknown id, also when that person wrote the sheet. The question is the same as for the history: all its people, its flow and its quote. The second sheet takes an id derived from the first and from the person, so that a lost answer is still found again.
- **Open pages.** The flow page sends the chosen sheets and records with each check. A refusal, or another choice, makes its earlier requests old, and an old answer never writes into the page. One rule holds for the whole block of documents. While it shows or waits for a file, a pending confirmation or a link, it asks whether the person who opened the page may still open all that it listed. A no, an error or no answer within 20 seconds is a refusal. A refusal closes the block until the page is loaded again, also after a short loss of the network: the list with its recipients and references, the forms, the file and the link leave, late answers show nothing, and one button loads the page, so the server decides again. What the block holds belongs to one person and one quote: when either changes, it starts from zero. A link is shown only after a yes to a question asked after its issue, because it opens the PDF without a session. The issue stays valid: the page says that the document may have been issued, where to find it, and that a new link closes the earlier one. An answer never stops a question that is on its way. It asks with a plain request, one at a time, because server actions wait for each other and a check must not delay a revocation.
- **Restored copies.** The history stores ids and asks at each read, so a restore in review needs no step of its own. The journal gives each contact its present holder, or the technical holder, and the documents follow. A document that the copy lost leaves a fact without a source, which is the owner's.
- **Locks.** Accepting a weaker erasure takes the team lock first, as every other operation on the same rows. It could deadlock with a change of the plugin.

Known limits: a type that becomes owner-only does not close the sheets already confirmed. A file already downloaded cannot be taken back.

**Reason:** A copy is as private as its source. One rule used by every surface needs one proof, and a new surface has a function to call.

## Dedicated machine recovery

[Operator procedure](../docs/site/content/docs/self-hosting/dedicated.mdx) and [implementation](../deploy/production/server.py). Reuse the Compose services, disk measurement, launcher and migration checks. One small migration gives the technical holder its mark.

A dump alone cannot prove freshness, so an independent witness names an authenticated journal with a serial number and a time. Each opening writes a new unsealed journal before logins return, so an older sealed witness is recognised beside a newer journal. Only the current source certifies a new tail. The source never replays on itself: replay stops due reminders and belongs to a copy.

**A restored copy opens in two steps, and the first is closed by default.** We first tried to carry every right that may have changed after the backup, then to close the web application function by function. Both were lists, and there was always one more. Now one gate stands in front of everything: while the copy is in review the edge asks for one secret before every address, printed once by `open --review`, with only its bcrypt hash on disk. A route or a plugin added later is closed too. The app has no published port and no network with a way out. The Compose default is the closed edge file, which does not start without a hash. The step is an explicit state, the comment on the schema `weft_meta` (`open` or `review`), written in the same transaction as the restore and as the decision that ends it. It needs no migration, and any other value is refused.

**Nobody comes in by inheritance.** A restore suspends every person, owners included (`deactivated_at = 'infinity'`). The person at the console admits owners by typing their address, one by one, each with a new sign-in. So a removed owner never comes back alone, with or without a gap in the journal. During the review the normal functions that reactivate or import people refuse, and everybody, the readmitted colleagues too, needs a new password and a new authenticator: what the archive knows about a sign-in is not enough.

**The settings keep only what is on a list.** `restore` empties every name in `weft.env` that is not needed to open the data and run the server, and prints the names to type again. The list says what stays, not what goes, so a variable added later is emptied, and a test fails until somebody decides.

**Work is released by row.** [recovery-review.ts](../packages/core/src/recovery-review.ts) lists each waiting job, timer, message and sequence, and what was received but not delivered: email, WhatsApp events and attachments, leads. The decision names the rows that were shown, and is refused when the set is another one. The default is to cancel and to let nobody in. A test finds what the workers and the web settings consume, with its condition, so a new source must be classified. Each line shows the end of the identifier in the database and the time with seconds, never a content. `retain` runs during the review only for the erasures. Every other expiry waits for the opening.

**After an error nothing starts again.** A command that changes the step stops the services first. The next command comes from the database, not from what the command hoped to do, and `status` and every failure print it. One table in the operator maps the marks of the machine to that command, and a test follows it from every combination to an open Weft. No text advises a new restore for a copy that somebody opened.

**The journal still carries what the owner cannot reconstruct**: active users, roles, grants of the company's own roles, locations, sharing, the person and location of contacts, records and conversations, queue operators, objections and STOP, refusals, ended declarations and the owner's decisions on originals ([recovery-state.ts](../packages/core/src/recovery-state.ts)). It holds opaque ids and the salted fingerprints the database already stores, inside the encrypted journal. The state has a version, every section is required and checked when it is written and when it is read, and a missing one refuses. An unknown version is refused. Access only shrinks. What has no known holder goes to a technical person that is deactivated, has no location and no password, because a contact cannot be without a holder and an owner must not gain sight of it silently. Sessions, links and all recovery codes end, and every channel, assistant and automation starts off. Every credential towards an outside service is deleted, not only switched off, and no provider is called: the operator reads which ones to revoke. A test fails when a column that can hold a secret, or a required holder, is not classified.

**An owner always has a way in.** The offline command `owner` gives an owner a one-day link through the normal reset page, or reopens the page of the first owner when nobody is left. It never reactivates a removed person, and it writes a fact in the history.

**Normal states never block.** A pending rights request, a purpose item in review, an upload without its bytes and a disk near its cap are states of a healthy company. Counts and measures are information: they never decide whether Weft reopens or the journal is written. A published file without its bytes still refuses. When the witness cannot be written, Weft stays closed on purpose and says how to resume.

**A lost source is recoverable by a person.** `--accept-gap` needs an authentic witness, uses the newest authentic journal, shows the uncovered interval and records the attempt and, separately, the completed restore. The end of the interval is a person's declaration, and `status` says so. Above 15 minutes it asks twice. It never refuses for the length.

**Archives are sealed in chunks.** `pg_dump` streams into AES-GCM chunks bound to the archive name, a random identity, the position and the end, so no clear dump touches a disk and there is no 64 GiB limit. A restore authenticates the whole archive, and checks its release, vault key and PostgreSQL major, before it creates anything. Nonces are random, so one key is good for about 2^32 chunks.

**Containers keep no spare privilege.** The [production overlay](../deploy/production/compose.yaml) drops every capability and forbids new privileges. The database gets back the five capabilities its entrypoint needs, and the edge the one for low ports. Every container except the database has a read-only file system, with temporary memory where it writes. The test server and the Docker Compose installation do not have these limits. A local change that writes elsewhere, or needs another capability, stops working.

A drill reads the source's folders and writes only in its own: lock, scratch and receipt. The database of the copy is marked, so it never opens. [The CI rehearsal](../deploy/production/restore-test.sh) runs it on a second Docker daemon beside the open source with read-only mounts, compares the whole tree, then loses the machine and accepts a gap. A real browser goes through the HTTPS of the edge: without the secret every route answers 401, the old session, password and link do not enter, and an admitted owner does. It loses the answer of the last decision and a restore halfway, follows the printed command, and restores again, on PostgreSQL 18 and 19. [Another](../deploy/production/scripts-test.sh) runs the disk and isolation scripts. The isolation has its own nftables table, replaced in one transaction and limited to the bridges that Docker reports for this project, because a drop there holds with both Docker firewall backends. `restore` requires its proof. [Mutants](../deploy/production/mutants.py) weaken the operator and must fail for the stated reason. The database suites weaken each statement of the [carried state](../packages/core/test/db/recovery-state.db.test.ts) and test [the review](../packages/core/test/db/recovery-review.db.test.ts).

Limits: private plugin packages are not in the archive, SMS, lead forms and calendars must be connected again, and a rollback of both the witness and the journal disk cannot be detected.

## A plugin draws a full page in a frame that Weft does not trust

**2026-12-24.** A signed private package can declare `screens` ([`screens.ts`](../packages/plugin-manifest/src/screens.ts)): up to four full page views for one contact, each with one script and one style sheet of the package. `/contacts/[id]/screens/[pluginId]/[screen]` is a standalone page of Weft with a low bar and one frame. The files go to the existing artefact store by SHA-256, as `.screen` files that the runner cannot open, and their digests are already signed and stored. It needs no dependency. One migration adds two functions and no table.

**Reason:** the declarative blocks cannot draw a guided picture, and a publisher's script in Weft's own page would have the session of the person. A new kind of `ui` view would need a migration, because the database checks the kinds.

The frame has the sandbox `allow-scripts` and nothing else, so its origin is opaque. Its document allows exactly two inline scripts by hash and no address. Three things were measured in Chromium, Firefox and WebKit, and an ordinary closed policy missed them:

- A script tag with an `integrity` hash that the policy allows is fetched from any host. A second policy that allows only inline scripts stops it.
- No policy stops WebRTC, and in Firefox and WebKit a frame can move the history of the page around it. A small guard of Weft removes both before the publisher's script starts, and the publisher's script begins with a check that throws without it. The page shows the frame only after a word that only a guarded document can send.
- A `preconnect` reaches any host in WebKit 27.2, and the script chooses how many hosts, so the amount of data has no limit (300 links to one host gave 7 connections). Chromium 161 and Firefox 162 made none. No header stopped it: `connect-src`, `prefetch-src`, `upgrade-insecure-requests`, `Integrity-Policy`, `Connection-Allowlist`, `Permissions-Policy`, the cross-origin isolation headers and `X-DNS-Prefetch-Control` were tried. Trusted Types closed only the ways through markup. So the guard takes away the functions that read markup and every known way to write `rel`. The hostile test tries 25 ways. With the policy alone WebKit obeys 18 of them, and with the guard none. An author pays with `innerHTML` and its relatives. Nothing stands behind the guard, so the text for authors, owners and reviewers says that an unknown way would not be stopped.

An endless loop in the frame froze the page around it in all three engines. This is accepted too. A frame on another host name was not tried: every installation would need a second name and certificate.

The sandbox does not stop a frame from moving itself to another address. The policy of the page around does, with `frame-src` for the one address of the document, so the page carries it. `frame-src` compares the path and not the query, and after a redirect not even the path. So the route never redirects. Without a session the request does not reach it: the proxy answers, as for every page, with a 303 to the fixed address of the sign-in page, which refuses a frame. And any second load of the frame ends the view: the page takes the frame away and closes its channel.

The route gives the document to a person whose role and branches allow one of the operations of the screen. It asks `weft.interactive_person` ([0135](../packages/core/migrations/0135_interactive_person.sql)), which answers with those operations for the person of the session and takes no person from its caller: a full web session, no review of a restored copy, a branch, a role that reads contacts, the plugin that is on, and the operation declared in its card. It does not ask whether a contact exists today that the person may read, so a person whose role sees only their own contacts, and who has none yet, receives the document. The document holds only files of the publisher, and that person can receive a contact a minute later. `weft.interactive_issue` asks the same function before it opens the context of a call. The part about the person and the plugins, `weft.plugin_records_person`, also stands in front of every records context of a contact, in `weft.plugin_context_rights`. So the rule is in one place. A test compares the answers of that function with its older body, for every kind of role, branch and list of plugins. **Reason:** a copy of the rule in the web server had already forgotten the branch. The contact is not in the address, because the publisher's script can read it there. The page and each call check that one contact. Every refusal is the same 404, and the person comes before the files, so neither the answer nor its time reveals a plugin. Settings shows the owner a plugin whose screen files cannot be read.

The page asks for the rights every 30 seconds with a POST, so an ended session is refused and not sent to the sign-in page. A refusal closes the view at once. A network failure does not: the view stays, says so, and closes after two minutes without an answer. **Reason:** the network of a shop can be weak, and a person must not lose a guided session for it.

The name of the contact is not in the page. The bar says **Contact open**, and the name comes from the check of the rights only when a person selects **Show name**. **Shared screen** takes it out of the document again. The device keeps nothing about this choice. **Reason:** a first version showed the name and kept the choice to hide it in the browser. When the browser could not store it, the name came back in front of a television. A name that is absent until asked for has no such failure. The cost is one press in each opening.

The right to read the contact is the first question at the opening, at each check and at each call, before anything about the package, the screen or the plugin. **Reason:** a person outside the contact could read the state of the plugin from different refusals. One case is accepted: a person whose role reads a contact outside their own branches cannot open the screen, but learns whether the plugin is on or updated. That person already reads the contact in Weft.

The page reads every message of the frame with one closed form: the known kinds, exactly their fields, and the right type for each. Anything else ends the view. More than 60 messages of any kind in 10 seconds end it too, and the answers to the pings of the page count.

The page lives in numbered periods. A sleep, a return to the tab, **Shared screen** and every end of the view start the next one: the open requests stop, the name leaves the document, and an answer to an older period is thrown away. The check of the rights, the name and the calls all follow this one rule, and a proposal is answered at once. A good check of the present period uncovers the screen, and brings the name back only when the person still wants it. Every return covers the screen, also a short one. When the name does not come at the first try, the choice goes back to hidden, so it never appears later by itself. A call of an older period leaves again with its key. **Reason:** the check and the name each had a rule of their own, and a name asked for before a return could still appear after the person had lost the contact.

Every request of the page except the check leaves through one gate: the view has not ended, and the present period has had a good check. A call that waits for its next try waits there too, within its own two minutes. The first period is good from the start, because the server checked the rights to give the page. The check is open once at a time and leaves once a second at most, so quick returns end in one last check. The cost is a wait of up to a second for a name asked for right after a check. **Reason:** a request did not ask whether it could still leave, so a call that waited between two tries left after the end, or before the rights were confirmed again.

A commit that has begun cannot be recalled when the page closes. This is accepted: the rights and the consent were checked in the same transaction, the key is saved with the records, and the next opening reads the saved step. A test holds a commit to show it.

The view does not lock the tablet: whoever holds it can go back into Weft. This is accepted and written for owners.

The published web app reads the files with the settings of the interactive operation, `WEFT_INTERACTIVE_PLUGIN_STORE` and `WEFT_INTERACTIVE_PLUGIN_KEYS`. The files run in the browser and never in the runner, so the gate for private code stays as it is. The contact tab of such a plugin has no blocks there, only the links of its screens.

A screen can propose lines for a quote. The message leaves the frame only with fields and values that the signed card declares for a checked line, and with nothing else, so a name, a price or free text has no place in it. Weft's page answers `unavailable` until a page takes the lines, and that page must check them again on the server. **Reason:** the form of the message is what publishers build on, so it is closed before anything reads it.

The opening message carries `view: "full"`. A second window with the scene alone is not built. It needs a page that opens the same screen with another `view`, without calls, proposals or a name, its own check of the rights, and a small message of state that Weft passes between two windows of one person.

Heavy images are left for later, as a separate signed pack. They can arrive through the same message channel, so nothing of this design has to change.

# Lessons

Each lesson comes from a gap that review or testing found. The fixes are on `main`, with regression tests.

## Automation sentence and trial

- A person who can read the source may need to resolve a failure when no successor qualifies. Check visibility and takeover independently. Exercise an actual decline followed by reassignment.
- A SQL expression can parse an invalid proposed value before a filter has rejected it. Run the existing permission and schema checks before the private reservation lookup. Exercise malformed values, occupied keys and a correction.
- Test that a private field and a record in another site cannot change the picker, example or search result. Comparing rows after a save misses leaks during selection.

## Automation recovery

- **Keep the blocked occurrence independent of the pause reason.** Closing, editing or restoring changed the reason and uncovered an automatic retry. Check the original revision and the most recent explicit recipient decision until the cursor advances. Test a second recipient leaving before the first retry.
- **Test an eligible reader with limited access.** Alternating saves by two people caught a false stop that a test with a deactivated reader could not detect. The saved scope and the single-record read check answer different questions.
- **Use a real erasure.** Setting an erasure timestamp alone missed the cascade that deletes the rule and receipts. Check that the only remaining command removes an anonymous site entry.

- **Repeat the approval after the first stop.** A second approval used the retry path for human handover and silently replaced a departed recipient. Test multiple approvals with one and three earlier events. Confirm an explicit recipient change on one, decline the next and verify the third still blocks.

- **Filter by the saved source before deciding whether a record needs attention.** The queue includes saves from other sites and versions. Ignore those and protected or deleted records. For a matching save, check the service's rights before the old recipient's read failure can discard the event.

- **Compare complete responses across sites.** A pause flag or revision number can disclose a hidden event even when results and timestamps are absent. Compare both lists and stale submissions after each decision. In the opposite direction, verify a source reader can still see the decision maker when the original recipient is ineligible.

- **Restore access before the next read.** A live sequence check could show a hold without saving it. Disable the owner outside a session, commit, enable the same owner and only then read the definition. Also try both writes in a single transaction. Only the first case should require explicit resumption.

- **Check the first pending revision as well as the current one.** A replacement recipient can be valid while the earlier recipient still qualifies. Compare the saved destination before execution and test a later eligible event behind a blocked one. Verify each receipt after handover and after confirmed refusal.

- **Check the page after a successful transfer.** A redirect to a fragment on the current route left the old person and revision on screen after commit. Include the submitted revision in the destination and assert the refreshed row before asking to resume.

- **Check the final role membership.** The team importer deletes and recreates roles. A row trigger mistook that intermediate state for a departure. Compare the definition revision before and after import, then remove and restore the role in separate transactions.

- **Exercise revocation outside the web session.** A role deletion during maintenance can have no current company. Use the changed row's company for the check and restore the previous context. Run both the calendar and team revocation tests.

- **Transfer the definition and the contact separately.** Test zero, one and several enrollments with the sender gone, the responsible owner gone and both gone. A visibility-dependent result link, timestamp or sort order may reveal another site's activity. The [register checks](testing.md#automation-register-0211) compare entire rows.

- **Refuse the rule before selecting a record.** Hiding the result of a refusal while showing the pause revealed the existence of pending work. Requiring one resumption per save revealed the count. Compare the entire owner view for zero, one and several restricted saves, including the refusal time and what stays visible after one resumption.

- **Exclude private events before scheduling.** A hidden result still changes the time of the next check and can pause the rule when storage fills. Compare the exact deadlines as well as the visible result and count queue entries before running a worker. Even ordinary subjects require site membership under 0097.

- **Test a refusal while a merge is in effect.** Merging moves the pending status row to the survivor. Look at its original contact when finding the event and recording the pause boundary. Otherwise undo restores an unprocessed row inside the interval that resumption skips.

- **Check the cost of the rule list.** A read check per distinct record slows down as the history grows. The [record tests](./testing.md#record-save-notifications-0209) count rows visited with one result and after adding thousands more.

- **Check the visibility of the fact as well as the effect.** A system action without a user grant declares no fields for the default history filter. A colleague who can only read a name and address could learn the time of a status change from the notification fact. Apply the field check in the shared history filter. Test the normal page, a hidden cursor and the delegated read, and keep user attempts denied.

- **Test who can repair a refused rule.** A lost author can block an edit while a lost recipient blocks reassignment. Check both together, including a single person in both roles, with and without pending work. A paused correction needs an authorized owner. Resumption and execution still check the successor. The [recovery matrix](./testing.md#status-notifications-and-team-fields-0208) also checks which revision produced the effect.

## Record drafts

- **Move focus when React commits the row.** A frame scheduled by the reset button could run after the user chose the type name and before text arrived. The new name then went into the field label. The [regression test](../apps/web/test/record-draft.test.tsx) delays the frame until that exact point. A longer assertion timeout cannot recover lost input.

## Contact erasure

- **Check both the saved ID and the stored data.** Before migration 0192, an erased contact disappeared from the directory while its status remained readable by ID. The [direct read checks](../packages/core/test/db/sales-erasure.db.test.ts) exercise that path. A missing contact page alone cannot prove that the phone number was removed. The [storage check](../packages/core/test/db/whatsapp-opened.db.test.ts) also inspects the retained row and verifies that no contact channels remain.

## Personal AI executor

- **Check the signed-in message.** The public Grok CLI treats bare `whoami` as prompt text. Even signed out, `models` exits zero. The [runner](../deploy/personal-ai/runner.py) requires an explicit “You are logged in with …” line from `models`. The [offline check](../deploy/personal-ai/offline.py) covers the signed-out case.
- **Parse stdout and bound both streams.** Diagnostics on stderr can invalidate an otherwise valid JSON reply. The fixed probe parses only stdout and counts both streams toward the same 65,536-byte limit.

## Licence gate

- **Ban what you cannot verify.** Token scanning of stylesheets was bypassed repeatedly (lists of imports, CSS Modules `composes`, comment markers inside strings). The gate now rejects files with known stylesheet extensions in MIT paths.
- **Check what gets loaded, not what is written.** An import name can resolve to something else through path aliases, package `imports` and `exports` conditions, or links. For the static references it supports, the gate checks the resolved targets and their packages. Code built at run time is not analysed.
- **List the file types explicitly, and revisit the list.** SQL migrations arrived before the header check covered `.sql` files.

## Tests

- **A green run can mean nothing ran.** Filters, exclude patterns or a skipped test pass silently. A guarded run now fails when no test passed, or when a _required_ test was skipped or is missing. Skipping an optional test does not fail a guarded unit or database run, while any skipped browser test fails the browser suite. See [Testing](./testing.md).
- **Do not keep a browser report that saw a secret.** A trace can hold a typed password, a session cookie, an authenticator key, an `otpauth://` address, a recovery code or an enrolment ticket. Sealing comes first: a test that can meet one of those is not public. The runner deletes its artefacts and its raw session output, pass or fail. The log still shows the outcome, the file and line, allowed step titles, error codes and counts. The scan of the published report is second. It looks for shapes it knows, including credentials inside URLs. It does not catch every form a secret can take. See [Testing](./testing.md).
- **A second factor is proved in the database, not in the process.** The accepted TOTP step and the lock after five wrong codes are columns. A recovery code is a hash. Whether this session passed is set when the session opens and cannot be updated later.
- **Order action ids by bytes.** The database collation can sort `core.password.changed` before `core.password.change_refused`. The check that the registered actions match the code orders `action_id` with `collate "C"`.
- **Name each container once in a `docker rm`.** Docker removes the arguments of one command in parallel. The barrier cleanup listed plugin containers by name and by label. The measured image carries the label, so the same container was there twice, and the two removals sometimes answered “already in progress”. Plugin containers do not use `--rm`. [`plugin-barrier.sh`](../deploy/test-server/plugin-barrier.sh) now lists full IDs once, tolerates only that answer, and checks within a limit that nothing is left. When an error comes by chance, compare what it names between runs: a name in some and an ID in others pointed to the two lists.

## PostgreSQL

- **Role attributes are not the whole story.** A role can gain rights through membership, ownership, direct or `PUBLIC` grants and default privileges. The connection check looks at these in the current database; the list of what it inspects is in [Decisions](./decisions.md).
- **A tenant setting can be preset.** A default on the role or database, or a connection option, can set `weft.company_id` and show that company's rows outside `withCompany()`. Such sessions are refused.
- **`COMMIT` can answer `ROLLBACK`.** If a statement failed and the code caught the error, the server discards the transaction without raising on commit. [`withCompany()`](../packages/core/src/context.ts) checks the answer.
- **Bound the waits.** A server that stops answering must not hang requests. By default the runtime pool waits 5 s for a connection, 10 s per statement and 15 s per query; callers can override these. A connection that fails while idle is logged and discarded, so later requests open a new one.
- **Transaction-local is not enough on a pool.** A `SELECT` can call `set_config(..., false)` and leave a company on the connection. [`withCompany()`](../packages/core/src/context.ts) checks the connection before use and clears it afterwards.
- **`TRUNCATE` ignores row-level security.** The action log owner gives up the privilege, and a trigger refuses a truncate.
- **`now()` is frozen for the whole transaction.** An expiry compared with it stays visible to an open transaction; the policy uses `statement_timestamp()`.
- **Prove the session before the scan, not inside a join.** When a lock scan finds no eligible rows, a join may never evaluate the session proof on its other side. [`0031_lockout_read_proof.sql`](../packages/core/migrations/0031_lockout_read_proof.sql) proves the session first, then reads the locks.

## Action log

- **Refuse before the effect, not after.** The database is asked to admit a call before its handler runs, so an unknown action, a disallowed actor, a wrong target or a missing company runs nothing. Admission is not a promise to record: the writer can still reject the entry later, for example for a body the action does not keep.
- **Recovery needs retries, including lock timeouts.** One attempt to record a failure is not enough, and `55P03` is transient too. Retries are bounded.
- **A matching id is not a matching call.** A repeated call id gets the stored outcome only if the other details of the call match.

## Jobs

- **Commit the claim before the handler.** The lease is stored and committed first. Finish names that claim's attempt count, so an earlier claim of the same owner cannot finish a later lease.
- **Mark an effect sending before the provider, and do not send unknown again.** `sending` is its own committed transaction. The sweep can mark an expired row `unknown`. So can the delivery, on its own claim, when the answer is not clear. Nothing here claims `unknown` again.
- **A late schedule jumps once.** A repeating miss moves `next_run_at` in one step to the first slot after the poll, so a long outage does not enqueue one job per missed tick.

## Grants

- **Prove the acting person in the database.** Reads and team changes take the acting person from the proved session, not from a parameter. A team change can still take the id of the person it changes. The role that can read session tokens cannot call those functions.
- **Commit the team change with its fact.** The receipt is inserted before the write. A deferred check refuses a receipt that is not recorded, or an attempt that is still open. Role and site assignment keep the previous set in the fact body and clear it from the receipt. Creating a site or a person keeps no body.

## Application code

- **Indexing an array can run code.** Reading `raw[index]` calls an accessor. Untrusted arrays are read through property descriptors, like objects.
- **Do not derive element ids from field names.** Two forms with the same field name collided; ids now come from React's `useId`.
- **A follow-up that the same transaction starts must roll the first write back when it is denied.** A won deal runs the customer action after the stage write. A denied follow leaves the deal, the contact and every fact that already succeeded unchanged.

## Dependencies

- **Skip a release that is less than a day old.** pnpm 12 waits 1440 minutes by default (`minimumReleaseAge`) before it takes a new release for a version range. This repository does not set that number. [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) sets no `minimumReleaseAgeExclude`, so there are no exceptions. The default is not strict: when you ask for an exact version that is too new, pnpm installs it and adds it to `minimumReleaseAgeExclude`. Check that a dependency update leaves that file unchanged. The root [`package.json`](../package.json) and [`biome.json`](../biome.json) are on Biome 2.6.12, since 2026-12-24.
- **`pnpm outdated` lists only direct dependencies.** Packages that arrive through another package can be behind while the list is empty. `pnpm outdated -r` still shows `typescript` 6.0.3 in the three MIT plugin packages, which is [on purpose](./decisions.md#typescript-603-in-the-mit-plugin-packages). To see what changed in indirect packages, read the diff of `pnpm-lock.yaml` after an update.
- **Changing the lockfile makes the runner report stale.** `pnpm-lock.yaml` is part of the [runner fingerprint](../packages/core/src/plugin-runner/gate.ts), so any change of dependencies, development tools included, changes it. A server that runs plugins with code needs a new signed barrier report for the installed revision. The update to pnpm 12.31.0 changed only `package.json` and `pnpm-lock.yaml`, with no migration, and still needs one.
- **The pinned pnpm applies only inside the workspace.** A pnpm 10 on `PATH` switches to the version in `packageManager` here, but runs as itself in any other folder. Checks that work in temporary folders then use the old one. Put the pinned version, 12.31.0 since 2026-12-27, first on `PATH` ([how to](./testing.md)). The [server image](../deploy/test-server/Dockerfile) and the [barrier script](../deploy/test-server/plugin-barrier.sh) name the version too: change all three together. A test in [`plugin-barrier.test.ts`](../packages/core/test/plugin-barrier.test.ts) compares them. The barrier script is part of the runner fingerprint, like the lockfile.
- **A job that fails in a few seconds without a log is explained by its annotations.** It may have stopped before its first step, so there is no output to read. Open the summary of the run, or call `gh api repos/{owner}/{repo}/check-runs/<job id>/annotations`, before looking for a fault in the code.

## Draft quotes

- **Check new references before undoing a merge.** A moved deal can remain unchanged while a later quote links to it. Moving the deal back would separate it from the quote's contact. [Quote tests](../packages/core/test/db/quotes.db.test.ts) check that undo stays blocked and that the refusal mentions the quote only when the caller can read it and its deal.

## Quote numbering

- **Compare text with one definition.** Core and PostgreSQL lowercased U+0130 (dotted capital I) differently, so a prefix could pass one check and fail the other. [Core](../packages/core/src/numbering.ts) now asks `weft.document_key()` for every key, and [numbering tests](../packages/core/test/db/numbering.db.test.ts) compare both over tricky code points.

## Quote print

- **Read the stored object back before recording the fact.** A quote print is reserved and the bytes are stored, and `core.quote.printed` runs only after the stored object matches the rendered digest and size. A missing or damaged object, or a read that throws, releases the reservation and records no fact. [`quote-print.ts`](../packages/core/src/quote-print.ts) does that check, and [print.db.test.ts](../packages/core/test/db/print.db.test.ts) covers a missing object, a damaged one and a read that throws.

## Edge proxy

- **Replace the edge ports in CI.** Compose appends port mappings across files. A retained `0.0.0.0:443` binding conflicts with a process listening on port 443 on another local address. Use `!override` in [compose.ci.yaml](../deploy/test-server/compose.ci.yaml) to publish only `127.0.0.1:80` and `127.0.0.1:443`. Pass the current checkout’s overlay even when installing from a base or earlier worktree.

- **A bind mount does not recreate the container when the file changes.** Compose follows the Caddyfile path, not its bytes. [install.sh](../deploy/test-server/install.sh) writes the file's sha256 into the edge service label `org.weftcrm.weft.caddyfile`. A changed Caddyfile then recreates the edge container and keeps its certificate volumes. The install job compares that label with `sha256sum` of `deploy/test-server/Caddyfile`.

## Assistants

- **Hide the new Settings sections when the migration is not there yet.** [`readAssistants`](../apps/web/app/settings/assistants.tsx) returns nothing on PostgreSQL `42501` or `42883` and rethrows every other error. A process that is already on the new app can open Settings before `0058_consent` is applied.

## MCP reads

- **Count the request in the database and in the process.** [`0059_assistant_reads.sql`](../packages/core/migrations/0059_assistant_reads.sql) refuses a person over 240 hits a minute or a connection over 120 a minute or 2,000 an hour, and does not store that hit. [`server.ts`](../packages/mcp/src/server.ts) also refuses before the database when the process is already at 50 new `/mcp` requests a second or 32 in flight. Either check alone is not the limit.
- **Do not pass a function with optional parameters directly as a transaction callback.** In [`database.ts`](../packages/mcp/src/database.ts), the MCP `Transaction` wrapper calls `work(client, person)`. Passing `check(client, record?, fields?)` directly to `provedTransaction` supplied the `person` UUID as `record`, causing `weft.assistant_plugin_read` to deny context before the runner started. [`runAssistantRead`](../packages/core/src/plugin-runner/assistant-read.ts) now wraps `provedTransaction` calls as `(client) => work(client)` and passes `(client) => check(client)` for the initial context check.

## MCP writes

- **An echoed client state is only a poll.** [`writes.ts`](../packages/mcp/src/writes.ts) accepts `requestState` solely to read `weft.confirmation_result`. It does not create, approve or execute a request, even when the client says it accepted the invitation. The person still decides on the web page.
- **A priced line inherits the document discount.** [`0062_assistant_sales.sql`](../packages/core/migrations/0062_assistant_sales.sql) rejects a non-zero `p_discount` when the proof is not `web`, then inserts the line and reads the locked draft. A priced line on a draft whose `discount_bps` is not 0 raises `assistant_excluded` with detail `discount_web_only` and rolls the line and its effect back. Refusing only the line argument would still apply a discount entered in the app. [`writes.db.test.ts`](../packages/mcp/test/writes.db.test.ts) covers both the assistant credential and the confirmed credential.
- **A priced order line inherits the signed document discount.** [`0063_sales_reviews.sql`](../packages/core/migrations/0063_sales_reviews.sql) `weft.order_revision_input` raises `assistant_excluded` with detail `discount_web_only` when the proof is not `web`, the change names a price, and the previous revision's document `discountBps` is not 0. [`order.revise`](../packages/mcp/src/operations.ts) sends `discountBps` 0 only when it adds a line. A removal sends only `{ remove }`. [`0063_sales_reviews.sql`](../packages/core/migrations/0063_sales_reviews.sql) raises `invalid removal` when a removal carries any other field, and `invalid line` when an addition is not exactly `kind`, `priceId`, `category`, `discountBps` 0, `body` and `quantity`. Both use errcode `22023`. Refusing a new line discount would still apply the discount already on the signed order.
- **A Sales tool list may reuse the barrier report.** [`salesDiscoveryBarrier`](../packages/core/src/quote-gate.ts) keeps one ready answer for up to three seconds while the report's modification time is unchanged. [`server.ts`](../packages/mcp/src/server.ts) uses that cache only for `tools/list`. A call and a confirmed writer use [`salesBarrierReady`](../packages/core/src/quote-gate.ts), which reads the live report. A list that showed a write does not let the later call skip the check.
- **An admitted anonymous authorize lookup still waits its turn.** [`server.ts`](../apps/web/server.ts) admits `GET /oauth/authorize` with no session cookie at 16 a second, then spaces those lookups at `1000 / 16` milliseconds. Admission alone would start the whole burst on one turn of the event loop. Each waiter already holds a slot. A lookup that is not behind another starts at once. Closing the response before that lookup runs removes the waiter and does not spend the next interval. [`authorize-pacing.test.ts`](../apps/web/test/authorize-pacing.test.ts) returns that turn to the next request.
- **A plugin result is withdrawn unless the package, the barrier and every reference are checked again.** [`assistant-read.ts`](../packages/core/src/plugin-runner/assistant-read.ts) closes the invocation capability when the call returns. Writes, action calls and events fail closed. [`0065_plugin_assistant_read.sql`](../packages/core/migrations/0065_plugin_assistant_read.sql) moves `grant_generation` on a permission or visibility change and leaves a company name change and an ordinary contact edit alone. A content edit must not invalidate a projection that a grant change must.
- **A plugin MCP list fails closed unless the launcher, the release and the grant still match.** [`mcp-tools.ts`](../packages/core/src/plugin-runner/mcp-tools.ts) returns no tools unless the process is on Linux, the artefact store is absolute, the launcher socket is writable, the target launcher is ready, and the official Vendite release is verified and enabled. The sales path accepts one `records.list`, then reads the returned ids again. A changed grant generation, credential, installation, release or barrier throws `plugin_result_withdrawn`.
- **A 429 refusal does not wait for the rest of the body.** [`apps/web/server.ts`](../apps/web/server.ts) and [`packages/mcp/src/server.ts`](../packages/mcp/src/server.ts) wait one `setImmediate` when the request is not complete, so the parser can finish the current buffer, then answer without reading more bytes. A complete `/mcp` post may keep the connection. A partial upload closes it.
- **A personal key spends the same authenticator as sign-in.** [`0061_personal_keys.sql`](../packages/core/migrations/0061_personal_keys.sql) checks the same factor, the same `last_step` and the same failed-attempt count as sign-in and OAuth consent. Five wrong codes lock the factor and make a later issue `not_enrollable`. An existing key then fails reads with `42501`. The database stores only the SHA-256 digest.

The reasoning behind the rules is in [Decisions](./decisions.md).

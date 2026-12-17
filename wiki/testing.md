# Testing

You need Node.js 24 (the version CI tests; the commands run TypeScript files directly with node), pnpm 12, and PostgreSQL 19 or 18 for the database tests. Details are in [CONTRIBUTING](../CONTRIBUTING.md).

## Checks without a database

```sh
pnpm install
pnpm lint            # Biome
pnpm check:licenses  # licence boundary and SPDX headers
pnpm typecheck
pnpm test            # unit tests, after the test-script guard
```

## Database tests

`DATABASE_URL` names an admin (superuser) connection to a server that trusts local connections. Use a throwaway server: the tests create cluster-wide roles. Test files that need their own databases create and drop them; the web connection test only queries the database named in `DATABASE_URL`. For example, with the same settings as CI, reachable only from your computer:

```sh
docker run --rm --name weft-test-db -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=weft_test \
  -p 127.0.0.1:5432:5432 postgres:19   # or postgres:18

# in another terminal: wait until the server is ready
until docker exec weft-test-db pg_isready -h 127.0.0.1 -U postgres; do sleep 1; done

# PG_MAJOR must match the image (19 or 18)
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm test:db
```

As in CI, `PG_MAJOR` makes the tests check that they run against that major version.

PostgreSQL 19 is the default, and every database test also has to pass on 18. The database suite covers account lockout, the Settings password change, the lockout controls held through role grants, the per-address reset-request budget, role grants ([`grants.db.test.ts`](../packages/core/test/db/grants.db.test.ts)), the team settings ([`team.db.test.tsx`](../apps/web/test/db/team.db.test.tsx)), the contacts ([`contacts.db.test.ts`](../packages/core/test/db/contacts.db.test.ts): who sees which contact and which field on the fixture, role by role, the filters, the placement of a new contact, notes and the disk cap; [`contacts.db.test.tsx`](../apps/web/test/db/contacts.db.test.tsx): the list, the form and the page of a contact as Giulia, Luca, Carla and Marco see them, and the status of a contact on its page, in the list and in Settings), the contact status ([`contact-statuses.db.test.ts`](../packages/core/test/db/contact-statuses.db.test.ts): the fixed type, sub-statuses and the ready statuses, the migration of existing contacts, who reads and changes a status role by role, a salesperson moved to another site, a session that ends, the history with its actor, making a contact a customer by type after a rename, and the owner's changes of the statuses), the duplicates ([`duplicates.db.test.ts`](../packages/core/test/db/duplicates.db.test.ts): Luca's check of Anna that names only Milano and Giulia, whole values only against fragments and wildcards, the keys of core and the database on chosen and random values, keys that follow channels and names, the migration of existing contacts and grants, the narrow grant field by field, a match on a hidden field counted as unseen, the budget, a session that ends, Marco's merge and its exact undo, refusals alike before and inside the call, merges by the ready roles, latest first, the page's hint on the same budget (once per contact and its keys, none for who cannot learn or sees all, two sessions of one person sharing it), a name with a tab or U+1680 found alike on the check, on creation and on the page, shares that never widen access, the absorbed contact named only to who may undo, an undo refused once a moved row changed, an undo refused after an in-place edit of a moved note or change of status and while a write to one is under way, no copy of a moved email or phone kept and the digests cleared on undo, the page that charges the exact keys it compares (a hidden field changed, a field newly read, a key committed after a paid read), the six-column history read of 0016 on a migrated database, a denied undo answered at once while another connection holds a moved note (as for a merge that does not exist), stale budget rows of every person cleared on anyone's check and on the jobs pass, and kept cleared by a check that answers limited, 100 at a time, exact 64-character hex digests on every moved row, overlapping merges, a self-merge through the registry, a two-hop undo, two split bundles, an undo after a lost read, row-level security and privileges; the web file adds Luca's warning in Italian, his Anna added anyway, each page's hint, Marco's merge and undo from the page with the moved status change marked, a merge shown to Carla without the absorbed contact, Giulia's refusal and the budget, with the page that still reads past it; the browser file adds a check whose answer comes back after the name changed, which sends nothing) and the auth acceptance gate ([`acceptance.db.test.tsx`](../apps/web/test/db/acceptance.db.test.tsx)). The gate lists every page and route handler under `app/` and fails when one is added without a decision, checks each against an anonymous visitor, a restricted session and a full one, calls every Better Auth endpoint over HTTP at a concrete address with every method, as an anonymous visitor, a restricted session and a full one, and tells Weft's own refusal from a library's 404, and covers the trusted edge, a sign-in store that cannot be reached (at another address, and at the same address while the database refuses connections), a restart (pools and the Better Auth instance dropped) and two app instances with their own pools. The browser suite unlocks an account from Settings; there is no browser test for the lockout thresholds.

The directory tests compare every role's visible rows and totals against the existing contact read. They check name order in both directions, masked search, neighbouring contacts, the last partial page and every ID across 211 rows.

The S17 database suite checks exact relation and audit views across sites, split write grants, directed types, stale revisions, and a session revoked while a write waits. It checks indexed prefix search, the 50-row picker and relation-page limits, the database self-link guard, and denied merge and undo before endpoint locks. A moved salesperson cannot find old-site contacts through the picker, and each returned candidate is readable and linkable by the caller. Audit tests turn the write-only field declaration on and off for different action names and versions. A populated S16 database upgrades to S17 and undoes its pre-upgrade merge. A hidden link leaves merge eligibility unchanged and reappears after undo for a reader who can see both contacts.

The S18 database suite migrates a populated S17 database and checks exact contact and agenda responses at two sites, including an assigned task on a hidden contact, a share and its removal, and a moved salesperson. It checks DST gaps and repeats, a site-zone override, bounded continuations, a revoked session, roles and forced RLS, merge and exact undo. The relation-picker regression counts exact grant checks for 20,000 hidden prefix matches. The sealed browser demo schedules Giulia's call from Anna's contact, assigns Luca a task, opens the call from Giulia's agenda, and confirms that Luca sees neither the task nor Anna. The review-round tests cover the exact grant-check bound for 20,000 hidden entries in each activity list, merge permissions when activities exist, cross-zone instant order and Today, exact task inverse and audit outcomes, and the assignee picker’s prefix, name visibility, active-person rule, limits and read-only form gate. The sealed demo also completes, edits, reassigns and deletes a task, then undoes the deletion. Round 2 adds merge undo after a moved task is changed and restored, identical refusal with and without hidden activities, bounded snapshot cleanup that commits even when queue work refuses, and task write denials for stale revisions, other activity kinds, invalid assignees and DST gaps.

S19 database tests cover two-site history isolation, the phone correction and its inverse, session revocation and a site move after the Undo button was shown. They exercise the S15–S18 inverses, merge redo after a restored status, and a label inverse after the saved label returns. Actor search tests cover unknown kinds, masked contacts, absorbed contacts and failed actions. Retention tests check attempt and receipt cleanup across bounded passes, preservation of open calls, and scheduling at company-local midnight. The sealed demo has Giulia undo a wrong phone number from Anna’s history and Marco search the facts with a written security reason.

S20 database tests cover the supported schema profile, decimal limits and matching browser and database byte counts, ready-role refusals, pinned data, additive and breaking changes, exact limits, the declared inverses, retention cleanup, session revocation during a write, and scoped reads and writes across two sites. The sealed Visita demo exercises definition, creation, publication, refusal and record undo.

S21 database tests cover additive definitions, pinning, two-site and per-field visibility, role refusals, share revocation, exact S20 limits, merge and undo, audit retention and a revoked session waiting to save. The sealed demo has Marco add Compleanno and Giulia restore a prior value from Anna’s history.

S26 covers S25 issue parity, registered success and refusal facts, and exact
database timestamps. Separate sessions race disable and queue, uninstall and
disable, and reinstall and retention. Tests verify the retained deadline,
publisher matching across states, tenant write isolation, and the actor of
each purge path. The Saluti package checks the demo manifest. The web database
suite exercises the bilingual Settings flow and audit search labels.

S27 checks the same declaration at manifest admission and render. Exact
assertions cover unknown slot and component codes, bounds, unsafe properties
and missing translations. The database tests cover the slot projection for
another tenant, post-disable reads, a corrupt stored component, a contact
outside the viewer's grants, retained data and restore. The sealed browser
demo uses two tabs, checked focus and contrast in a custom light and dark
theme, escaped text at the length limit and a contact restored from client
navigation after disable.

S34 database tests in [`deals.db.test.ts`](../packages/core/test/db/deals.db.test.ts) keep Giulia's deals on Anna in Milano and hide them from Luca in Torino. A won move makes Anna a customer once. Undoing that move restores the stage and leaves her a customer. A second won deal adds no further status change. A merged contact's deal moves to the survivor and returns on unmerge. A Torino site manager does not see Milano deals. Read only can read them and cannot move one. Warehouse receives no stage names. Readable deals stay when Sales is off. A denied customer follow rolls the move back and leaves the deal, the contact and the facts that already succeeded. A merge, and undoing it, requires deal update on both contacts.

S35 runs both database suites with `pnpm test:db`. [Quote tests](../packages/core/test/db/quotes.db.test.ts) cover price references, text fallback, provider ownership, site and role access, history retention, undo and contact merges. They check disabled Sales and a stale barrier separately.

S36 extends the quote tests to all three discount rules, including zero and full discounts, half-cent rounding at successive steps, mixed VAT rates and both price-list modes. For a final discount, the tests reorder the lines and check that the largest remainders get the spare cents, with the lower rate winning ties. Invalid discounts, unknown categories and discounts on text lines leave the draft unchanged.

The tests check site isolation, permission to change the rule, the audit trail for rule changes and the receipts after line removal. Undoing the only priced line brings the amount due back to zero. A rate change at local midnight applies to a new draft even when the UTC date stays the same. After a price, VAT mode and pack change, the first line stays at €120 including VAT. The next takes €130 excluding VAT at the draft’s original 22% rate. A missing, disabled or unverified pack blocks creation while saved totals stay readable. Turning Sales off also preserves totals and blocks writes, including rule changes.

The [Vendite upgrade test](../packages/core/test/db/vendite-upgrade.db.test.ts) starts with an enabled 0.1.0 installation at 0042. It creates a draft at 0043 and checks that 0044 preserves the note without adding a tax snapshot, line amounts or totals. The old card stays installed. Removing and restoring Sales preserves settings, registers both 0.2.0 kinds and allows a priced line after regime selection. S37 adds a check that 0045 numbers an existing draft `PRV-<year>/0001` at revision 1.

S37 [numbering tests](../packages/core/test/db/numbering.db.test.ts) cover the default quote and order series on separate counters, the year rollover in the company time zone and numbers longer than N digits. They check consecutive numbers for concurrent sessions and no gap after a rollback or a failed save. Settings tests refuse people without the Sales settings grant, refuse invalid formats and prefixes in core and in the database, and audit a change that applies to new numbers only. Identifier tests refuse series or format edits that would repeat a number and an allocation whose number was already given, without skipping one. They compare the core and database keys over Unicode whitespace, dotted and dotless i, sigma, sharp s, ligatures and fullwidth forms. Further tests cover company and site isolation, cancellation, revision 2 with revision 1 readable, a revision refused without a ready tax pack, and Sales off. [`numbering.test.ts`](../packages/core/test/numbering.test.ts) checks formatting and the rule each invalid prefix or format breaks without a database.

S38 [print unit tests](../packages/core/test/print.test.ts) cover the A4 layout, neutral tax labels, the same bytes for the same input, and a refusal when IBM Plex Sans has no glyph for a character. [print.db.test.ts](../packages/core/test/db/print.db.test.ts) covers storage under the sha256, a failed store with no row and no fact, reaping an unpublished reservation after one hour, a missing or damaged object, a read-back that throws, an earlier print past the 50 newest, both settings boxes, grants, site and company isolation, and Sales off. The action registry expects `core.quote.printed@1` and `core.catalog.print_settings_changed@1`. Security tests expect `weft_jobs` to hold `weft.quote_print_reap(p_limit integer)`, and they include `quote_prints` and `sales_print_settings`. Appearance and notification rollout tests omit that grant before migration 0046, and they check the runtime connection after the migrations they apply. The migrations list includes `0046_quote_print` through `0065_plugin_assistant_read` (65 names). Status tests expect `applied` and `total` to equal `MIGRATIONS.length`, and they set protected tables from a live `pg_tables` count rather than a fixed 87. Security tests list 91 tables, including `assistant_key_forms`. The sealed quote flow in [`owner.browser.test.ts`](../apps/web/test/browser/owner.browser.test.ts) opens the prints hash unsigned and lands on sign-in with no print list. `GET /vendite/quotes/print` answers 405 and allows only POST. A signed-in open shows the history and no print. The same flow then prints twice with the same hash, downloads the file, refuses a character the font cannot draw in each settings box, saves both boxes, and prints again. [`acceptance.db.test.tsx`](../apps/web/test/db/acceptance.db.test.tsx) lists `/vendite/print` and `/vendite/quotes/print`. The [CI install job](../.github/workflows/ci.yml) expects the schema version of the latest migration file.

The [print and acceptance tests](../packages/core/test/db/print.db.test.ts) exercise file storage, hash verification, quote permissions, the storage cleaner and audit receipts. S39 checks that an empty draft and an older draft without saved totals are refused both before upload and with a ready receipt. The tests observe PostgreSQL lock waits during acceptance, revision and direct line edits. They also check both directions of a contact merge, refusal of direct updates and truncation, and isolation of signed receipts from contact attachments.

## Browser tests

Browser tests (`*.browser.test.ts(x)`) run with Playwright in Chromium, with the central [`scripts/playwright.config.mjs`](../scripts/playwright.config.mjs). A file publishes its report, screenshots and traces only when its name is `*.public.browser.test.ts(x)`. Every other browser test is sealed. Pass or fail, the runner keeps no trace, screenshot, video or report of a sealed test, and its log shows only limited fields ([`scripts/run-tests.mjs`](../scripts/run-tests.mjs)). The only public file, [`home.public.browser.test.ts`](../apps/web/test/browser/home.public.browser.test.ts), defines five tests on the built app: the home page opens in Italian with the main menu, the side menu weaves once, the finished weave yields to controls when the menu has no room, the welcome weaves once without moving the way in, and reduced motion starts with the finished mark on a narrow phone. The first-owner file is sealed: one test creates the owner and checks that a restricted session is refused, one enrols and uses a recovery code, and one adds two sites and two people with the sales role. Four more (S12) send a visitor who is not signed in to sign in, deactivate and reactivate Luca while his session is open in another browser, start a second `node server.ts` of the same build on port 3101 to share a session, its sign-out and the lock count between two processes and keep the session across a restart of one (the worker then sends the one lock notice to the local SMTP stub, so the queue is empty for the reset test), and have Giulia enrol when sales requires it, sign in with the code of her app, and enrol again after Marco resets it. One more (S14) has Giulia, signed in with the code of her app, add Anna from the contacts list, write a note on her page and find her with the filters, while Luca's list shows no Anna and her page answers 404 for him, and Marco sees her assigned to Giulia. One more (S15) has Giulia move Anna to "In contatto" on her page and checks the badge, the history with her name, the badge in the list and the filter by status. One more (S16) has Luca add Anna at Torino: the form warns "Già presente in un'altra sede: Milano, assegnato a Giulia." with no link and none of her values, and **Crea comunque** adds his Anna, whose page shows the same line; Marco opens Giulia's Anna from it, merges Luca's into hers, finds Luca's page gone, and undoes the merge. Two more start a third `node server.ts` on port 3102: behind an edge with a random secret, a built file, pages, a server action, a route handler and every method of the sign-in routes answer 403 without the right secret and normally with it, requests that bypass the edge never meet the sign-in rate limit, and Next.js's trailing-slash redirect is the one answer before the check; at `https://weft.example` without a secret, everything answers 503. Each extra process must find its port free and still run when it first answers. It attaches no screenshots. [`diagnostics.browser.test.ts`](../apps/web/test/browser/diagnostics.browser.test.ts) fails the safe matchers on purpose. Those matchers receive only a boolean, a count or a fixed label. The mask fails a document navigation when a method other than `GET` or `HEAD` is answered with 307 or 308 and a `Location`. Other request types do not take that path. The password-reset file is sealed too. It runs against a local SMTP stub, and CI sets no SMTP variables, so the suite never talks to a mail provider. [`tooling/test-guards`](../tooling/test-guards/test/browser-assertions.test.ts) parses that file. It checks the import, the helpers `check` and `until`, refuses `expect` outside those helpers, and requires their labels to be fixed text. It does not prove that every assertion is unable to print a page value.

The public [`home.public.browser.test.ts`](../apps/web/test/browser/home.public.browser.test.ts) checks that the side menu weaves once with its timing, and that with reduced motion the finished weave shows without animation and yields to controls when the menu has no room. The sealed [`owner.browser.test.ts`](../apps/web/test/browser/owner.browser.test.ts) covers compact navigation (focus labels, Esc, reload, hidden on a phone), the side menu colours, font and corners after a company theme change, command bar rows of at least 44 px and the phone menu; [`parity.test.ts`](../packages/theme/test/parity.test.ts) compares `packages/theme` with the Python reference. The same owner file drives the theme editor's public site swatches and native colour picker through the shared draft and contrast check, and checks that the preview's side menu follows the draft colour, font and corners and returns to the saved colour when the saved theme is shown.

The contact browser tests exercise the filter menu, saved views, keyboard selection, bulk confirmation, the mobile preview and the 390 px contact overview. They check tab focus, the activity filter, status and phone dialogs, task completion and undo, deep links, and the same accessibility checks in light and dark.

The S35 sealed [browser tests](../apps/web/test/browser/owner.browser.test.ts) run with `pnpm test:browser`. One creates a draft and checks the editor, list and contact panel. The other opens forms while Sales is on. [release-root.ts](../apps/web/test/browser/release-root.ts) signs a passing report for an isolated app process, then changes a fingerprinted file to make the report stale. Create, add, remove and undo must fail from the open pages while saved quotes remain readable.

In S36 the first flow adds two €120 chairs on separate lines, then a text note. Each price includes 22% VAT and each line gets 10% off. The `quote-totals` step checks the default before-tax rule, €177.04 net, €38.96 VAT and **€216.00 total**. A single line with quantity two would round once and shift one cent from VAT to net.

In S37 the `quote-number` step checks the default number at revision 1. `numbering-settings` checks the defaults, refuses the same prefix while keeping the typed order prefix, refuses a format without `{year}`, then saves a new format. `quote-revision` creates a quote in that format, revises it with the same number, and cancels it, after which **New revision** is gone.

In S38 the same sealed quote flow prints the PDF twice and checks one hash, downloads the file, refuses a character the font cannot draw in each Print settings box, saves both boxes, and prints a new file that contains them. Emptying the boxes makes the next print the first file again.

S40 extends the [signed quote tests](../packages/core/test/db/print.db.test.ts) with concurrent order creation, a failed customer action after allocation, site isolation, read-only and partial grants, direct customer changes without a deal, protected deal moves, amendment receipts, signed totals across rate and discount-rule changes, immutable revisions, the three tax failures and Sales off. The action registry tests check grants and retention. The sealed browser test creates the order, adds a cushion in revision 2 and opens the unchanged first revision.

The S39 browser test checks that an empty draft shows a warning in place of the upload form until the first line is added. The `quote-acceptance` step checks the required upload, accepts a draft, checks its hash and downloads the same bytes. It also checks that the editor removes the acceptance, revision and print buttons.

The S34 sealed browser test has Warehouse open `/vendite/deals` and see the role refusal, with no Move button. Giulia adds two deals on Anna's deals panel, moves one to the proposal stage, marks it won, and the contact header shows the customer badge.

The S17 sealed browser demo has Marco link Paolo in Torino with Anna in Milano as **Famiglia**, open the link from either contact, verify that Luca sees no link to Anna, then change the type and remove the relation.

The browsers are installed in CI only: `pnpm install` never downloads one, and no required local step needs one. To run the tests on your computer anyway, install Chromium once, build the app, then run them. The sealed tests require `WEFT_JOBS_DATABASE_URL` (as `weft_jobs`): the server they start refuses to listen when a database is configured and this setting is missing, and when the value is not a PostgreSQL connection URL. They also need a freshly migrated database and `WEFT_DATABASE_URL` (as `weft_runtime`), `WEFT_BUSINESS_DATABASE_URL` (as `weft_business`), `WEFT_COMPANY_ID`, `WEFT_AUTH_SECRET` and `WEFT_BASE_URL`, as [CONTRIBUTING](../CONTRIBUTING.md) describes. The reset test rewrites `WEFT_DATABASE_URL` to use `weft_jobs` and clears its password. That role must be able to connect through the rewritten URL.

```sh
pnpm --filter @weft/web exec playwright install chromium
pnpm --filter @weft/web build
pnpm test:browser
```

In this suite a skipped test or one marked to fail also fails the run. The home-page test leaves a full-page screenshot and a trace in `apps/web/.test-results/browser/`. Sealed tests leave nothing there. Details are in [CONTRIBUTING](../CONTRIBUTING.md).

## Test classes and guards

Which files each required suite runs is fixed in [`scripts/test-classes.mjs`](../scripts/test-classes.mjs). Package scripts may only name a class and add `--require "<file>::<full name>"` for tests that must pass. [`scripts/check-test-scripts.mjs`](../scripts/check-test-scripts.mjs) rejects filters and other flags. It also requires every public browser test, and every repository module that test loads, to be on the list in [`scripts/public-browser-tests.mjs`](../scripts/public-browser-tests.mjs). A built-in module is named by its specifier, and the dependencies of an external package are not walked. A bare name must also be approved in that list, whether it is an external package or not. A bare name that Playwright leaves to Node.js is resolved as Node.js resolves it, as an import and as a require, which can give two different files, and the guard checks both, in a process started as the published run starts Playwright (this Node.js on the real command line file of the package's `@playwright/test`, with pnpm's `NODE_PATH`, an environment built from nothing, and no command found through `PATH` or `node_modules/.bin`; the probe is [`scripts/node-resolve-probe.mjs`](../scripts/node-resolve-probe.mjs), the start is in [`scripts/browser-environment.mjs`](../scripts/browser-environment.mjs)). Each resulting file is made canonical (`realpath`). Each file of the repository must be on the list and is scanned for credential signs; a file in `node_modules` or outside the repository counts as external. Inside the repository is decided by path components, and anything the guard cannot resolve to one file is refused. [`scripts/run-tests.mjs`](../scripts/run-tests.mjs) fails a run in which nothing passed or a required test did not pass.

To run a subset while developing, call Vitest directly. That never replaces a required suite:

```sh
pnpm --filter @weft/core exec vitest run test/migration-files.test.ts -t "manifest"
```

## CI

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs on every pull request and on pushes to `main`:

- **Lint, typecheck, unit tests, licences:** `pnpm lint`, `pnpm check:licenses`, `pnpm typecheck`, `pnpm test`.
- **PostgreSQL 19** and **PostgreSQL 18:** `pnpm test:db`.
- **Browser tests, PostgreSQL 19** and **Browser tests, PostgreSQL 18:** the sealed browser tests only (`WEFT_BROWSER_RUNS=sealed`). Before pnpm's setup, setup-node's store cache or `pnpm install` read the checkout, the trusted copy's [`scripts/browser-inventory.mjs`](../scripts/browser-inventory.mjs) checks, on the runner's own Node.js, that the checkout still requires every sealed browser test the trusted copy requires, reading the manifests word by word as the guard does. The trusted copy is the pull request's base commit, or the commit pushed to `main`, exported with `git archive` into a new folder of the runner's temporary folder, outside the checkout; a missing file fails the job, with no fallback. No pull request is decided by its own head; the job's log names the trusted commit. [`scripts/check-test-scripts.mjs`](../scripts/check-test-scripts.mjs) runs next. The job then installs Chromium, runs `pnpm db:provision` and then `pnpm db:migrate` for `weft`, `weft_s42` and `weft_consent`, builds the app, sets a sign-in secret, a fixture password, `WEFT_BUSINESS_DATABASE_URL` (as `weft_business`) and `WEFT_JOBS_DATABASE_URL` (as `weft_jobs`) for that run, and runs `pnpm test:browser`. The consent demo in [`owner.browser.test.ts`](../apps/web/test/browser/owner.browser.test.ts) uses the database `weft_consent`, with a separate local issuer and a separate owner, and calls `createOAuthBackchannel` in the test rather than through the edge. [`consent.db.test.ts`](../packages/core/test/db/consent.db.test.ts) covers the browser issuer and the backchannel on PostgreSQL 18 and 19. It keeps no artefact.
- **Test server install** (S13): on fresh Linux runners, the install of [`deploy/test-server`](../deploy/test-server/README.md). The instance lives under a root-only folder made for the run (`WEFT_HOME`), since `install.sh` refuses a folder whose parents others may write. First, with the disk filled to less free space than the cap of 5 GB, `install.sh` must refuse for that reason, with its message about the disk, before it starts or writes anything. It must also refuse a first-run value that `weft.env` could not hold plainly (a `#` in `WEFT_EDGE_TLS`), naming the setting and not its value, before it writes anything. The install matrix has four jobs. **Test server install, runner 1**, **Test server install, runner 2** and **Test server install, runner 3** each install this revision on an empty instance on `ubuntu-26.04`. The job named **Test server install** runs after those three and only compares their page-latency reports. The hosted runner image `20261129.15.1` with Docker Engine 29.4.2 established the Ubuntu 26.04 baseline. The documented host prerequisite uses [Docker's packages](https://docs.docker.com/engine/install/ubuntu/). **Test server install, over an earlier install** runs on `ubuntu-24.04` and first runs an install from the first public release, which stops with the database at migration 0013 because it has no fixture command. It then installs S23 without mail and verifies that the S23 installer detected the database before migration 0014 and brought it to migration 0026. All four install jobs then install this revision, with the database published on the runner's loopback ([`compose.ci.yaml`](../deploy/test-server/compose.ci.yaml)) and Caddy's local authority for TLS. The upgrade run checks that the installer stopped `retain` before the migrations, that the database schema version equals the numeric prefix of the latest migration file, that the running edge container label `org.weftcrm.weft.caddyfile` equals the sha256 of `deploy/test-server/Caddyfile`, that `retain` runs again in a new container, and that the S23 one ended before migration 0028 was applied. Each clean run confirms that migration 37 is applied, then reruns the installer. All four install jobs verify that unrelated images, container layers and shared cache survive and stay out of the measured use. Each clean run also checks that the installer refuses a foreign app tag, counts a dangling installer-labelled image and seeded builder cache, and cleans both on reinstall. It also checks the BuildKit image pin, measures the builder image, container layer and logs, and checks that a blocked measurement leaves the timestamp unchanged. The upgrade verifies removal of the legacy app image. [`check-installed.ts`](../apps/web/test/install/check-installed.ts) then runs as root against that instance: the install made the disk budget managed and measured it, the fixture loads again without a second company, the app's port is closed and the app answers 403 to a request that bypasses the edge, with no secret or a wrong one, while the edge answers over HTTPS and replaces a secret the client sends; the files volume is filled with `fallocate` to the cap and beyond the reserved margin, and the check asserts the refusals of records, uploads and sign-in, that reads go on, that no measurement raises the cap, that writes resume after space is freed without a cap increase, that the logs are bounded, and that growth and sign-in resume after the owner authorises a larger cap; it signs in within Better Auth's limit of 3 sign-ins in 10 seconds, waiting when it is reached. A run puts a dotenv file with a sentinel value into the checkout and checks that the image holds neither, and the check ends by searching every container's log for the values of `weft.env`, and the edge's access lines for headers. install.sh makes the secrets of the run and never prints them; the job masks them and prints the instance's logs only when it read the logs and the values and a search found none of them: any other outcome fails the step and prints nothing. The check is not a test file of any class: it needs the installed instance.
- **Public browser test, sandboxed:** the public smoke test, judged by a trusted probe. The launcher ([`scripts/public-browser-sandbox.sh`](../scripts/public-browser-sandbox.sh)), the report collector ([`scripts/collect-browser-report.py`](../scripts/collect-browser-report.py)), the verdict ([`scripts/browser-inventory.mjs`](../scripts/browser-inventory.mjs)), the dependency inputs ([`scripts/browser-dependency-inputs.mjs`](../scripts/browser-dependency-inputs.mjs)), the probe's configuration and test, pnpm, Node.js, Playwright, Chromium and the scan all come from the trusted copy. The checkout is only data: its dependencies are installed with `--ignore-scripts --ignore-pnpmfile` from its manifests, lockfile and code-free workspace settings alone, and its app built and served, inside sandboxes as a user with no privilege, in a private root with only read-only system and tool folders, a fresh `/proc` and a minimal `/dev`. The install sandbox has a network namespace of its own: the runner forwards only TCP port 443 to the addresses of `registry.npmjs.org`, given to it as its `/etc/hosts`, and drops everything it sends to the runner; there is no resolver. The test sandbox has only its own loopback. Each sandbox first checks itself and stops before the checkout runs if a TCP connection or a UDP DNS query it must not make succeeds, or if it sees more than its allowlist; the log shows each `sandbox check:` line. A self-test first proves that the check fails when a listener is reachable on purpose, and that a hostile workload can neither write to the job's log nor pass. The output of the checkout's code goes to log files, never to the job's log. The trusted collector copies the report out with no link and within limits on entries and bytes, or copies nothing. [`scripts/scan-browser-artefact.mjs`](../scripts/scan-browser-artefact.mjs) then searches it for credentials, including a recovery code, an authenticator key and an `otpauth://` address, and the job uploads it as `browser-tests-public` only when the copy-out and the scan succeeded. The job passes only when the build exited 0, the app answered, the probe exited 0 and the trusted verdict is passed. Limits, set by the trusted launcher: 600 seconds for the install sandbox and 900 for the test sandbox; at most 4096 processes and threads for each sandbox user; everything a sandbox writes on disk on an 8 GiB ext4 image of its own, with in-memory temporary folders (`/tmp` and `/var/tmp` 2 GiB each, `/dev/shm` 1 GiB); the output of each workload capped at its last 1 MiB while it runs, of which the collector keeps the last 256 KiB. What the dependency inputs helper prints reaches the job's log only as prefixed, printable ASCII lines with no command marker (`::`, `##[`) anywhere in them. A failed log drain fails the run, and the disk image is released when the launcher exits. CPU, and memory outside the temporary folders, are bounded only by time. It holds no configured app secret, no database and no sealed app; its token can only read the repository. A change to the workflow file itself runs from the pull request's merge commit, so it needs the owner's review.

S22 database tests cover S21 upgrades and unchanged business grants, two-site search and write refusals, exact matches and result limits, version pinning, build quotas, duplicate failures, real lock-timeout retries and invalid index removal, supersession, merge and history undo, and isolated DDL privileges. The tests attach a trigger and a policy to the disposable table, verify they run only as the indexer, and check that they cannot change a trusted function or affect business writes and search. A separate test corrupts the worker copy and verifies that protected uniqueness still refuses activation. A worker missing the DDL lock spends no attempt while ordinary jobs still run. The sealed demo has Marco make Codice cliente searchable, attempt a unique build with duplicate values, then resolve the conflict and enable uniqueness.

S23 database tests, on PostgreSQL 18 and 19, attach a fictional PDF to Anna as Giulia, download it through a hashed capability, and show that Luca sees, downloads and changes nothing of Anna or that file. They refuse one byte over 8 MB, an 11th live file on a contact and a 51st in the company, and accept the exact limits. Marco's revocation and an expired link answer like a missing file, and so does a revoked session. Retention keeps the row for undo, then the jobs role deletes the bytes in a batch of 100. Undo compares the saved contents. The browser demo has Giulia attach and download, Marco revoke, and Giulia refused for a file over 8 MB. Expiry stays in the database test: the browser job has no admin connection.

S24 database tests, on PostgreSQL 18 and 19, apply `0027` first and check that every role's fresh connection holds exactly the S23 grants and that no trigger exists, then apply `0028`. Marco assigns Luca a task on Paolo: the bell shows it and no email is queued while email is off. With email on there is exactly one outbox effect, whose payload and key hold no address, id or value of the task, and the worker sends it in Luca's language from the database's answer. Giulia assigns Luca a task on Anna, whom he cannot read: no notification. When Luca loses Torino, the page and the count are those of no notification at all. Mark, mark all, open and read by id change nothing and answer as for a missing id, and with Torino back the entry is unread. Hidden entries take no place in a page. Undoing a reassignment from the history takes Luca's notice back, and a task no longer assigned to him shows nothing. A queued email sends nothing once Luca lost the task (sites, deletion, reassignment), was deactivated or turned email off. It also sends nothing for an effect forged with the notification payload or relinked, and nothing to an address outside the allow-list. Two orderings test the per-person lock: an opt-out saved during an assignment waits for it and then wins; an assignment during a save waits and reads it. A save whose session is closed while it waits for the lock saves nothing. With the delivery paused after its check and before the driver starts, an opt-out and a change of Luca's sites both wait for the start of the driver's send. Two emails for Luca reach their relays at once while both are still being sent, and a task written for him and a save of his choices answer meanwhile. A check that cannot take the person's lock within 2 seconds fails its email. A claim whose lease ends while the check waits for the notification's row (retention holding it, then rolling back) gets nothing. Retention skips a notification from the check until the start of the send, and removes it after. The target function answers only the claim that holds the effect: another owner, another token, an expired lease and a claim lost while it waited for the lock all get nothing. A worker whose pool has one connection sends. Open, waiting while a merge moves the task to Anna, answers nothing and marks nothing once the merge commits. Open whose session is closed while it waits for the task is refused (42501) and marks nothing. Open of a notice Luca no longer reads answers at once, as for a missing id, even while its task is locked. A real merge into Anna hides Luca's notice and fails its email, and its undo shows it again. An undo and an undo of the undo of a reassignment between Luca and Giulia notify only whoever holds the task, neither being Marco. A create form sent twice makes two tasks and two emails. The `retain` command, run with no mail setting, removes an old notification and its email link, and that effect is then failed, never sent. Luca and Giulia cannot read, open or mark each other's notifications, and a choice saved by Marco changes only his own. The limits are tested at the limit and one past it: 10 emails an hour and the 11th, 200 kept and the 201st, a page of 50; retention removes 100 at a time and skips a locked row. Unit tests compare the worker's reading of `WEFT_BASE_URL` with the app's, check the destination kept through sign-in, the proxy's cookie and the names of row actions: two rows of the same actor and title differ by contact and time, and two rows alike in every word are numbered "1 of 2 alike" and "2 of 2 alike". The notification adapter gives the driver the delivery's own signal, with no bound of its own. A web database test signs in with a kept destination and ends there. The browser demo has Marco assign Luca three tasks on Paolo: the bell, one email with email on, none with email off, and mark all read. Luca then opens the email's link in a signed-out browser, signs in and lands on the notification. The same Open form posted from another origin is refused and leaves it unread; Luca opens it on Paolo's page.

S24b unit tests check that `packages/theme` gives the same tokens, ratios, verdicts and proposals as the Python reference in `design/identity/source` for Indigo, Sober, Warm, the yellow proposals and the edge colours of `make.py`, that the app's tokens are a byte copy of `design/identity/weft-tokens.css`, that `globals.css` contains no hexadecimal colour literal, and that the fonts are local with their licences. Database tests, on PostgreSQL 18 and 19, apply `0029` first and check that every role's fresh connection holds exactly the S24 grants while an S24 process still saves a status, then apply `0030`; they check that the SQL validator agrees with `packages/theme`, that a theme that fails is refused by the function and by the table's check, that only the owner applies one and anyone else is denied whatever they send, that a person changes only their own mode and switch, that undo goes through the record history, and that two companies see none of each other's rows. The web database test runs the Server Actions with the same cases. The browser demo has Giulia, given the Owner role by Marco, apply "Caldo" while Luca's session then shows it; Luca switches to dark and his first HTML is already dark; a colour that fails the check cannot be applied from the editor or by a forced submit. A dependency-free checker in `apps/web/test/browser/a11y.ts` checks contrast, names and focus on the main pages in light and dark, focus in forced colours, and no sideways scroll at 390 px.

S24b fix rounds 1 and 2 add: a database test that saves through S24 at `0028` a change to `orange`, one to `grey`, one from `grey` to `amber` and one from `orange` to `amber`; at `0029` all four are undoable and two undos run, putting back `grey` and `orange` as S24 recorded them; S24b reads the keys as `gray` and `amber`; after `0030` the last change of each status, the undo made at `0029` included, is undoable and three undos run, putting back the keys of today; a renamed status refuses the undo of its older record; a test where two owners apply from the same revision and the second gets `WFT01`, with the revision missing, empty or not a uuid refused the same way; the audit fact holding the replaced and the applied theme; a pin of the three validators' raw-input contract (only `normalizeHex` takes a colour as typed; the SQL function and the check take the canonical form). Web tests render the statuses form with `orange` and `grey` stored and expect `amber` and `gray` selected, and rebuild the system-dark CSS fallback from `tokens.css`. The web database test reads `GET /appearance` as Luca, gets `stale` for a forged or missing revision, and, with the appearance read withdrawn, gets 503 `{"unavailable": true}` while the layout tells `RootAppearance` the read is unavailable. The browser demo opens Luca and Marco in two independent contexts: Marco applies "Sobrio" and Luca's open page takes it at a real click in the menu with no reload; Giulia, editing from an older revision, is refused and shows the theme in use; `#G` keeps Apply, ⌘↵ and a forced confirmation off; `#76767F` shows 4.4:1, the fail flag and the summary, and the preview switches to Agenda; with JavaScript off, System follows a dark device while Light and Dark do not; Giulia's explicit Light stays light on a dark device; the command bar passes the ARIA checks open and empty, and its chosen option and the chosen mode show in light, dark and forced colours. Marco opens the editor from the command bar while the read of `/appearance` it starts is held, applies another theme, and the held answer, released after, does not draw over it, also when the theme applied is the one the page was first drawn with (the layout's attributes then repeat); Luca, with shortcuts off and dark, keeps both when `/appearance` answers 503; with only the head script removed from the page, the system choice follows the device from dark to light and back. A probe test injects one broken example of each ARIA rule and expects the checker to name it.

S25 unit tests run the same fixtures through the JSON Schema and the manifest validator, then check identity rules that apply across entries. They exercise equal and one-past limits, duplicate JSON keys, exact localized issue paths, both Vendite summaries and bounded CLI reads of regular files. CLI tests refuse a symbolic link at the file or in its path. SDK tests exercise both ends of a fake connection, including exact UTF-8 message sizes, invalid replies, an expired deadline and a handler run with the shared manifest validator. The package checks need no database.

S25 review round 1 adds boundary cases for connector origins and paths, reserved core declarations, scope links, risk and effects, calendar dates and zone names. Tests pin distinct duplicate action, subscriber and connector identities, deep freeze, plain JSON descriptors, and bounded CLI refusals for traversal, symlinks, FIFOs and devices. SDK tests pin exact card grants, reply error fields, lone-surrogate byte accounting and deadline cleanup.

S25 review round 2 checks current and legacy IANA zone names with runtime zone enumeration disabled. It pins the English and Italian wording for repeated schedules, mixed core and plugin calls, unverified DNS names and multiple effects per action. A search with write-only grants is refused, and the SDK root exports the client while the testing subpath exports the harness.

S28 unit tests check token and request bounds before connecting. The DB suite
checks exact contact and dispatcher projections, session bindings,
operation and field grants, cyclic and overlong chains, the microsecond
expiry boundary, inherited deadlines, and state and grant revocation.
It checks both context caps, a second user admitted while the first is
at capacity, release, uninstall cleanup and bounded retention. The web
tests cover the publisher match, one contention retry, and independent
logging for release and projection failures. Dispatcher tests exercise
installation, re-enablement, restoration and a fact committed in the same
transaction as installation. The Saluti browser test checks the Italian
and English name, refusal and retry messages, the exact slot response,
and a fresh server read after disabling Saluti.

S29 unit tests run on macOS and Linux. They check a 65,536-byte frame and
the next byte, invalid UTF-8, the token match, host refusal and immutable
copies at 1 MiB and one byte past. PostgreSQL tests check the dispatcher
enablement order, digest binding, single-use delivery and concurrent
idempotent writes.

The **Linux plugin barrier** job runs the same runner on an Ubuntu host
with a throwaway PostgreSQL 19 service. It verifies the aggregate kernel
ceilings, exercises the bounded fixture and uploads `weft-plugin-barrier`
as JSON. The network positive control is two containers on an internal
bridge: one listens and the other connects. The blocked probe uses the address
that connection reached, and the host does not accept that traffic. The artefact
holds outcome codes only. The job has an eight-minute
timeout and runs separately from the PostgreSQL 18 and 19 matrix.

The review suite adds paired filesystem and network controls, hostile
process and RPC probes, distinct uid and capability checks for the broker,
malformed launcher requests, a 12-second wall timeout, broker and core
death, and stale launcher recovery. It also checks each live container
setting by changing it in a control container. The report always names the
run status. When a check throws, the report names that check, and the script
prints a short address-free reason on standard error.

Launcher tests isolate each invalid request field and cover the
1,024-byte limit, truncated broker frames, lost replies and forged
broker closures. Each settings deviation has a passing baseline and
must produce its own refusal reason. A container that never starts
produces a separate timeout reason.

Linux probes pair blocked mount, unshare, Docker socket and host PID
operations with allowed controls in disposable containers. The ptrace
probe targets the fixture's own PID 1 and records the host's
`kernel.yama.ptrace_scope`. Its same-UID control keeps the PID
relationship fixed and removes the container seccomp and AppArmor
policies. If that control also returns `EPERM`, the report records
`host_policy_not_excluded`. The privileged ptrace control shows that
the probe can also observe a successful attach.

The report records the actual errno from the write-open of
`/proc/1/mem`. Two concurrent brokers have different UIDs and the
kernel refuses access to a sibling's file descriptors.

### S30 native target evidence

The Linux plugin barrier job runs the native dry run, full suite, target-mode
launcher and crash-cleanup control on Ubuntu 26.04 with Docker 29 and Compose
5. The three pinned inputs stay in Docker's shared cache. The full-run image
inventory allows only those three pins and the measured runtime as additions,
and the crash control preserves its entire starting inventory. A Docker double
checks that cleanup preserves a pin after a competing re-pull. The target-mode
canary uses a private pipe and a throwaway key. The test checks that its
evidence cannot verify against the enrolled key or reach disk.
CI uses a fixture key. In production the target signs the verdict only after
cleanup succeeds or a failure is reported. The Ed25519 key is root-only, and a
reviewed PR enrols just its public key before the full run. CI checks that the
report is signed by an approved key active at the measured Git ancestor and
that the generated summary matches. Unit tests cover exact UID and report size
bounds, each changed host fact and group, missing and extra probe keys, a
resealed failure, a foreign signature, retired keys and edited runner source.
The summary shows ptrace attribution.

S31 unit tests pin the generated release manifest and exercise nested files,
byte changes, missing and additional entries, links, traversal and
case collisions. They check 1,048,576 bytes per file, 16,777,216 per package,
256 files and 240 characters per path at the limit and one beyond. A local
fixture disables fetch and passes the verified bundle through the S29
launcher copy. The PostgreSQL suite checks the exact refusal code and S04
facts for install, re-enable and load, the cancelled job, and the retained
data. The browser Saluti demo adds a file after enablement, then changes one
byte before re-enable. It checks the missing tab and the exact messages in
English and Italian, and verifies that restoring the release files lets the
owner enable Saluti again.

The S31 review tests pin `release_mismatch` and an S26 restore with the
original data and no integrity fact. A missing root or invalid staging
directory returns `integrity_unavailable` at install, enable and load, with
the exact same state and audit. The sign-in role cannot read or quarantine
an official card and the verifier cannot quarantine a third-party ID.
Unit tests check cache reuse, a same-size edit with the old mtime, an extra
file, four concurrent verifications, the fifth waiting, queue overflow and
timeout, and the one-hour sweep boundary with symlink and launcher artefact
controls. An unreadable entry logs its path and reason, and a mismatch in
another entry still refuses the package. A database test supplies complete
bytes from a rewrite and expects quarantine and an audit fact when they differ.
The startup test runs the web server with a missing or malformed verifier URL
and checks its exact diagnostic.

S41 tests [provider versions](../packages/core/test/sales-bindings.test.ts), [a signed quote with an external line and an order](../packages/core/test/db/print.db.test.ts), and [read-only merges](../packages/core/test/db/quotes.db.test.ts). The [browser fixture](../apps/web/test/browser/owner.browser.test.ts) checks the warning before disabling Sales and prints revision two of a saved order while Sales is off.

The S41 consumer fixture proves that the tab returns after re-enabling and a plugin manager can resolve the replacement. It does not read quote data through the plugin API. The upgrade fixture checks all four assignments on a pre-existing Sales installation. The lifecycle test distinguishes audited barrier recovery from a manual shutdown. The catalog fixture checks read-only prices and products during shutdown.

## S42 end-to-end acceptance

The sealed test `test/browser/owner.browser.test.ts::S42 accepts a sale across two sites on a fresh install` is required in [the web manifest](../apps/web/package.json). The [browser matrix](../.github/workflows/ci.yml) provisions and migrates a separate empty database on PostgreSQL 19 and 18. For a local run, append `_s42` to the browser database name when provisioning and migrating the second database. The test derives its three connections from the usual browser URLs and needs no administrator credentials.

The test installs Bottega Esempio, verifies the five ready roles and uses three independent browser sessions. It checks both sites, quote and order totals, the uploaded document, the customer status and the won deal. Luca sees Paolo’s contact, deal and quote in Torino but cannot retrieve Anna’s contact, sale, print or signed sheet in Milano. Marco can see the entire sale. Turning Sales off preserves both print paths. Enabling it again restores editing. The test saves a checklist on its own database only. The maintainer follows the [manual review](../docs/site/content/docs/team/acceptance.mdx) on the test server.

## S43 delegated credentials

[credentials.test.ts](../packages/core/test/credentials.test.ts) is a unit file, so `pnpm --filter @weft/core test` runs it with the unit class. To run that file alone:

```sh
pnpm --filter @weft/core exec vitest run test/credentials.test.ts
```

It expects credential proof calls in production packages and apps to stay in `packages/core/src/credentials.ts`, the Caddyfile, before `reverse_proxy app:3000`, to match `@assistant` on `/mcp` and `/.well-known/oauth-protected-resource/mcp`, proxy that matcher to `mcp:3000`, and limit `/mcp`, `/oauth/*` and `/confirm/*` with `max_size 256KB`, and migration `0053_credentials` to take the team lock in the stated order.

[credentials.db.test.ts](../packages/core/test/db/credentials.db.test.ts) is in the database class, so `pnpm test:db` runs it. To run that file alone, with the same database settings as the database section above:

```sh
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm --filter @weft/core exec vitest run test/db/credentials.db.test.ts
```

It checks the role manifest against executable signatures, bound identity for directory, team, file metadata, actions and history, notification attribution, a repeated proof, swapped pools, foreign tenants, an upgrade of a populated database, closed calls, token kind and deadlines, excluded actions, browser-only undo, grant rechecks, revocation, and races between assistant, team, sign-in and worker paths.

On the upgrade run the test server install job takes the latest file matching `packages/core/migrations/[0-9]*.sql` and checks `max(version)` against that file's numeric prefix. Both install jobs check that the running `weft-edge-1` container label `org.weftcrm.weft.caddyfile` equals `sha256sum` of `deploy/test-server/Caddyfile`.

[Grant tests](../packages/core/test/db/grants.db.test.ts) check owner access, partial saves, reopening and audit facts. [Sales recovery tests](../packages/core/test/db/vendite.db.test.ts) cover a manual disable during an outage, a manual Sales enable and a removal followed by a restore before a later outage.

## S44 assistant tool catalogue

[tools.test.ts](../packages/core/test/tools.test.ts) is a unit file, so `pnpm --filter @weft/core test` runs it. To run that file alone:

```sh
pnpm --filter @weft/core exec vitest run test/tools.test.ts
```

It expects every core action version in the ordinary, confirmable or excluded lists, unique catalogue names, every web action and route export to be named, and [tools.mdx](../docs/site/content/docs/agents/tools.mdx) to equal the text from `renderTools()`. It also checks that a page cursor matches only the same connection and query until its deadline.

Regenerate that page from `packages/core`:

```sh
node src/tools/docs.ts
```

[tools.db.test.ts](../packages/core/test/db/tools.db.test.ts) is in the database class, so `pnpm test:db` runs it. To run that file alone:

```sh
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm --filter @weft/core exec vitest run test/db/tools.db.test.ts
```

It expects each action row's assistant class and each `weft_meta.assistant_follows` edge to match the catalogue, and each reviewed writer to enter `weft.team_effect` with that action first.

## Delegated write review

[confirmations.db.test.ts](../packages/core/test/db/confirmations.db.test.ts) is in the database class, so `pnpm test:db` runs it. To run that file alone:

```sh
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm --filter @weft/core exec vitest run test/db/confirmations.db.test.ts
```

The fixture opens separate pools for the `weft_runtime`, `weft_business` and `weft_assistant` login roles. Requests go through the assistant pool. Reviews and execution go through the business pool. The file checks a write credential, a bell entry that is emailed, a 15-minute invitation, a nonce bound to one session, and a plan digest that is the stored fingerprint and is not session-specific. It also checks one winner among two taps, a single reservation, and a refusal after that reservation is used.

[confirmations.test.tsx](../apps/web/test/confirmations.test.tsx) is a web unit file. It renders the review page in Italian, expects the bell link `/confirm/<id>`, and checks that an approved decision calls `executeConfirmation` with the request id. The server action reads the request id, the decision, the nonce and the digest. A pending form also posts those four fields and does not post the action or the handler input ([`page.tsx`](../apps/web/app/confirm/[id]/page.tsx)).

[confirmation-delivery.db.test.ts](../packages/core/test/db/confirmation-delivery.db.test.ts) is in the database class. It checks a link-only confirmation email, a push posted once to a pinned public address, a limit of five devices, a sixth refusal, a full queue of 1,000 that still keeps the bell and the email, one retry, no redirect, and `work --once` with an empty `WEFT_SMTP_PASSWORD`, which fails the mail effect and still leaves the bell and the push.

[push.test.ts](../packages/core/test/push.test.ts) is a core unit file. It accepts only `https` endpoints on `web.push.apple.com`, `fcm.googleapis.com` and `updates.push.services.mozilla.com`, refuses other hosts, ports, users and fragments, refuses special-purpose addresses, and refuses a VAPID private key that does not match the public key without printing either.

## OAuth grants

[oauth.test.ts](../packages/core/test/oauth.test.ts) is a unit file, so `pnpm --filter @weft/core test` runs it with the unit class. CI runs that class from `pnpm test` in **Lint, typecheck, unit tests, licences**. To run that file alone:

```sh
pnpm --filter @weft/core exec vitest run test/oauth.test.ts
```

It publishes one issuer, S256 and public clients without a database. It accepts only canonical callbacks and varies only a loopback port. It refuses bad forms, oversize bodies, client secrets and untrusted addresses before the pool. It caps requests per route and per address, releases an aborted stream, and expects both Caddy log filters to delete `request>uri`.

[oauth.db.test.ts](../packages/core/test/db/oauth.db.test.ts) is in the database class, so `pnpm test:db` runs it on PostgreSQL 19 and 18. To run that file alone:

```sh
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm --filter @weft/core exec vitest run test/db/oauth.db.test.ts
```

The fixture registers through `weft_runtime`. Only its administrator connection inserts the pending grant. The file checks bindings before activation, one revocation and one `assistant_reuse` bell when a still-valid code or a spent refresh token is reused with a matching proof, and no disconnect when an expired code is replayed or the proof does not match. It keeps one immutable grant through cookie expiry and removes stale pending connections. It checks client, resource and scope on spent tokens, that refresh is not use, that a narrower read token is refused at the writer, and that unknown and other-client revocations are ignored. It checks credential version, second-factor generation and enrolment on redemption, an end after 30 idle days or 90 days, one winner behind the team lock, and registration budgets of 10 from one source in a rolling hour, 60 in that hour and 300 clients, including release of a stale slot. `weft_runtime` can execute only `oauth_redeem`, `oauth_register`, `oauth_revoke` and `oauth_rotate`. The runtime, assistant and business logins cannot read `weft.oauth_grants`.

## MCP reads

[`protocol.test.ts`](../packages/mcp/test/protocol.test.ts) is a unit file. `pnpm test` runs `@weft/web` first, then every other workspace package, including `@weft/mcp`. The package unit script names only `offers exactly the core read catalogue at both levels` in `--require`. The unit class still loads every `*.test.ts` file, so [`http.test.ts`](../packages/mcp/test/http.test.ts) runs too. That file expects a malformed token, a bad edge secret, a foreign origin, a wrong `Accept`, a wrong content type and an oversized body to be refused before the pool is used. To run the package unit file alone:

```sh
pnpm --filter @weft/mcp test
```

The test named `offers exactly the core read catalogue at both levels` stubs Sales access as `write`, so the gate includes all twenty-two Sales tools. `tools/list` at read access expects 31 names: the 21 core reads and the ten Sales reads. At write access it expects 60 names: those reads, the twelve core ordinary changes, the five core confirmation requests, the four Sales changes `deal.create`, `deal.move`, `quote.create` and `quote.line_add`, and the eight Sales confirmation requests `quote.cancel`, `quote.line_remove`, `catalog.price_set`, `catalog.regime_select`, `catalog.numbering_set`, `catalog.quote_rule_set`, `order.create` and `order.revise`. Catalogue rows that stay out are `quote.list`, `quote.get` and `order.get`. It then calls `tools/call` and expects the handler not to run. A read-level call of a non-read name in that set expects 403. `contact.file_remove` and the other names in that test expect 400 at both levels.

[`admission.db.test.ts`](../packages/mcp/test/admission.db.test.ts), [`reads.db.test.ts`](../packages/mcp/test/reads.db.test.ts) and [`writes.db.test.ts`](../packages/mcp/test/writes.db.test.ts) are in the database class, so `pnpm test:db` runs them on PostgreSQL 19 and 18. The `@weft/mcp` database script names fifteen requires: one in `admission.db.test.ts` (capacity for a real read while two networks present unproven uploads), three read requires and eleven write requires: a writer stays inside the assigned site, nested transactions do not commit the held session, protocol retries deduplicate and an accept is a poll until a web decision, a fresh key is reserved once, team changes and merge reversals run only through the deciding session, ordinary contact edits are attributed and only eligible changes undo, sliding write limits are shared and a read token is never admitted, deals move alone and inside an approved order, the catalogue is read and a quote is drafted with no discount under the connected person, Sales tools are listed and called only while the official plugin is enabled and writes wait for a ready barrier, and the SQL writer refuses an inherited document discount under both assistant credentials. A pending `quote.cancel` becomes `changed` when Sales is disabled. A pending `order.create` or `order.revise` becomes `changed` when a price-list name, its currency, tax rates, the quote rule or the deal stage changes before the decision. A price-list name change after approval leaves the later execution `changed`. In each case the order document stays as it was. [`0062_assistant_sales.sql`](../packages/core/migrations/0062_assistant_sales.sql) defines `weft.assistant_quote_page`. It applies the print-history reader checks and returns the quote id, or null when that read finds nothing. It does not load the document, create a print or issue a download. The same write file expects `quote.print_page` to return the issuer plus `/vendite/quotes/{id}#prints`, and `quote.prints` to stay empty until a print made in the app. To run that package's database tests alone, with the same database settings as the database section above:

```sh
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm --filter @weft/mcp test:db
```

Admission keeps capacity for a real read while two networks present unproven uploads. The read file runs every read as the delegated person, binds pagination to the connection, keeps notes inside the JSON page, and applies site and field masks, file visibility and role revocation.

The Compose install check [`mcp.ts`](../apps/web/test/install/mcp.ts) runs from the four install matrix jobs (**Test server install, runner 1**, **Test server install, runner 2**, **Test server install, runner 3** and **Test server install, over an earlier install**). It expects `assistants_enabled` false, the protected-resource document, and a 401 challenge on `POST /mcp` before any token is issued. It also checks a write token's tool list, a confirmation invitation and its poll, and a narrowed token refused with 403. On a fresh company the list has 38 tools, 21 of them read-only, and none whose name starts with `catalog.`, `deal.`, `quote.` or `order.`. The same check calls these twenty-two names and expects JSON-RPC `-32602` with message `Unknown tool or invalid parameters`: `catalog.products`, `catalog.variants`, `catalog.price_lists`, `catalog.prices`, `catalog.regimes`, `catalog.tax_line`, `deal.stages`, `deal.list`, `deal.create`, `deal.move`, `quote.create`, `quote.line_add`, `quote.cancel`, `quote.line_remove`, `catalog.price_set`, `catalog.regime_select`, `catalog.numbering_set`, `catalog.quote_rule_set`, `order.create`, `order.revise`, `quote.print_page` and `quote.prints`. Protocol `2026-07-28` returns HTTP 400 for that error. Protocols `2025-11-25` and `2025-06-18` return HTTP 200. The three fresh jobs, and not **Test server install, over an earlier install**, set `WEFT_MCP_LOAD` to `sales` and `WEFT_MCP_LATENCY_REPORT`. That step copies a disposable barrier report into the app and MCP containers and trusts the Caddy local authority. [`mcp-sales.ts`](../apps/web/test/install/mcp-sales.ts) calls the reviewed Sales tools through the edge, then builds twelve seller credentials. [`mcp-load.ts`](../apps/web/test/install/mcp-load.ts) runs nine pairs when a Sales writer is passed. Each pair samples `/sign-in` and `/contacts` from a worker, alternating which sample runs under load. [`mcp-pressure.ts`](../apps/web/test/install/mcp-pressure.ts) takes 240 times for each page, in 24 groups of 10, and uses the 95th percentile of that pool. A pair counts as slow only when the loaded p95 is at least 5 ms above the baseline and more than 1.2 times the baseline. During those probes the writer must finish at least 13 Sales writes, with at least two in each quarter of the groups. A 429 is not a finished write. Each seller does one `deal.create` and one `quote.create` per loaded interval, so nine intervals stay inside the ten-write cap. When the latency report path is set, a fresh job records how many pairs crossed both limits and does not fail on its own majority. The job named **Test server install** reads the three reports. [`checkLatencyReports`](../apps/web/test/install/mcp-latency.ts) fails when one page is slow in more than half of the 27 pairs. [`mcp-latency.test.ts`](../apps/web/test/install/mcp-latency.test.ts) and [`mcp-pressure.test.ts`](../apps/web/test/install/mcp-pressure.test.ts) cover that rule and the write spread.

## Personal MCP keys

[`consent.db.test.ts`](../packages/core/test/db/consent.db.test.ts) is in the database class, so `pnpm test:db` runs it on PostgreSQL 19 and 18. To run that file alone:

```sh
PG_MAJOR=19 DATABASE_URL=postgres://postgres@localhost:5432/weft_test pnpm --filter @weft/core exec vitest run test/db/consent.db.test.ts
```

The key cases bind a form to purpose, session, a ten-minute lifetime and a fresh authenticator code. A direct issue without that sealed check returns `invalid_request`. Days `0`, `31` and `1.5` return `invalid_request`. A name with a right-to-left override returns `invalid_name`. A bad code is stored and shares sign-in and consent replay protection. Company disable, a role that cannot use assistants, or lockout is checked again at issue and returns `not_enrollable`. Cancelling a form frees its slot only for that session. Deactivation answers HTTP 403 and issues nothing. A password-only session is `not_enrollable`. Five failed submissions lock the factor, and a later issue returns `not_enrollable`. One live issue returns the bearer once, matching `wfk_` and 43 letters, digits, underscores or hyphens, announces the connection, and keeps the chosen History name after disconnect. Thirty days stores `expires_at - consented_at` as 720 hours. Two concurrent issues return one `issued` and one `invalid_request`.

The sealed flow in [`owner.browser.test.ts`](../apps/web/test/browser/owner.browser.test.ts) waits one second after OAuth consent, then creates a seven-day read-only key. The dialog shows a bearer matching `wfk_` and 43 letters, digits, underscores or hyphens. Close clears the field, and a reload leaves it empty. An owner can disconnect the key. [`notifications.test.tsx`](../apps/web/test/notifications.test.tsx) distinguishes a personal key from an app. [`migrations.db.test.ts`](../packages/core/test/db/migrations.db.test.ts) lists `0061_personal_keys`, `0062_assistant_sales`, `0063_sales_reviews`, `0064_contact_directory_reads` and `0065_plugin_assistant_read`. [`assistant-plugin.db.test.ts`](../packages/core/test/db/assistant-plugin.db.test.ts) refuses writes, action calls, events and reuse of the invocation capability, and advances `grant_generation` once per grant statement while a company name change and an ordinary contact edit leave it unchanged. [`plugin-barrier.test.ts`](../packages/core/test/plugin-barrier.test.ts) makes the report `barrier_report_stale` when `0065_plugin_assistant_read.sql` changes after a sealed passing report. [`protocol.test.ts`](../packages/mcp/test/protocol.test.ts) rejects `plugin.install` and `saluti.greeting.preview`. [`authorize-pacing.test.ts`](../apps/web/test/authorize-pacing.test.ts) returns a cancelled authorize waiter's turn to the next request.

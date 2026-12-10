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

PostgreSQL 19 is the default, and every database test also has to pass on 18. The database suite covers account lockout, the Settings password change, the lockout controls held through role grants, the per-address reset-request budget, role grants ([`grants.db.test.ts`](../packages/core/test/db/grants.db.test.ts)), the team settings ([`team.db.test.tsx`](../apps/web/test/db/team.db.test.tsx)) and the auth acceptance gate ([`acceptance.db.test.tsx`](../apps/web/test/db/acceptance.db.test.tsx)). The gate lists every page and route handler under `app/` and fails when one is added without a decision, checks each against an anonymous visitor, a restricted session and a full one, calls every Better Auth endpoint over HTTP at a concrete address with every method, as an anonymous visitor, a restricted session and a full one, and tells Weft's own refusal from a library's 404, and covers the trusted edge, a sign-in store that cannot be reached (at another address, and at the same address while the database refuses connections), a restart (pools and the Better Auth instance dropped) and two app instances with their own pools. The browser suite unlocks an account from Settings; there is no browser test for the lockout thresholds.

## Browser tests

Browser tests (`*.browser.test.ts(x)`) run with Playwright in Chromium, with the central [`scripts/playwright.config.mjs`](../scripts/playwright.config.mjs). A file publishes its report, screenshots and traces only when its name is `*.public.browser.test.ts(x)`. Every other browser test is sealed. Pass or fail, the runner keeps no trace, screenshot, video or report of a sealed test, and its log shows only limited fields ([`scripts/run-tests.mjs`](../scripts/run-tests.mjs)). The only public test opens the home page of the built app with the browser set to Italian. The first-owner file is sealed: one test creates the owner and checks that a restricted session is refused, one enrols and uses a recovery code, and one adds two sites and two people with the sales role. Four more (S12) send a visitor who is not signed in to sign in, deactivate and reactivate Luca while his session is open in another browser, start a second `next start` of the same build on port 3101 to share a session, its sign-out and the lock count between two processes and keep the session across a restart of one (the worker then sends the one lock notice to the local SMTP stub, so the queue is empty for the reset test), and have Giulia enrol when sales requires it, sign in with the code of her app, and enrol again after Marco resets it. Two more start a third `next start` on port 3102: behind an edge with a random secret, a built file, pages, a server action, a route handler and every method of the sign-in routes answer 403 without the right secret and normally with it, requests that bypass the edge never meet the sign-in rate limit, and Next.js's trailing-slash redirect is the one answer before the check; at `https://weft.example` without a secret, everything answers 503. Each extra process must find its port free and still run when it first answers. It attaches no screenshots. [`diagnostics.browser.test.ts`](../apps/web/test/browser/diagnostics.browser.test.ts) fails the safe matchers on purpose. Those matchers receive only a boolean, a count or a fixed label. The mask fails a document navigation when a method other than `GET` or `HEAD` is answered with 307 or 308 and a `Location`. Other request types do not take that path. The password-reset file is sealed too. It runs against a local SMTP stub, and CI sets no SMTP variables, so the suite never talks to a mail provider. [`tooling/test-guards`](../tooling/test-guards/test/browser-assertions.test.ts) parses that file. It checks the import, the helpers `check` and `until`, refuses `expect` outside those helpers, and requires their labels to be fixed text. It does not prove that every assertion is unable to print a page value.

The browsers are installed in CI only: `pnpm install` never downloads one, and no required local step needs one. To run the tests on your computer anyway, install Chromium once, build the app, then run them. The suite needs a freshly migrated database and `WEFT_DATABASE_URL` (as `weft_runtime`), `WEFT_BUSINESS_DATABASE_URL` (as `weft_business`), `WEFT_COMPANY_ID`, `WEFT_AUTH_SECRET` and `WEFT_BASE_URL`, as [CONTRIBUTING](../CONTRIBUTING.md) describes. The reset test rewrites `WEFT_DATABASE_URL` to use `weft_jobs` and clears its password. That role must be able to connect through the rewritten URL.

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
- **Browser tests, PostgreSQL 19** and **Browser tests, PostgreSQL 18:** the sealed browser tests only (`WEFT_BROWSER_RUNS=sealed`). Before pnpm's setup, setup-node's store cache or `pnpm install` read the checkout, the trusted copy's [`scripts/browser-inventory.mjs`](../scripts/browser-inventory.mjs) checks, on the runner's own Node.js, that the checkout still requires every sealed browser test the trusted copy requires, reading the manifests word by word as the guard does. The trusted copy is the pull request's base commit, or the commit pushed to `main`, exported with `git archive` into a new folder of the runner's temporary folder, outside the checkout; a missing file fails the job, with no fallback. No pull request is decided by its own head; the job's log names the trusted commit. [`scripts/check-test-scripts.mjs`](../scripts/check-test-scripts.mjs) runs next. The job then installs Chromium, runs `pnpm db:provision` and then `pnpm db:migrate`, builds the app, sets a sign-in secret, a fixture password and `WEFT_BUSINESS_DATABASE_URL` (as `weft_business`) for that run, and runs `pnpm test:browser`. It keeps no artefact.
- **Public browser test, sandboxed:** the public smoke test, judged by a trusted probe. The launcher ([`scripts/public-browser-sandbox.sh`](../scripts/public-browser-sandbox.sh)), the report collector ([`scripts/collect-browser-report.py`](../scripts/collect-browser-report.py)), the verdict ([`scripts/browser-inventory.mjs`](../scripts/browser-inventory.mjs)), the dependency inputs ([`scripts/browser-dependency-inputs.mjs`](../scripts/browser-dependency-inputs.mjs)), the probe's configuration and test, pnpm, Node.js, Playwright, Chromium and the scan all come from the trusted copy. The checkout is only data: its dependencies are installed with `--ignore-scripts --ignore-pnpmfile` from its manifests, lockfile and code-free workspace settings alone, and its app built and served, inside sandboxes as a user with no privilege, in a private root with only read-only system and tool folders, a fresh `/proc` and a minimal `/dev`. The install sandbox has a network namespace of its own: the runner forwards only TCP port 443 to the addresses of `registry.npmjs.org`, given to it as its `/etc/hosts`, and drops everything it sends to the runner; there is no resolver. The test sandbox has only its own loopback. Each sandbox first checks itself and stops before the checkout runs if a TCP connection or a UDP DNS query it must not make succeeds, or if it sees more than its allowlist; the log shows each `sandbox check:` line. A self-test first proves that the check fails when a listener is reachable on purpose, and that a hostile workload can neither write to the job's log nor pass. The output of the checkout's code goes to log files, never to the job's log. The trusted collector copies the report out with no link and within limits on entries and bytes, or copies nothing. [`scripts/scan-browser-artefact.mjs`](../scripts/scan-browser-artefact.mjs) then searches it for credentials, including a recovery code, an authenticator key and an `otpauth://` address, and the job uploads it as `browser-tests-public` only when the copy-out and the scan succeeded. The job passes only when the build exited 0, the app answered, the probe exited 0 and the trusted verdict is passed. Limits, set by the trusted launcher: 600 seconds for the install sandbox and 900 for the test sandbox; at most 4096 processes and threads for each sandbox user; everything a sandbox writes on disk on an 8 GiB ext4 image of its own, with in-memory temporary folders (`/tmp` and `/var/tmp` 2 GiB each, `/dev/shm` 1 GiB); the output of each workload capped at its last 1 MiB while it runs, of which the collector keeps the last 256 KiB. What the dependency inputs helper prints reaches the job's log only as prefixed, printable ASCII lines with no command marker (`::`, `##[`) anywhere in them. A failed log drain fails the run, and the disk image is released when the launcher exits. CPU, and memory outside the temporary folders, are bounded only by time. It holds no configured app secret, no database and no sealed app; its token can only read the repository. A change to the workflow file itself runs from the pull request's merge commit, so it needs the owner's review.

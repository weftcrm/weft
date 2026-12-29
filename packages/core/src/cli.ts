// SPDX-License-Identifier: AGPL-3.0-only
import { metaTick, runMeta } from "./meta.ts";
import { reportMailService } from "./notifications.ts";
import { runWeb, webTick } from "./site-key.ts";
// Database commands. Connection strings come only from the environment and are
// never printed.
//
//   provision  creates the roles and the database, or checks existing ones.
//              WEFT_ADMIN_DATABASE_URL: a superuser (the only supported bootstrap)
//              WEFT_DATABASE_NAME: the database to create, for example "weft"
//   migrate    applies the shipped migrations.
//              WEFT_MIGRATOR_DATABASE_URL: weft_migrator on that database
//   install-code
//              issues the one-time code that creates the company's first owner
//              on the setup page, and shows it in the terminal of the installer.
//              It is written only to a terminal, never to a pipe or a file, so
//              no redirect or pipe can capture it. A terminal that records its
//              session can still keep it: use one that does not. Issuing a new
//              code revokes the one before.
//              WEFT_DATABASE_URL: weft_runtime on that database
//              WEFT_COMPANY_ID: the company, which must exist
//   load-fixture
//              loads the fixture of a test server (S13), and is safe to run
//              again: the fictitious company Bottega Esempio with the uuid of
//              WEFT_COMPANY_ID, and the fact that Weft was installed. Each step
//              runs only when it is still missing; a database that already
//              holds another company is refused. It never creates a person:
//              the first owner uses an install code (install-code).
//              WEFT_DATABASE_URL: weft_runtime on that database
//              WEFT_COMPANY_ID: the company to create or keep
//   enqueue-ping  writes one core.ping event.
//              WEFT_DATABASE_URL: weft_runtime
//              WEFT_COMPANY_ID: the company
//   work [--once] [--stop-after-claim] [--lease-seconds=N] [--backoff=INTERVAL]
//              [--interval-ms=N]
//              repeats until SIGINT or SIGTERM. --once is a single pass.
//              A lease of 0 seconds claims and does not finish. The resume pass
//              of the restart demo uses --backoff='0 seconds' so the swept job
//              is available at once. A transient database error does not end
//              the repeating worker. After each pass it sends the pending mail
//              (S08) when enabled. It refuses incomplete mail settings,
//              naming the setting and never printing a value. A notification
//              email (S24) is sent only when the database answers, just
//              before it, that it still may go (weft.notification_mail_target).
//              WEFT_JOBS_DATABASE_URL: weft_jobs
//              WEFT_INDEXER_DATABASE_URL: weft_indexer
//              WEFT_COMPANY_ID: the company
//              WEFT_SMTP_HOST, WEFT_SMTP_PORT, WEFT_SMTP_USER, WEFT_SMTP_PASSWORD,
//              WEFT_SMTP_FROM: the mail server (src/mail/settings.ts)
//              An empty SMTP password or no SMTP settings disables mail.
//              WEFT_VAPID_PUBLIC_KEY, WEFT_VAPID_PRIVATE_KEY: push credentials
//              WEFT_MAIL_ALLOWLIST: the exact addresses mail may go to
//              WEFT_AUTH_SECRET: the sign-in secret, for the reset links
//              WEFT_BASE_URL: the app's address, for the notification links
//   retain [--once] [--interval-ms=N]
//              deletes stored files whose retention window has ended, and old
//              and read notifications (S24) with the links to their emails,
//              and purges plugins (S26) whose restore window has ended.
//              It needs no mail setting, so retention runs with mail off. It
//              does not send mail and does not run the job queue. --once is a
//              single pass and exits non-zero when that pass fails. The repeat
//              waits 60000 ms unless --interval-ms sets another pause from 50
//              to 600000, and a failed pass does not stop it.
//              WEFT_JOBS_DATABASE_URL: weft_jobs
//              WEFT_COMPANY_ID: the company
//              WEFT_FILE_ROOT: the object directory
//   migrate --through=N
//              applies shipped migrations whose version is at most N. N must
//              be the version of a shipped file. Used while a process built
//              for an earlier slice is still running.

import pg from "pg";
import { checkAiBudget } from "./ai/budget.ts";
import { cleanupPersonalAccounts } from "./ai/personal.ts";
import { calendarTick, runCalendar } from "./calendar.ts";
import { dropStoredBytes, sweepStoredFiles } from "./files.ts";
import { loadFixture } from "./fixture.ts";
import { createPool, withCompany } from "./index.ts";
import {
  deliverPendingEffects,
  type EffectAdapter,
  enqueuePing,
  runOnce,
  runWorker,
  sweepAssistants,
} from "./jobs.ts";
import { sweepMail } from "./mail/sweep.ts";
import { mailFromEnvironment } from "./mail/worker.ts";
import { migrate } from "./migrate.ts";
import { loadShippedMigrations } from "./migration-files.ts";
import { sweepNotifications } from "./notifications.ts";
import { CompanySetUpError, INSTALL_CODE_VALID_HOURS, issueInstallCode } from "./owner.ts";
import { sweepPlugins, sweepPurposeErasures } from "./plugins.ts";
import { checkReturnStartup } from "./pool.ts";
import { deliverPush, pushSettings, runPush } from "./push-worker.ts";
import { mayExpire } from "./recovery-review.ts";
import { sweepSalesReviewReminders } from "./rights.ts";
import { INDEXER_ROLE, JOBS_ROLE, provisionDatabase, provisionRoles, ROLES } from "./roles.ts";
import { returnRequested } from "./version.ts";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url, application_name: "weft-cli" });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

async function main(command: string | undefined): Promise<void> {
  if (returnRequested() && command !== "work" && command !== "retain")
    throw new Error("Return mode only allows worker startup");
  switch (command) {
    case "provision": {
      const url = requireEnv("WEFT_ADMIN_DATABASE_URL");
      const database = requireEnv("WEFT_DATABASE_NAME");
      await withClient(url, async (admin) => {
        await provisionRoles(admin);
        await provisionDatabase(admin, database);
      });
      console.log(`Roles ${ROLES.join(", ")} and database "${database}" are ready.`);
      return;
    }
    case "migrate": {
      const url = requireEnv("WEFT_MIGRATOR_DATABASE_URL");
      const migrations = await loadShippedMigrations();
      let through: number | undefined;
      const throughArg = process.argv.slice(3).find((arg) => arg.startsWith("--through="));
      if (throughArg !== undefined) {
        const version = throughArg.slice("--through=".length);
        through = /^[0-9]{1,9}$/.test(version) ? Number(version) : Number.NaN;
        if (!Number.isSafeInteger(through) || through < 1) {
          throw new Error("--through must be a migration version");
        }
        const known = migrations.some((item) => item.version === through);
        if (!known) throw new Error("--through must name a shipped migration");
      }
      const result = await withClient(url, (client) => migrate(client, migrations, through));
      const total = result.alreadyApplied + result.applied.length;
      console.log(
        result.applied.length === 0
          ? `Database up to date: ${total} of ${migrations.length} migrations applied.`
          : `Applied ${result.applied.join(", ")}: ${total} of ${migrations.length} migrations applied.`,
      );
      return;
    }
    case "install-code": {
      if (!process.stdout.isTTY) {
        throw new Error(
          "the install code is shown only in a terminal: run this command in one, without redirecting its output",
        );
      }
      const url = requireEnv("WEFT_DATABASE_URL");
      const companyId = requireEnv("WEFT_COMPANY_ID");
      const pool = createPool(url);
      try {
        const code = await issueInstallCode(pool, companyId);
        process.stdout.write(
          `Install code, valid ${INSTALL_CODE_VALID_HOURS} hours, for one use on the setup page (/setup):\n\n  ${code}\n\nWeft keeps only a hash of it: keep the code to yourself until the owner is created, and clear this terminal afterwards.\n`,
        );
      } catch (error) {
        if (error instanceof CompanySetUpError)
          throw new Error("the company already has its owner");
        throw error;
      } finally {
        await pool.end();
      }
      return;
    }
    case "load-fixture": {
      if (process.argv.slice(3).includes("--assistant-demo")) {
        const { assistantDemo } = await import("./assistant-demo.ts");
        console.log(await assistantDemo());
        return;
      }
      const pool = createPool(requireEnv("WEFT_DATABASE_URL"));
      const companyId = requireEnv("WEFT_COMPANY_ID");
      try {
        const result = await loadFixture(pool, companyId);
        console.log(
          `Fixture loaded: company ${result.company}, installation ${result.installation}.`,
        );
      } finally {
        await pool.end();
      }
      return;
    }
    case "enqueue-ping": {
      const pool = createPool(requireEnv("WEFT_DATABASE_URL"));
      try {
        const id = await enqueuePing(pool, requireEnv("WEFT_COMPANY_ID"));
        console.log(`Enqueued ping ${id}.`);
      } finally {
        await pool.end();
      }
      return;
    }
    case "work": {
      // Compose explicitly supplies an empty password when mail is off.
      const mailOff =
        process.env.WEFT_SMTP_PASSWORD === "" ||
        !Object.keys(process.env).some((name) => name.startsWith("WEFT_SMTP_"));
      const mail = mailOff ? undefined : mailFromEnvironment(process.env);
      // Retire disabled mail so it cannot accumulate or leave on a later install.
      const deliver: EffectAdapter = mail?.deliver ?? (async () => ({ failed: true }));
      const push = pushSettings(process.env);
      const args = process.argv.slice(3);
      const leaseArg = args.find((arg) => arg.startsWith("--lease-seconds="));
      const leaseSeconds =
        leaseArg === undefined ? 30 : Number(leaseArg.slice("--lease-seconds=".length));
      const backoffArg = args.find((arg) => arg.startsWith("--backoff="));
      const intervalArg = args.find((arg) => arg.startsWith("--interval-ms="));
      const intervalMs =
        intervalArg === undefined ? undefined : Number(intervalArg.slice("--interval-ms=".length));
      const companyId = requireEnv("WEFT_COMPANY_ID");
      const indexerUrl = requireEnv("WEFT_INDEXER_DATABASE_URL");
      const pool = createPool(requireEnv("WEFT_JOBS_DATABASE_URL"), { role: JOBS_ROLE, max: 3 });
      const indexer = createPool(indexerUrl, { role: INDEXER_ROLE, max: 1 });
      const work = {
        indexer,
        leaseSeconds,
        stopAfterClaim: args.includes("--stop-after-claim"),
        handlers: mail?.handlers ?? {},
        ...(backoffArg === undefined ? {} : { backoff: backoffArg.slice("--backoff=".length) }),
      };
      const report = (result: Awaited<ReturnType<typeof runOnce>>, delivered: number) => {
        console.log(
          `Reconciled ${result.reconciled}, swept ${result.sweptJobs} jobs and ${result.sweptEffects} effects, fired ${result.fired}, dispatched ${result.dispatched}, claimed ${result.claimed ?? "none"}, finished ${result.finished ?? "none"}, delivered ${delivered} effects.`,
        );
      };
      try {
        await checkReturnStartup(pool, indexer);
        if (args.includes("--once")) {
          const result = await runOnce(pool, companyId, work);
          const delivered = work.stopAfterClaim
            ? 0
            : await deliverPendingEffects(pool, companyId, deliver);
          if (push && !work.stopAfterClaim) await deliverPush(pool, companyId, push);
          if (process.env.WEFT_CALENDAR_CLIENT_ID && !work.stopAfterClaim)
            await calendarTick(pool, companyId);
          if (process.env.WEFT_VAULT_KEY && !work.stopAfterClaim) await metaTick(pool, companyId);
          if (!work.stopAfterClaim) while (await webTick(pool, companyId));
          report(result, delivered);
          return;
        }
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        const sending = push ? runPush(pool, companyId, push, controller.signal) : undefined;
        const meta = process.env.WEFT_VAULT_KEY
          ? runMeta(pool, companyId, controller.signal)
          : undefined;
        const web = runWeb(pool, companyId, controller.signal);
        const sayMail = () => reportMailService(pool, companyId, mail !== undefined);
        await sayMail();
        const saying = setInterval(sayMail, 5 * 60_000);
        const calendar = process.env.WEFT_CALENDAR_CLIENT_ID
          ? runCalendar(pool, companyId, controller.signal)
          : undefined;
        try {
          await runWorker(pool, companyId, {
            ...work,
            ...(intervalMs === undefined ? {} : { intervalMs }),
            signal: controller.signal,
            deliver,
          });
        } finally {
          controller.abort();
          clearInterval(saying);
          await sending;
          await calendar;
          await meta;
          await web;
        }
      } finally {
        await Promise.all([pool.end(), indexer.end()]);
      }
      return;
    }
    case "retain": {
      const args = process.argv.slice(3);
      const intervalArg = args.find((arg) => arg.startsWith("--interval-ms="));
      const intervalMs =
        intervalArg === undefined ? 60_000 : Number(intervalArg.slice("--interval-ms=".length));
      if (!Number.isSafeInteger(intervalMs) || intervalMs < 50 || intervalMs > 600_000) {
        throw new Error("--interval-ms must be from 50 to 600000");
      }
      const once = args.includes("--once");
      const companyId = requireEnv("WEFT_COMPANY_ID");
      const pool = createPool(requireEnv("WEFT_JOBS_DATABASE_URL"), { role: JOBS_ROLE, max: 2 });
      const sweep = async () => {
        // Unknown counts as a review: then nothing expires.
        let review = true;
        try {
          review = !(await withCompany(pool, companyId, mayExpire));
          await (review ? dropStoredBytes : sweepStoredFiles)(pool, companyId);
        } catch (error) {
          // The code only: a message can carry a path, and a connection
          // failure can carry the database URL.
          const code = (error as { code?: unknown }).code;
          const detail = typeof code === "string" && /^[A-Z0-9]+$/.test(code) ? ` (${code})` : "";
          console.error(`weft worker: file retention could not finish${detail}`);
          if (once) throw new Error("file retention could not finish");
        }
        try {
          await sweepPurposeErasures(pool, companyId);
        } catch {
          console.error("weft worker: purpose erasure could not finish");
          if (once) throw new Error("purpose erasure could not finish");
        }
        // A restored copy under review only finishes its erasures. Nothing expires
        // before somebody has decided what goes on.
        if (review) return;
        // Old and read notifications (S24), with mail on or off. A no-op
        // until migration 0028 grants it.
        try {
          await sweepAssistants(pool, companyId);
          await checkAiBudget(pool, companyId);
          await sweepMail(pool, companyId);
          await cleanupPersonalAccounts(pool, companyId);
          await sweepNotifications(pool, companyId);
          await sweepSalesReviewReminders(pool, companyId);
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          const detail = typeof code === "string" && /^[A-Z0-9]+$/.test(code) ? ` (${code})` : "";
          console.error(`weft worker: notification retention could not finish${detail}`);
          if (once) throw new Error("notification retention could not finish");
        }
        try {
          await sweepPlugins(pool, companyId);
        } catch {
          console.error("weft worker: plugin retention could not finish");
          if (once) throw new Error("plugin retention could not finish");
        }
      };
      try {
        await checkReturnStartup(pool);
        if (once) {
          await sweep();
          return;
        }
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        while (!controller.signal.aborted) {
          await sweep();
          if (controller.signal.aborted) return;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, intervalMs);
            controller.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
        }
      } finally {
        await pool.end();
      }
      return;
    }
    default:
      console.error(
        "Usage: node src/cli.ts provision|migrate|install-code|load-fixture|enqueue-ping|work|retain (see the comment at the top)",
      );
      process.exit(2);
  }
}

try {
  await main(process.argv[2]);
} catch (error) {
  console.error(`weft db: ${(error as Error).message}`);
  process.exit(1);
}

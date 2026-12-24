// SPDX-License-Identifier: AGPL-3.0-only
// The status page: is the database ready, and since when is Weft installed? It
// shows the PostgreSQL major version, how many of the shipped migrations the
// database applied, whether row-level security protects the business tables
// against the app's own connection, and the first line of the action log, "Weft
// installed", with its time, and the time of the latest ping job. Nothing else
// of the log: no route lists audit rows yet, and the app's role cannot read
// them; the database gives it the installation time and the ping time only.
//
// The check runs on every request, through weft_runtime. The runtime pool refuses
// a connection whose role has more privileges than weft_runtime may have, and
// bounds every wait, so a database that stops answering shows as unreachable and
// the page recovers by itself when the database is back.
import {
  type DatabaseStatus,
  readDatabaseStatus,
  readInstallation,
  readLatestPing,
  UnsafeConnectionError,
} from "@weft/core";
import type { Metadata } from "next";
import { Fragment } from "react";
import type { Locale } from "../../i18n/locale";
import { requestLocale } from "../../i18n/request";
import { type MessageKey, type Translate, translator } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { runtimePool } from "../../lib/database";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("status.title")} · Weft` };
}

/** The first line of the action log, as the page can show it. */
type Installation =
  | { state: "no-company" }
  | { state: "unavailable" }
  | { state: "empty" }
  | { state: "installed"; at: Date };

/** The latest ping job, as the page can show it. */
type Ping =
  | { state: "no-company" }
  | { state: "unavailable" }
  | { state: "empty" }
  | { state: "pinged"; at: Date };

type Check =
  | { state: "not-configured" }
  | { state: "unreachable" }
  | { state: "refused" }
  | { state: "ready"; status: DatabaseStatus; installation: Installation; ping: Ping };

async function checkInstallation(status: DatabaseStatus): Promise<Installation> {
  const pool = runtimePool();
  const companyId = instanceCompanyId();
  if (companyId === undefined) return { state: "no-company" };
  // Older migrations have no action log to read.
  if (pool === undefined || !status.migrations.upToDate) return { state: "unavailable" };
  try {
    const at = await readInstallation(pool, companyId);
    return at === undefined ? { state: "empty" } : { state: "installed", at };
  } catch (error) {
    console.error(`status page: action log check failed: ${(error as Error).message}`);
    return { state: "unavailable" };
  }
}

async function checkPing(status: DatabaseStatus): Promise<Ping> {
  const pool = runtimePool();
  const companyId = instanceCompanyId();
  if (companyId === undefined) return { state: "no-company" };
  if (pool === undefined || !status.migrations.upToDate) return { state: "unavailable" };
  try {
    const at = await readLatestPing(pool, companyId);
    return at === undefined ? { state: "empty" } : { state: "pinged", at };
  } catch (error) {
    console.error(`status page: ping check failed: ${(error as Error).message}`);
    return { state: "unavailable" };
  }
}

async function checkDatabase(): Promise<Check> {
  const pool = runtimePool();
  if (pool === undefined) return { state: "not-configured" };
  let status: DatabaseStatus;
  try {
    status = await readDatabaseStatus(pool);
  } catch (error) {
    // Log the reason on the server only; the page says no more than the state.
    console.error(`status page: database check failed: ${(error as Error).message}`);
    return { state: error instanceof UnsafeConnectionError ? "refused" : "unreachable" };
  }
  return {
    state: "ready",
    status,
    installation: await checkInstallation(status),
    ping: await checkPing(status),
  };
}

const MESSAGES: Record<Exclude<Check["state"], "ready">, MessageKey> = {
  "not-configured": "status.notConfigured",
  unreachable: "status.unreachable",
  refused: "status.refused",
};

/** Date and time in UTC, named as such: sites have their own time zones only from S18. */
function formatTime(at: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
    timeZoneName: "short",
  }).format(at);
}

function PingLine({ ping, locale, t }: { ping: Ping; locale: Locale; t: Translate }) {
  switch (ping.state) {
    case "pinged":
      return <time dateTime={ping.at.toISOString()}>{formatTime(ping.at, locale)}</time>;
    case "empty":
      return t("status.ping.empty");
    case "no-company":
      return t("status.ping.noCompany");
    case "unavailable":
      return t("status.ping.unavailable");
  }
}

function InstallationLine({
  installation,
  locale,
  t,
}: {
  installation: Installation;
  locale: Locale;
  t: Translate;
}) {
  switch (installation.state) {
    case "installed":
      return (
        <>
          {`${t("status.actionLog.installed")} · `}
          <time dateTime={installation.at.toISOString()}>
            {formatTime(installation.at, locale)}
          </time>
        </>
      );
    case "empty":
      return t("status.actionLog.empty");
    case "no-company":
      return t("status.actionLog.noCompany");
    case "unavailable":
      return t("status.actionLog.unavailable");
  }
}

export default async function StatusPage() {
  const locale = await requestLocale();
  const t = translator(locale);
  const check = await checkDatabase();
  if (check.state !== "ready") {
    return (
      <main className="room service-status">
        <h1>{t("status.title")}</h1>
        <p>{t(MESSAGES[check.state])}</p>
      </main>
    );
  }
  const { status, installation, ping } = check;
  const migrations = { applied: status.migrations.applied, total: status.migrations.total };
  return (
    <main className="room service-status">
      <h1>{t("status.title")}</h1>
      <dl>
        <dt>{t("status.database")}</dt>
        <dd>{t("status.database.version", { major: status.postgresMajor })}</dd>
        <dt>{t("status.migrations")}</dt>
        <dd>
          {t(
            status.migrations.upToDate ? "status.migrations.applied" : "status.migrations.behind",
            migrations,
          )}
        </dd>
        {(["absent", "noGrant"] as const).map(
          (kind) =>
            status.functions[kind] && (
              <Fragment key={kind}>
                <dt>
                  {t(
                    `status.functions.${kind === "noGrant" && !status.migrations.upToDate ? "noGrantYet" : kind}`,
                  )}
                </dt>
                <dd>{status.functions[kind]}</dd>
              </Fragment>
            ),
        )}
        <dt>{t("status.rowLevelSecurity")}</dt>
        <dd>
          {t(
            status.rowLevelSecurity.active
              ? "status.rowLevelSecurity.on"
              : "status.rowLevelSecurity.off",
          )}
        </dd>
        <dt>{t("status.actionLog")}</dt>
        <dd>
          <InstallationLine installation={installation} locale={locale} t={t} />
        </dd>
        <dt>{t("status.ping")}</dt>
        <dd>
          <PingLine ping={ping} locale={locale} t={t} />
        </dd>
      </dl>
    </main>
  );
}

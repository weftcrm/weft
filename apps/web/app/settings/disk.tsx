// SPDX-License-Identifier: AGPL-3.0-only
// The disk space of the instance (S13), for a person whose roles read the
// field "disk_cap" of the company: the owner. It shows what Weft uses against
// its cap, part by part (images, build cache, database, files, logs), as the
// server measured it last; and, to whom may change it, the form that
// authorises a larger cap. The cap never grows by itself: only this form, sent
// by the owner, raises it, and the database refuses a cap that is not larger
// or that the disk cannot hold.
import { type DiskBudget, managesDiskCap, type PersonActor, readDiskBudget } from "@weft/core";
import type { MessageKey, Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { DISK_CAP_FORM_MAX_GB, DISK_ERRORS, errorKey } from "../../lib/forms";
import { FormError, Input } from "../../ui/input";
import { authoriseDiskCapAction } from "./actions";

export interface DiskView {
  budget: DiskBudget;
  manages: boolean;
}

/** The disk budget as `person` may see it, or undefined when their roles do not read it. */
export async function readDiskFor(person: PersonActor): Promise<DiskView | undefined> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return undefined;
  try {
    const [budget, manages] = await Promise.all([
      readDiskBudget(pool, companyId, person),
      managesDiskCap(pool, companyId, person),
    ]);
    return { budget, manages };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "42501") return undefined;
    throw error;
  }
}

/** Bytes in GB with two decimals, as the database writes them in its refusals. */
export function gigabytes(bytes: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(bytes / 1_000_000_000);
}

const PARTS = [
  ["images", "imagesBytes"],
  ["buildCache", "buildCacheBytes"],
  ["database", "databaseBytes"],
  ["files", "filesBytes"],
  ["logs", "logsBytes"],
] as const;

export function DiskSection({
  t,
  view,
  answer,
  locale,
}: {
  t: Translate;
  view: DiskView;
  answer: unknown;
  locale: string;
}) {
  const { budget, manages } = view;
  const error = errorKey(DISK_ERRORS, answer);
  const gb = (bytes: number) => gigabytes(bytes, locale);
  const time = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const measurement = budget.measurement;
  return (
    <section className="room__section" aria-labelledby="settings-disk" data-testid="disk">
      <h2 className="room__heading" id="settings-disk">
        {t("settings.disk.heading")}
      </h2>
      <p className="room__text">{t("settings.disk.intro")}</p>
      <p className="room__text" role="status" data-status={budget.status}>
        {t(`settings.disk.status.${budget.status}` as MessageKey, {
          used: gb(measurement?.usedBytes ?? 0),
          cap: gb(budget.capBytes),
          alert: gb(budget.alertBytes),
          reserve: gb(budget.reserveBytes),
        })}
      </p>
      {measurement === undefined ? null : (
        <>
          <ul className="room__list">
            {PARTS.map(([key, field]) => (
              <li key={key}>{t(`settings.disk.part.${key}`, { size: gb(measurement[field]) })}</li>
            ))}
          </ul>
          <p className="room__text">
            {t("settings.disk.measured", {
              time: time.format(measurement.at),
              free: gb(measurement.freeBytes),
            })}
          </p>
        </>
      )}
      {manages ? (
        <>
          {answer === "authorised" ? (
            <p className="room__text" role="status">
              {t("settings.disk.authorised")}
            </p>
          ) : null}
          <FormError text={error === undefined ? undefined : t(`settings.disk.error.${error}`)} />
          <form className="form" action={authoriseDiskCapAction}>
            <Input
              name="capGb"
              label={t("settings.disk.capGb")}
              hint={t("settings.disk.capGb.hint", { cap: gb(budget.capBytes) })}
              type="number"
              inputMode="numeric"
              autoComplete="off"
              min={1}
              max={DISK_CAP_FORM_MAX_GB}
            />
            <button type="submit" className="button button--primary">
              {t("settings.disk.authorise")}
            </button>
          </form>
        </>
      ) : null}
    </section>
  );
}

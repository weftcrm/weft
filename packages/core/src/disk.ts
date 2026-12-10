// SPDX-License-Identifier: AGPL-3.0-only
// The disk budget of an installed instance (slice S13, migration 0014).
//
// The server measures what the instance uses on its disk (the images, the
// build cache, the database, the files and the logs) and writes it into the
// database (deploy/test-server/weft-disk.sh); the app never measures. From the
// latest measurement the database decides where the instance stands:
//
//   ok              below the alert threshold
//   alert           at or above the alert threshold (WEFT_DISK_ALERT_BYTES of
//                   the server, 4 GB unless set: a proposal for the owner)
//   full            at or above the cap (5 GB when installed), or once it was:
//                   new records and uploads are refused; reads and sign-in go
//                   on. The refusal is held until the owner authorises a
//                   larger cap: a later, smaller measurement does not end it.
//   beyond_reserve  at or above the cap plus the reserved margin (250 MB):
//                   nothing that grows is accepted, sign-in included
//   stale           the latest measurement is older than 15 minutes, or a
//                   managed server (install.sh) has none yet: new records
//                   and uploads are refused until the server measures; reads
//                   and sign-in go on. A call is denied with reason
//                   "disk_stale", not "disk": the cap is not the cause
//
// This is an admission policy on measurements taken every 5 minutes, not a
// byte limit on the disk: it refuses new records, uploads and sessions, and
// does not bound what the database or the logs write between two
// measurements. The logs are bounded per container by Docker's rotation.
//
// Every action is checked before it is admitted (audit.ts): a refused call is
// denied with reason "disk" and leaves no fact. Uploads have no route yet (S22
// adds files): whatever stores a file must call assertDiskAdmits(client,
// "upload") first. The cap is raised only by the owner's action
// core.disk.cap_authorised@1 (authoriseDiskCap below), never by the
// measurement and never automatically. "The owner" is whoever holds a role
// whose one bundle updates the field "disk_cap" of the company: the ready role
// "owner" has it, and no other ready role.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError, isDiskRefusal } from "./audit.ts";
import { DISK_CAP_AUTHORISED_REF, performAction } from "./core-actions.ts";
import { readAs } from "./team.ts";

/** The budget of a new install (migration 0014). The alert is the server's setting. */
export const DISK_DEFAULTS = Object.freeze({
  capBytes: 5_000_000_000,
  reserveBytes: 250_000_000,
  alertBytes: 4_000_000_000,
});

/** The server's setting for the alert threshold, in bytes (deploy/test-server/weft-disk.sh). */
export const DISK_ALERT_VARIABLE = "WEFT_DISK_ALERT_BYTES";

/** Largest cap an authorisation accepts: 1000 GB. */
export const MAX_DISK_CAP_BYTES = 1_000_000_000_000;

export type DiskStatus = "unmeasured" | "ok" | "alert" | "full" | "beyond_reserve" | "stale";

/** What may grow: a new record, an uploaded file, or sign-in and what it needs. */
export type GrowthKind = "record" | "upload" | "sign_in";

/** The database refused growth at the disk cap. The message says how much is used, never a secret. */
export class DiskCapReachedError extends Error {
  /**
   * "full": the cap is reached; "beyond_reserve": the reserved margin above it
   * is used up too; "stale": the server has not measured for too long.
   */
  readonly status: "full" | "beyond_reserve" | "stale";

  constructor(status: "full" | "beyond_reserve" | "stale", detail: string) {
    super(detail);
    this.name = "DiskCapReachedError";
    this.status = status;
  }
}

/**
 * Refuses growth of `kind` that the latest measurement does not allow
 * (DiskCapReachedError). Run it in the transaction that would grow: a file
 * store (S22) calls it with "upload" before it writes a byte.
 */
export async function assertDiskAdmits(
  client: Pick<pg.ClientBase, "query">,
  kind: GrowthKind,
): Promise<void> {
  try {
    await client.query("select weft.disk_admits($1)", [kind]);
  } catch (error) {
    if (!isDiskRefusal(error)) throw error;
    const { code, message } = error as { code: string; message: string };
    const status = code === "WFD02" ? "beyond_reserve" : code === "WFD03" ? "stale" : "full";
    throw new DiskCapReachedError(status, message);
  }
}

/** The budget and the latest measurement, as a person with the grant reads them. */
export interface DiskBudget {
  readonly status: DiskStatus;
  readonly capBytes: number;
  readonly reserveBytes: number;
  readonly alertBytes: number;
  /** Undefined until the server has measured once. */
  readonly measurement?: {
    readonly at: Date;
    readonly usedBytes: number;
    readonly imagesBytes: number;
    readonly buildCacheBytes: number;
    readonly databaseBytes: number;
    readonly filesBytes: number;
    readonly logsBytes: number;
    readonly freeBytes: number;
  };
  /** When the owner last raised the cap, or undefined. */
  readonly capChangedAt?: Date;
}

interface BudgetRow {
  status: DiskStatus;
  cap_bytes: string;
  reserve_bytes: string;
  alert_bytes: string;
  measured_at: Date | null;
  used_bytes: string | null;
  images_bytes: string | null;
  build_cache_bytes: string | null;
  database_bytes: string | null;
  files_bytes: string | null;
  logs_bytes: string | null;
  free_bytes: string | null;
  cap_changed_at: Date | null;
}

/**
 * The disk budget, read by `viewer` in their own name: refused (42501) unless
 * one bundle of their roles reads the field "disk_cap" of the company.
 */
export async function readDiskBudget(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<DiskBudget> {
  const rows = await readAs<BudgetRow>(
    pool,
    companyId,
    viewer,
    "select * from weft.disk_budget_for()",
  );
  const row = rows[0];
  if (row === undefined) throw new Error("the database holds no disk budget");
  return {
    status: row.status,
    capBytes: Number(row.cap_bytes),
    reserveBytes: Number(row.reserve_bytes),
    alertBytes: Number(row.alert_bytes),
    ...(row.measured_at === null
      ? {}
      : {
          measurement: {
            at: row.measured_at,
            usedBytes: Number(row.used_bytes),
            imagesBytes: Number(row.images_bytes),
            buildCacheBytes: Number(row.build_cache_bytes),
            databaseBytes: Number(row.database_bytes),
            filesBytes: Number(row.files_bytes),
            logsBytes: Number(row.logs_bytes),
            freeBytes: Number(row.free_bytes),
          },
        }),
    ...(row.cap_changed_at === null ? {} : { capChangedAt: row.cap_changed_at }),
  };
}

/** Whether `viewer` may authorise a larger cap. A hint for the page: every authorisation is checked again. */
export async function managesDiskCap(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<boolean> {
  const rows = await readAs<{ manages: boolean }>(
    pool,
    companyId,
    viewer,
    "select weft.manages_disk_cap() as manages",
  );
  return rows[0]?.manages === true;
}

/**
 * Why an authorisation was refused: not covered, not larger than the cap, or
 * more than the disk holds less the reserved margin.
 */
export type DiskCapRefusal = "denied" | "not_larger" | "no_room" | "no_measurement";

export type DiskCapResult = { ok: true } | { ok: false; reason: DiskCapRefusal };

/**
 * `actor` raises the disk cap to `capBytes` (core.disk.cap_authorised@1). A cap
 * that is not a whole number of bytes, or above MAX_DISK_CAP_BYTES, is a
 * TypeError. The answer says why the database refused it: the person's roles
 * do not cover it ("denied"), it is not larger than the cap ("not_larger"), or
 * the disk has no room for it by the latest measurement ("no_room"), or a
 * managed server has no recent measurement to decide by ("no_measurement").
 */
export async function authoriseDiskCap(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  capBytes: number,
): Promise<DiskCapResult> {
  if (!Number.isSafeInteger(capBytes) || capBytes <= 0 || capBytes > MAX_DISK_CAP_BYTES) {
    throw new TypeError(`a disk cap is a whole number of bytes, at most ${MAX_DISK_CAP_BYTES}`);
  }
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: DISK_CAP_AUTHORISED_REF,
      target: { kind: "company", id: companyId },
      input: { capBytes },
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof ActionDeniedError) return { ok: false, reason: "denied" };
    if (error instanceof ActionFailedError && error.recorded === "failed") {
      const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
      if (cause?.code === "23514") {
        const message = typeof cause.message === "string" ? cause.message : "";
        const reason = message.includes("no room")
          ? "no_room"
          : message.includes("no recent measurement")
            ? "no_measurement"
            : "not_larger";
        return { ok: false, reason };
      }
    }
    throw error;
  }
}

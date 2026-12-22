// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import { expect } from "vitest";

// Take the eraser's locks on connection A, leaving a window for the real
// writer on B. NOWAIT detects an inverted order without a deadlock timeout.
export async function underErasureLock<T>(
  admin: pg.Client,
  company: string,
  contact: string,
  write: () => Promise<T>,
  probe?: () => Promise<void>,
) {
  await admin.query("begin");
  let pending: Promise<T> | undefined;
  try {
    await admin.query("select weft.lock_team($1)", [company]);
    pending = write();
    pending.catch(() => undefined);
    await expect
      .poll(
        async () =>
          (
            await admin.query(`select exists(select from pg_locks
      where not granted and locktype='advisory'
        and pg_backend_pid()=any(pg_blocking_pids(pid))) as waiting`)
          ).rows[0].waiting,
      )
      .toBe(true);
    await admin.query("select weft.file_lock_quota($1,$2)", [company, contact]);
    expect(
      (await admin.query("select id from weft.contacts where id=$1 for update nowait", [contact]))
        .rowCount,
    ).toBe(1);
    await probe?.();
  } finally {
    await admin.query("rollback");
    await pending;
  }
  return pending;
}

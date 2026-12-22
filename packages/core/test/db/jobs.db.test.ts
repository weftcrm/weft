// SPDX-License-Identifier: AGPL-3.0-only
// Jobs, effects and schedules against a real database. A ping claimed with a
// lease that is already expired is resumed once. An effect left in sending
// becomes unknown and is not sent again. A missed schedule runs once or not
// at all, as its policy says.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createPool,
  deliverOneEffect,
  type EffectOptions,
  type EffectPlan,
  type EffectWindow,
  INDEXER_ROLE,
  JOBS_ROLE,
  RUNTIME_ROLE,
  runOnce,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const COMPANY_ID = randomUUID();

let database: TestDatabase;
let runtime: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;

async function rows<T extends pg.QueryResultRow>(
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  const result = await admin.query<T>(sql, values);
  return result.rows;
}

async function job<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return withCompany(jobs, COMPANY_ID, async (client) => {
    const result = await client.query<T>(sql, values);
    return result.rows;
  });
}

async function app<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return withCompany(runtime, COMPANY_ID, async (client) => {
    const result = await client.query<T>(sql, values);
    return result.rows;
  });
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY_ID, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      COMPANY_ID,
    ]),
  );
});

beforeEach(async () => {
  await admin.query("delete from weft.pings");
  await admin.query("delete from weft.jobs");
  await admin.query("delete from weft.outbox");
  await admin.query("delete from weft.external_effects");
  await admin.query("delete from weft.schedules");
});

afterAll(async () => {
  await runtime?.end();
  await jobs?.end();
  await database?.drop();
});

describe("jobs", () => {
  it("a ping job leased by a worker that stops is resumed once, and not run again", async () => {
    await app("select weft.append_outbox('core.ping', '{}'::jsonb)");
    const stopped = await runOnce(jobs, COMPANY_ID, {
      leaseSeconds: 0,
      stopAfterClaim: true,
      backoff: "0 seconds",
      grace: "0 seconds",
    });
    expect(stopped.dispatched).toBe(1);
    expect(stopped.claimed).not.toBeNull();
    expect(stopped.finished).toBeNull();
    expect(await rows("select job_id from weft.pings")).toEqual([]);

    const resumed = await runOnce(jobs, COMPANY_ID, { backoff: "0 seconds", grace: "0 seconds" });
    expect(resumed.sweptJobs).toBe(1);
    expect(resumed.finished).toBe(resumed.claimed);
    expect(await rows("select job_id from weft.pings")).toEqual([{ job_id: resumed.finished }]);

    const again = await runOnce(jobs, COMPANY_ID, { backoff: "0 seconds", grace: "0 seconds" });
    expect(again.claimed).toBeNull();
    expect(again.dispatched).toBe(0);
    expect(await rows("select count(*)::int as n from weft.pings")).toEqual([{ n: 1 }]);

    await app("select weft.append_outbox('core.no.handler', '{}'::jsonb)");
    const unknown = await runOnce(jobs, COMPANY_ID, { backoff: "0 seconds", grace: "0 seconds" });
    expect(unknown.finished).not.toBeNull();
    expect(
      await rows("select state, last_error from weft.jobs where id = $1", [unknown.finished]),
    ).toEqual([{ state: "failed", last_error: "no handler" }]);
  });

  it("an effect left in sending before the call, or after the call and before sent, ends unknown and is never sent again", async () => {
    const owner = "worker-effect";
    let calls = 0;
    const send = async () => {
      calls++;
      return { start: async () => ({ messageId: "should-not-send" }) };
    };
    await expect(
      deliverOneEffect(jobs, COMPANY_ID, owner, send, { leaseSeconds: 0 }),
    ).rejects.toThrow(/1 to 3600/);
    expect(calls).toBe(0);

    await app("select weft.append_effect('mail-before', '{}'::jsonb)");
    expect(await deliverOneEffect(jobs, COMPANY_ID, owner, send, { stopAfterClaim: true })).toBe(
      "sending",
    );
    expect(calls).toBe(0);
    await admin.query(
      "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-before'",
    );
    expect(await job("select weft.sweep_effects() as n")).toEqual([{ n: 1 }]);
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-before'"),
    ).toEqual([{ state: "unknown" }]);
    expect(await deliverOneEffect(jobs, COMPANY_ID, owner, send)).toBe("none");
    expect(calls).toBe(0);

    await app("select weft.append_effect('mail-after', '{}'::jsonb)");
    expect(await deliverOneEffect(jobs, COMPANY_ID, owner, send, { stopAfterReply: true })).toBe(
      "sending",
    );
    expect(calls).toBe(1);
    await admin.query(
      "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-after'",
    );
    expect(await job("select weft.sweep_effects() as n")).toEqual([{ n: 1 }]);
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-after'"),
    ).toEqual([{ state: "unknown" }]);
    expect(await deliverOneEffect(jobs, COMPANY_ID, owner, send)).toBe("none");
    expect(calls).toBe(1);

    await app("select weft.append_effect('mail-stale', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, owner, send, {
        beforeCall: async () => {
          await admin.query(
            "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-stale'",
          );
          await job("select weft.sweep_effects()");
        },
      }),
    ).toBe("unknown");
    expect(calls).toBe(1);
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-stale'"),
    ).toEqual([{ state: "unknown" }]);

    await app("select weft.append_effect('mail-timeout', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, owner, async () => {
        throw new Error("the provider timed out");
      }),
    ).toBe("unknown");
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-timeout'"),
    ).toEqual([{ state: "unknown" }]);

    const first = await app<{ id: string }>(
      "select weft.append_effect('mail-ok', '{}'::jsonb) as id",
    );
    const second = await app<{ id: string }>(
      "select weft.append_effect('mail-ok', '{}'::jsonb) as id",
    );
    expect(second[0]?.id).toBe(first[0]?.id);
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, owner, async (effect) => {
        expect(effect.idempotencyKey).toBe("mail-ok");
        return { start: async () => ({ messageId: "provider-1" }) };
      }),
    ).toBe("sent");
    expect(
      await rows(
        "select state, provider_message_id from weft.external_effects where effect_key = 'mail-ok'",
      ),
    ).toEqual([{ state: "sent", provider_message_id: "provider-1" }]);
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-ok'"),
    ).toEqual([{ state: "sent" }]);
  });

  it("a schedule that was missed runs once when its policy is run_once_on_resume, and not at all when it is skip", async () => {
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const missed = async (policy: string, interval: number | null) => {
      const created = await job<{ id: string }>(
        `select weft.insert_schedule('core.ping', '{}'::jsonb, 'Europe/Rome', $1, $2, $3) as id`,
        [policy, hourAgo, interval],
      );
      return created[0]?.id ?? "";
    };
    const runOnceId = await missed("run_once_on_resume", 3600);
    const skipId = await missed("skip", 3600);
    const pausedId = await missed("run_once_on_resume", 3600);
    await job("select weft.set_schedule_state($1, 'paused')", [pausedId]);

    expect(await job("select weft.fire_schedules('0 seconds'::interval) as n")).toEqual([{ n: 1 }]);
    expect(await rows("select count(*)::int as n from weft.outbox")).toEqual([{ n: 1 }]);
    expect(await rows("select state from weft.schedules where id = $1", [pausedId])).toEqual([
      { state: "paused" },
    ]);
    const next = await rows<{ next_run_at: Date }>(
      "select next_run_at from weft.schedules where id = any($1::uuid[])",
      [[runOnceId, skipId]],
    );
    for (const row of next) expect(row.next_run_at.getTime()).toBeGreaterThan(Date.now());
    expect(await job("select weft.fire_schedules('0 seconds'::interval) as n")).toEqual([{ n: 0 }]);

    const recent = new Date(Date.now() - 1000);
    await job("select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'skip', $1, 3600)", [
      recent,
    ]);
    await job(
      "select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'run_once_on_resume', $1, 3600)",
      [recent],
    );
    expect(await job("select weft.fire_schedules('1 minute'::interval) as n")).toEqual([{ n: 2 }]);

    const skipOnce = await job<{ id: string }>(
      "select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'skip', $1, null) as id",
      [hourAgo],
    );
    const runOnceShot = await job<{ id: string }>(
      "select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'run_once_on_resume', $1, null) as id",
      [hourAgo],
    );
    const before = (await rows<{ n: number }>("select count(*)::int as n from weft.outbox"))[0]?.n;
    expect(await job("select weft.fire_schedules('0 seconds'::interval) as n")).toEqual([{ n: 1 }]);
    expect(await rows("select state from weft.schedules where id = $1", [skipOnce[0]?.id])).toEqual(
      [{ state: "done" }],
    );
    expect(
      await rows("select state from weft.schedules where id = $1", [runOnceShot[0]?.id]),
    ).toEqual([{ state: "done" }]);
    expect(await rows<{ n: number }>("select count(*)::int as n from weft.outbox")).toEqual([
      { n: (before ?? 0) + 1 },
    ]);
    await expect(
      job("select weft.set_schedule_state($1, 'active')", [runOnceShot[0]?.id]),
    ).rejects.toThrow(/done/);
  });

  it("an expired lease is claimed again until the attempt bound, then dead, and the work runs once per claim that finishes", async () => {
    await app("select weft.append_outbox('core.ping', '{}'::jsonb)");
    await job("select weft.dispatch_outbox(100)");
    const doomed = (await rows<{ id: string }>("select id from weft.jobs"))[0]?.id ?? "";
    for (let attempt = 1; attempt <= 5; attempt++) {
      const claimed = await job<{ id: string; attempts: number }>(
        "select id, attempts from weft.claim_job('worker-dead', 0)",
      );
      expect(claimed).toEqual([expect.objectContaining({ id: doomed, attempts: attempt })]);
      expect(await job("select weft.sweep_jobs('0 seconds'::interval) as n")).toEqual([{ n: 1 }]);
    }
    expect(await rows("select state, attempts from weft.jobs where id = $1", [doomed])).toEqual([
      { state: "dead", attempts: 5 },
    ]);
    expect(await job("select id from weft.claim_job('worker-dead', 30)")).toEqual([]);
    expect(await rows("select count(*)::int as n from weft.pings")).toEqual([{ n: 0 }]);

    await app("select weft.append_outbox('core.ping', '{}'::jsonb)");
    await job("select weft.dispatch_outbox(100)");
    const live = await job<{ id: string }>("select id from weft.claim_job('worker-live', 0)");
    expect(live).toHaveLength(1);
    await job("select weft.sweep_jobs('0 seconds'::interval)");
    const held = await job<{ id: string; attempts: number }>(
      "select id, attempts from weft.claim_job('worker-live', 60)",
    );
    expect(held).toEqual([{ id: live[0]?.id, attempts: 2 }]);
    expect(
      await job("select weft.finish_job($1, 'worker-live', $2, 'succeeded', null) as ok", [
        held[0]?.id,
        1,
      ]),
    ).toEqual([{ ok: false }]);
    expect(
      await job("select weft.finish_job($1, 'worker-live', $2, 'succeeded', null) as ok", [
        held[0]?.id,
        held[0]?.attempts,
      ]),
    ).toEqual([{ ok: true }]);
    await job("select weft.record_ping($1)", [held[0]?.id]);
    expect(
      await job("select weft.finish_job($1, 'worker-live', $2, 'succeeded', null) as ok", [
        held[0]?.id,
        held[0]?.attempts,
      ]),
    ).toEqual([{ ok: false }]);
    expect(await rows("select job_id from weft.pings")).toEqual([{ job_id: held[0]?.id }]);
  });

  it("two workers claim two queued jobs without blocking each other", async () => {
    await app("select weft.append_outbox('core.ping', '{}'::jsonb)");
    await app("select weft.append_outbox('core.ping', '{}'::jsonb)");
    expect(await job("select weft.dispatch_outbox(100) as n")).toEqual([{ n: 2 }]);
    const first = await database.connect(JOBS_ROLE);
    const second = await database.connect(JOBS_ROLE);
    try {
      for (const client of [first, second]) {
        await client.query("begin");
        await client.query("select set_config('weft.company_id', $1, true)", [COMPANY_ID]);
        await client.query("select set_config('statement_timeout', '2000', true)");
      }
      const claimedA = await first.query<{ id: string }>(
        "select id from weft.claim_job('worker-a', 30)",
      );
      const claimedB = await second.query<{ id: string }>(
        "select id from weft.claim_job('worker-b', 30)",
      );
      expect(claimedA.rows).toHaveLength(1);
      expect(claimedB.rows).toHaveLength(1);
      expect(claimedA.rows[0]?.id).not.toBe(claimedB.rows[0]?.id);
    } finally {
      await first.query("rollback");
      await second.query("rollback");
      await first.end();
      await second.end();
    }
  });

  it("commits the job claim before the handler runs", async () => {
    await app("select weft.append_outbox('core.ping', '{}'::jsonb)");
    let seen: { state: string; attempts: number } | undefined;
    await expect(
      runOnce(jobs, COMPANY_ID, {
        backoff: "0 seconds",
        grace: "0 seconds",
        afterClaim: async (claimed) => {
          const stored = await rows<{ state: string; attempts: number }>(
            "select state, attempts from weft.jobs where id = $1",
            [claimed.id],
          );
          seen = stored[0];
          throw new Error("killed");
        },
      }),
    ).rejects.toThrow("killed");
    expect(seen).toEqual({ state: "leased", attempts: 1 });
    expect(await rows<{ n: number }>("select count(*)::int as n from weft.pings")).toEqual([
      { n: 0 },
    ]);
    await admin.query(
      "update weft.jobs set lease_expires_at = clock_timestamp() - interval '1 second' where state = 'leased'",
    );
    const resumed = await runOnce(jobs, COMPANY_ID, { backoff: "0 seconds", grace: "0 seconds" });
    expect(resumed.finished).toBe(resumed.claimed);
    expect(await rows<{ n: number }>("select count(*)::int as n from weft.pings")).toEqual([
      { n: 1 },
    ]);
  });

  it("a schedule a month behind fires once and its next run is in the future", async () => {
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await job(
      "select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'run_once_on_resume', $1, 1)",
      [monthAgo],
    );
    await job("select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'skip', $1, 1)", [
      monthAgo,
    ]);
    expect(await job("select weft.fire_schedules('0 seconds'::interval) as n")).toEqual([{ n: 1 }]);
    const next = await rows<{ next_run_at: Date }>("select next_run_at from weft.schedules");
    expect(next).toHaveLength(2);
    for (const row of next) expect(row.next_run_at.getTime()).toBeGreaterThan(Date.now());
    expect(await job("select weft.fire_schedules('0 seconds'::interval) as n")).toEqual([{ n: 0 }]);
    expect(await rows<{ n: number }>("select count(*)::int as n from weft.outbox")).toEqual([
      { n: 1 },
    ]);

    await expect(
      job(
        "select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'skip', 'infinity'::timestamptz, 1)",
      ),
    ).rejects.toThrow(/not valid/);
    await job("select weft.insert_schedule('core.ping', '{}'::jsonb, 'UTC', 'skip', $1, 1)", [
      monthAgo,
    ]);
    await admin.query(
      "update weft.schedules set next_run_at = '-infinity' where next_run_at < now()",
    );
    await expect(job("select weft.fire_schedules('0 seconds'::interval)")).rejects.toThrow(
      /supported time/,
    );
  });

  // Shared-runner CI duration reached 4896 ms. Four CLI processes can exceed
  // the default five seconds.
  it("the documented restart commands finish one ping", async () => {
    const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
    const block = readme.match(/The restart demo[\s\S]*?```sh\r?\n([\s\S]*?)```/);
    const lines = block?.[1]
      ?.split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines?.length).toBe(3);
    const commands = (lines ?? []).map((line) =>
      line
        .replaceAll(
          "postgres://weft_runtime@localhost:5432/weft",
          `'${database.urlFor(RUNTIME_ROLE).replaceAll("'", "'\\''")}'`,
        )
        .replaceAll(
          "postgres://weft_jobs@localhost:5432/weft",
          `'${database.urlFor(JOBS_ROLE).replaceAll("'", "'\\''")}'`,
        )
        .replaceAll(
          "postgres://weft_indexer@localhost:5432/weft",
          `'${database.urlFor(INDEXER_ROLE).replaceAll("'", "'\\''")}'`,
        )
        .replaceAll("<company>", `'${COMPANY_ID}'`),
    );
    const enqueued = await shell(commands[0] ?? "");
    expect(enqueued.code, enqueued.stderr).toBe(0);
    const stopped = await shell(commands[1] ?? "");
    expect(stopped.code, stopped.stderr).toBe(0);
    expect(stopped.stdout).toMatch(/finished none/);
    const resumed = await shell(commands[2] ?? "");
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stdout).toMatch(/finished [0-9a-f-]+/);
    expect(await rows<{ n: number }>("select count(*)::int as n from weft.pings")).toEqual([
      { n: 1 },
    ]);
    const extra = await shell(commands[2] ?? "");
    expect(extra.code, extra.stderr).toBe(0);
    expect(await rows<{ n: number }>("select count(*)::int as n from weft.pings")).toEqual([
      { n: 1 },
    ]);
  }, 15_000);

  it("a sweep while the effect fence is held cannot mark the row unknown before the provider runs", async () => {
    await app("select weft.append_effect('mail-fence', '{}'::jsonb)");
    let seen = "";
    let swept = -1;
    const result = await deliverOneEffect(
      jobs,
      COMPANY_ID,
      "worker-fence",
      async () => {
        const state = await rows<{ state: string }>(
          "select state from weft.external_effects where effect_key = 'mail-fence'",
        );
        seen = state[0]?.state ?? "";
        return { start: async () => ({ messageId: "fence-1" }) };
      },
      {
        afterFence: async () => {
          await admin.query(
            "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-fence'",
          );
          const sweeping = await job<{ n: number }>("select weft.sweep_effects() as n");
          swept = sweeping[0]?.n ?? -1;
          await admin.query(
            "update weft.external_effects set lease_expires_at = clock_timestamp() + interval '30 seconds' where effect_key = 'mail-fence'",
          );
        },
      },
    );
    expect(swept).toBe(0);
    expect(seen).toBe("sending");
    expect(result).toBe("sent");
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-fence'"),
    ).toEqual([{ state: "sent" }]);

    // A lease that ran out before the last check: the provider is not entered.
    await app("select weft.append_effect('mail-late', '{}'::jsonb)");
    let calls = 0;
    expect(
      await deliverOneEffect(
        jobs,
        COMPANY_ID,
        "worker-fence",
        async () => {
          calls++;
          return { start: async () => ({ messageId: "late-1" }) };
        },
        {
          afterFence: async () => {
            await admin.query(
              "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-late'",
            );
          },
        },
      ),
    ).toBe("unknown");
    expect(calls).toBe(0);
    expect(
      await rows("select state from weft.external_effects where effect_key = 'mail-late'"),
    ).toEqual([{ state: "unknown" }]);
  });

  it("never enters the provider after its guard connection is lost, and writes nothing on a lost guard", async () => {
    const own = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE, max: 1 });
    try {
      // Lost after the fence, before the provider: a sweep may already have made it unknown.
      await app("select weft.append_effect('mail-lost-before', '{}'::jsonb)");
      let calls = 0;
      let swept = -1;
      await expect(
        deliverOneEffect(
          own,
          COMPANY_ID,
          "worker-lost",
          async () => {
            calls++;
            return { start: async () => ({ messageId: "lost-1" }) };
          },
          {
            afterFence: async () => {
              await terminateGuard();
              await admin.query(
                "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-lost-before'",
              );
              const sweeping = await job<{ n: number }>("select weft.sweep_effects() as n");
              swept = sweeping[0]?.n ?? -1;
            },
          },
        ),
      ).rejects.toThrow();
      expect(swept).toBe(1);
      expect(calls).toBe(0);
      expect(
        await rows("select state from weft.external_effects where effect_key = 'mail-lost-before'"),
      ).toEqual([{ state: "unknown" }]);

      // Lost while the provider runs: the provider is told, its answer is not
      // written, and the sweeper makes the row unknown once the lease expires.
      await app("select weft.append_effect('mail-lost-during', '{}'::jsonb)");
      let aborted = false;
      const during = await deliverOneEffect(own, COMPANY_ID, "worker-lost", async () => {
        calls++;
        return {
          start: async ({ signal }) => {
            await terminateGuard();
            const deadline = Date.now() + 5_000;
            while (!signal.aborted && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            aborted = signal.aborted;
            return { messageId: "lost-2" };
          },
        };
      });
      expect(during).toBe("sending");
      expect(aborted).toBe(true);
      expect(calls).toBe(1);
      expect(
        await rows("select state from weft.external_effects where effect_key = 'mail-lost-during'"),
      ).toEqual([{ state: "sending" }]);
      await admin.query(
        "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-lost-during'",
      );
      expect(await job("select weft.sweep_effects() as n")).toEqual([{ n: 1 }]);
      expect(
        await rows("select state from weft.external_effects where effect_key = 'mail-lost-during'"),
      ).toEqual([{ state: "unknown" }]);

      // The pool replaced the lost connection and delivers again.
      await app("select weft.append_effect('mail-after-loss', '{}'::jsonb)");
      expect(
        await deliverOneEffect(own, COMPANY_ID, "worker-lost", async () => ({
          start: async () => ({ messageId: "ok-3" }),
        })),
      ).toBe("sent");
      expect(calls).toBe(1);
    } finally {
      await own.end();
    }
  }, 20_000);

  it("never starts a provider request past the delivery deadline, whatever pause comes before it", async () => {
    const own = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE, max: 1 });
    try {
      // A pause right after the last check: the guard backend drops, the lease
      // runs out and the sweep wins. The provider must not be entered after it.
      await app("select weft.append_effect('mail-late-entry', '{}'::jsonb)");
      let calls = 0;
      let swept = -1;
      const entry = await deliverOneEffect(
        own,
        COMPANY_ID,
        "worker-late",
        async () => {
          calls++;
          return { start: async () => ({ messageId: "late-entry" }) };
        },
        {
          afterLastCheck: async () => {
            await terminateGuard();
            await admin.query(
              "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where effect_key = 'mail-late-entry'",
            );
            const sweeping = await job<{ n: number }>("select weft.sweep_effects() as n");
            swept = sweeping[0]?.n ?? -1;
          },
        },
      );
      expect(swept).toBe(1);
      expect(entry).toBe("sending");
      expect(calls).toBe(0);
      expect(
        await rows("select state from weft.external_effects where effect_key = 'mail-late-entry'"),
      ).toEqual([{ state: "unknown" }]);

      // A pause past the deadline on a connection that still answers.
      await app("select weft.append_effect('mail-late-pause', '{}'::jsonb)");
      expect(
        await deliverOneEffect(
          own,
          COMPANY_ID,
          "worker-late",
          async () => {
            calls++;
            return { start: async () => ({ messageId: "late-pause" }) };
          },
          {
            leaseSeconds: 1,
            afterLastCheck: () => new Promise((resolve) => setTimeout(resolve, 700)),
          },
        ),
      ).toBe("unknown");
      expect(calls).toBe(0);

      // The whole process pauses while the window is built, after the signal
      // and the deadline exist (see pause-building-window.ts): neither the
      // adapter nor a request runs. First the guard backend drops, the lease
      // runs out on its own and the sweep wins.
      await app("select weft.append_effect('mail-window-lost', '{}'::jsonb)");
      let windowSwept = -1;
      const lost = await pauseBuildingWindow({ leaseSeconds: 2 }, async () => {
        await terminateGuard();
        await waitFor(async () => {
          const expired = await rows<{ expired: boolean }>(
            "select lease_expires_at <= clock_timestamp() as expired from weft.external_effects where effect_key = 'mail-window-lost'",
          );
          return expired[0]?.expired === true ? true : undefined;
        });
        const sweeping = await job<{ n: number }>("select weft.sweep_effects() as n");
        windowSwept = sweeping[0]?.n ?? -1;
      });
      expect(windowSwept).toBe(1);
      expect(lost).toEqual({ result: "unknown", prepared: 0, started: 0 });
      // Then a pause past the deadline on a connection that still answers.
      await app("select weft.append_effect('mail-window-pause', '{}'::jsonb)");
      expect(await pauseBuildingWindow({ leaseSeconds: 1, pauseMs: 700 })).toEqual({
        result: "unknown",
        prepared: 0,
        started: 0,
      });
      expect(
        await rows(
          "select effect_key, state from weft.external_effects where effect_key like 'mail-window-%' order by effect_key",
        ),
      ).toEqual([
        { effect_key: "mail-window-lost", state: "unknown" },
        { effect_key: "mail-window-pause", state: "unknown" },
      ]);
      // The exported delivery has no hook into the window: an option of that
      // name is not part of its type, and it is never called.
      await app("select weft.append_effect('mail-window-hook', '{}'::jsonb)");
      let hooked = 0;
      const unknownHook: EffectOptions = {
        // @ts-expect-error no option pauses the delivery while it builds the window
        whileBuildingWindow: async () => {
          hooked++;
        },
      };
      expect(
        await deliverOneEffect(
          own,
          COMPANY_ID,
          "worker-late",
          async () => ({ start: async () => ({ messageId: "hook" }) }),
          unknownHook,
        ),
      ).toBe("sent");
      expect(hooked).toBe(0);

      // A pause inside the adapter, while it prepares: the delivery refuses to
      // start the request it returns, and the row is unknown.
      await app("select weft.append_effect('mail-late-send', '{}'::jsonb)");
      let started = false;
      expect(
        await deliverOneEffect(
          own,
          COMPANY_ID,
          "worker-late",
          async () => {
            calls++;
            await new Promise((resolve) => setTimeout(resolve, 700));
            return {
              start: async () => {
                started = true;
                return { messageId: "late-send" };
              },
            };
          },
          { leaseSeconds: 1 },
        ),
      ).toBe("unknown");
      expect(calls).toBe(1);
      expect(started).toBe(false);
      expect(
        await rows(
          "select effect_key, state from weft.external_effects where effect_key like 'mail-late-%' order by effect_key",
        ),
      ).toEqual([
        { effect_key: "mail-late-entry", state: "unknown" },
        { effect_key: "mail-late-pause", state: "unknown" },
        { effect_key: "mail-late-send", state: "unknown" },
      ]);

      // Within the deadline, the delivery starts the request with the same window.
      await app("select weft.append_effect('mail-in-time', '{}'::jsonb)");
      let given: EffectWindow | undefined;
      let startedWith: EffectWindow | undefined;
      expect(
        await deliverOneEffect(own, COMPANY_ID, "worker-late", async (_effect, window) => {
          given = window;
          return {
            start: async (window) => {
              startedWith = window;
              return { messageId: "in-time" };
            },
          };
        }),
      ).toBe("sent");
      expect(startedWith).toBe(given);
    } finally {
      await own.end();
    }
  }, 20_000);

  it("starts each prepared request itself, once, and gives the adapter nothing that starts one, before or after its promise settles", async () => {
    let starts = 0;
    const order: string[] = [];
    const request = (messageId: string) => async () => {
      starts++;
      order.push("start");
      return { messageId };
    };
    // What an adapter's own code can try with what the delivery gave it: every
    // callable it holds, and a send() if there were one.
    const attempt = (window: EffectWindow): string => {
      const send: unknown = (window as unknown as { send?: unknown }).send;
      if (typeof send === "function") void Reflect.apply(send, window, [request("queued")]);
      return typeof send;
    };
    const kept: EffectWindow[] = [];
    const attempts: string[] = [];

    // One prepared request: the delivery starts it once, after every reaction
    // the adapter queued on its own fulfilled promise has run.
    await app("select weft.append_effect('mail-plan-once', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-once", async (_effect, window) => {
        kept.push(window);
        const settled = Promise.resolve({ start: request("plan-once") });
        void settled.then(() => {
          order.push("reaction");
          attempts.push(attempt(window));
        });
        return settled;
      }),
    ).toBe("sent");
    expect(order).toEqual(["reaction", "start"]);
    expect(starts).toBe(1);

    // A fulfilled { failed: true } with a send queued before the delivery
    // observes it: nothing starts, and the row is failed.
    await app("select weft.append_effect('mail-queued-fulfilled', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-once", async (_effect, window) => {
        kept.push(window);
        const settled = Promise.resolve({ failed: true } as const);
        void settled.then(() => {
          attempts.push(attempt(window));
        });
        return settled;
      }),
    ).toBe("failed");

    // The same on a rejected promise: nothing starts, and the row is unknown.
    await app("select weft.append_effect('mail-queued-rejected', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-once", async (_effect, window) => {
        kept.push(window);
        const settled = Promise.reject(new Error("the adapter gave up"));
        void settled.catch(() => {
          attempts.push(attempt(window));
        });
        return settled;
      }),
    ).toBe("unknown");

    // An answer that is not a plan, such as a receipt the adapter claims
    // without a request, or a plan that is both: nothing starts, unknown.
    await app("select weft.append_effect('mail-not-a-plan', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-once", async () => {
        return { messageId: "claimed" } as unknown as EffectPlan;
      }),
    ).toBe("unknown");
    await app("select weft.append_effect('mail-both', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-once", async () => {
        return { failed: true, start: request("both") } as unknown as EffectPlan;
      }),
    ).toBe("unknown");

    expect(attempts).toEqual(["undefined", "undefined", "undefined"]);
    expect(starts).toBe(1);
    // A window kept past the end of its delivery, its deadline still ahead,
    // holds only the deadline and the signal.
    for (const window of kept) {
      expect(window.deadline.getTime()).toBeGreaterThan(Date.now());
      expect(Object.isFrozen(window)).toBe(true);
      expect(Reflect.ownKeys(window)).toEqual(["signal", "deadline"]);
      expect(attempt(window)).toBe("undefined");
    }
    expect(starts).toBe(1);
    expect(
      await rows(
        "select effect_key, state, provider_message_id from weft.external_effects where effect_key in ('mail-plan-once', 'mail-queued-fulfilled', 'mail-queued-rejected', 'mail-not-a-plan', 'mail-both') order by effect_key",
      ),
    ).toEqual([
      { effect_key: "mail-both", state: "unknown", provider_message_id: null },
      { effect_key: "mail-not-a-plan", state: "unknown", provider_message_id: null },
      { effect_key: "mail-plan-once", state: "sent", provider_message_id: "plan-once" },
      { effect_key: "mail-queued-fulfilled", state: "failed", provider_message_id: null },
      { effect_key: "mail-queued-rejected", state: "unknown", provider_message_id: null },
    ]);
  });

  it("marks the row unknown at once, starting nothing, when reading the adapter's answer throws", async () => {
    let starts = 0;
    const start = async () => {
      starts++;
      return { messageId: "getter" };
    };
    const thrown = () => {
      throw new Error("the property cannot be read");
    };
    // A plan whose start, or whose failed, throws when read; and a request
    // whose answer throws when read, after it started.
    const plans: Record<string, () => unknown> = {
      "mail-getter-start": () => ({
        get start() {
          return thrown();
        },
      }),
      "mail-getter-failed": () => ({
        get failed() {
          return thrown();
        },
      }),
      "mail-getter-then": () => ({
        // biome-ignore lint/suspicious/noThenProperty: a plan that throws when awaited is the case under test.
        get then() {
          return thrown();
        },
        start,
      }),
    };
    for (const [key, plan] of Object.entries(plans)) {
      await app("select weft.append_effect($1, '{}'::jsonb)", [key]);
      expect(
        await deliverOneEffect(jobs, COMPANY_ID, "worker-getter", async () => plan() as EffectPlan),
      ).toBe("unknown");
    }
    expect(starts).toBe(0);
    await app("select weft.append_effect('mail-getter-answer', '{}'::jsonb)");
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-getter", async () => ({
        start: async () => {
          starts++;
          return {
            get messageId(): string {
              return thrown();
            },
          };
        },
      })),
    ).toBe("unknown");
    expect(starts).toBe(1);
    expect(
      await rows(
        "select effect_key, state, provider_message_id from weft.external_effects where effect_key like 'mail-getter-%' order by effect_key",
      ),
    ).toEqual([
      { effect_key: "mail-getter-answer", state: "unknown", provider_message_id: null },
      { effect_key: "mail-getter-failed", state: "unknown", provider_message_id: null },
      { effect_key: "mail-getter-start", state: "unknown", provider_message_id: null },
      { effect_key: "mail-getter-then", state: "unknown", provider_message_id: null },
    ]);
  });

  it("gives back no connection that still holds an advisory lock, even one taken twice through withCompany()", async () => {
    const own = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE, max: 1 });
    const advisory = async () =>
      (
        await rows<{ n: number }>(
          "select count(*)::int as n from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())",
        )
      )[0]?.n;
    try {
      const appended = await app<{ id: string }>(
        "select weft.append_effect('mail-stray-lock', '{}'::jsonb) as id",
      );
      const effectId = appended[0]?.id ?? "";
      const pid = await withCompany(own, COMPANY_ID, async (client) => {
        await client.query("select weft.lock_effect($1)", [effectId]);
        await client.query("select weft.lock_effect($1)", [effectId]);
        return (await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]?.pid;
      });
      expect(await waitFor(async () => ((await advisory()) === 0 ? true : undefined))).toBe(true);
      const next = await own.connect();
      try {
        const session = await next.query<{ pid: number }>("select pg_backend_pid() as pid");
        expect(session.rows[0]?.pid).not.toBe(pid);
      } finally {
        next.release();
      }

      expect(
        await deliverOneEffect(own, COMPANY_ID, "worker-stray", async () => ({
          start: async () => ({ messageId: "stray-1" }),
        })),
      ).toBe("sent");
      expect(await advisory()).toBe(0);
    } finally {
      await own.end();
    }
  }, 20_000);

  it("discards a delivery connection whose lock answer was lost, so the effect can still be swept", async () => {
    const own = createPool(database.urlFor(JOBS_ROLE), {
      role: JOBS_ROLE,
      max: 1,
      queryTimeoutMillis: 400,
      statementTimeoutMillis: 0,
    });
    const blocker = await database.connect("admin");
    try {
      const appended = await app<{ id: string }>(
        "select weft.append_effect('mail-lock-lost', '{}'::jsonb) as id",
      );
      const effectId = appended[0]?.id ?? "";
      await blocker.query("select pg_advisory_lock(hashtextextended($1::text, 0))", [effectId]);
      let calls = 0;
      const delivering = deliverOneEffect(own, COMPANY_ID, "worker-lock", async () => {
        calls++;
        return { start: async () => ({ messageId: "lock-1" }) };
      });
      // It may fail before it is awaited: mark it handled now, await it below.
      delivering.catch(() => undefined);
      const waiting = await waitFor(async () => {
        const found = await rows<{ pid: number }>(
          "select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and not granted",
        );
        return found[0]?.pid;
      });
      await expect(delivering).rejects.toThrow(/Query read timeout/);
      // The guard session now takes the lock, and nobody reads its answer.
      await blocker.query("select pg_advisory_unlock(hashtextextended($1::text, 0))", [effectId]);
      expect(calls).toBe(0);
      expect(
        await rows("select state from weft.external_effects where id = $1", [effectId]),
      ).toEqual([{ state: "sending" }]);

      await admin.query(
        "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
        [effectId],
      );
      const swept = await waitFor(async () => {
        const sweeping = await job<{ n: number }>("select weft.sweep_effects() as n");
        return sweeping[0]?.n === 1 ? 1 : undefined;
      });
      expect(swept).toBe(1);
      expect(
        await rows("select state from weft.external_effects where id = $1", [effectId]),
      ).toEqual([{ state: "unknown" }]);

      const next = await own.connect();
      try {
        const session = await next.query<{ pid: number; company: string | null }>(
          "select pg_backend_pid() as pid, current_setting('weft.company_id', true) as company",
        );
        expect(session.rows[0]?.pid).not.toBe(waiting);
        expect(session.rows[0]?.company ?? "").toBe("");
      } finally {
        next.release();
      }
      expect(
        await rows(
          "select count(*)::int as n from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())",
        ),
      ).toEqual([{ n: 0 }]);
    } finally {
      await blocker.end();
      await own.end();
    }
  }, 20_000);

  it("never uses or gives back a delivery connection that holds a company", async () => {
    const own = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE, max: 1 });
    try {
      await app("select weft.append_effect('mail-tainted', '{}'::jsonb)");
      const tainted = await own.connect();
      const before = await tainted.query<{ pid: number }>(
        "select pg_backend_pid() as pid, set_config('weft.company_id', $1, false)",
        [COMPANY_ID],
      );
      tainted.release();
      let calls = 0;
      await expect(
        deliverOneEffect(own, COMPANY_ID, "worker-tainted", async () => {
          calls++;
          return { start: async () => ({ messageId: "tainted-1" }) };
        }),
      ).rejects.toThrow(/held a company context/);
      expect(calls).toBe(0);
      expect(
        await rows("select state from weft.external_effects where effect_key = 'mail-tainted'"),
      ).toEqual([{ state: "pending" }]);
      const next = await own.connect();
      try {
        const session = await next.query<{ pid: number; company: string | null }>(
          "select pg_backend_pid() as pid, current_setting('weft.company_id', true) as company",
        );
        expect(session.rows[0]?.pid).not.toBe(before.rows[0]?.pid);
        expect(session.rows[0]?.company ?? "").toBe("");
      } finally {
        next.release();
      }
    } finally {
      await own.end();
    }
  }, 20_000);

  it("writes the receipt, the failure and the unknown of a delivery through a one-connection pool", async () => {
    const own = createPool(database.urlFor(JOBS_ROLE), {
      role: JOBS_ROLE,
      max: 1,
      connectionTimeoutMillis: 1_000,
    });
    try {
      await app("select weft.append_effect('mail-one-sent', '{}'::jsonb)");
      expect(
        await deliverOneEffect(own, COMPANY_ID, "worker-one", async () => ({
          start: async () => ({ messageId: "one-1" }),
        })),
      ).toBe("sent");
      await app("select weft.append_effect('mail-one-failed', '{}'::jsonb)");
      expect(
        await deliverOneEffect(own, COMPANY_ID, "worker-one", async () => ({ failed: true })),
      ).toBe("failed");
      await app("select weft.append_effect('mail-one-timeout', '{}'::jsonb)");
      expect(
        await deliverOneEffect(own, COMPANY_ID, "worker-one", async () => {
          throw new Error("the provider timed out");
        }),
      ).toBe("unknown");
      expect(
        await rows(
          "select effect_key, state, provider_message_id from weft.external_effects where effect_key like 'mail-one-%' order by effect_key",
        ),
      ).toEqual([
        { effect_key: "mail-one-failed", state: "failed", provider_message_id: null },
        { effect_key: "mail-one-sent", state: "sent", provider_message_id: "one-1" },
        { effect_key: "mail-one-timeout", state: "unknown", provider_message_id: null },
      ]);
    } finally {
      await own.end();
    }
  }, 20_000);

  it("a killed worker leaves an effect unknown and does not send it again, after the claim and after the provider reply", async () => {
    await killEffectWindow("claim");
    await killEffectWindow("reply");
  }, 20_000);

  it("passes the persisted effect payload to the provider callback", async () => {
    await app("select weft.append_effect('mail-body', $1::jsonb)", ['{"ticket":"a-1"}']);
    let payload: unknown;
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-payload", async (effect) => {
        payload = effect.payload;
        return { start: async () => ({ messageId: "provider-body" }) };
      }),
    ).toBe("sent");
    expect(payload).toEqual({ ticket: "a-1" });
  });
});

/** Waits up to five seconds for `probe` to return a value. */
async function waitFor<T>(probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the condition did not hold within five seconds");
}

/** Ends the session that holds an effect lock, and waits until it is gone. */
async function terminateGuard(): Promise<void> {
  const holders = await rows<{ pid: number }>(
    "select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and granted",
  );
  expect(holders).toHaveLength(1);
  const pid = holders[0]?.pid;
  await admin.query("select pg_terminate_backend($1)", [pid]);
  await waitFor(async () => {
    const left = await rows("select 1 from pg_stat_activity where pid = $1", [pid]);
    return left.length === 0 ? true : undefined;
  });
}

const CORE = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The mail settings `work` needs at startup (S08, and the app's address of S24), made for this run. The allow-list is left out, so
 * the driver refuses every send before it connects: no mail can leave the test.
 */
const MAIL_ENV = {
  WEFT_SMTP_HOST: "127.0.0.1",
  WEFT_SMTP_PORT: "2525",
  WEFT_SMTP_USER: `user-${randomUUID()}`,
  WEFT_SMTP_PASSWORD: randomBytes(24).toString("base64url"),
  WEFT_SMTP_FROM: "noreply@example.test",
  WEFT_AUTH_SECRET: randomBytes(32).toString("base64url"),
  WEFT_BASE_URL: "https://weft.example.test",
};

function shell(command: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...MAIL_ENV };
    delete env.WEFT_MAIL_ALLOWLIST;
    const child = spawn("sh", ["-c", command], { cwd: CORE, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function waitForReady(path: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(path, "utf8")).trim();
      if (text.length > 0) return text;
    } catch {
      // The child has not reached the checkpoint yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the child did not reach its checkpoint");
}

/**
 * Runs pause-building-window.ts in a child process for the one pending effect.
 * With `during`, the child stays paused until it has run; otherwise it pauses
 * for `pauseMs`. Returns what the child printed.
 */
async function pauseBuildingWindow(
  options: { leaseSeconds: number; pauseMs?: number },
  during?: () => Promise<void>,
): Promise<unknown> {
  const dir = await mkdtemp(join(tmpdir(), "weft-window-"));
  const ready = join(dir, "ready");
  const resume = join(dir, "resume");
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./pause-building-window.ts", import.meta.url))],
    {
      env: {
        ...process.env,
        WEFT_JOBS_DATABASE_URL: database.urlFor(JOBS_ROLE),
        WEFT_INDEXER_DATABASE_URL: database.urlFor(INDEXER_ROLE),
        WEFT_COMPANY_ID: COMPANY_ID,
        WEFT_READY: ready,
        WEFT_RESUME: resume,
        WEFT_LEASE_SECONDS: String(options.leaseSeconds),
        WEFT_PAUSE_MS: String(options.pauseMs ?? 0),
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  try {
    await waitForReady(ready);
    if (during) await during();
    await writeFile(resume, "resume");
    expect(await exited, stderr).toBe(0);
    return JSON.parse(stdout.trim());
  } finally {
    child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
}

async function killEffectWindow(window: "claim" | "reply"): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "weft-effect-"));
  const ready = join(dir, "ready");
  const reply = join(dir, "reply");
  const key = `mail-kill-${window}`;
  await app("select weft.append_effect($1, '{}'::jsonb)", [key]);
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./die-during-effect.ts", import.meta.url))],
    {
      env: {
        ...process.env,
        WEFT_JOBS_DATABASE_URL: database.urlFor(JOBS_ROLE),
        WEFT_INDEXER_DATABASE_URL: database.urlFor(INDEXER_ROLE),
        WEFT_COMPANY_ID: COMPANY_ID,
        WEFT_READY: ready,
        WEFT_REPLY: reply,
        WEFT_WINDOW: window,
      },
    },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  try {
    const effectId = await waitForReady(ready);
    expect(await rows("select state from weft.external_effects where id = $1", [effectId])).toEqual(
      [{ state: "sending" }],
    );
    const exited = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the child stayed up")), 5_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    child.kill("SIGKILL");
    await exited;
    await admin.query(
      "update weft.external_effects set lease_expires_at = clock_timestamp() - interval '1 second' where id = $1",
      [effectId],
    );
    const swept = await runOnce(jobs, COMPANY_ID, { backoff: "0 seconds", grace: "0 seconds" });
    expect(swept.sweptEffects).toBe(1);
    expect(await rows("select state from weft.external_effects where id = $1", [effectId])).toEqual(
      [{ state: "unknown" }],
    );
    let calls = 0;
    expect(
      await deliverOneEffect(jobs, COMPANY_ID, "worker-again", async () => {
        calls += 1;
        return { start: async () => ({ messageId: "resent" }) };
      }),
    ).toBe("none");
    expect(calls).toBe(0);
    if (window === "reply") {
      expect((await readFile(reply, "utf8")).trim().split("\n")).toEqual([effectId]);
    } else {
      await expect(readFile(reply, "utf8")).rejects.toThrow();
    }
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`${(error as Error).message}\n${stderr}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

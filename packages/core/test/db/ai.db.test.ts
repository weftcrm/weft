// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { aiBudget, aiSettings, checkAiBudget, configureAi } from "../../src/ai/budget.ts";
import {
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  issueInstallCode,
  JOBS_ROLE,
  type PersonActor,
  RUNTIME_ROLE,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";

it("serializes AI reservations and accepts just one settlement even after shutdown", async () => {
  const db = await createTestDatabase();
  try {
    const runtime = db.pool(RUNTIME_ROLE),
      business = db.pool(BUSINESS_ROLE),
      jobs = db.pool(JOBS_ROLE);
    const company = randomUUID();
    const hash = async () => "fixture";
    const actor = async (id: string): Promise<PersonActor> => ({
      kind: "user",
      id,
      credential: { kind: "web", session: await openFullSession(db, id) },
    });
    await withCompany(runtime, company, (c) =>
      c.query("insert into weft.companies(id,name) values($1,'Example')", [company]),
    );
    const owner = await actor(
      await createOwner(
        runtime,
        company,
        {
          code: await issueInstallCode(runtime, company),
          name: "Marco",
          email: "owner@example.test",
        },
        hash,
      ),
    );
    const user = await actor(
      await createPerson(
        business,
        company,
        owner,
        { name: "Elena", email: "sales@example.test" },
        hash,
      ),
    );
    const budget = aiBudget(jobs, company);
    const read = () => aiSettings(business, company, owner);
    const settings = await read();
    expect(settings).toMatchObject({ enabled: false, ceiling: 0, region: "EU", spent: 0, held: 0 });
    await expect(aiSettings(business, company, user)).rejects.toMatchObject({ code: "42501" });
    await expect(
      aiBudget(business, company).reserve(randomUUID(), 1, "EU", false),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await budget.reserve(randomUUID(), 1, "EU", false)).toBe(false);
    const change = { ...settings, enabled: true, ceiling: 10, acknowledged: false };
    expect(await configureAi(business, company, owner, { ...change, region: "US" })).toBe(false);
    expect(await configureAi(business, company, owner, change)).toBe(true);
    expect(await configureAi(business, company, owner, change)).toBe(false);
    expect(await budget.reserve(randomUUID(), 1, "US", false)).toBe(false);
    const ids = [randomUUID(), randomUUID()];
    const admitted = await Promise.all(ids.map((id) => budget.reserve(id, 10, "EU", false)));
    expect(admitted.filter(Boolean)).toHaveLength(1);
    const id = ids[admitted.indexOf(true)];
    if (!id) throw new Error("Missing reservation");
    await checkAiBudget(jobs, company);
    const current = await read();
    expect(current).toMatchObject({ warning: true, held: 10, spent: 0 });
    expect(
      await configureAi(business, company, owner, {
        ...current,
        enabled: false,
        acknowledged: false,
      }),
    ).toBe(true);
    expect(await budget.settle(id, 11)).toBe(false);
    expect((await Promise.all([budget.settle(id, 6), budget.settle(id, 6)])).sort()).toEqual([
      false,
      true,
    ]);
    expect(await read()).toMatchObject({ held: 0, spent: 6, enabled: false });
    expect(await budget.reserve(randomUUID(), 1, "EU", false)).toBe(false);
    expect(
      await configureAi(business, company, owner, {
        ...(await read()),
        region: "US",
        enabled: true,
        acknowledged: true,
      }),
    ).toBe(true);
    expect(await budget.reserve(id, 1, "US", false)).toBe(false);
    expect(await budget.reserve(randomUUID(), 1, "US", true)).toBe(false);
    await checkAiBudget(jobs, company);
    expect(await budget.reserve(randomUUID(), 4, "US", false)).toBe(true);
    await checkAiBudget(jobs, company);
    expect((await read()).warning).toBe(false);
    const admin = await db.connect("admin");
    await admin.query(
      "update weft.ai_budget set checked_at=clock_timestamp()-interval '6 hours' where company_id=$1",
      [company],
    );
    await checkAiBudget(jobs, company);
    expect((await read()).warning).toBe(true);
    await admin.query(
      "update weft.ai_reservations set period=date '2000-01-01' where company_id=$1",
      [company],
    );
    expect(await read()).toMatchObject({ spent: 0, held: 0, warning: false });
  } finally {
    await db.drop();
  }
}, 30000);

// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { aiBudget, aiSettings, checkAiBudget, configureAi } from "../../src/ai/budget.ts";
import { type PersonalExecutor, personalAccount } from "../../src/ai/personal.ts";
import {
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  issueInstallCode,
  JOBS_ROLE,
  type PersonActor,
  personalProviders,
  RUNTIME_ROLE,
  readNotifications,
  readRoles,
  setPersonRoles,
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
    vi.stubEnv("WEFT_VAULT_KEY", "bc".repeat(32));
    try {
      const directories = new Map<string, string>();
      const executor: PersonalExecutor = {
        loginOrigin: "https://example.test",
        async run(request, signal) {
          const { operation, directory, generation, limits } = request;
          expect(request.version).toBe(1);
          expect(signal.aborted).toBe(false);
          expect(limits.memoryMiB).toBeGreaterThan(0);
          if (operation === "connect") directories.set(directory, randomUUID());
          if (operation === "disconnect") directories.delete(directory);
          if (operation === "probe") {
            if (!generation || generation !== directories.get(directory))
              throw new Error("expired");
            return { answer: "OK", generation, token: "synthetic" };
          }
          return {
            state: directories.has(directory) ? "connected" : "available",
            generation: directories.get(directory),
          };
        },
      };
      const scope = { business, companyId: company, actor: owner };
      expect(await personalAccount(scope, "OpenAI", "status", {})).toEqual({
        state: "unavailable",
      });
      for (const login of [
        "https://other.example.test/login/1234567890123456",
        "https://example.test/login/1234567890123456?token=synthetic",
      ]) {
        expect(
          await personalAccount(scope, "OpenAI", "connect", {
            official: { ...executor, run: async () => ({ login }) },
          }),
        ).toEqual({ state: "failed" });
      }
      for (const provider of personalProviders) {
        const account = (
          actor: PersonActor,
          action: "status" | "connect" | "disconnect" | "probe",
        ) =>
          personalAccount({ business, companyId: company, actor }, provider, action, {
            official: executor,
          });
        expect(await account(owner, "connect")).toEqual({ state: "connected" });
        expect(await account(user, "status")).toEqual({ state: "available" });
        expect(await account(user, "probe")).toEqual({ state: "failed" });
        expect(await account({ ...user, id: owner.id }, "probe")).toEqual({ state: "failed" });
        expect(await account(user, "connect")).toEqual({ state: "connected" });
        expect(directories.size).toBe(2);
        expect(await account(owner, "disconnect")).toEqual({ state: "available" });
        expect(await account(owner, "probe")).toEqual({ state: "failed" });
        expect(await account(user, "probe")).toEqual({ state: "verified" });
        directories.clear();
        expect(await account(user, "probe")).toEqual({ state: "failed" });
      }
    } finally {
      vi.unstubAllEnvs();
    }
    const second = await actor(
      await createPerson(
        business,
        company,
        owner,
        { name: "Olivia", email: "second@example.test" },
        hash,
      ),
    );
    const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "owner");
    if (!role) throw new Error("Missing role");
    await setPersonRoles(business, company, owner, second.id, [role.id]);
    const bell = async (person: PersonActor) =>
      (await readNotifications(business, company, person)).rows.filter(
        (n) => n.kind === "ai_limit",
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
    expect(
      await configureAi(business, company, owner, {
        ...change,
        region: "US",
        provider: "example-us",
      }),
    ).toBe(false);
    expect(
      await configureAi(business, company, owner, { ...change, region: "US", acknowledged: true }),
    ).toBe(false);
    expect(await configureAi(business, company, owner, change)).toBe(true);
    expect(await configureAi(business, company, owner, change)).toBe(false);
    expect(await budget.reserve(randomUUID(), 1, "US", false)).toBe(false);
    const ids = [randomUUID(), randomUUID()];
    const admitted = await Promise.all(ids.map((id) => budget.reserve(id, 10, "EU", false)));
    expect(admitted.filter(Boolean)).toHaveLength(1);
    const id = ids[admitted.indexOf(true)];
    if (!id) throw new Error("Missing reservation");
    await Promise.all([checkAiBudget(jobs, company), checkAiBudget(jobs, company)]);
    expect(await bell(owner)).toEqual([
      { id: expect.any(String), createdAt: expect.any(String), kind: "ai_limit", read: false },
    ]);
    expect(await bell(second)).toHaveLength(1);
    expect(await bell(user)).toHaveLength(0);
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
        provider: "example-us",
        enabled: true,
        acknowledged: true,
      }),
    ).toBe(true);
    expect(await budget.reserve(randomUUID(), 1, "US", false, "other-us")).toBe(false);
    expect(await budget.reserve(id, 1, "US", false, "example-us")).toBe(false);
    expect(await budget.reserve(randomUUID(), 1, "US", true, "example-us")).toBe(false);
    await checkAiBudget(jobs, company);
    expect(await budget.reserve(randomUUID(), 4, "US", false, "example-us")).toBe(true);
    await checkAiBudget(jobs, company);
    expect((await read()).warning).toBe(false);
    const admin = await db.connect("admin");
    const audit = await admin.query(
      "select changed_by,changed_at,provider_id,acknowledged from weft.ai_changes where company_id=$1 and region='US'",
      [company],
    );
    expect(audit.rows).toEqual([
      {
        changed_by: owner.id,
        changed_at: expect.any(Date),
        provider_id: "example-us",
        acknowledged: true,
      },
    ]);
    await admin.query(
      "update weft.ai_budget set checked_at=clock_timestamp()-interval '6 hours' where company_id=$1",
      [company],
    );
    await checkAiBudget(jobs, company);
    expect((await read()).warning).toBe(true);
    expect(await bell(owner)).toHaveLength(1);
    expect(
      await configureAi(business, company, owner, {
        ...(await read()),
        ceiling: 12,
        acknowledged: true,
      }),
    ).toBe(true);
    expect(await budget.reserve(randomUUID(), 2, "US", false, "example-us")).toBe(true);
    await Promise.all([checkAiBudget(jobs, company), checkAiBudget(jobs, company)]);
    expect(await bell(owner)).toHaveLength(2);
    expect(await bell(second)).toHaveLength(2);
    expect(await bell(user)).toHaveLength(0);
    expect(
      (
        await admin.query(
          "select count(*)::int as n from weft.notifications where kind='ai_limit' and in_bell and not emailed",
        )
      ).rows,
    ).toEqual([{ n: 4 }]);
    await admin.query(
      "update weft.ai_reservations set period=date '2000-01-01' where company_id=$1",
      [company],
    );
    expect(await read()).toMatchObject({ spent: 0, held: 0, warning: false });
    // Move the prior month's event markers back as well. The same cap can alert again.
    await admin.query("update weft.ai_alerts set period=date '2000-01-01' where company_id=$1", [
      company,
    ]);
    await admin.query("update weft.ai_budget set checked_at=null where company_id=$1", [company]);
    expect(await budget.reserve(randomUUID(), 12, "US", false, "example-us")).toBe(true);
    await checkAiBudget(jobs, company);
    expect(await bell(owner)).toHaveLength(3);
  } finally {
    await db.drop();
  }
}, 30000);

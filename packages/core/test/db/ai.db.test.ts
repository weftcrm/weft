// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import * as adapter from "@weft/plugin-orbio";
import { expect, it, vi } from "vitest";
import { aiBudget, aiSettings, checkAiBudget, configureAi } from "../../src/ai/budget.ts";
import { routeAi } from "../../src/ai/router.ts";
import {
  cleanupPersonalAccounts,
  type PersonalExecutor,
  personalAccount,
} from "../../src/ai/personal.ts";
import {
  BUSINESS_ROLE,
  changeConnector,
  configureOrbio,
  createOwner,
  createPerson,
  deactivatePerson,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  ORBIO,
  orbioOptions,
  orbioSettings,
  type PersonActor,
  personalProviders,
  RUNTIME_ROLE,
  readNotifications,
  readRoles,
  requestOrbio,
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
        expect(await account(user, "probe")).toEqual({
          state: provider === "Claude" ? "verified" : "unavailable",
        });
        directories.clear();
        expect(await account(user, "probe")).toEqual({
          state: provider === "Claude" ? "failed" : "unavailable",
        });
      }
      await cleanupPersonalAccounts(jobs, company, { official: executor });
      const former = await actor(
        await createPerson(
          business,
          company,
          owner,
          { name: "Leo", email: "former@example.test" },
          hash,
        ),
      );
      const formerScope = { business, companyId: company, actor: former };
      for (const provider of personalProviders)
        expect(
          await personalAccount(formerScope, provider, "connect", { official: executor }),
        ).toEqual({ state: "connected" });
      await deactivatePerson(business, company, owner, former.id);
      expect(await personalAccount(formerScope, "Claude", "probe", { official: executor })).toEqual(
        { state: "failed" },
      );
      let failed = 0;
      await cleanupPersonalAccounts(jobs, company, {
        official: {
          ...executor,
          async run() {
            failed++;
            throw new Error("offline");
          },
        },
      });
      expect(failed).toBe(personalProviders.length);
      expect(directories.size).toBe(personalProviders.length);
      const admin = await db.connect("admin");
      await admin.query("update weft.ai_accounts set retry_at=now() where retry_at is not null");
      await cleanupPersonalAccounts(jobs, company, { official: executor });
      expect(directories.size).toBe(0);
      expect(await personalAccount(scope, "Claude", "connect", { official: executor })).toEqual({
        state: "connected",
      });
      vi.stubEnv("WEFT_VAULT_KEY", "ab".repeat(32));
      await cleanupPersonalAccounts(jobs, company, { official: executor });
      expect(directories.size).toBe(0);
      expect((await admin.query("select count(*)::int n from weft.ai_accounts")).rows[0].n).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    const scope = { business, companyId: company, actor: owner };
    const pair = { provider: "phala", id: "example/model", maxOutput: 42 } as const;
    const terms = orbioSettings.terms;
    vi.stubEnv("WEFT_VAULT_KEY", "ab".repeat(32));
    let listed = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(listed ? [pair] : [])),
    );
    const mock = vi
      .spyOn(adapter, "infer")
      .mockImplementation(async (_key, model, _prompt, authorize) => {
        expect(model).toEqual(pair);
        expect(await authorize()).toBe(true);
        return { text: "answer", usage: { promptTokens: 2, completionTokens: 1 } };
      });
    try {
      expect(await installOfficialPlugin(business, company, owner, ORBIO)).toMatchObject({
        answer: "installed",
      });
      const card = (
        await (await import("../../src/connectors/vault.ts")).listConnectors(scope)
      ).find((c) => c.plugin === ORBIO);
      if (!card) throw new Error("Missing card");
      expect(await changeConnector(scope, { ...card, token: "synthetic" })).toBe(true);
      const ref = (await orbioOptions(scope))?.ref;
      if (!ref) throw new Error("Missing reference");
      await expect(orbioOptions({ ...scope, actor: user })).rejects.toMatchObject({
        code: "42501",
      });
      const selection = { ...pair, accepted: true };
      expect(await configureOrbio(scope, ref, null, terms, { ...selection, accepted: false })).toBe(
        false,
      );
      expect(await configureOrbio(scope, ref, null, "obsolete", selection)).toBe(false);
      expect(await configureOrbio(scope, ref, null, terms, selection)).toBe(true);
      expect(await configureOrbio(scope, ref, null, terms, selection)).toBe(false);
      const revision = (await orbioOptions(scope))?.decision?.revision;
      if (!revision) throw new Error("Missing decision");
      const req = { prompt: "fixture", revision, health: false };
      await expect(
        requestOrbio(scope, { ...req, health: true, authorizeHealth: async () => true }),
      ).rejects.toThrow("ai_policy");
      expect(mock).not.toHaveBeenCalled();
      expect(await requestOrbio(scope, req)).toMatchObject({
        text: "answer",
        usage: { completionTokens: 1 },
      });
      expect((await orbioOptions(scope))?.decision?.usage).toEqual({ input: 2, output: 1 });
      expect((await aiSettings(business, company, owner)).spent).toBe(0);
      const gate = vi.spyOn(adapter, "verifiedForHealth").mockReturnValue(true);
      try {
        await expect(
          requestOrbio(scope, { ...req, health: true, authorizeHealth: async () => false }),
        ).rejects.toThrow("ai_policy");
        expect(mock).toHaveBeenCalledOnce();
        const consent = vi.fn(async () => true);
        expect(
          await requestOrbio(scope, { ...req, health: true, authorizeHealth: consent }),
        ).toMatchObject({ text: "answer" });
        expect(consent).toHaveBeenCalledTimes(2);
      } finally {
        gate.mockRestore();
      }
      listed = false;
      await expect(requestOrbio(scope, req)).rejects.toThrow("ai_policy");
      listed = true;
      await expect(requestOrbio(scope, req)).rejects.toThrow("ai_policy");
      const withdrawn = (await orbioOptions(scope))?.decision;
      expect(withdrawn?.provider).toBeNull();
      expect(await configureOrbio(scope, ref, withdrawn?.revision ?? null, terms, selection)).toBe(
        true,
      );
      const again = (await orbioOptions(scope))?.decision;
      expect(await configureOrbio(scope, ref, again?.revision ?? null, terms, null)).toBe(true);
      await expect(
        requestOrbio(scope, { ...req, revision: again?.revision ?? "" }),
      ).rejects.toThrow("ai_policy");
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      mock.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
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
    // Isolated server-only credit path. No resale, exchange rate or customer key.
    expect(
      await configureAi(business, company, owner, {
        ...(await read()),
        provider: "orbio",
        enabled: true,
        acknowledged: true,
        ceiling: 30,
      }),
    ).toBe(true);
    const send = vi.fn(async () => ({ value: "fixture", cost: 3 }));
    const metered = {
      payment: { kind: "credits", id: randomUUID(), maximum: 6, budget },
      health: false,
      selected: "US",
      selectedProvider: "orbio",
      acknowledged: true,
      provider: { id: "orbio", region: "US", send },
    } as const;
    const before = (await read()).spent;
    expect(await routeAi(metered)).toBe("fixture");
    await expect(routeAi(metered)).rejects.toThrow("ai_budget");
    expect(send).toHaveBeenCalledOnce();
    expect((await read()).spent).toBe(before + 3);
  } finally {
    await db.drop();
  }
}, 30000);

it("queues erasure before the next worker tick when a user or company disappears", async () => {
  const db = await createTestDatabase();
  try {
    const admin = await db.connect("admin"),
      company = randomUUID(),
      person = randomUUID();
    // Seed a bare tenant without the unrelated default roles, stages and grants.
    await admin.query("begin");
    await admin.query("set local session_replication_role=replica");
    await admin.query("insert into weft.companies(id,name) values($1,'Retired')", [company]);
    await admin.query("commit");
    await admin.query(
      "insert into weft_auth.users(id,name,email,created_at,updated_at) values($1,'Test','removed@example.test',now(),now())",
      [person],
    );
    await admin.query(
      "insert into weft.ai_accounts(company_id,person,provider,key_id,directory) values($1,$2,'Claude',repeat('a',32),repeat('a',64)),($1,$3,'Grok',repeat('b',32),repeat('b',64))",
      [company, person, randomUUID()],
    );
    const queued = async () =>
      (await admin.query("select count(*)::int n from weft.ai_accounts where retry_at is not null"))
        .rows[0].n;
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    await admin.query("delete from weft_auth.users where id=$1", [person]);
    expect(await queued()).toBe(1);
    await admin.query("delete from weft.companies where id=$1", [company]);
    expect(await queued()).toBe(2);
    await cleanupPersonalAccounts(db.pool(JOBS_ROLE), company, {
      official: { loginOrigin: "https://example.test", run: async () => ({ state: "available" }) },
    });
    expect(await queued()).toBe(0);
  } finally {
    await db.drop();
  }
}, 30000);

it("leases and acknowledges only the current company's queued personal directories", async () => {
  const db = await createTestDatabase();
  try {
    const admin = await db.connect("admin"),
      jobs = db.pool(JOBS_ROLE);
    const a = randomUUID(),
      b = randomUUID(),
      person = randomUUID();
    // The queue outlives tenant deletion. Two retired tenants can share a worker.
    const { rows } = await admin.query(
      "insert into weft.ai_accounts(company_id,person,provider,key_id,directory,retry_at) values($1,$3,'Claude',repeat('a',32),repeat('a',64),now()),($2,$3,'Claude',repeat('b',32),repeat('b',64),now()) returning company_id,id",
      [a, b, person],
    );
    const other = rows.find((row) => row.company_id === b).id;
    await withCompany(jobs, a, (client) =>
      client.query("select * from weft.ai_cleanup(null,$1)", [other]),
    );
    const sent: string[] = [];
    const official: PersonalExecutor = {
      loginOrigin: "https://example.test",
      async run(request) {
        sent.push(request.directory);
        return { state: "available" };
      },
    };
    await cleanupPersonalAccounts(jobs, a, { official });
    expect(sent).toEqual(["a".repeat(64)]);
    expect(
      (await admin.query("select id,company_id,retry_at<=now() as due from weft.ai_accounts")).rows,
    ).toEqual([{ id: other, company_id: b, due: true }]);
    await cleanupPersonalAccounts(jobs, b, { official });
    expect(sent).toEqual(["a".repeat(64), "b".repeat(64)]);
  } finally {
    await db.drop();
  }
}, 30000);

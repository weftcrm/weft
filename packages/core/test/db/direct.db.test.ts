// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as health from "../../src/ai/health.ts";
import { vaultKeys } from "../../src/connectors/vault.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  activateDirect,
  availableDirect,
  BUSINESS_ROLE,
  connectDirect,
  createOwner,
  createPerson,
  directSettings,
  directTotals,
  healthDirect,
  issueInstallCode,
  type PersonActor,
  questionDirect,
  RUNTIME_ROLE,
  readRoles,
  removeDirect,
  setPersonRoles,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";
import { seal } from "../../src/two-factor.ts";

const scenarios = [
  "binds paid calls to a tested destination, role and single operation",
  "recovers expired slots and verifies late receipts",
  "preserves live access through failed and concurrent probes",
  "closes unreadable credentials and blocks dispatch after the deadline",
] as const;

it.each(scenarios)("%s", runDirectCase, 30000);

async function runDirectCase(scenario: (typeof scenarios)[number]) {
  const db = await createTestDatabase();
  try {
    const runtime = db.pool(RUNTIME_ROLE),
      business = db.pool(BUSINESS_ROLE);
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
      const scope = { business, companyId: company, actor: owner };
      const staff = { ...scope, actor: user };
      const key = "synthetic-secret";
      const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
      if (!role) throw Error("fixture");
      const send = vi.fn(async (_url: string, options: RequestInit) =>
        Response.json(
          options.body
            ? {
                choices: [{ finish_reason: "stop", message: { content: "OK" } }],
                usage: { prompt_tokens: 2, completion_tokens: 1 },
              }
            : { data: [{ id: "fixture" }] },
        ),
      );
      vi.stubGlobal("fetch", send);
      expect(await connectDirect(scope, null, "google", key, false)).toBe(false);
      await expect(connectDirect(staff, null, "openai", key, false)).rejects.toMatchObject({
        code: "42501",
      });
      expect(await connectDirect(scope, null, "openai", key, false)).toBe(true);
      const pending = await directSettings(scope);
      if (!pending) throw Error("pending");
      expect(JSON.stringify(pending)).not.toContain(key);
      const question = {
        question: "hello",
        context: [],
        signal: new AbortController().signal,
        maxOutputBytes: 16,
        authorize: async () => true,
      };
      const call = { requestId: randomUUID(), revision: pending.revision };
      await expect(questionDirect(scope, call, question)).rejects.toThrow("ai_policy");
      expect(send).not.toHaveBeenCalled();
      const config = { model: "fixture", limit: 32, roles: [role.id], health: false };
      expect(await activateDirect(scope, pending.revision, config)).toBe(true);
      expect(send.mock.calls[1]?.[1].body).toContain("Reply with OK.");
      expect(await activateDirect(scope, pending.revision, config).catch(() => false)).toBe(false);
      const active = await directSettings(scope);
      if (!active?.active) throw Error("active");
      expect(active.usage?.input).toBe(2);
      call.revision = active.revision;
      await expect(questionDirect(staff, call, question)).rejects.toThrow("ai_policy");
      await setPersonRoles(business, company, owner, user.id, [role.id]);
      const sql = async (
        op: string,
        revision: string | null,
        request: string | null = null,
        payload?: unknown,
        cipher?: Buffer,
      ) =>
        asViewer(
          business,
          company,
          op === "save" ? owner : user,
          async (c) =>
            (
              await c.query("select weft.direct_ai($1,$2,$3,$4,$5) value", [
                op,
                revision,
                request,
                payload,
                cipher,
              ])
            ).rows[0].value,
        );
      if (scenario === "recovers expired slots and verifies late receipts") {
        const admin = await db.connect("admin");
        const first = randomUUID(),
          second = randomUUID();
        const claim = (id: string) => sql("claim", active.revision, id);
        const firstSlot = await claim(first),
          secondSlot = await claim(second);
        expect(await claim(randomUUID())).toEqual({ busy: true });
        const next = { ...config, limit: 64 };
        await expect(activateDirect(scope, active.revision, next)).rejects.toThrow("ai_busy");
        expect(await directSettings(scope)).toEqual(active);
        expect(await availableDirect(staff)).toMatchObject({
          revision: active.revision,
          limit: 32,
        });
        // Simulate process loss without waiting six minutes. Check the original lease as well.
        const lease = await admin.query(
          "select extract(epoch from lease_until-clock_timestamp())::int seconds from weft.direct_calls where company_id=$1 and request_id=$2",
          [company, first],
        );
        expect(lease.rows[0].seconds).toBeGreaterThan(330);
        expect(lease.rows[0].seconds).toBeLessThanOrEqual(360);
        await admin.query(
          "update weft.direct_calls set lease_until=clock_timestamp()-interval '1 second' where company_id=$1 and request_id=$2",
          [company, first],
        );
        expect(await claim(first)).toBeNull();
        const third = randomUUID();
        const thirdSlot = await claim(third);
        expect(thirdSlot.receipt).toBeTruthy();
        const finish = (receipt: string, usage: object = {}) =>
          sql("finish", active.revision, first, { receipt, ...usage });
        expect(await finish(secondSlot.receipt)).toBe(false);
        for (const field of ["input", "output", "ticks"])
          expect(await finish(firstSlot.receipt, { [field]: -5 })).toBe(false);
        expect(await finish(firstSlot.receipt, { input: 7, output: 4 })).toBe(true);
        expect(await finish(firstSlot.receipt)).toBe(false);
        expect((await directSettings(scope))?.usage).toEqual({
          input: 9,
          output: 5,
          ticks: null,
        });
        expect(await sql("finish", active.revision, second, { receipt: secondSlot.receipt })).toBe(
          true,
        );
        expect(await sql("finish", active.revision, third, { receipt: thirdSlot.receipt })).toBe(
          true,
        );
        expect(await claim(first)).toBeNull();
        return;
      }
      if (scenario === "preserves live access through failed and concurrent probes") {
        const next = { ...config, limit: 64 };
        const probe = () => activateDirect(scope, active.revision, next);
        const catalog = () => Response.json({ data: [{ id: "fixture" }] });
        expect(await connectDirect(scope, active.revision, "openai", key, false)).toBe(false);
        expect(await activateDirect(scope, active.revision, { ...next, roles: [] })).toBe(false);
        for (const response of [new Response(null, { status: 503 }), Response.json({})]) {
          send.mockResolvedValueOnce(catalog()).mockResolvedValueOnce(response);
          await expect(probe()).rejects.toThrow(response.ok ? "ai_unexpected" : "ai_unavailable");
          expect(await directSettings(scope)).toEqual(active);
          expect(await availableDirect(staff)).toMatchObject({
            revision: active.revision,
            limit: 32,
          });
        }
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let started = false;
        send.mockResolvedValueOnce(catalog()).mockImplementationOnce(async () => {
          started = true;
          await gate;
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "OK" } }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          });
        });
        const result = probe();
        try {
          await vi.waitFor(() => expect(started).toBe(true));
          expect(await directSettings(scope)).toEqual(active);
          await expect(probe()).rejects.toThrow("ai_busy");
          await expect(questionDirect(staff, call, question)).resolves.toBe("OK");
        } finally {
          release();
          await result;
        }
        expect(await result).toBe(true);
        expect(await availableDirect(staff)).toMatchObject({ limit: 64 });
        expect((await directSettings(scope))?.usage).toEqual({
          input: 5,
          output: 2,
          ticks: null,
        });
        // Run one action just before the first query of a given direct_ai operation.
        const before = (op: string, action: () => Promise<unknown>) => {
          let armed = true;
          const pool = new Proxy(business, {
            get(target, prop) {
              if (prop !== "connect") {
                const value = Reflect.get(target, prop, target);
                return typeof value === "function" ? value.bind(target) : value;
              }
              return async () => {
                const client = await target.connect();
                const query = client.query;
                const release = client.release;
                client.query = (async (...args: unknown[]) => {
                  const [text, values] = args as [unknown, unknown[] | undefined];
                  if (armed && String(text).includes("weft.direct_ai(") && values?.[0] === op) {
                    armed = false;
                    await action();
                  }
                  return (query as (...a: unknown[]) => unknown).apply(client, args);
                }) as typeof query;
                client.release = ((...args: Parameters<typeof release>) => {
                  client.query = query;
                  client.release = release;
                  return release.apply(client, args);
                }) as typeof release;
                return client;
              };
            },
          });
          return { ...scope, business: pool };
        };
        const admin = await db.connect("admin");
        try {
          // A settlement that fails after a successful paid probe keeps the
          // previous settings in force, as the refusal tells the owner.
          const live = await directSettings(scope);
          if (!live) throw Error("live");
          send.mockClear();
          const sabotaged = before("finish", () =>
            admin.query("update weft.direct_calls set receipt=gen_random_uuid() where probe"),
          );
          await expect(
            activateDirect(sabotaged, live.revision, { ...next, limit: 128 }),
          ).rejects.toThrow("ai_policy");
          expect(send).toHaveBeenCalledTimes(2);
          expect(await directSettings(scope)).toEqual(live);
          expect(await availableDirect(staff)).toMatchObject({ limit: 64 });
          // Removing the key inside the probe's last check before transport sends nothing.
          await admin.query("update weft.direct_calls set lease_until=null");
          send.mockClear();
          const removing = before("read", () => removeDirect(scope, live.revision));
          await expect(
            activateDirect(removing, live.revision, { ...next, limit: 256 }),
          ).rejects.toThrow("ai_policy");
          expect(send.mock.calls.filter(([, init]) => init.body)).toHaveLength(0);
          expect(await directSettings(scope)).toBeNull();
        } finally {
          await admin.end();
        }
        return;
      }
      if (scenario === "closes unreadable credentials and blocks dispatch after the deadline") {
        send.mockClear();
        vi.stubEnv("WEFT_VAULT_KEY", "ab".repeat(32));
        for (let i = 0; i < 3; i++)
          await expect(
            questionDirect(staff, { ...call, requestId: randomUUID() }, question),
          ).rejects.toThrow("ai_policy");
        vi.stubEnv("WEFT_VAULT_KEY", "bc".repeat(32));
        // Native AbortSignal.timeout uses an internal clock. Replace it with a controlled timer.
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), ms);
          return controller.signal;
        });
        let checks = 0;
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const authorize = async () => {
            if (++checks === 2) await vi.advanceTimersByTimeAsync(300001);
            return true;
          };
          await expect(questionDirect(staff, call, { ...question, authorize })).rejects.toThrow();
          expect(checks).toBe(2);
          expect(timeout).toHaveBeenCalledWith(300000);
          expect(send).not.toHaveBeenCalled();
        } finally {
          timeout.mockRestore();
          vi.useRealTimers();
        }
        return;
      }
      expect(await availableDirect(staff)).toEqual({
        id: "openai",
        revision: active.revision,
        model: "fixture",
        limit: 32,
        health: false,
      });
      await expect(
        healthDirect(
          staff,
          { ...call, requestId: randomUUID() },
          { installation: randomUUID(), action: "test", people: [] },
          question.signal,
        ),
      ).rejects.toThrow("ai_policy");
      const results = await Promise.allSettled([
        questionDirect(staff, call, question),
        questionDirect(staff, call, question),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await setPersonRoles(business, company, owner, user.id, []);
      expect(await availableDirect(staff)).toBeNull();
      await expect(
        questionDirect(staff, { ...call, requestId: randomUUID() }, question),
      ).rejects.toThrow("ai_policy");
      await expect(
        healthDirect(
          scope,
          { ...call, requestId: randomUUID() },
          { installation: randomUUID(), action: "test", people: [] },
          question.signal,
        ),
      ).rejects.toThrow("ai_policy");
      expect(send).toHaveBeenCalledTimes(3);
      await setPersonRoles(business, company, owner, user.id, [role.id]);
      expect(await sql("use", active.revision)).toBe(true);
      const operation = randomUUID();
      const { receipt } = await sql("claim", active.revision, operation);
      expect(await sql("finish", active.revision, operation, { receipt })).toBe(true);
      expect(
        await sql("finish", active.revision, operation, { receipt, input: 1, output: 1 }),
      ).toBe(false);
      const ask = (authorize = question.authorize) =>
        questionDirect(staff, { ...call, requestId: randomUUID() }, { ...question, authorize });
      let checks = 0;
      send.mockClear();
      await expect(
        ask(async () => {
          if (++checks === 2) await setPersonRoles(business, company, owner, user.id, []);
          return true;
        }),
      ).rejects.toThrow("ai_policy");
      expect(send).not.toHaveBeenCalled();
      await setPersonRoles(business, company, owner, user.id, [role.id]);
      checks = 0;
      await expect(ask(async () => ++checks !== 3)).rejects.toThrow("ai_policy");
      expect(send).toHaveBeenCalledOnce();
      const reply = (content: string, reason = "stop") =>
        Response.json({
          choices: [{ finish_reason: reason, message: { content } }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        });
      for (const response of [reply(key), reply("cut", "length")]) {
        send.mockResolvedValueOnce(response);
        await expect(ask()).rejects.toThrow();
      }
      expect((await directSettings(scope))?.usage?.input).toBe(10);
      const held: string[] = [];
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = async (url: string) => {
        held.push(url);
        await gate;
        return reply("done");
      };
      send.mockImplementationOnce(hold).mockImplementationOnce(hold);
      const inflight = [ask(), ask()];
      try {
        await vi.waitFor(() => expect(held).toHaveLength(2), { timeout: 5000 });
        await expect(ask()).rejects.toThrow("ai_busy");
      } finally {
        release();
        await Promise.all(inflight);
      }
      const abort = new AbortController();
      let transport: AbortSignal | null | undefined;
      send.mockImplementationOnce(async (_, init) => {
        transport = init.signal;
        return new Promise<Response>((_, reject) =>
          init.signal?.addEventListener("abort", () => reject(Error("cancelled"))),
        );
      });
      const cancelled = questionDirect(
        staff,
        { ...call, requestId: randomUUID() },
        { ...question, signal: abort.signal },
      );
      await vi.waitFor(() => expect(transport).toBeTruthy());
      abort.abort();
      await expect(cancelled).rejects.toThrow();
      expect(transport?.aborted).toBe(true);
      send.mockImplementationOnce(async () => {
        await removeDirect(scope, active.revision);
        return reply("discard");
      });
      await expect(ask()).rejects.toThrow("ai_policy");
      expect(await directTotals(scope)).toMatchObject([
        { revision: active.revision, input: 16, output: 8 },
      ]);
      send.mockClear();
      for (const id of ["openaiUS", "mistralUS", "anthropic", "google", "xai"] as const) {
        expect(await connectDirect(scope, null, id, key, true)).toBe(true);
        const revision = (await directSettings(scope))?.revision ?? "";
        expect(await activateDirect(scope, revision, { ...config, health: true })).toBe(false);
        expect(send).not.toHaveBeenCalled();
        await removeDirect(scope, revision);
      }
      // Even a correctly sealed but inconsistent legacy row must fail before reading evidence.
      const bad = {
        ...config,
        revision: randomUUID(),
        id: "openaiUS",
        health: true,
        active: true,
        acknowledged: true,
      };
      const aad = JSON.stringify([
        "direct",
        company,
        bad.id,
        bad.revision,
        bad.model,
        bad.limit,
        bad.roles,
        true,
        true,
        true,
      ]);
      expect(await sql("save", null, null, bad, seal(vaultKeys().key, Buffer.from(key), aad))).toBe(
        true,
      );
      const schema = vi.spyOn(health, "healthPrompt").mockResolvedValue("validated");
      try {
        await expect(
          healthDirect(
            staff,
            { revision: bad.revision, requestId: randomUUID() },
            { installation: randomUUID(), action: "describe", people: [] },
            question.signal,
          ),
        ).rejects.toThrow("ai_policy");
        expect(schema).not.toHaveBeenCalled();
      } finally {
        schema.mockRestore();
      }
      await removeDirect(scope, bad.revision);
      for (const text of [null, " ", "OK.", "Ok", "reachable"]) {
        await connectDirect(scope, null, "openai", key, false);
        const revision = (await directSettings(scope))?.revision ?? "";
        send
          .mockResolvedValueOnce(Response.json({ data: [{ id: "fixture" }] }))
          .mockResolvedValueOnce(text === null ? new Response(null, { status: 503 }) : reply(text));
        const result = activateDirect(scope, revision, config);
        if (text?.trim()) expect(await result).toBe(true);
        else
          await expect(result).rejects.toThrow(text === null ? "ai_unavailable" : "ai_unexpected");
        const state = await directSettings(scope);
        expect(state?.active).toBe(!!text?.trim());
        await removeDirect(scope, state?.revision ?? "");
      }

      expect(await directSettings(scope)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  } finally {
    await db.drop();
  }
}

// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  activateDirect,
  availableDirect,
  BUSINESS_ROLE,
  connectDirect,
  createOwner,
  createPerson,
  directSettings,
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

it("binds paid calls to a tested destination, role and single operation", async () => {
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
      expect(await removeDirect(scope, active.revision)).toBe(true);
      expect(await directSettings(scope)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  } finally {
    await db.drop();
  }
}, 30000);

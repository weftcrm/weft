// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import * as adapter from "@weft/plugin-orbio";
import { expect, it, vi } from "vitest";
import { aiBudget, aiSettings, checkAiBudget, configureAi } from "../../src/ai/budget.ts";
import { healthPrompt } from "../../src/ai/health.ts";
import {
  askPersonalHealth,
  cleanupPersonalAccounts,
  type PersonalExecutor,
  personalAccount,
  personalQuestion,
  personalSettingsQuestion,
} from "../../src/ai/personal.ts";
import { questionPrompt, settingsQuestionPrompt } from "../../src/ai/question.ts";
import { routeAi } from "../../src/ai/router.ts";
import {
  activateDirect,
  BUSINESS_ROLE,
  changeConnector,
  changePlugin,
  configureOrbio,
  configureSurplus,
  connectDirect,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  directSettings,
  healthDirect,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  mergeContacts,
  ORBIO,
  orbioOptions,
  orbioSettings,
  type PersonActor,
  personalProviders,
  RUNTIME_ROLE,
  readNotifications,
  readRoles,
  removeDirect,
  requestOrbio,
  requestSurplus,
  SURPLUS,
  setPersonRoles,
  setPersonSites,
  surplusOptions,
  surplusTerms,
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
      const generation = "a".repeat(32);
      let enabled = true,
        current = true,
        delivered = true,
        sent = 0;
      const ask = {
        question: "fixture question",
        context: [{ kind: "note" as const, text: "fixture context" }],
        maxOutputBytes: 16,
        signal: new AbortController().signal,
        authorize: async () => current,
      };
      const installation = {
        official: {
          ...executor,
          async run(req, signal) {
            expect(directories.has(req.directory)).toBe(true);
            if (req.operation === "status")
              return { state: "connected", generation, questions: enabled };
            if (req.operation !== "ask") throw Error();
            sent++;
            expect(signal.aborted).toBe(false);
            expect(req.version).toBe(2);
            expect(req.generation).toBe(generation);
            expect(req.person).toMatch(/^[a-f0-9]{64}$/);
            expect(req.maxOutputBytes).toBe(16);
            expect(JSON.parse(req.prompt)).toMatchObject({
              question: ask.question,
              context: [{ text: "fixture context" }],
            });
            return {
              state: "answered",
              generation: delivered ? generation : "b".repeat(32),
              answer: "private answer",
            };
          },
        } satisfies PersonalExecutor,
      };
      const adapter = personalQuestion(scope, "Claude", installation);
      expect(await adapter(ask)).toBe("private answer");
      enabled = false;
      await expect(adapter(ask)).rejects.toThrow("ai_policy");
      enabled = true;
      await expect(
        personalQuestion({ ...scope, actor: user }, "Claude", installation)(ask),
      ).rejects.toThrow();
      await expect(
        personalQuestion(
          { ...scope, actor: { ...user, id: owner.id } },
          "Claude",
          installation,
        )(ask),
      ).rejects.toThrow();
      await expect(adapter({ ...ask, signal: AbortSignal.abort() })).rejects.toThrow();
      // A mistaken positive capability must not enable a statically disabled program.
      await personalAccount(scope, "Gemini", "connect", { official: executor });
      expect(await personalAccount(scope, "Gemini", "status", installation)).toEqual({
        state: "connected",
      });
      await expect(personalQuestion(scope, "Gemini", installation)(ask)).rejects.toThrow(
        "ai_policy",
      );
      expect(sent).toBe(1);
      await personalAccount(scope, "Gemini", "disconnect", { official: executor });

      // The Settings test question sends only the typed text: no context field.
      const settingsPrompts: string[] = [];
      const settings = personalSettingsQuestion(scope, "Claude", {
        official: {
          ...executor,
          async run(req, signal) {
            if (req.operation !== "ask") return installation.official.run(req, signal);
            settingsPrompts.push(req.prompt);
            return { state: "answered", generation, answer: "settings answer" };
          },
        } satisfies PersonalExecutor,
      });
      expect(await settings({ ...ask, context: [] })).toBe("settings answer");
      expect(Object.keys(JSON.parse(settingsPrompts[0] ?? "{}")).sort()).toEqual([
        "instruction",
        "question",
      ]);
      await expect(settings(ask)).rejects.toThrow("ai_policy");
      expect(settingsPrompts).toHaveLength(1);
      // The size limit holds on the Settings prompt itself: a question that fits the
      // record prompt but not the longer Settings instruction never leaves Weft.
      const fits = 65536 - Buffer.byteLength(questionPrompt({ question: "", context: [] }));
      const long = "a".repeat(fits);
      expect(Buffer.byteLength(questionPrompt({ question: long, context: [] }))).toBe(65536);
      expect(Buffer.byteLength(settingsQuestionPrompt({ question: long }))).toBeGreaterThan(65536);
      await expect(settings({ ...ask, question: long, context: [] })).rejects.toThrow("ai_policy");
      expect(settingsPrompts).toHaveLength(1);
      // Only the listed keys reach the Settings question; anything else is refused.
      await expect(
        settings({ ...ask, question: "Riga?", context: [], extra: "x" } as never),
      ).rejects.toThrow("ai_policy");
      expect(settingsPrompts).toHaveLength(1);

      // A stored profile that no longer signs in reads as expired, only on status
      // and only where the person has a stored connection.
      const signedOut = {
        official: { ...executor, run: async () => ({ state: "available", expired: true }) },
      };
      expect(await personalAccount(scope, "Claude", "status", signedOut)).toEqual({
        state: "expired",
      });
      expect(await personalAccount(scope, "OpenAI", "status", signedOut)).toEqual({
        state: "available",
      });

      // The "only confirm the code" flag (printed by Grok) passes beside the device
      // code, as a boolean only. Core does not depend on the provider for it, so the
      // existing Claude row is reused and no account row is added.
      for (const [confirm, expected] of [
        [true, { confirm: true }],
        [false, {}],
        ["yes", {}],
      ] as const) {
        let step = 0;
        const device = {
          official: {
            ...executor,
            run: async () =>
              step++ === 0
                ? { login: "https://example.test/login/1234567890123456" }
                : {
                    address: "https://claude.ai/device",
                    device: "ABCD-EFGH",
                    manual: false,
                    confirm,
                  },
          },
        };
        expect(await personalAccount(scope, "Claude", "connect", device)).toEqual({
          state: "available",
          challenge: { address: "https://claude.ai/device", device: "ABCD-EFGH", ...expected },
        });
      }

      // Keep caller permission and the executor generation valid. Only Weft knows
      // the directory changed while status or the answer was in flight.
      for (const rotateAt of ["status", "ask"] as const) {
        const operations: string[] = [];
        const rotating = personalQuestion(scope, "Claude", {
          official: {
            ...executor,
            async run(req) {
              operations.push(req.operation);
              if (req.operation === rotateAt) {
                await personalAccount(scope, "Claude", "disconnect", { official: executor });
                await personalAccount(scope, "Claude", "connect", { official: executor });
              }
              return req.operation === "status"
                ? { state: "connected", generation, questions: true }
                : { state: "answered", generation, answer: "stale" };
            },
          },
        });
        // A reply withheld after the question left is "sent, no usable answer".
        await expect(rotating(ask)).rejects.toThrow(
          rotateAt === "status" ? "ai_policy" : "ai_unanswered",
        );
        expect(operations).toEqual(rotateAt === "status" ? ["status"] : ["status", "ask"]);
      }
      // A late refusal cannot undo a send. Check transport order and count as well as the result.
      for (const revokeAt of ["status", "ask"] as const) {
        const events: string[] = [];
        current = true;
        const revoke = personalQuestion(scope, "Claude", {
          official: {
            ...executor,
            async run(req, signal) {
              events.push(req.operation);
              if (req.operation === revokeAt) current = false;
              return installation.official.run(req, signal);
            },
          },
        });
        await expect(
          revoke({
            ...ask,
            authorize: async () => {
              events.push("authorize");
              return current;
            },
          }),
        ).rejects.toThrow(revokeAt === "status" ? "ai_policy" : "ai_unanswered");
        expect(events).toEqual(
          revokeAt === "status"
            ? ["authorize", "status", "authorize"]
            : ["authorize", "status", "authorize", "ask", "authorize"],
        );
        expect(sent).toBe(revokeAt === "status" ? 1 : 2);
      }
      current = true;
      // The executor's explicit "unanswered" reaches the caller as such.
      let why: string | undefined;
      const silent = personalQuestion(scope, "Claude", {
        official: {
          ...executor,
          async run(req, signal) {
            if (req.operation !== "ask") return installation.official.run(req, signal);
            sent++;
            return { state: "unanswered", reason: why };
          },
        },
      });
      // Only a reason of the closed list passes. Any other text is dropped.
      for (const [reason, cause] of [
        [undefined, undefined],
        ["usage", "usage"],
        ["server", "server"],
        ["text of a program", undefined],
        ["constructor", undefined],
      ]) {
        why = reason;
        await expect(silent(ask)).rejects.toMatchObject({ message: "ai_unanswered", cause });
        sent--;
      }
      // The ordinary path must not silently project away a health classification.
      for (const marked of [
        { ...ask, health: true },
        { ...ask, context: [{ kind: "note" as const, label: "health", text: "fixture context" }] },
        { ...ask, context: [{ kind: "health", text: "fixture context" }] } as never,
      ]) {
        await expect(adapter(marked)).rejects.toThrow("ai_policy");
        expect(sent).toBe(2);
      }
      // Abort after dispatch. The executor observes the signal but refuses to settle until released.
      const controller = new AbortController();
      let release = () => {};
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const calls: string[] = [];
      const stubborn = personalQuestion(scope, "Claude", {
        official: {
          ...executor,
          async run(req, signal) {
            calls.push(req.operation);
            if (req.operation === "status") return installation.official.run(req, signal);
            signal.addEventListener("abort", () => calls.push("cancel"), { once: true });
            controller.abort(new DOMException("deadline", "TimeoutError"));
            await blocked;
            calls.push("late");
            return { state: "answered", generation, answer: "late" };
          },
        },
      });
      try {
        await expect(stubborn({ ...ask, signal: controller.signal })).rejects.toThrow(
          "ai_uncertain",
        );
        expect(calls).toEqual(["status", "ask", "cancel"]);
      } finally {
        release();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(calls).toEqual(["status", "ask", "cancel", "late"]);
      const deadline = personalQuestion(scope, "Claude", {
        official: {
          ...executor,
          async run(req, signal) {
            calls.push(req.operation);
            if (req.operation === "status") return installation.official.run(req, signal);
            return { state: "uncertain" };
          },
        },
      });
      await expect(deadline(ask)).rejects.toThrow("ai_uncertain");
      expect(calls.slice(4)).toEqual(["status", "ask"]);
      const expiry = new AbortController();
      let authorizations = 0;
      const beforeExpiry = sent;
      await expect(
        adapter({
          ...ask,
          signal: expiry.signal,
          authorize: async () => {
            if (++authorizations === 3) expiry.abort(new DOMException("deadline", "TimeoutError"));
            return true;
          },
        }),
      ).rejects.toThrow("ai_uncertain");
      expect(sent - beforeExpiry).toBe(1);
      delivered = false;
      await expect(adapter(ask)).rejects.toThrow();
      delivered = true;
      const siteId = await createSite(business, company, owner, "Test site");
      const subject = await createContact(business, company, owner, {
        kind: "person",
        name: "Example",
        siteId,
        source: "walk_in",
      });
      const health = (id: string, reader: () => Promise<string | null>) =>
        askPersonalHealth(scope, "Claude", ask, [id], reader, installation);
      const visible = async () => "fixture context";
      expect(await health(subject, visible)).toBe("private answer");
      await expect(health(randomUUID(), visible)).rejects.toThrow();
      let count = 0;
      await expect(health(subject, async () => (++count < 4 ? visible() : null))).rejects.toThrow();
      expect(sent).toBe(5);
      count = 0;
      await expect(
        health(subject, async () => (++count < 5 ? visible() : "changed")),
      ).rejects.toThrow();
      expect(sent).toBe(6);
      current = false;
      await expect(health(subject, visible)).rejects.toThrow();
      expect(sent).toBe(6);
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
      const req = { prompt: "fixture", revision, health: false } as const;
      await expect(requestOrbio(scope, { ...req, revision: randomUUID() })).rejects.toThrow(
        "ai_policy",
      );
      expect(mock).not.toHaveBeenCalled();
      expect(await requestOrbio(scope, req)).toMatchObject({
        text: "answer",
        usage: { completionTokens: 1 },
      });
      expect((await orbioOptions(scope))?.decision?.usage).toEqual({ input: 2, output: 1 });
      expect((await aiSettings(business, company, owner)).spent).toBe(0);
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
      expect(mock).toHaveBeenCalledOnce();
    } finally {
      mock.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
    vi.stubEnv("WEFT_VAULT_KEY", "ab".repeat(32));
    try {
      expect(await installOfficialPlugin(business, company, owner, SURPLUS)).toMatchObject({
        answer: "installed",
      });
      const card = (
        await (await import("../../src/connectors/vault.ts")).listConnectors(scope)
      ).find((c) => c.plugin === SURPLUS);
      if (!card) throw Error("missing card");
      expect(await changeConnector(scope, { ...card, token: "inf_fixture" })).toBe(true);
      const ref = (await surplusOptions(scope))?.ref;
      if (!ref) throw Error("missing reference");
      await expect(surplusOptions({ ...scope, actor: user })).rejects.toMatchObject({
        code: "42501",
      });
      const selection = {
        id: "example",
        provider: "sample",
        input: 1,
        output: 2,
        limit: 2200,
        budget: true,
        pin: true,
        fallback: true,
        accept: true,
      };
      const sent: string[] = [];
      let duringResponse: (() => Promise<void>) | undefined;
      let duringPrices: (() => Promise<void>) | undefined;
      let skew = 0;
      let provider = "sample",
        price = 1;
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/prices")) await duringPrices?.();
        if (url.endsWith("/prices"))
          return Response.json({
            updated_at: new Date(Date.now() + skew).toISOString(),
            models: [
              {
                model: "example",
                providers: [{ provider: "sample", pricing: { input: price, output: 2 } }],
              },
            ],
          });
        const body = JSON.parse(String(init.body));
        sent.push(body.messages[0].content);
        await duringResponse?.();
        return Response.json(
          { model: "example", choices: [{ message: { content: "OK" } }] },
          { headers: { "x-si-provider-family": provider, "x-si-served-by": "marketplace" } },
        );
      });
      const revision = async () => (await surplusOptions(scope))?.revision ?? null;
      const enable = async () =>
        configureSurplus(scope, ref, await revision(), surplusTerms, selection);
      for (const check of ["accept", "budget", "pin", "fallback"]) {
        expect(
          await configureSurplus(scope, ref, null, surplusTerms, { ...selection, [check]: false }),
        ).toBe(false);
      }
      expect(await configureSurplus(scope, ref, null, "old", selection)).toBe(false);
      expect(sent).toEqual([]);
      expect(await enable()).toBe(true);
      expect(sent).toEqual(["Reply OK."]);
      const req = {
        revision: (await revision()) ?? "",
        health: false as const,
        prompt: "Synthetic",
      };

      await expect(requestSurplus(scope, { ...req, prompt: "x".repeat(500) })).rejects.toThrow(
        "ai_budget",
      );
      for (skew of [-400000, 90000]) {
        await expect(requestSurplus(scope, req)).rejects.toThrow("ai_unavailable");
        expect(await revision()).toBe(req.revision);
      }
      skew = 0;
      expect(await requestSurplus(scope, req)).toMatchObject({ text: "OK" });
      expect(sent).toEqual(["Reply OK.", "Synthetic"]);
      const delegated = { ...scope, recordAi: true };
      const question = { ...req, prompt: "Delegated" };
      expect(await requestSurplus(delegated, question)).toMatchObject({ text: "OK" });
      provider = "other";
      await expect(requestSurplus(delegated, question)).rejects.toThrow("ai_suspended");
      await expect(requestSurplus(delegated, question)).rejects.toThrow("ai_policy");
      expect((await readNotifications(business, company, owner)).rows).toContainEqual(
        expect.objectContaining({ kind: "ai_suspended", expected: "sample", received: "other" }),
      );
      provider = "sample";
      expect(await enable()).toBe(true);
      req.revision = (await revision()) ?? "";
      provider = "other";
      await expect(requestSurplus(scope, req)).rejects.toThrow("ai_suspended");
      await expect(requestSurplus(scope, req)).rejects.toThrow("ai_policy");
      expect((await readNotifications(business, company, owner)).rows).toContainEqual(
        expect.objectContaining({ kind: "ai_suspended", expected: "sample", received: "other" }),
      );
      expect(await enable()).toBe(false);
      expect((await surplusOptions(scope))?.state?.status).toBe("suspended");
      provider = "sample";
      expect(await enable()).toBe(true);
      req.revision = (await revision()) ?? "";
      price = 2;
      await expect(requestSurplus(scope, req)).rejects.toThrow("ai_policy");
      price = 1;
      await expect(requestSurplus(scope, req)).rejects.toThrow("ai_policy");
      expect(await enable()).toBe(true);
      req.revision = (await revision()) ?? "";
      expect(await configureSurplus(scope, ref, req.revision, surplusTerms, null)).toBe(true);
      await expect(requestSurplus(scope, req)).rejects.toThrow("ai_policy");
      expect(await enable()).toBe(true);
      req.revision = (await revision()) ?? "";
      await expect(requestSurplus(scope, { ...req, revision: randomUUID() })).rejects.toThrow(
        "ai_policy",
      );
      duringResponse = async () => {
        expect(await configureSurplus(scope, ref, req.revision, surplusTerms, null)).toBe(true);
      };
      await expect(requestSurplus(scope, { ...req, prompt: "Withdraw" })).rejects.toThrow(
        "ai_policy",
      );
      duringResponse = undefined;
      expect(await enable()).toBe(true);
      req.revision = (await revision()) ?? "";
      const evidenceDb = await db.connect("admin");
      await evidenceDb.query("select set_config('weft.company_id',$1,false)", [company]);
      const pluginId = "com.example.measurements";
      const proof = "shared.proof",
        state = "shared.state";
      const manifest = {
        format: 2,
        id: pluginId,
        publisher: "example",
        version: "0.1.0",
        engines: { weft: ">=0.1.0 <1.0.0" },
        requiresCapabilities: {},
        providesCapabilities: {},
        actions: [],
        data: {
          grants: [],
          export: false,
          search: [],
          adds: { companyRecordTypes: [proof, state] },
          companySchemas: {
            [proof]: { immutable: true },
            [state]: { publicFields: { use: "text", ref: "text", withdrawn: "boolean" } },
          },
          consentEvidence: {
            proof,
            state,
            purposes: ["health", "surplus", "orbio", "openai", "mistral"],
            healthPurposes: ["health"],
            fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn" },
            ai: {
              health: "health",
              providers: {
                surplus: "surplus",
                orbio: "orbio",
                openai: "openai",
                mistral: "mistral",
              },
              actions: {
                describe: {
                  instruction: "Describe.",
                  fields: [
                    { name: "length", unit: "cm", min: 1, max: 20, decimals: 1 },
                    { name: "side", values: ["left", "right"] },
                  ],
                },
              },
            },
          },
        },
      };
      expect(await installPlugin(business, company, owner, JSON.stringify(manifest))).toEqual({
        answer: "installed",
      });
      await changePlugin(business, company, owner, "enable", pluginId);
      const installation = (
        await evidenceDb.query(
          "select id from weft.plugins where plugin_id=$1 and company_id=$2 and state='enabled'",
          [pluginId, company],
        )
      ).rows[0].id;
      const siteId = await createSite(business, company, owner, "Example");
      const person = async (
        n: number,
        issuer = installation,
        shared = false,
        destination = "surplus",
      ) => {
        const subject = await createContact(business, company, owner, {
          kind: "person",
          name: "Example " + n,
          email: "example" + n + "@example.test",
          siteId,
          source: "walk_in",
        });
        const sharedKey = randomUUID();
        const evidence = async (use: string, common?: { id: string; version: number }) => {
          const ref = shared ? sharedKey : randomUUID();
          const record = async (resource: string, key: string, value: object) => {
            const row = (
              await evidenceDb.query(
                "insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value) values($1,$2,$3,$4,'state',$5) returning id,version",
                [company, issuer, resource, key, value],
              )
            ).rows[0];
            await evidenceDb.query(
              "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'email','uncertain',true)",
              [company, row.id, subject],
            );
            return row;
          };
          const p = common ?? (await record(proof, ref, {}));
          const s = await record(state, randomUUID(), { use, ref, withdrawn: false });
          return { state: s.id, version: s.version, proof: p.id, proofVersion: p.version };
        };
        const health = await evidence("health");
        return {
          subject,
          health,
          provider: await evidence(
            destination,
            shared ? { id: health.proof, version: health.proofVersion } : undefined,
          ),
          values: { length: n as number | string, side: "left" },
        };
      };
      const first = await person(1),
        secondPerson = await person(2);
      const orbioRef = (await orbioOptions(scope))?.ref;
      if (!orbioRef) throw Error("missing Orbio key");
      const active = async () => (await orbioOptions(scope))?.decision?.revision ?? "";
      const approve = async (health: boolean) =>
        configureOrbio(scope, orbioRef, await active(), terms, { ...pair, accepted: true, health });
      const people = [
        await person(11, installation, false, "orbio"),
        await person(12, installation, false, "orbio"),
      ];
      const input = { installation, action: "describe", people };
      const eu = { ...input, people: [await person(13, installation, false, "openai")] };
      await expect(healthPrompt(scope, "openai", eu)).resolves.toContain('"value":13');
      await expect(healthPrompt(scope, "mistral", eu)).rejects.toThrow("ai_policy");
      await expect(healthPrompt(scope, "openai", input)).rejects.toThrow("ai_policy");
      const staff = { ...scope, actor: user };
      const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
      if (!sales) throw Error("missing sales");
      await setPersonRoles(business, company, owner, user.id, [sales.id]);
      await setPersonSites(business, company, owner, user.id, [siteId]);
      for (const destination of ["orbio", "surplus"] as const) {
        await expect(healthPrompt(staff, destination, input)).rejects.toMatchObject({
          code: "42501",
        });
      }
      const original = globalThis.fetch;
      const direct = vi.fn(async (_url: string, options: RequestInit) =>
        Response.json(
          options.body
            ? {
                choices: [{ finish_reason: "stop", message: { content: "OK." } }],
                usage: { prompt_tokens: 2, completion_tokens: 1 },
              }
            : { data: [{ id: "fixture" }] },
        ),
      );
      vi.stubGlobal("fetch", direct);
      try {
        expect(await connectDirect(scope, null, "openai", "synthetic-secret", false)).toBe(true);
        const pending = (await directSettings(scope))?.revision ?? "";
        expect(
          await activateDirect(scope, pending, {
            roles: [sales.id],
            health: true,
            limit: 64,
            model: "fixture",
          }),
        ).toBe(true);
        const revision = (await directSettings(scope))?.revision ?? "";
        const medical = () =>
          healthDirect(
            staff,
            { revision, requestId: randomUUID() },
            eu,
            new AbortController().signal,
          );
        await expect(medical()).rejects.toThrow("ai_policy");
        await evidenceDb.query("update weft.contacts set assignee=$1 where id=$2", [
          user.id,
          eu.people[0]?.subject,
        ]);
        await expect(healthPrompt(staff, "mistral", eu)).rejects.toThrow("ai_policy");
        await expect(medical()).resolves.toBe("OK.");
        expect(direct).toHaveBeenCalledTimes(3);
        expect(direct.mock.calls[2]?.[1].body).not.toContain(eu.people[0]?.subject);
        direct.mockImplementationOnce(async () => {
          await setPersonSites(business, company, owner, user.id, []);
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "discard" } }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          });
        });
        await expect(medical()).rejects.toThrow("ai_policy");
        await expect(medical()).rejects.toThrow("ai_policy");
        expect(direct).toHaveBeenCalledTimes(4);
        await removeDirect(scope, revision);
      } finally {
        vi.stubGlobal("fetch", original);
        await setPersonRoles(business, company, owner, user.id, []);
      }
      const send = async (data = input) =>
        requestOrbio(scope, { revision: await active(), health: true, input: data });
      const delivered: string[] = [];
      let beforePost: (() => Promise<void>) | undefined;
      const privateRequest = vi
        .spyOn(adapter, "infer")
        .mockImplementation(async (_, selected, prompt, authorize) => {
          expect(selected).toEqual(pair);
          await beforePost?.();
          if (!(await authorize())) throw Error("ai_policy");
          delivered.push(prompt);
          return { text: "OK", usage: {} };
        });
      const models = vi.spyOn(adapter, "catalog").mockResolvedValue([pair]);
      try {
        expect(await approve(false)).toBe(true);
        models.mockClear();
        const previousTerms = orbioSettings.terms;
        try {
          orbioSettings.terms = "future";
          await expect(
            requestOrbio(scope, { revision: await active(), health: false, prompt: "stale" }),
          ).rejects.toThrow("ai_policy");
          expect(models).not.toHaveBeenCalled();
        } finally {
          orbioSettings.terms = previousTerms;
        }
        await expect(send()).rejects.toThrow("ai_policy");
        models.mockRejectedValueOnce(Error("ai_unavailable"));
        expect(await approve(true)).toBe(false);
        expect(privateRequest).not.toHaveBeenCalled();
        // The catalogue is readable, but the vault key changes before the probe.
        models.mockImplementationOnce(async () => {
          vi.stubEnv("WEFT_VAULT_KEY", "cd".repeat(32));
          return [pair];
        });
        try {
          expect(await approve(true)).toBe(false);
          expect(privateRequest).not.toHaveBeenCalled();
          expect((await orbioOptions(scope))?.decision?.health).toBe(false);
        } finally {
          vi.stubEnv("WEFT_VAULT_KEY", "ab".repeat(32));
        }
        privateRequest.mockRejectedValueOnce(Error("ai_unavailable"));
        expect(await approve(true)).toBe(false);
        await expect(send()).rejects.toThrow("ai_policy");
        expect(privateRequest).toHaveBeenCalledOnce();
        expect(await approve(false)).toBe(true);
        const oldRevision = await active();
        let pending = false;
        beforePost = async () => {
          beforePost = undefined;
          pending = (await orbioOptions(scope))?.decision?.pending === true;
          await expect(
            requestOrbio(scope, { revision: oldRevision, health: false, prompt: "old" }),
          ).rejects.toThrow("ai_policy");
        };
        expect(await approve(true)).toBe(true);
        expect(pending).toBe(true);
        expect(delivered).toEqual(["Synthetic example: reply OK for a length of 2 cm."]);
        try {
          orbioSettings.terms = "future";
          await expect(send()).rejects.toThrow("ai_policy");
          expect(delivered).toHaveLength(1);
          expect((await orbioOptions(scope))?.decision?.health).toBe(false);
        } finally {
          orbioSettings.terms = previousTerms;
        }
        await expect(send()).resolves.toMatchObject({ text: "OK" });
        expect(JSON.parse(delivered[1] ?? "")).toEqual({
          instruction: "Describe.",
          measurements: [11, 12].map((value) => [
            { name: "length", unit: "cm", value },
            { name: "side", value: "left" },
          ]),
        });
        const request = {
          revision: await active(),
          health: true as const,
          input,
          prompt: "free text",
        };
        await expect(requestOrbio(scope, request as never)).rejects.toThrow("ai_policy");
        await expect(requestOrbio(scope, { ...request, health: false } as never)).rejects.toThrow(
          "ai_policy",
        );
        await expect(send({ ...input, people: [first, secondPerson] })).rejects.toThrow(
          "ai_policy",
        );
        const last = people[1];
        if (!last) throw Error("missing person");
        await expect(
          send({ ...input, people: [{ ...last, values: { length: 21, side: "left" } }] }),
        ).rejects.toThrow("ai_policy");
        models.mockRejectedValueOnce(Error("ai_unavailable"));
        await expect(send()).rejects.toThrow("ai_unavailable");
        privateRequest.mockRejectedValueOnce(Error("ai_unavailable"));
        await expect(send()).rejects.toThrow("ai_unavailable");
        for (const kind of ["health", "provider"] as const) {
          // Toggles the withdrawn flag without starting the purpose erasure, so the
          // same evidence can be restored for the next check.
          const revoke = async (flag: boolean) => {
            await evidenceDb.query(
              `with off as (select set_config('session_replication_role','replica',true))
               update weft.plugin_company_records set value=jsonb_set(value,'{withdrawn}',to_jsonb($2::boolean))
               from off where id=$1`,
              [last[kind].state, flag],
            );
            await evidenceDb.query("select set_config('session_replication_role','origin',false)");
          };
          // A withdrawal during catalogue loading must stop the router before infer.
          models.mockImplementationOnce(async () => {
            await revoke(true);
            return [pair];
          });
          privateRequest.mockClear();
          await expect(send()).rejects.toThrow("ai_policy");
          expect(privateRequest).not.toHaveBeenCalled();
          await revoke(false);
          beforePost = () => revoke(true);
          await expect(send()).rejects.toThrow("ai_policy");
          beforePost = undefined;
          await expect(send()).rejects.toThrow("ai_policy");
          await revoke(false);
        }
        // Even a valid replacement instruction cannot authorize the old sealed prompt.
        const setInstruction = async (instruction: string) => {
          await evidenceDb.query(
            "update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence,ai,actions,describe,instruction}',to_jsonb($2::text)) where id=$1",
            [installation, instruction],
          );
        };
        beforePost = () => setInstruction("Summarize.");
        try {
          await expect(send()).rejects.toThrow("ai_policy");
          expect(delivered).toHaveLength(2);
        } finally {
          await setInstruction("Describe.");
        }
        beforePost = async () => {
          expect(await configureOrbio(scope, orbioRef, await active(), terms, null)).toBe(true);
        };
        await expect(send()).rejects.toThrow("ai_policy");
        expect(await approve(true)).toBe(false);
        expect(delivered).toHaveLength(2);
      } finally {
        models.mockRestore();
        privateRequest.mockRestore();
      }
      const sendHealth = (last = secondPerson) =>
        requestSurplus(scope, {
          revision: req.revision,
          health: true,
          input: { installation, action: "describe", people: [first, last] },
        });
      await expect(sendHealth()).rejects.toThrow("ai_policy");
      expect(
        await configureSurplus(scope, ref, req.revision, surplusTerms, {
          ...selection,
          health: true,
          limit: 10000,
        }),
      ).toBe(true);
      req.revision = (await revision()) ?? "";
      const decision = (
        await evidenceDb.query(
          "select terms,decided_at,decided_by,supplier,model from weft.ai_provider_decisions where company_id=$1 and decided_by=$2 order by ordinal desc limit 1",
          [company, owner.id],
        )
      ).rows[0];
      expect(decision).toMatchObject({
        decided_at: expect.any(Date),
        decided_by: owner.id,
        supplier: "sample",
        model: "example",
      });
      expect(JSON.parse(decision.terms)).toMatchObject({
        version: surplusTerms,
        approval: { health: true },
      });
      expect(await sendHealth()).toMatchObject({ text: "OK" });
      expect(JSON.parse(sent.at(-1) ?? "")).toEqual({
        instruction: "Describe.",
        measurements: [1, 2].map((value) => [
          { name: "length", value, unit: "cm" },
          { name: "side", value: "left" },
        ]),
      });
      const before = sent.length;
      const deny = async (last = secondPerson) => {
        await expect(sendHealth(last)).rejects.toThrow("ai_policy");
        expect(sent).toHaveLength(before);
      };
      for (const length of ["Example", "2", 0.9, 20.1, 1.23, 19800101, 3471234567]) {
        await deny({ ...secondPerson, values: { side: "left", length } });
      }
      await deny(await person(3, installation, true));
      const otherId = "com.example.other";
      expect(
        await installPlugin(business, company, owner, JSON.stringify({ ...manifest, id: otherId })),
      ).toEqual({ answer: "installed" });
      await changePlugin(business, company, owner, "enable", otherId);
      const other = (
        await evidenceDb.query(
          "select id from weft.plugins where company_id=$1 and plugin_id=$2 and state='enabled'",
          [company, otherId],
        )
      ).rows[0].id;
      await deny(await person(4, other));
      const restricted = await person(5);
      await evidenceDb.query("update weft.contacts set assignee=$1 where id=$2", [
        user.id,
        restricted.subject,
      ]);
      await deny(restricted);
      const merged = await person(6);
      await mergeContacts(business, company, owner, (await person(7)).subject, merged.subject);
      await deny(merged);
      await changePlugin(business, company, owner, "disable", pluginId);
      await deny();
      // valid_evidence also checks activation. Isolate the caller check by
      // simulating evidence that remains valid after deactivation.
      const definition = (
        await evidenceDb.query(
          "select pg_get_functiondef('weft.valid_evidence(uuid,text,jsonb)'::regprocedure) as sql",
        )
      ).rows[0].sql;
      try {
        await evidenceDb.query(definition.replace("and p.state='enabled'", ""));
        await deny();
      } finally {
        await evidenceDb.query(definition);
        await changePlugin(business, company, owner, "enable", pluginId);
      }
      await expect(
        sendHealth({ ...secondPerson, values: { ...secondPerson.values, side: "free text" } }),
      ).rejects.toThrow("ai_policy");
      await expect(
        sendHealth({
          ...secondPerson,
          values: { ...secondPerson.values, ...{ email: "contact@example.test" } },
        }),
      ).rejects.toThrow("ai_policy");
      await expect(sendHealth({ ...secondPerson, provider: secondPerson.health })).rejects.toThrow(
        "ai_policy",
      );
      for (const kind of ["health", "provider"] as const) {
        const binding = secondPerson[kind];
        await expect(sendHealth({ ...secondPerson, [kind]: undefined })).rejects.toThrow(
          "ai_policy",
        );
        await expect(sendHealth({ ...secondPerson, [kind]: first[kind] })).rejects.toThrow(
          "ai_policy",
        );
        await expect(
          sendHealth({ ...secondPerson, [kind]: { ...binding, proof: randomUUID() } }),
        ).rejects.toThrow("ai_policy");
        // Putting the flag back skips the triggers: a real withdrawal cannot be undone,
        // and its queued purpose erasure would refuse the write.
        const withdraw = async (flag: boolean) => {
          await evidenceDb.query(
            `with off as (select set_config('session_replication_role',
               case when $2::boolean then 'origin' else 'replica' end,true))
             update weft.plugin_company_records set value=jsonb_set(value,'{withdrawn}',to_jsonb($2::boolean))
             from off where id=$1`,
            [binding.state, flag],
          );
          await evidenceDb.query("select set_config('session_replication_role','origin',false)");
        };
        duringPrices = async () => {
          await withdraw(true);
        };
        await expect(sendHealth()).rejects.toThrow("ai_policy");
        duringPrices = undefined;
        await expect(sendHealth()).rejects.toThrow("ai_policy");
        const withdrawal = await evidenceDb.query(
          "select operation from weft.person_rights where company_id=$1 and subject_id=$2",
          [company, binding.state],
        );
        expect(withdrawal.rows).toEqual([{ operation: kind === "health" ? 4 : 3 }]);
        // The test puts the evidence back, so it also drops the erasure the
        // health withdrawal queued for this person.
        await evidenceDb.query(
          "delete from weft.purpose_erasures where company_id=$1 and status='queued'",
          [company],
        );
        await withdraw(false);
      }
      expect(sent).toHaveLength(before);
      expect(await enable()).toBe(true);
      req.revision = (await revision()) ?? "";
      await expect(sendHealth()).rejects.toThrow("ai_policy");
      expect(await changeConnector(scope, { ...card, reference: ref, token: "inf_rotated" })).toBe(
        true,
      );
      await expect(requestSurplus(scope, req)).rejects.toThrow("ai_policy");
      expect(sent.filter((p) => p === "Synthetic")).toHaveLength(2);
      expect(sent.filter((p) => p === "Delegated")).toHaveLength(2);
    } finally {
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

// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as direct from "../../src/ai/direct.ts";
import { assistantFixture } from "../../src/assistant-demo.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  activateDirect,
  addContactNote,
  askRecord,
  assistantCall,
  assistantSettings,
  BUSINESS_ROLE,
  connectDirect,
  createContact,
  createOwner,
  createPerson,
  createSite,
  directSettings,
  issueInstallCode,
  JOBS_ROLE,
  type PersonActor,
  type PersonalExecutor,
  personalAccount,
  previewRecord,
  type RecordQuestion,
  RUNTIME_ROLE,
  readRecordHistory,
  readRoles,
  recordAssistant,
  removeDirect,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";

const scenarios = ["company key", "personal subscription", "repeats, limits and outcomes"] as const;

it.each(scenarios)("record assistant destinations: %s", run, 60000);

// The grant keeps assistants away from record_ai. Behind it, the function's own
// require_web_credential must refuse a real, live assistant credential too.
it("record_ai refuses a live assistant credential in SQL", async () => {
  const db = await createTestDatabase();
  try {
    const f = await assistantFixture(db);
    const call = (op: string) => (c: { query: (q: string, v: unknown[]) => Promise<unknown> }) =>
      c.query("select weft.record_ai($1,$2,'{}')", [f.contact, op]);
    // A full web session of the same person reaches the record.
    expect(await asViewer(f.business, f.company, f.web, call("view"))).toBeTruthy();
    await expect(asViewer(f.assistant, f.company, f.actor, call("view"))).rejects.toMatchObject({
      code: "42501",
      message: expect.stringContaining("permission denied"),
    });
    // Without the grant, the guard inside the function still holds for every operation.
    await f.admin.query(
      "grant execute on function weft.record_ai(uuid,text,jsonb) to weft_assistant",
    );
    for (const op of ["view", "send", "check", "failed", "answer"])
      await expect(asViewer(f.assistant, f.company, f.actor, call(op)), op).rejects.toMatchObject({
        code: "42501",
        message: "web credential required",
      });
  } finally {
    await db.drop();
  }
}, 60000);

async function run(scenario: (typeof scenarios)[number]) {
  const db = await createTestDatabase();
  const logged: string[] = [];
  const capture = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(" "));
  };
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(capture),
  );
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
        { code: await issueInstallCode(runtime, company), name: "Marco", email: "o@example.test" },
        hash,
      ),
    );
    const person = async (name: string) =>
      actor(
        await createPerson(business, company, owner, { name, email: name + "@example.test" }, hash),
      );
    const user = await person("elena");
    const colleague = await person("luca");
    const reader = await person("sara");
    vi.stubEnv("WEFT_VAULT_KEY", "cd".repeat(32));
    const key = "synthetic-company-secret-0001";
    const scope = { business, companyId: company, actor: owner };
    const staff = { ...scope, actor: user };
    const roles = await readRoles(business, company, owner);
    const sales = roles.find((r) => r.readyKey === "sales")?.id;
    const readOnly = roles.find((r) => r.readyKey === "read_only")?.id;
    // A site manager sees every contact of the site, including colleagues' contacts.
    const manager = roles.find((r) => r.readyKey === "site_manager")?.id;
    if (!sales || !readOnly || !manager) throw Error("roles");
    const site = await createSite(business, company, owner, "North");
    for (const who of [user, colleague, reader])
      await setPersonSites(business, company, owner, who.id, [site]);
    await setPersonRoles(business, company, owner, user.id, [sales]);
    await setPersonRoles(business, company, owner, colleague.id, [sales, manager]);
    await setPersonRoles(business, company, owner, reader.id, [readOnly]);
    // The record assistant is open to both roles. The company key only to sales.
    expect(
      await assistantSettings(scope, { revision: null, hours: 24, roles: [sales, readOnly] }),
    ).toMatchObject({ hours: 24 });
    const contact = await createContact(business, company, user, {
      name: "Example",
      kind: "person",
      siteId: site,
    });
    await addContactNote(business, company, user, contact, "Ordinary note");
    await addContactNote(business, company, user, contact, "Health note", {
      subjects: [contact],
      origin: "note",
      label: "health",
    });

    // Simulated provider transport. Only requests with a body are paid inference.
    const prompts: string[] = [];
    let reply: (prompt: string) => Promise<Response> = async () =>
      Response.json({
        choices: [{ finish_reason: "stop", message: { content: "Draft answer" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      });
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).not.toContain(key);
      if (!init.body) return Response.json({ data: [{ id: "fixture" }] });
      const prompt = JSON.parse(String(init.body)).messages[0].content as string;
      prompts.push(prompt);
      return reply(prompt);
    });
    vi.stubGlobal("fetch", transport);
    const paid = () => prompts.filter((p) => p !== "Reply with OK.").length;

    // Simulated personal executor. A connected account answers only its own directory.
    const accounts = new Map<string, string>();
    let asks: { prompt: string; person: string }[] = [];
    let status: "connected" | "available" = "connected";
    let answer: () => Promise<Record<string, unknown>> = async () => ({ state: "answered" });
    const executor: PersonalExecutor = {
      loginOrigin: "https://executor.example.test",
      async run(request) {
        const { operation, directory } = request;
        if (operation === "connect") accounts.set(directory, "a".repeat(32));
        if (operation === "disconnect") accounts.delete(directory);
        const generation = accounts.get(directory);
        if (operation === "ask") {
          if (request.version !== 2 || request.generation !== generation) return {};
          asks.push({ prompt: request.prompt, person: request.person });
          return { generation, answer: "Personal answer", ...(await answer()) };
        }
        return generation && status === "connected"
          ? { state: "connected", generation, questions: true }
          : { state: "available" };
      },
    };
    const personal = { official: executor };

    const view = (who: PersonActor = user) =>
      recordAssistant({ ...scope, actor: who }, contact, { personal });
    const ask = async (who: PersonActor, q: Partial<RecordQuestion> & { revision: string }) => {
      const current = await view(who);
      const input = {
        stamp: current.stamp,
        question: "Summarise the note",
        selected: current.texts.map((t) => t.id),
        source: null,
        ...q,
      };
      const shown = await previewRecord({ ...scope, actor: who }, contact, input, { personal });
      return {
        shown,
        send: (signal = AbortSignal.timeout(20000)) =>
          askRecord(
            { ...scope, actor: who },
            contact,
            { ...input, request: shown.request, token: shown.token },
            signal,
            { personal },
          ),
      };
    };
    const sql = (op: string, data: object, who: PersonActor = user) =>
      asViewer(
        business,
        company,
        who,
        async (c) =>
          (await c.query("select weft.record_ai($1,$2,$3) v", [contact, op, data])).rows[0].v,
      );
    const admin = await db.connect("admin");
    const register = async () =>
      (
        await admin.query(
          "select person,operation,route,supplier,request,destination from weft.record_ai_events where operation not in ('search') order by created",
        )
      ).rows;
    const everything = async () =>
      JSON.stringify(
        (
          await admin.query(
            `select (select json_agg(e) from weft.record_ai_events e) events,
              (select json_agg(c) from weft.record_ai_choices c) choices,
              (select json_agg(d) from weft.direct_calls d) calls,
              (select json_agg(f) from weft.audit_facts f) facts,
              (select json_agg(j) from weft.jobs j) jobs,
              (select json_agg(p) from weft.plugin_jobs p) plugin_jobs`,
          )
        ).rows[0],
      );
    const texts = (await view()).texts;
    expect(texts.map((t) => t.text)).toEqual(["Ordinary note"]);

    // The company key, active for sales only.
    expect(await connectDirect(scope, null, "openai", key, false)).toBe(true);
    const pending = await directSettings(scope);
    if (!pending) throw Error("pending");
    expect(
      await activateDirect(scope, pending.revision, {
        model: "fixture",
        limit: 64,
        roles: [sales],
        health: false,
      }),
    ).toBe(true);
    const companyKey = (await directSettings(scope))?.revision;
    if (!companyKey) throw Error("active");

    if (scenario === "company key") {
      const listed = await view();
      expect(listed.providers).toEqual([
        { label: "openai / fixture", revision: companyKey, route: "direct", payer: "key" },
      ]);
      expect(listed.choice).toBeNull();
      // Another role with record assistant access but no key access sees nothing to use.
      expect((await view(reader)).providers).toEqual([]);
      await expect(ask(reader, { revision: companyKey })).rejects.toThrow("ai_policy");
      // Even without the server-side list, the database refuses that destination.
      expect(
        await sql(
          "send",
          { stamp: (await view(reader)).stamp, revision: companyKey, request: randomUUID() },
          reader,
        ),
      ).toBeNull();

      const { shown, send } = await ask(user, { revision: companyKey });
      expect(shown).toMatchObject({ route: "direct", payer: "key", label: "openai / fixture" });
      expect(JSON.parse(shown.prompt).context).toEqual([
        { kind: "record", text: "person" },
        { kind: "note", text: "Ordinary note" },
      ]);
      expect(paid()).toBe(0);
      expect(await send()).toBe("answered");
      // Exactly the previewed text, once.
      expect(prompts.at(-1)).toBe(shown.prompt);
      expect(paid()).toBe(1);
      expect((await view()).turns).toMatchObject([
        { operation: "answer", content: { answer: "Draft answer", payer: "key" } },
      ]);
      expect((await view()).choice).toBe(companyKey);
      expect((await view(colleague)).choice).toBeNull();
      // The paid call's ID is the send event's ID, chosen by the server.
      const [sent] = (await register()).filter((r) => r.request);
      expect(sent).toMatchObject({ route: "direct", supplier: "openai", operation: "sent" });
      const calls = await admin.query(
        "select request_id from weft.direct_calls where not probe and company_id=$1",
        [company],
      );
      expect(calls.rows).toHaveLength(1);
      expect(calls.rows[0].request_id).not.toBe(shown.request);

      // A forged preview token, a browser-chosen destination and a changed text never send.
      const current = await view();
      const base = {
        stamp: current.stamp,
        question: "Summarise the note",
        selected: [],
        source: null,
        revision: companyKey,
      };
      await expect(
        askRecord(
          staff,
          contact,
          { ...base, request: randomUUID(), token: "0".repeat(64) },
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow("assistant_changed");
      const other = await previewRecord(staff, contact, base);
      await expect(
        askRecord(
          staff,
          contact,
          { ...base, question: "Something else", request: other.request, token: other.token },
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow("assistant_changed");
      await expect(
        askRecord(
          staff,
          contact,
          { ...base, revision: randomUUID(), request: other.request, token: other.token },
          AbortSignal.timeout(5000),
        ),
      ).rejects.toThrow("ai_policy");
      // Route and supplier come from the database, never from the request.
      const forged = await sql("send", {
        stamp: current.stamp,
        revision: companyKey,
        request: randomUUID(),
        route: "personal",
        supplier: "forged",
      });
      expect(forged).toMatchObject({ route: "direct", supplier: "openai" });
      const stored = await admin.query(
        "select route,supplier from weft.record_ai_events where id=$1",
        [forged.id],
      );
      expect(stored.rows).toEqual([{ route: "direct", supplier: "openai" }]);
      await sql("failed", { id: forged.id });
      expect(paid()).toBe(1);

      // Health-labelled text cannot be selected for this destination either.
      const health = (await admin.query("select id from weft.notes where body='Health note'"))
        .rows[0].id as string;
      await expect(ask(user, { revision: companyKey, selected: [health] })).rejects.toThrow(
        "stale_text",
      );

      // Authorization is rechecked immediately before transport.
      const original = direct.directAdapter;
      const revoke = async (change: () => Promise<unknown>) => {
        const spy = vi.spyOn(direct, "directAdapter").mockImplementationOnce((s, call) => {
          const real = original(s, call);
          return async (q) =>
            real({
              ...q,
              authorize: async () => {
                await change();
                return q.authorize();
              },
            });
        });
        const before = paid();
        const { send: late } = await ask(user, { revision: companyKey });
        await expect(late()).rejects.toThrow("ai_unavailable");
        expect(paid()).toBe(before);
        spy.mockRestore();
      };
      // Losing the contact affects only the record assistant check.
      await revoke(() => setPersonSites(business, company, owner, user.id, []));
      await setPersonSites(business, company, owner, user.id, [site]);
      // Losing the role affects both the record assistant and the key.
      await revoke(() => setPersonRoles(business, company, owner, user.id, [readOnly]));
      await setPersonRoles(business, company, owner, user.id, [sales]);
      expect((await register()).filter((r) => r.operation === "failed").length).toBe(3);

      // A suggestion after an answer keeps its confirmation, history entry and undo.
      await assistantCall(staff, contact, (await view()).stamp, { op: "suggest", locale: "en" });
      const proposal = (await view()).turns.find((t) => t.operation === "suggest");
      if (!proposal) throw Error("proposal");
      const fact = await assistantCall(staff, contact, (await view()).stamp, {
        op: "confirm",
        id: proposal.id,
      });
      if (!fact) throw Error("fact");
      const history = await readRecordHistory(business, company, user, "contact", contact);
      expect(history?.rows.find((r) => r.id === fact)).toMatchObject({
        canUndo: true,
        assistantLabel: "Weft",
      });
      await undoHistory(business, company, user, "contact", contact, fact);

      // Removing the key removes the destination and the remembered choice.
      expect(await removeDirect(scope, companyKey)).toBe(true);
      expect(await view()).toMatchObject({ providers: [], choice: null });
    }

    if (scenario === "personal subscription") {
      const mine = { ...scope, actor: user };
      expect(await personalAccount(mine, "Claude", "connect", personal)).toMatchObject({
        state: "connected",
      });
      const account = (
        await admin.query("select id from weft.ai_accounts where person=$1 and retry_at is null", [
          user.id,
        ])
      ).rows[0].id as string;
      const listed = await view();
      expect(listed.providers).toContainEqual({
        label: "Claude",
        revision: account,
        route: "personal",
        payer: "subscription",
      });
      // Never a colleague, even with the same role, contact and a known reference.
      expect((await view(colleague)).providers.map((p) => p.route)).toEqual(["direct"]);
      await expect(ask(colleague, { revision: account })).rejects.toThrow("ai_policy");
      expect(
        await sql(
          "send",
          { stamp: (await view(colleague)).stamp, revision: account, request: randomUUID() },
          colleague,
        ),
      ).toBeNull();
      // Never an automation or a job.
      await expect(
        recordAssistant(
          { ...mine, actor: { ...user, credential: { kind: "assistant", token: "x".repeat(43) } } },
          contact,
          { personal },
        ),
      ).rejects.toThrow();
      await expect(
        withCompany(jobs, company, (c) =>
          c.query("select weft.record_ai($1,'view','{}')", [contact]),
        ),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        asViewer(business, company, user, (c) =>
          c.query("select weft.record_ai_route($1,$2)", [user.id, account]),
        ),
      ).rejects.toMatchObject({ code: "42501" });

      const { shown, send } = await ask(user, { revision: account });
      expect(shown).toMatchObject({ route: "personal", payer: "subscription" });
      expect(await send()).toBe("answered");
      expect(asks).toHaveLength(1);
      expect(asks[0]?.prompt).toBe(shown.prompt);
      expect(asks[0]?.prompt).not.toContain("Health note");
      expect((await view()).choice).toBe(account);
      expect((await register()).find((r) => r.request)).toMatchObject({
        route: "personal",
        supplier: "Claude",
      });

      // Sent, but no usable answer.
      answer = async () => ({ state: "unanswered" });
      expect(await (await ask(user, { revision: account })).send()).toBe("unanswered");
      expect((await view()).pending).toMatchObject({ state: "unanswered" });
      // Lost response after submission.
      answer = async () => ({ state: "uncertain" });
      expect(await (await ask(user, { revision: account })).send()).toBe("uncertain");
      expect((await view()).pending).toMatchObject({ state: "uncertain" });
      answer = async () => ({ state: "answered" });
      asks = [];
      // An expired account explains what to do and sends nothing.
      status = "available";
      await expect(ask(user, { revision: account })).rejects.toThrow("ai_reconnect");
      status = "connected";
      const later = await ask(user, { revision: account });
      status = "available";
      await expect(later.send()).rejects.toThrow("ai_reconnect");
      status = "connected";
      expect(asks).toHaveLength(0);
      // Disconnecting removes the destination.
      await personalAccount(mine, "Claude", "disconnect", personal);
      expect((await view()).providers.map((p) => p.route)).toEqual(["direct"]);
      await expect(ask(user, { revision: account })).rejects.toThrow("ai_policy");
    }

    if (scenario === "repeats, limits and outcomes") {
      // A double click, a retry or a reload submits the same request ID.
      let release = () => {};
      let held = 0;
      reply = async () => {
        await new Promise<void>((resolve) => {
          held++;
          release = resolve;
        });
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "Held answer" } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        });
      };
      const { send } = await ask(user, { revision: companyKey });
      const first = send();
      await vi.waitFor(() => expect(held).toBe(1));
      expect(await send()).toBe("repeat");
      // Another question by the same person waits for the first.
      const second = await ask(user, { revision: companyKey });
      expect(await second.send()).toBe("busy");
      release();
      expect(await first).toBe("answered");
      expect(await send()).toBe("repeat");
      expect(paid()).toBe(1);

      // Three people at once. The company key admits two paid calls.
      const releases: (() => void)[] = [];
      reply = async () => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content: "Parallel" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      };
      const third = await person("noemi");
      await setPersonSites(business, company, owner, third.id, [site]);
      await setPersonRoles(business, company, owner, third.id, [sales, manager]);
      const prepared = await Promise.all(
        [user, colleague, third].map((who) => ask(who, { revision: companyKey })),
      );
      const running = prepared.map((p) => p.send().catch((e: Error) => e.message));
      await vi.waitFor(() => expect(releases.length).toBe(2));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(releases.length).toBe(2);
      for (const r of releases) r();
      const results = await Promise.all(running);
      expect(results.filter((r) => r === "answered")).toHaveLength(2);
      expect(results.filter((r) => r === "ai_busy")).toHaveLength(1);
      expect(paid()).toBe(3);

      // A lost response after transport is uncertain and is never repeated.
      reply = async () => {
        throw new TypeError("network lost");
      };
      const lost = await ask(user, { revision: companyKey });
      expect(await lost.send()).toBe("uncertain");
      expect(paid()).toBe(4);
      expect(await lost.send()).toBe("repeat");
      expect(paid()).toBe(4);
      expect((await view()).pending).toMatchObject({ state: "uncertain" });
      // An abort before any transport is a refusal, not an uncertain outcome.
      const aborted = await ask(user, { revision: companyKey });
      await expect(aborted.send(AbortSignal.abort())).rejects.toThrow();
      expect(paid()).toBe(4);
    }

    // No key, token or refused text in the register, the job tables or the logs.
    const stored = await everything();
    expect(stored).not.toContain(key);
    expect(stored).not.toContain("Summarise the note");
    expect(stored).not.toContain("Something else");
    expect(logged.join("\n")).not.toContain(key);
    await admin.end();
  } finally {
    for (const spy of spies) spy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await db.drop();
  }
}

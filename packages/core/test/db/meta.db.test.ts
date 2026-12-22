// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createSite,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  mergeContacts,
  metaQueued,
  RUNTIME_ROLE,
  readNotifications,
  readRoles,
  setPersonRoles,
  setPersonSites,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type WebActor } from "../../src/testing.ts";

it("commits signed lead IDs before retrieval and shares recovery keys", {
  timeout: 90000,
}, async () => {
  const { metaAction, metaTick, metaView, metaWebhook, importMetaOrigin } = await import(
    "../../src/meta.ts"
  );
  const { createHmac } = await import("node:crypto");
  const { vi } = await import("vitest");
  const database = await createTestDatabase();
  const jobs = database.pool(JOBS_ROLE);
  const runtime = database.pool(RUNTIME_ROLE);
  const business = database.pool(BUSINESS_ROLE);
  const company = randomUUID();
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  });
  const passwordHash = async () => "fixture";
  try {
    await withCompany(runtime, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    const code = await issueInstallCode(runtime, company);
    const owner = await actor(
      await createOwner(
        runtime,
        company,
        { code, name: "Marco", email: "marco@example.test" },
        passwordHash,
      ),
    );
    const milano = await createSite(business, company, owner, "Milano");
    const torino = await createSite(business, company, owner, "Torino");
    const sales = (await readRoles(business, company, owner)).find(
      (role) => role.readyKey === "sales",
    );
    if (sales === undefined) throw new Error("the sales role is missing");
    const salesRole = sales.id;
    async function salesperson(name: string, siteId: string): Promise<WebActor> {
      const id = await createPerson(
        business,
        company,
        owner,
        { name, email: `${name.toLowerCase()}@example.test` },
        passwordHash,
      );
      await setPersonRoles(business, company, owner, id, [salesRole]);
      await setPersonSites(business, company, owner, id, [siteId]);
      return actor(id);
    }
    const giulia = await salesperson("Giulia", milano);
    const luca = await salesperson("Luca", torino);
    const anna = await createContact(business, company, giulia, {
      kind: "person",
      name: "Anna Bianchi",
      siteId: milano,
    });

    const admin = await database.connect("admin");
    const ctx = { business, companyId: company, actor: owner };
    const plugin = "com.weft.meta";
    vi.stubEnv("WEFT_VAULT_KEY", "ca".repeat(32));
    await installOfficialPlugin(business, company, owner, plugin);
    await changePlugin(business, company, owner, "enable", plugin);
    const form = {
      page: "11",
      form: "12",
      account: "13",
      site: milano,
      agent: giulia.id,
      label: "Example",
      token: "fixture",
      mapping: JSON.stringify({ full_name: "name", telephone: "phone", hidden: "health" }),
    };
    await expect(metaAction({ ...ctx, actor: giulia }, "save", form)).rejects.toThrow();
    await metaAction(ctx, "app", { secret: "sample", verify: "challenge" });
    await metaAction(ctx, "save", form);
    expect(
      await withCompany(
        business,
        company,
        async (c) =>
          (
            await c.query("select weft.meta_inbound($1,$2,null) as proof", [
              { rows: [{ page: "11", form: "12", lead: "999" }] },
              Buffer.alloc(32),
            ])
          ).rows[0].proof,
      ),
    ).toBeNull();
    const url = "https://example.test/api/connectors/meta";
    expect(
      await (
        await metaWebhook(
          business,
          company,
          new Request(url + "?hub.mode=subscribe&hub.verify_token=challenge&hub.challenge=123"),
        )
      ).text(),
    ).toBe("123");
    const post = (lead: string, valid = true) => {
      const body = JSON.stringify({
        object: "page",
        entry: [
          {
            id: "11",
            changes: [
              { field: "leadgen", value: { page_id: "11", form_id: "12", leadgen_id: lead } },
            ],
          },
        ],
      });
      return metaWebhook(
        business,
        company,
        new Request(url, {
          method: "POST",
          body,
          headers: {
            "x-hub-signature-256":
              "sha256=" +
              createHmac("sha256", valid ? "sample" : "wrong")
                .update(body)
                .digest("hex"),
          },
        }),
      );
    };
    expect((await post("99", false)).status).toBe(403);
    expect((await post("20")).status).toBe(200);
    expect((await post("20")).status).toBe(200);
    expect((await metaView(ctx))?.blocked).toBe(0);
    const malformed = "{";
    const bad = () =>
      metaWebhook(
        business,
        company,
        new Request(url, {
          method: "POST",
          body: malformed,
          headers: {
            "x-hub-signature-256":
              "sha256=" + createHmac("sha256", "sample").update(malformed).digest("hex"),
          },
        }),
      );
    expect((await bad()).status).toBe(200);
    expect((await bad()).status).toBe(200);
    expect((await metaView(ctx))?.blocked).toBe(1);
    const reads: string[] = [];
    const send: typeof fetch = async (input) => {
      const path = new URL(String(input));
      if (path.pathname.endsWith("/leads"))
        return Response.json({ data: [{ id: "20" }, { id: "21" }, { id: "22" }] });
      const lead = path.pathname.split("/").pop();
      if (!lead) throw Error();
      reads.push(lead);
      return Response.json({
        id: lead,
        form_id: "12",
        created_time: "2026-01-01",
        campaign_id: "44",
        ad_id: "55",
        platform: "ig",
        field_data: [
          {
            name: "full_name",
            values: [lead === "20" ? "Ada Esempio" : lead === "21" ? "Esempio À." : "Paul Esempio"],
          },
          { name: "telephone", values: ["123456780"] },
          { name: "hidden", values: ["excluded"] },
          { name: "extra", values: ["excluded"] },
        ],
      });
    };
    for (let i = 0; i < 6; i++) await metaTick(jobs, company, send);
    expect(reads.sort()).toEqual(["20", "21", "22"]);
    const view = await metaView(ctx);
    expect(view?.requests).toHaveLength(3);
    expect(new Set(view?.requests?.map((r) => r.contact)).size).toBe(2);
    expect(view?.requests?.some((r) => r.warning === "family")).toBe(true);
    expect(view?.alerts?.[0]).toMatchObject({ health: true, review: ["extra"] });
    expect(JSON.stringify(view)).not.toContain("excluded");
    expect((await metaView({ ...ctx, actor: giulia }))?.alerts).toBeNull();
    expect((await metaView({ ...ctx, actor: luca }))?.requests).toBeNull();
    await importMetaOrigin(ctx, {
      ...form,
      lead: "20",
      contact: anna,
      at: "2025-01-01",
      campaign: null,
      ad: null,
    });
    expect((await metaView(ctx))?.requests).toHaveLength(3);
    await metaAction(ctx, "recover", form);
    await metaTick(jobs, company, send);
    expect(await metaTick(jobs, company, send)).toBe(false);
    expect(
      (await readNotifications(business, company, giulia)).rows.some(
        (row) => row.kind === "meta_request",
      ),
    ).toBe(true);
    await metaAction(ctx, "save", { ...form, site: torino, agent: giulia.id });
    await post("23");
    for (let i = 0; i < 3; i++) await metaTick(jobs, company, send);
    expect((await metaView(ctx))?.alerts?.some((row) => row.queued)).toBe(true);
    const waiting = (await metaView(ctx))?.requests?.find((r) => r.queued);
    if (!waiting) throw Error("Missing queued contact");
    expect(
      await metaAction({ ...ctx, actor: giulia }, "assign", {
        contact: waiting.contact,
        agent: giulia.id,
      }),
    ).toBeNull();
    expect(await metaAction(ctx, "assign", { contact: waiting.contact, agent: luca.id })).toBe(
      true,
    );
    await metaAction(ctx, "save", { ...form, site: torino, agent: luca.id });
    expect(
      (await metaView(ctx))?.requests?.find(
        (row) => row.contact !== anna && row.name === "Paul Esempio" && row.warning === "duplicate",
      ),
    ).toBeDefined();
    expect((await metaView({ ...ctx, actor: luca }))?.requests?.[0]?.warning).toBeNull();
    await setPersonSites(business, company, owner, owner.id, [torino]);
    expect(await metaAction(ctx, "save", form)).toBeNull();
    expect((await metaView(ctx))?.requests).toHaveLength(1);
    expect((await metaView(ctx))?.requests?.[0]?.warning).toBeNull();
    await setPersonSites(business, company, owner, owner.id, [milano, torino]);
    await metaAction(ctx, "recover", form);
    const race: typeof fetch = async (input) => {
      await metaAction(ctx, "remove", form);
      expect(new URL(String(input)).pathname.endsWith("/leads")).toBe(true);
      return Response.json({ data: [{ id: "24" }] });
    };
    await metaTick(jobs, company, race);
    expect(await metaTick(jobs, company, send)).toBe(false);
    expect((await metaView(ctx))?.blocked).toBe(1);
    const { personRights } = await import("../../src/rights.ts");
    const subject = await createContact(business, company, owner, {
      siteId: milano,
      kind: "person",
      name: "History",
    });
    const historical = {
      ...form,
      contact: subject,
      lead: "30",
      at: "2026-01-02",
      campaign: "301",
      ad: "302",
    };
    await importMetaOrigin(ctx, historical);
    await importMetaOrigin(ctx, historical);
    expect(await personRights(business, company, owner, subject, "export")).toMatchObject({
      data: { metaRequests: [{ lead: "30", request: { campaign: "301" } }] },
    });
    expect(await personRights(business, company, owner, subject, "erase")).toEqual({
      review: false,
    });
    expect((await post("30")).status).toBe(200);
    expect((await metaView(ctx))?.blocked).toBe(1);

    expect(
      (
        await admin.query(
          "select lead,contact,details,octet_length(lead_key) as size from weft.meta_requests where lead is null",
        )
      ).rows,
    ).toEqual([{ lead: null, contact: null, details: null, size: 32 }]);
    const save = (extra: Record<string, string> = {}) =>
      metaAction(ctx, "save", {
        ...form,
        mapping: '{"full_name":"name","telephone":"phone","town":"city"}',
        ...extra,
      });
    const empty: typeof fetch = async () => Response.json({ data: [] });
    const bell = async () => (await readNotifications(business, company, owner)).rows;
    await save({ expires: "2020-01-01T00:00" });
    expect(await metaTick(jobs, company, empty)).toBe(false);
    expect((await bell()).find((n) => n.kind === "meta_blocked")).toMatchObject({ days: 0 });
    await admin.query("update weft.meta_forms set reminded=now()-interval '8 days'");
    const old = (await bell()).find((n) => n.kind === "meta_blocked")?.id;
    await metaTick(jobs, company, empty);
    expect((await bell()).filter((n) => n.kind === "meta_blocked").map((n) => n.id)).not.toContain(
      old,
    );
    await save();
    await metaTick(jobs, company, async () =>
      Response.json({ data: [], paging: { next: "next", cursors: { after: "second" } } }),
    );
    await metaTick(jobs, company, async () =>
      Response.json(
        { error: { code: 4 } },
        {
          status: 400,
          headers: {
            "X-Business-Use-Case-Usage": '{"13":[{"estimated_time_to_regain_access":45}]}',
          },
        },
      ),
    );
    expect(await metaTick(jobs, company, empty)).toBe(false);
    expect(
      (
        await admin.query(
          "select checkpoint,paused>now()+interval '44 minutes' as delayed from weft.meta_forms",
        )
      ).rows[0],
    ).toEqual({ checkpoint: "second", delayed: true });
    // A due page must not be fetched until the provider's longer pause ends.
    await admin.query("update weft.meta_forms set due=now()");
    let premature = 0;
    expect(
      await metaTick(jobs, company, async () => {
        premature++;
        return Response.json({ data: [] });
      }),
    ).toBe(false);
    expect(premature).toBe(0);
    await admin.query("update weft.meta_forms set paused=null,due=now()");
    let resumed = "";
    await metaTick(jobs, company, async (input) => {
      resumed = String(input);
      return Response.json({ data: [{ id: "41" }] });
    });
    expect(resumed).toContain("after=second");
    const deliver: typeof fetch = async (input) => {
      const id = String(input).split("?")[0]?.split("/").pop();
      return Response.json({
        id,
        form_id: "12",
        created_time: "2026-01-01",
        field_data: [
          { name: "full_name", values: ["Shared Contact"] },
          { name: "town", values: ["  "] },
          { name: "telephone", values: [id === "44" ? "333 1234567 sera" : "1234567899"] },
        ],
      });
    };
    await metaTick(jobs, company, deliver);
    const lookup = async (lead: string) =>
      (
        await admin.query(
          "select r.contact,r.queued,c.assignee,c.address,r.details from weft.meta_requests r join weft.contacts c on c.id=r.contact where r.lead=$1",
          [lead],
        )
      ).rows[0];
    const first = await lookup("41");
    expect(first).toMatchObject({ assignee: giulia.id, address: null, queued: false });
    await save({ site: torino, agent: luca.id });
    let filtering: string | null = null;
    await metaTick(jobs, company, async (input) => {
      filtering = new URL(String(input)).searchParams.get("filtering");
      return Response.json({ data: [] });
    });
    expect(JSON.parse(filtering ?? "null")).toEqual([
      { field: "time_created", operator: "GREATER_THAN", value: expect.any(Number) },
    ]);
    await post("42");
    await metaTick(jobs, company, deliver);
    const second = await lookup("42");
    expect(second.contact).not.toBe(first.contact);
    expect(second.assignee).toBe(luca.id);
    await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [luca.id]);
    await save({ site: torino, agent: owner.id });
    await metaTick(jobs, company, empty);
    await post("43");
    await metaTick(jobs, company, deliver);
    expect(await lookup("43")).toMatchObject({
      contact: second.contact,
      queued: true,
      assignee: luca.id,
    });
    for (const invalid of [luca.id, giulia.id]) {
      expect(
        await metaAction(ctx, "assign", { contact: second.contact, agent: invalid }),
      ).toBeNull();
      expect(await lookup("43")).toMatchObject({
        contact: second.contact,
        queued: true,
        assignee: luca.id,
      });
    }
    expect(await metaAction(ctx, "assign", { contact: second.contact, agent: owner.id })).toBe(
      true,
    );
    await save({ agent: "" });
    await metaTick(jobs, company, empty);
    for (const lead of ["44", "45"]) {
      await post(lead);
      await metaTick(jobs, company, deliver);
    }
    const queued = await lookup("44");
    expect(queued).toMatchObject({
      queued: true,
      assignee: owner.id,
      details: { invalid: { phone: "333 1234567 sera" }, values: { phone: null } },
    });
    expect((await bell()).filter((n) => n.kind === "meta_queue")).toHaveLength(1);
    expect(await personRights(business, company, owner, queued.contact, "export")).toMatchObject({
      data: { metaRequests: [{ lead: "44" }] },
    });
    expect(await metaQueued(ctx, queued.contact)).toBe(true);
    await personRights(business, company, owner, queued.contact, "erase");
    expect(await metaQueued(ctx, queued.contact)).toBe(false);
    expect(
      await metaAction(ctx, "assign", { contact: queued.contact, agent: giulia.id }),
    ).toBeNull();
    expect(
      (
        await admin.query(
          "select count(*)::int as n from weft.meta_requests where details::text like '%1234567 sera%'",
        )
      ).rows[0].n,
    ).toBe(0);
    for (const table of ["user_roles", "user_sites"]) {
      await metaAction(ctx, "recover", form);
      const ticket = await withCompany(
        jobs,
        company,
        async (c) => (await c.query("select weft.meta_job(null,null) as job")).rows[0].job,
      );
      expect(ticket.since).toBeGreaterThan(0);
      const rows = (
        await admin.query("delete from weft." + table + " where user_id=$1 returning *", [owner.id])
      ).rows;
      try {
        expect(
          await withCompany(
            jobs,
            company,
            async (c) =>
              (
                await c.query("select weft.meta_job($1,$2) as result", [
                  ticket.ticket,
                  { ids: ["888"] },
                ])
              ).rows[0].result,
          ),
        ).toBeNull();
        await admin.query("update weft.meta_forms set due=now()");
        expect(await metaTick(jobs, company, empty)).toBe(false);
      } finally {
        await admin.query(
          "insert into weft." +
            table +
            " select * from jsonb_populate_recordset(null::weft." +
            table +
            ",$1)",
          [JSON.stringify(rows)],
        );
      }
    }
    await save({ agent: "" });
    await metaTick(jobs, company, empty);
    await metaAction(ctx, "recover", form);
    await metaTick(jobs, company, async () =>
      Response.json({ error: { code: 190 } }, { status: 400 }),
    );
    expect((await bell()).find((n) => n.kind === "meta_blocked")).toMatchObject({ days: 90 });
    await save({ agent: "" });
    await metaTick(jobs, company, empty);
    expect((await bell()).some((n) => n.kind === "meta_blocked")).toBe(false);
    await setPersonSites(business, company, owner, owner.id, [torino]);
    await post("46");
    expect(await metaTick(jobs, company, deliver)).toBe(false);
    expect((await bell()).some((n) => n.kind === "meta_blocked")).toBe(true);
    expect(await lookup("46")).toBeUndefined();
    const roles = await readRoles(business, company, owner);
    const backup = await salesperson("Backup", milano);
    const manager = await salesperson("Manager", milano);
    const ownerRole = roles.find((role) => role.readyKey === "owner");
    const managerRole = roles.find((role) => role.readyKey === "site_manager");
    if (!ownerRole || !managerRole) throw Error("Missing roles");
    await setPersonRoles(business, company, owner, backup.id, [ownerRole.id]);
    await setPersonRoles(business, company, owner, manager.id, [managerRole.id]);
    await metaTick(jobs, company, async () =>
      Response.json({ id: "46", form_id: "12", created_time: "2026-01-01" }),
    );
    const rescued = await lookup("46");
    expect(rescued).toMatchObject({ assignee: backup.id, queued: true });
    const managerCtx = { ...ctx, actor: manager };
    expect(
      await metaAction({ ...ctx, actor: giulia }, "assign", {
        contact: rescued.contact,
        agent: giulia.id,
      }),
    ).toBeNull();
    expect(await lookup("46")).toMatchObject({ queued: true, assignee: backup.id });
    expect(
      (await metaView(managerCtx))?.requests
        ?.find((r) => r.contact === rescued.contact)
        ?.choices?.some((a) => a.id === giulia.id),
    ).toBe(true);
    expect(
      await metaAction(managerCtx, "assign", { contact: rescued.contact, agent: giulia.id }),
    ).toBe(true);
    expect(await lookup("46")).toMatchObject({ queued: false, assignee: giulia.id });
    const backupCtx = { ...ctx, actor: backup };
    const makeContact = (name: string) =>
      createContact(business, company, backup, { kind: "person", name, siteId: milano });
    const enqueue = async (lead: string) => {
      await post(lead);
      await metaTick(jobs, company, async () =>
        Response.json({
          id: lead,
          form_id: "12",
          created_time: "2026-01-01",
          field_data: [{ name: "full_name", values: ["Queue " + lead] }],
        }),
      );
      const row = await lookup(lead);
      expect(row.queued).toBe(true);
      return row.contact as string;
    };
    const x = await enqueue("47");
    const y = await makeContact("Survivor");
    const z = await makeContact("Final survivor");
    const activeQueue = async () =>
      (await metaView(managerCtx))?.requests?.filter((r) => r.queued).map((r) => r.contact) ?? [];
    const assign = (contact: string) =>
      metaAction(managerCtx, "assign", { contact, agent: giulia.id });
    await mergeContacts(business, company, backup, y, x);
    expect(await activeQueue()).toEqual([y]);
    expect(await metaQueued(managerCtx, y)).toBe(true);
    expect(await metaQueued(managerCtx, x)).toBe(false);
    expect(await assign(x)).toBeNull();
    expect(
      (await readNotifications(business, company, backup)).rows.some(
        (row) => row.kind === "meta_queue",
      ),
    ).toBe(true);
    await unmergeContacts(business, company, backup, y, x);
    expect(await activeQueue()).toEqual([x]);
    expect(await metaQueued(managerCtx, y)).toBe(false);
    expect(await metaQueued(managerCtx, x)).toBe(true);
    expect(await assign(y)).toBeNull();
    await mergeContacts(business, company, backup, y, x);
    await mergeContacts(business, company, backup, z, y);
    expect(await activeQueue()).toEqual([z]);
    expect(await metaQueued(managerCtx, z)).toBe(true);
    expect(await assign(y)).toBeNull();
    expect(await personRights(business, company, backup, z, "export")).toMatchObject({
      data: { metaRequests: [{ lead: "47" }] },
    });
    expect(await assign(z)).toBe(true);
    expect(await activeQueue()).toEqual([]);
    expect(await metaQueued(managerCtx, z)).toBe(false);
    expect(await lookup("47")).toMatchObject({ contact: x, assignee: backup.id, queued: false });
    expect(
      (await admin.query("select assignee from weft.contacts where id=$1", [z])).rows[0].assignee,
    ).toBe(giulia.id);
    expect(
      (await metaView({ ...ctx, actor: giulia }))?.requests?.some((r) => r.contact === z),
    ).toBe(true);
    const deleted = await enqueue("48");
    const keep = await makeContact("Restored");
    await mergeContacts(business, company, backup, keep, deleted);
    await unmergeContacts(business, company, backup, keep, deleted);
    expect(await personRights(business, company, backup, deleted, "erase")).toEqual({
      review: false,
    });
    expect(await assign(deleted)).toBeNull();
    expect(await activeQueue()).toEqual([]);
    expect(await metaQueued(backupCtx, deleted)).toBe(false);
    await changePlugin(business, company, owner, "disable", plugin);
    expect(await metaView(ctx)).toBeNull();
    expect((await post("24")).status).toBe(403);
  } finally {
    vi.unstubAllEnvs();
    await database.drop();
  }
});

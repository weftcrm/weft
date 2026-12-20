// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { expect, it } from "vitest";
import { runAutomation } from "../../src/automation/engine.ts";
import {
  BUSINESS_ROLE,
  changeAutomation,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listAutomations,
  type PersonActor,
  RUNTIME_ROLE,
  readContactStatuses,
  readRoles,
  runOnce,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";

it("runs each occurrence once and pauses on loss of the author, site, role or plugin", {
  timeout: 30000,
}, async () => {
  const db = await createTestDatabase();
  try {
    const runtime = db.pool(RUNTIME_ROLE),
      business = db.pool(BUSINESS_ROLE),
      jobs = db.pool(JOBS_ROLE);
    const company = randomUUID();
    const admin = await db.connect("admin");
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
    const site = await createSite(business, company, owner, "North");
    const other = await createSite(business, company, owner, "South");
    const roles = await readRoles(business, company, owner);
    const sales = roles.find((r) => r.readyKey === "sales");
    if (!sales) throw new Error("Missing role");
    await setPersonRoles(business, company, owner, user.id, [sales.id]);
    await setPersonSites(business, company, owner, user.id, [site]);
    const contactId = await createContact(business, company, user, {
      name: "Ada",
      kind: "person",
      siteId: site,
    });
    const card = {
      ...saluti,
      id: "com.example.test",
      actions: [
        {
          id: "shelf.add",
          version: 1,
          risk: "internal_write",
          effects: ["records.write"],
          calls: ["core.plugin.record.created@1"],
        },
      ],
      events: {
        emits: [],
        subscribes: [{ id: "core.contact.status_changed", version: 1, fields: ["contact_id"] }],
      },
    };
    expect(await installPlugin(business, company, owner, JSON.stringify(card))).toEqual({
      answer: "installed",
    });
    const definition = {
      name: "Shelf",
      plugin: card.id,
      trigger: "core.contact.status_changed@1",
      contactId,
      resource: "saluti.greeting",
      action: "shelf.add@1",
      label: "Entry",
      value: { ready: true },
    };
    const create = (trigger: string, action = definition.action) =>
      changeAutomation(business, company, owner, {
        op: "create",
        definition: { ...definition, trigger, action },
      });
    const list = () => listAutomations(business, company, owner);
    const read = async (id: string) => {
      const rule = (await list()).find((r) => r.id === id);
      if (!rule) throw new Error("Missing rule");
      return rule;
    };
    const assign = async (id: string, author: string) =>
      changeAutomation(business, company, owner, {
        op: "assign",
        id,
        revision: (await read(id)).revision,
        author,
      });
    const due = (id: string) =>
      admin.query("update weft.automation_rules set next_due='2020-03-29 01:30+00' where id=$1", [
        id,
      ]);
    const count = async () =>
      (
        await admin.query("select count(*)::int n from weft.plugin_data where contact_id=$1", [
          contactId,
        ])
      ).rows[0].n;
    await expect(listAutomations(business, company, user)).rejects.toMatchObject({ code: "42501" });
    await expect(
      changeAutomation(business, company, user, { op: "create", definition }),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(business.query("select weft.automation_run()")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(jobs.query("select * from weft.automation_list()")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(jobs.query("select * from weft.automation_rules")).rejects.toMatchObject({
      code: "42501",
    });
    expect(await create("every5m", "shelf.other@1")).toBeNull();
    const statuses = await readContactStatuses(business, company, owner);
    const [first, second] = statuses;
    if (!first || !second) throw new Error("Missing statuses");
    await setContactStatus(business, company, owner, contactId, second.id);
    const event = await create(definition.trigger);
    if (!event) throw new Error("Missing event");
    expect(await assign(event, user.id)).toBe(event);
    await due(event);
    expect(await runAutomation(jobs, company)).toBe("idle");
    await setContactStatus(business, company, owner, contactId, first.id);
    await due(event);
    await Promise.all([runOnce(jobs, company), runOnce(jobs, company)]);
    await runAutomation(jobs, company);
    expect(await count()).toBe(1);
    const facts = await admin.query(
      `select c.body->>'acting_for_user' as author from weft.audit_content c
         join weft.audit_facts f on f.id=c.fact_id
        where f.action_id='core.plugin.data.created' and c.body->>'rule'=$1`,
      [event],
    );
    expect(facts.rows).toEqual([{ author: user.id }]);
    expect(await read(event)).toMatchObject({ result: "saved", paused: false, authorId: user.id });
    const stale = (await read(event)).revision;
    await setPersonSites(business, company, owner, user.id, [other]);
    await due(event);
    expect(await runAutomation(jobs, company)).toBe("access");
    expect(await assign(event, user.id)).toBeNull();
    expect(
      await changeAutomation(business, company, owner, {
        op: "assign",
        revision: stale,
        id: event,
        author: owner.id,
      }),
    ).toBeNull();
    await setPersonSites(business, company, owner, user.id, [site]);
    expect(await assign(event, user.id)).toBe(event);
    await setPersonRoles(business, company, owner, user.id, []);
    await due(event);
    expect(await runAutomation(jobs, company)).toBe("access");
    await setPersonRoles(business, company, owner, user.id, [sales.id]);
    const daily = await create("01:30Z");
    if (!daily) throw new Error("Missing daily");
    expect(await assign(daily, user.id)).toBe(daily);
    await deactivatePerson(business, company, owner, user.id);
    await due(daily);
    expect(await runAutomation(jobs, company)).toBe("access");
    expect(await read(daily)).toMatchObject({ paused: true, result: "access" });
    expect(await assign(daily, user.id)).toBeNull();
    expect(await count()).toBe(1);
    expect(await assign(daily, owner.id)).toBe(daily);
    await due(daily);
    expect(await runAutomation(jobs, company)).toBe("saved");
    await due(daily);
    expect(await runAutomation(jobs, company)).toBe("conflict");
    expect(await count()).toBe(2);
    const interval = await create("every5m");
    if (!interval) throw new Error("Missing interval");
    const revision = (await read(interval)).revision;
    expect(
      await changeAutomation(business, company, owner, { op: "pause", id: interval, revision }),
    ).toBe(interval);
    await due(interval);
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await assign(interval, owner.id)).toBe(interval);
    await changePlugin(business, company, owner, "disable", card.id);
    await due(interval);
    expect(await runAutomation(jobs, company)).toBe("plugin");
    expect(await assign(interval, owner.id)).toBeNull();
    expect(await count()).toBe(2);
    await admin.query("set time zone 'Europe/Rome'");
    for (const date of ["2026-03-29", "2026-10-25"]) {
      const answer = await admin.query(
        "select weft.automation_next('01:30Z',$1::timestamptz) as slot",
        [`${date}T01:29:00Z`],
      );
      expect(answer.rows[0].slot.toISOString()).toBe(`${date}T01:30:00.000Z`);
    }
  } finally {
    await db.drop();
  }
});

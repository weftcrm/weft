// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { runAutomation } from "../../src/automation/engine.ts";
import {
  ASSISTANT_ROLE,
  BUSINESS_ROLE,
  changeAutomation,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  decidePurposeItem,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listAutomations,
  MIGRATOR_ROLE,
  openPurposeErasures,
  type PersonActor,
  personRights,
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
import { underErasureLock } from "./rights-lock.ts";

async function setup(legacy = false) {
  const db = await createTestDatabase({ migrate: !legacy });
  try {
    if (legacy) await migrate(await db.connect(MIGRATOR_ROLE), await loadShippedMigrations(), 204);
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
    const contactId = await createContact(business, company, legacy ? owner : user, {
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
    return {
      db,
      business,
      company,
      owner,
      user,
      admin,
      jobs,
      site,
      other,
      sales,
      card,
      contactId,
      definition,
      create,
      read,
      assign,
      due,
      count,
      list,
    };
  } catch (error) {
    await db.drop();
    throw error;
  }
}

it("runs each occurrence once and pauses on loss of the author, site, role or plugin", {
  timeout: 30000,
}, async () => {
  const {
    db,
    business,
    company,
    owner,
    user,
    admin,
    jobs,
    site,
    other,
    sales,
    card,
    contactId,
    definition,
    create,
    read,
    assign,
    due,
    count,
  } = await setup();
  try {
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

it("refuses values beyond either the JSON text or plugin storage limit", {
  timeout: 30000,
}, async () => {
  const { db, business, company, owner, definition, list } = await setup();
  try {
    for (const value of [Array(2700).fill(0), "x".repeat(8191)]) {
      expect(
        await changeAutomation(business, company, owner, {
          op: "create",
          definition: { ...definition, value },
        }),
      ).toBeNull();
    }
    expect(await list()).toHaveLength(0);
  } finally {
    await db.drop();
  }
});

it("pauses a failing write, runs the next rule and keeps other worker tasks alive", {
  timeout: 30000,
}, async () => {
  const { db, admin, jobs, company, create, due, read, count } = await setup();
  try {
    const bad = await create("every5m");
    const good = await create("01:30Z");
    if (!bad || !good) throw new Error("Missing rules");
    await admin.query(
      "alter table weft.plugin_data add constraint reject_record check (false) not valid",
    );
    await admin.query(
      "update weft.automation_rules set next_due='2019-01-01 00:00+00' where id=$1",
      [bad],
    );
    await due(good);
    await runOnce(jobs, company);
    expect(await read(bad)).toMatchObject({ paused: true, result: "error" });
    expect(await count()).toBe(0);
    await admin.query("alter table weft.plugin_data drop constraint reject_record");
    await runOnce(jobs, company);
    expect(await read(good)).toMatchObject({ paused: false, result: "saved" });
    expect(await count()).toBe(1);

    // A failure outside the per-rule transaction must not prevent dispatch.
    await admin.query("revoke execute on function weft.automation_run() from weft_jobs");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await runOnce(jobs, company)).dispatched).toBeTypeOf("number");
      expect(log).toHaveBeenCalledWith("weft worker: automation could not finish");
    } finally {
      log.mockRestore();
    }
  } finally {
    await db.drop();
  }
});

it("keeps a pending status event and an overdue UTC slot on active reassignment", {
  timeout: 30000,
}, async () => {
  const {
    db,
    jobs,
    company,
    create,
    due,
    assign,
    count,
    user,
    owner,
    business,
    contactId,
    definition,
  } = await setup();
  try {
    const event = await create(definition.trigger);
    const daily = await create("01:30Z");
    if (!event || !daily) throw new Error("Missing rules");
    const [, second] = await readContactStatuses(business, company, owner);
    if (!second) throw new Error("Missing status");
    await setContactStatus(business, company, owner, contactId, second.id);
    expect(await assign(event, user.id)).toBe(event);
    await due(event);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(
      (await listAutomations(business, company, owner)).find((r) => r.id === event),
    ).toMatchObject({ version: 2, resultVersion: 1 });
    expect(await runAutomation(jobs, company)).toBe("idle");
    await due(daily);
    expect(await assign(daily, owner.id)).toBe(daily);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await count()).toBe(2);
  } finally {
    await db.drop();
  }
});

it("waits for the owner to resume after storage recovers", { timeout: 30000 }, async () => {
  const { db, admin, jobs, company, create, due, read, count, assign, owner } = await setup();
  try {
    const rule = await create("every5m");
    if (!rule) throw new Error("Missing rule");
    const measure = (used: number) =>
      admin.query("select weft.record_disk_measurement(0,0,$1,0,0,10000000000,4000000000)", [used]);
    await due(rule);
    await measure(5000000000);
    expect(await runAutomation(jobs, company)).toBe("disk");
    await measure(0);
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await read(rule)).toMatchObject({ paused: true, result: "disk", resultVersion: 1 });
    expect(await count()).toBe(0);
    expect(await assign(rule, owner.id)).toBe(rule);
    await due(rule);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await count()).toBe(1);
  } finally {
    await db.drop();
  }
});

it("locks the team before a contact on automation creation and resumption", {
  timeout: 30000,
}, async () => {
  const { db, business, company, owner, admin, contactId, definition, read, assign } =
    await setup();
  try {
    const id = await underErasureLock(admin, company, contactId, () =>
      changeAutomation(business, company, owner, { op: "create", definition }),
    );
    if (!id) throw new Error("Missing automation");
    await changeAutomation(business, company, owner, {
      op: "pause",
      id,
      revision: (await read(id)).revision,
    });
    expect(await underErasureLock(admin, company, contactId, () => assign(id, owner.id))).toBe(id);
  } finally {
    await db.drop();
  }
});

it("upgrades rules without moving their cursor and rejects a stale edit", {
  timeout: 60000,
}, async () => {
  const { db, admin, business, company, owner, user, create, read, due, jobs, count, contactId } =
    await setup(true);
  try {
    const id = await create("every5m");
    if (!id) throw new Error("Missing rule");
    await due(id);
    const before = (await admin.query("select * from weft.automation_rules where id=$1", [id]))
      .rows[0];
    const client = await db.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(client, shipped);
    expect((await migrate(client, shipped)).applied).toEqual([]);
    expect(
      (await admin.query("select * from weft.automation_rules where id=$1", [id])).rows[0],
    ).toEqual(before);
    const first = await read(id);
    expect(first).toMatchObject({
      version: 1,
      revision: before.revision,
      history: [{ version: 1, name: "Shelf" }],
    });
    const edit = {
      op: "edit",
      id,
      revision: first.revision,
      definition: { name: "New shelf", label: "Replacement", value: { ready: false } },
    } as const;
    await expect(changeAutomation(business, company, user, edit)).rejects.toMatchObject({
      code: "42501",
    });
    expect(await changeAutomation(business, company, owner, edit)).toBe(id);
    await expect(
      changeAutomation(business, company, owner, {
        ...edit,
        definition: { ...edit.definition, name: "Stale" },
      }),
    ).rejects.toThrow("Read the latest revision");
    const assistant = db.pool(ASSISTANT_ROLE);
    for (const sql of [
      "select weft.automation_list()",
      "select weft.automation_change('edit',null,null,null,null)",
      "select * from weft.automation_revisions",
    ]) {
      await expect(assistant.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    expect(await read(id)).toMatchObject({
      name: "New shelf",
      version: 2,
      history: [{ name: "Shelf" }, { name: "New shelf" }],
    });
    for (const sql of [
      "update weft.automation_revisions set number=3",
      "delete from weft.automation_revisions",
      "select * from weft.automation_results",
    ]) {
      await expect(business.query(sql)).rejects.toMatchObject({ code: "42501" });
    }
    const exported = await personRights(business, company, owner, contactId, "export");
    expect(exported).toMatchObject({ review: true });
    expect(JSON.stringify(exported)).not.toContain("Replacement");
    await expect(
      withCompany(jobs, company, async (c) => {
        expect((await c.query("select weft.automation_run() as result")).rows[0].result).toBe(
          "saved",
        );
        throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect(await count()).toBe(0);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await read(id)).toMatchObject({ version: 2, resultVersion: 1, result: "saved" });
    expect(
      (
        await admin.query("select label,value from weft.plugin_data where contact_id=$1", [
          contactId,
        ])
      ).rows,
    ).toEqual([{ label: "Entry", value: { ready: true } }]);
    expect(
      (
        await admin.query(
          "select number,outcome from weft.automation_results where rule_id=$1 order by at_time",
          [id],
        )
      ).rows,
    ).toEqual([
      { number: 1, outcome: "stale" },
      { number: 1, outcome: "saved" },
    ]);
    await personRights(business, company, owner, contactId, "erase");
    const requests = await openPurposeErasures(business, company, owner);
    for (const request of requests.filter((row) => row.subject_id === contactId)) {
      for (const item of request.items.filter(
        (row) => row.kind === "automation" && row.outcome === "review",
      )) {
        expect(await decidePurposeItem(business, company, owner, item.id, "erase", null)).toBe(
          true,
        );
      }
    }
    expect(
      (await admin.query("select from weft.automation_rules where id=$1", [id])).rowCount,
    ).toBe(0);
    for (const table of ["automation_results", "automation_revisions"]) {
      expect((await admin.query(`select from weft.${table} where rule_id=$1`, [id])).rowCount).toBe(
        0,
      );
    }
  } finally {
    await db.drop();
  }
});

it("keeps the previous payload for pending changes and consumes each event once", {
  timeout: 30000,
}, async () => {
  const { db, admin, business, company, owner, create, read, due, jobs, contactId, definition } =
    await setup();
  try {
    const id = await create(definition.trigger);
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!id || !first || !second) throw new Error("Missing rule or status");
    await setContactStatus(business, company, owner, contactId, second.id);
    const revision = (await read(id)).revision;
    const edit = {
      op: "edit",
      id,
      revision,
      definition: { name: "Later", label: "Later", value: { ready: false } },
    } as const;
    const saves = await Promise.allSettled([
      changeAutomation(business, company, owner, edit),
      changeAutomation(business, company, owner, edit),
    ]);
    expect(saves).toContainEqual({ status: "fulfilled", value: id });
    expect(saves).toContainEqual({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringContaining("latest revision") }),
    });
    await setContactStatus(business, company, owner, contactId, first.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ version: 2, resultVersion: 1 });
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ version: 2, resultVersion: 2 });
    expect(
      await changeAutomation(business, company, owner, {
        ...edit,
        revision: (await read(id)).revision,
      }),
    ).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(
      (
        await admin.query("select label from weft.plugin_data where contact_id=$1 order by label", [
          contactId,
        ])
      ).rows,
    ).toEqual([{ label: "Entry" }, { label: "Later" }]);
  } finally {
    await db.drop();
  }
});

it("hands pending work to an authorized successor and retries the original slot after a plugin change", async () => {
  const {
    db,
    admin,
    business,
    company,
    owner,
    user,
    create,
    read,
    due,
    jobs,
    assign,
    count,
    contactId,
    definition,
  } = await setup();
  try {
    const id = await create(definition.trigger);
    const clock = await create("every5m");
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!id || !clock || !first || !second) throw Error("missing fixtures");
    await assign(id, user.id);
    await setContactStatus(business, company, owner, contactId, second.id);
    await assign(id, owner.id);
    await deactivatePerson(business, company, owner, user.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 2, version: 3 });
    expect(
      (
        await admin.query(
          "select body->>'acting_for_user' as author from weft.audit_content where body->>'rule'=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ author: owner.id }]);
    expect(await runAutomation(jobs, company)).toBe("idle");
    await due(clock);
    await changeAutomation(business, company, owner, {
      op: "edit",
      id: clock,
      revision: (await read(clock)).revision,
      definition: { name: "Later", label: "Later", value: true },
    });
    await admin.query(
      "update weft.plugins set context_revision=gen_random_uuid() where company_id=$1",
      [company],
    );
    expect(await runAutomation(jobs, company)).toBe("plugin");
    const token = (await read(clock)).revision;
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id: clock,
        revision: token,
        definition: { name: "Stale plugin", label: "Unapproved", value: true },
      }),
    ).toBeNull();
    const resume = { op: "assign", id: clock, revision: token, author: owner.id } as const;
    expect(await changeAutomation(business, company, owner, resume)).toBe(clock);
    expect(await changeAutomation(business, company, owner, resume)).toBeNull();
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id: clock,
        revision: (await read(clock)).revision,
        definition: { name: "Invalid", label: "", value: true },
      }),
    ).toBeNull();
    expect(
      (
        await admin.query(
          "select number,outcome from weft.automation_results where rule_id=$1 order by at_time",
          [clock],
        )
      ).rows,
    ).toEqual([
      { number: 1, outcome: "plugin" },
      { number: 2, outcome: "refused" },
      { number: 2, outcome: "stale" },
      { number: 3, outcome: "refused" },
    ]);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(clock)).toMatchObject({ resultVersion: 1, version: 3 });
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await count()).toBe(2);
    expect(
      (await admin.query("select label from weft.plugin_data where contact_id=$1", [contactId]))
        .rows,
    ).toEqual([{ label: "Entry" }, { label: "Entry" }]);
  } finally {
    await db.drop();
  }
});

it("retries the pre-refusal backlog but skips changes during the worker pause", async () => {
  const {
    db,
    admin,
    business,
    company,
    owner,
    user,
    create,
    read,
    due,
    jobs,
    assign,
    count,
    contactId,
    definition,
    other,
  } = await setup();
  try {
    const id = await create(definition.trigger);
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!id || !first || !second) throw Error("missing fixtures");
    await assign(id, user.id);
    await setContactStatus(business, company, owner, contactId, second.id);
    await setContactStatus(business, company, owner, contactId, first.id);
    await setPersonSites(business, company, owner, user.id, [other]);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("access");
    await setContactStatus(business, company, owner, contactId, second.id);
    await changeAutomation(business, company, owner, {
      op: "edit",
      id,
      revision: (await read(id)).revision,
      definition: { name: "Later", label: "Later", value: false },
    });
    expect(await assign(id, owner.id)).toBe(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 2 });
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await count()).toBe(2);
    await admin.query("delete from weft.automation_revisions where rule_id=$1", [id]);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("error");
    expect(await read(id)).toMatchObject({ paused: true, result: "error", resultVersion: null });
  } finally {
    await db.drop();
  }
});

it("keeps the original event boundary through a purpose hold, edit and release", async () => {
  const {
    db,
    admin,
    business,
    company,
    owner,
    create,
    read,
    due,
    jobs,
    assign,
    contactId,
    definition,
  } = await setup();
  try {
    const id = await create(definition.trigger);
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!id || !first || !second) throw Error("missing fixtures");
    await setContactStatus(business, company, owner, contactId, second.id);
    const item = randomUUID();
    await admin.query(
      `with request as (
      insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
        select company_id,contact_id,installation,'Test','sample','owner','review' from weft.automation_rules where id=$1
        returning company_id,id
    ), held as (
      insert into weft.purpose_erasure_items(company_id,id,erasure_id,kind,record_id,outcome,reason)
        select company_id,$2,id,'automation',$1,'review','undeclared' from request returning *
    ) insert into weft.purpose_holds(company_id,item_id,record_id,position,path,value)
        select company_id,id,record_id,1,'{}','{"paused":false}' from held`,
      [id, item],
    );
    await admin.query("update weft.automation_rules set paused=true where id=$1", [id]);
    expect(await assign(id, owner.id)).toBeNull();
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: { name: "Later", label: "Later", value: false },
      }),
    ).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("idle");
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    await admin.query("select weft.purpose_release($1)", [item]);
    await setContactStatus(business, company, owner, contactId, first.id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 1 });
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 2 });
    expect(await runAutomation(jobs, company)).toBe("idle");
  } finally {
    await db.drop();
  }
});

it("keeps work due before a manual pause and skips changes on both sides of a paused edit", async () => {
  const {
    db,
    admin,
    business,
    company,
    owner,
    create,
    read,
    due,
    jobs,
    assign,
    count,
    contactId,
    definition,
  } = await setup();
  try {
    const id = await create(definition.trigger);
    const clock = await create("every5m");
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!id || !clock || !first || !second) throw Error("missing fixtures");
    await setContactStatus(business, company, owner, contactId, second.id);
    for (const rule of [id, clock]) {
      await due(rule);
      expect(
        await changeAutomation(business, company, owner, {
          op: "pause",
          id: rule,
          revision: (await read(rule)).revision,
        }),
      ).toBe(rule);
    }
    await setContactStatus(business, company, owner, contactId, first.id);
    for (const rule of [id, clock]) {
      expect(
        await changeAutomation(business, company, owner, {
          op: "edit",
          id: rule,
          revision: (await read(rule)).revision,
          definition: { name: "Later", label: "Later", value: false },
        }),
      ).toBe(rule);
    }
    await setContactStatus(business, company, owner, contactId, second.id);
    expect(await runAutomation(jobs, company)).toBe("idle");
    for (const rule of [id, clock]) {
      expect(await assign(rule, owner.id)).toBe(rule);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await read(rule)).toMatchObject({ version: 4, resultVersion: 1 });
      expect(await runAutomation(jobs, company)).toBe("idle");
    }
    expect(await count()).toBe(2);
    expect(
      (await admin.query("select label from weft.plugin_data where contact_id=$1", [contactId]))
        .rows,
    ).toEqual([{ label: "Entry" }, { label: "Entry" }]);
    await setContactStatus(business, company, owner, contactId, first.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 4 });
    expect(await count()).toBe(3);
  } finally {
    await db.drop();
  }
});

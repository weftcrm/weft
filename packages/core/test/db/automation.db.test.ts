// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { runAutomation } from "../../src/automation/engine.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  ActionDeniedError,
  ASSISTANT_ROLE,
  type AutomationDraft,
  addContactActivity,
  automationCatalog,
  automationRegister,
  BUSINESS_ROLE,
  type ComposerCommand,
  changeAutomation,
  changeContactDetails,
  changePlugin,
  closeImportSession,
  composeAutomation,
  createContact,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  decidePurposeItem,
  INDEXER_ROLE,
  importSubjectRecord,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listAutomations,
  MIGRATOR_ROLE,
  markAllNotificationsRead,
  mergeContacts,
  openImportSession,
  openNotification,
  openNotificationTarget,
  openPurposeErasures,
  type PersonActor,
  personRights,
  previewAutomation,
  publishContactFields,
  RUNTIME_ROLE,
  readAutomationComposer,
  readContactActivities,
  readContactCustomFields,
  readContactStatuses,
  readNotification,
  readNotifications,
  readRecordForm,
  readRecordHistory,
  readRecordTypes,
  readRoles,
  readUnreadNotificationCount,
  requestContactIndex,
  runOnce,
  searchAuditActor,
  searchContactIndex,
  setContactCustomValue,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  type TaskAutomationDefinition,
  unmergeContacts,
  withCompany,
  writeRecordContract,
} from "../../src/index.ts";
import { applyState, currentState } from "../../src/recovery-state.ts";
import { createTestDatabase, openFullSession, openPasswordSession } from "../../src/testing.ts";
import { underErasureLock } from "./rights-lock.ts";

async function setup({ legacy = false, plugin = true, owned = false } = {}) {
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
    const contactId = await createContact(business, company, legacy || owned ? owner : user, {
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
    if (plugin)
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
      if (!rule || rule.restricted) throw new Error("Missing visible rule");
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

const taskOption = {
  plugin: null,
  pluginRevision: null,
  resource: "activities",
  action: "core.contact.activity_added@1",
  trigger: "core.contact.status_changed@1",
} as const;

function taskDefinition(contactId: string, assignee: string): TaskAutomationDefinition {
  return {
    name: "Check the change",
    label: "Call about the change",
    contactId,
    plugin: null,
    resource: taskOption.resource,
    action: taskOption.action,
    trigger: taskOption.trigger,
    value: { kind: "task", assignee, localTime: "2030-07-12T10:15" },
  };
}

it("previews a task without writes and commits it once across interruption, workers and restart", {
  timeout: 60000,
}, async () => {
  const { db, business, company, owner, admin, contactId, jobs, read, due, assign } = await setup({
    plugin: false,
    owned: true,
  });
  try {
    const definition = taskDefinition(contactId, owner.id);
    const reader = db.pool(BUSINESS_ROLE, 1);
    await reader.query("set default_transaction_read_only=on");
    const snapshot = async () =>
      (
        await admin.query(`
      select (select count(*) from weft.plugins) plugins,
        (select count(*) from weft.activities) tasks,
        (select count(*) from weft.automation_rules) rules,
        (select count(*) from weft.automation_revisions) revisions,
        (select count(*) from weft.automation_results) results,
        (select count(*) from weft.audit_facts) facts,
        (select count(*) from weft.action_attempts) attempts,
        (select count(*) from weft.jobs) jobs,
        (select count(*) from weft.outbox) outbox,
        (select count(*) from weft.external_effects) effects,
        (select array_agg(id order by id) from weft.session_proofs) proofs`)
      ).rows[0];
    const before = await snapshot();
    expect(before).toMatchObject({ plugins: "0", tasks: "0", rules: "0" });
    expect(await automationCatalog(reader, company, owner, contactId)).toEqual([
      taskOption,
      noticeOption,
    ]);
    const preview = await previewAutomation(reader, company, owner, definition);
    if (!preview) throw new Error("Missing task preview");
    expect(preview.effect).toMatchObject({
      kind: taskOption.action,
      contactId,
      task: { title: definition.label, ...definition.value },
    });
    for (const patch of [
      { trigger: "every5m" },
      { action: "other.write@1" },
      { plugin: "com.example.absent" },
      { resource: "other" },
      { label: "x".repeat(201) },
      { value: null },
      { value: { ...definition.value, kind: "meeting" } },
      { value: { ...definition.value, assignee: randomUUID() } },
      { value: { ...definition.value, localTime: "2030-03-31T02:30" } },
      { value: { ...definition.value, code: "extra" } },
    ]) {
      const bad = { ...definition, ...patch } as TaskAutomationDefinition;
      expect(await previewAutomation(reader, company, owner, bad)).toBeNull();
    }
    expect(await snapshot()).toEqual(before);
    for (const role of [JOBS_ROLE, BUSINESS_ROLE, ASSISTANT_ROLE, RUNTIME_ROLE] as const) {
      await expect(
        db
          .pool(role)
          .query("select weft.apply_contact_activity(null,null,null,null,null,null,null)"),
      ).rejects.toMatchObject({ code: "42501" });
    }
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!first || !second) throw new Error("Missing statuses");
    await setContactStatus(business, company, owner, contactId, second.id);
    const id = await changeAutomation(business, company, owner, preview.change);
    if (!id) throw new Error("Missing task rule");
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("idle");
    await setContactStatus(business, company, owner, contactId, first.id);
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: { name: "Later", label: "Another task", value: definition.value },
      }),
    ).toBe(id);
    await due(id);
    await expect(
      withCompany(jobs, company, async (c) => {
        expect((await c.query("select weft.automation_run() result")).rows[0].result).toBe("saved");
        throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect(await snapshot()).toMatchObject({ tasks: "0", results: "0" });
    const results = await Promise.all([
      runAutomation(jobs, company),
      runAutomation(db.pool(JOBS_ROLE), company),
    ]);
    expect(results.sort()).toEqual(["idle", "saved"]);
    expect(await read(id)).toMatchObject({
      enabled: true,
      version: 2,
      resultVersion: 1,
      result: "saved",
    });
    await due(id);
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("idle");
    const page = await readContactActivities(business, company, owner, contactId);
    expect(page?.rows).toMatchObject([{ kind: "task", title: definition.label, contactId }]);
    expect(
      (
        await admin.query(
          `select a.kind,a.title,a.assignee,a.created_by,a.contact_id,
          to_char(a.scheduled_local,'YYYY-MM-DD"T"HH24:MI') as local_time,
          f.actor_name,f.actor_kind,f.action_id,r.acting_for,r.number,r.occurrence
        from weft.activities a join weft.audit_facts f on f.id=a.id and f.target_id=a.contact_id
        join weft.automation_results r on r.id=a.id and r.rule_id=$1`,
          [id],
        )
      ).rows,
    ).toEqual([
      {
        kind: "task",
        title: definition.label,
        assignee: owner.id,
        created_by: owner.id,
        contact_id: contactId,
        local_time: definition.value.localTime,
        actor_name: "automation",
        actor_kind: "system",
        action_id: "core.contact.activity_added",
        acting_for: owner.id,
        number: 1,
        occurrence: expect.any(String),
      },
    ]);
    await setContactStatus(business, company, owner, contactId, second.id);
    expect(
      await changeAutomation(business, company, owner, {
        op: "pause",
        id,
        revision: (await read(id)).revision,
      }),
    ).toBe(id);
    await setContactStatus(business, company, owner, contactId, first.id);
    expect(await assign(id, owner.id)).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect((await admin.query("select title from weft.activities order by title")).rows).toEqual([
      { title: "Another task" },
      { title: definition.label },
    ]);
    const exported = await personRights(business, company, owner, contactId, "export");
    expect(exported).toMatchObject({ review: true });
    await personRights(business, company, owner, contactId, "erase");
    expect(await snapshot()).toMatchObject({
      rules: "0",
      revisions: "0",
      results: "0",
      tasks: "0",
    });
  } finally {
    await db.drop();
  }
});

it("denies the same task by hand, at save and in the worker after revocation", {
  timeout: 60000,
}, async () => {
  const { db, business, company, owner, user, admin, contactId, jobs, read, due, assign } =
    await setup({ plugin: false });
  try {
    // The task needs the ordinary activity grant even if notes cannot be written.
    await admin.query(`update weft.role_grants g set fields=array_remove(fields,'notes')
      from weft.roles r where r.id=g.role_id and r.ready_key='owner' and g.resource='contact'
      and g.operation='update' and 'notes'=any(g.fields)`);
    const definition = taskDefinition(contactId, user.id);
    const preview = await previewAutomation(business, company, owner, definition);
    if (!preview) throw new Error("Missing preview");
    const id = await changeAutomation(business, company, owner, preview.change);
    if (!id) throw new Error("Missing task rule");
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!first || !second) throw new Error("Missing statuses");
    await setContactStatus(business, company, owner, contactId, second.id);
    await admin.query(`update weft.role_grants g set fields=array_remove(fields,'activities')
      from weft.roles r where r.id=g.role_id and r.ready_key='owner' and g.resource='contact'
      and g.operation='update' and 'activities'=any(g.fields)`);
    await expect(
      addContactActivity(business, company, owner, contactId, {
        ...definition.value,
        title: definition.label,
      }),
    ).rejects.toBeInstanceOf(ActionDeniedError);
    expect(await automationCatalog(business, company, owner, contactId)).toEqual([noticeOption]);
    expect(await previewAutomation(business, company, owner, definition)).toBeNull();
    expect(await changeAutomation(business, company, owner, preview.change)).toBeNull();
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: { name: "Update", label: definition.label, value: definition.value },
      }),
    ).toBeNull();
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("access");
    expect(await read(id)).toMatchObject({
      paused: true,
      version: 1,
      resultVersion: 1,
      result: "access",
    });
    expect((await admin.query("select from weft.activities")).rowCount).toBe(0);
    // A paused edit still requires the editing owner's own activity grant.
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: { name: "Update", label: definition.label, value: definition.value },
      }),
    ).toBeNull();
    expect(await assign(id, owner.id)).toBeNull();
    await setContactStatus(business, company, owner, contactId, first.id);
    expect(await assign(id, user.id)).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect((await admin.query("select created_by from weft.activities")).rows).toEqual([
      { created_by: user.id },
    ]);
    const attempts = (
      await admin.query(
        `select number,acting_for,outcome,occurrence from weft.automation_results
      where rule_id=$1 and occurrence is not null order by at_time`,
        [id],
      )
    ).rows;
    expect(attempts).toEqual([
      { number: 1, acting_for: owner.id, outcome: "access", occurrence: expect.any(String) },
      { number: 1, acting_for: user.id, outcome: "saved", occurrence: attempts[0].occurrence },
    ]);
  } finally {
    await db.drop();
  }
});

it("rejects a missing assignee and stops pending work when the responsible person loses their site", {
  timeout: 60000,
}, async () => {
  const { db, business, company, owner, user, admin, contactId, jobs, read, due, assign, other } =
    await setup({ plugin: false });
  try {
    const definition = taskDefinition(contactId, user.id);
    expect(
      await changeAutomation(business, company, owner, {
        op: "create",
        definition: { ...definition, value: { ...definition.value, assignee: randomUUID() } },
      }),
    ).toBeNull();
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    if (!id) throw new Error("Missing rule");
    expect(await assign(id, user.id)).toBe(id);
    const [, second] = await readContactStatuses(business, company, owner);
    if (!second) throw new Error("Missing status");
    await setContactStatus(business, company, owner, contactId, second.id);
    await setPersonSites(business, company, owner, user.id, [other]);
    await expect(
      addContactActivity(business, company, user, contactId, {
        ...definition.value,
        title: definition.label,
      }),
    ).rejects.toBeInstanceOf(ActionDeniedError);
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: { name: "Edit", label: definition.label, value: definition.value },
      }),
    ).toBeNull();
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("access");
    expect(await read(id)).toMatchObject({
      paused: true,
      version: 2,
      resultVersion: 2,
      result: "access",
    });
    expect((await admin.query("select from weft.activities")).rowCount).toBe(0);
    expect(await assign(id, user.id)).toBeNull();
  } finally {
    await db.drop();
  }
});

const recoveryCases = ["eligible", "roleless", "deactivated"].flatMap((author) =>
  ["eligible", "deactivated", "same"].map((assignee) => ({ author, assignee })),
);

describe.each(recoveryCases)(
  "task recovery with $author author and $assignee assignee",
  ({ author, assignee }) => {
    let fixture: Awaited<ReturnType<typeof setup>>;
    beforeAll(async () => {
      fixture = await setup({ plugin: false });
    }, 60000);
    afterAll(async () => fixture?.db.drop());

    it.each([
      { active: true, pending: true },
      { active: true, pending: false },
      { active: false, pending: true },
      { active: false, pending: false },
    ])(
      "recovers active=$active pending=$pending",
      { timeout: 60000 },
      async ({ active, pending }) => {
        const { business, company, owner, user, admin, jobs, site, read, due, assign } = fixture;
        const person = (name: string) =>
          createPerson(
            business,
            company,
            owner,
            { name, email: `${randomUUID()}@example.test` },
            async () => "fixture",
          );
        const role = (await readRoles(business, company, owner)).find(
          (r) => r.readyKey === "owner",
        );
        if (!role) throw new Error("Missing role");
        const responsible = await person("Bruno");
        await setPersonRoles(business, company, owner, responsible, [role.id]);
        const original =
          assignee === "same"
            ? responsible
            : assignee === "eligible"
              ? user.id
              : await person("Nora");
        const contactId = await createContact(business, company, user, {
          name: "Example",
          kind: "person",
          siteId: site,
        });
        const definition = taskDefinition(contactId, original);
        const id = await changeAutomation(business, company, owner, { op: "create", definition });
        const [, second] = await readContactStatuses(business, company, owner);
        if (!id || !second) throw new Error("Missing rule or status");
        expect(await assign(id, responsible)).toBe(id);
        const event = () => setContactStatus(business, company, owner, contactId, second.id);
        if (pending) await event();
        if (assignee === "deactivated") await deactivatePerson(business, company, owner, original);
        if (author === "roleless") await setPersonRoles(business, company, owner, responsible, []);
        if (author === "deactivated") await deactivatePerson(business, company, owner, responsible);

        const inactive =
          assignee === "deactivated" || (assignee === "same" && author === "deactivated");
        const edit = async (target: string) =>
          changeAutomation(business, company, owner, {
            op: "edit",
            id,
            revision: (await read(id)).revision,
            definition: {
              name: definition.name,
              label: "Updated",
              value: { ...definition.value, assignee: target },
            },
          });
        const pause = async () =>
          changeAutomation(business, company, owner, {
            op: "pause",
            id,
            revision: (await read(id)).revision,
          });
        if (active) {
          // The owner can pause before the worker gets a turn, even with no eligible successor.
          if (author !== "eligible") expect(await edit(user.id)).toBeNull();
          expect(await pause()).toBe(id);
        } else if (author !== "eligible" || inactive) {
          await due(id);
          expect(await runAutomation(jobs, company)).toBe("access");
        } else {
          expect(await pause()).toBe(id);
        }
        if (inactive) expect(await assign(id, owner.id)).toBeNull();
        expect(await edit(randomUUID())).toBeNull();
        expect(await edit(user.id)).toBe(id);
        expect(await read(id)).toMatchObject({ paused: true, authorId: responsible });
        await due(id);
        expect(await runAutomation(jobs, company)).toBe("idle");
        if (author !== "eligible") expect(await assign(id, responsible)).toBeNull();
        expect(await assign(id, owner.id)).toBe(id);
        await due(id);
        if (!pending) {
          expect(await runAutomation(jobs, company)).toBe("idle");
          await event();
          await due(id);
        } else if (active && inactive) {
          // Manual pause preserves the original, as yet untried event.
          expect(await runAutomation(jobs, company)).toBe("access");
          expect(await assign(id, owner.id)).toBe(id);
          await due(id);
        }
        expect(await runAutomation(jobs, company)).toBe("saved");
        expect(await read(id)).toMatchObject({ paused: false, authorId: owner.id });
        await due(id);
        expect(await runAutomation(jobs, company)).toBe("idle");
        const preserved = pending && !inactive;
        const recipient = preserved ? original : user.id;
        const rows = await admin.query(
          `select a.created_by,a.assignee,a.title,n.recipient from weft.activities a
       left join weft.notifications n on n.company_id=a.company_id and n.subject_id=a.id and n.kind='task_assigned'
       where a.contact_id=$1`,
          [contactId],
        );
        expect(rows.rows).toEqual([
          {
            created_by: owner.id,
            assignee: recipient,
            title: preserved ? definition.label : "Updated",
            // An active account without roles can be named but cannot see the task.
            recipient: recipient === responsible && author === "roleless" ? null : recipient,
          },
        ]);
      },
    );
  },
);

it.each(["active", "deactivated"] as const)(
  "rechecks the %s original assignee for the successor when the author loses all roles",
  { timeout: 60000 },
  async (state) => {
    const { db, business, company, owner, user, admin, contactId, jobs, read, due, assign } =
      await setup({ plugin: false });
    try {
      const ownerRole = (await readRoles(business, company, owner)).find(
        (r) => r.readyKey === "owner",
      );
      if (!ownerRole) throw new Error("Missing owner role");
      await setPersonRoles(business, company, owner, user.id, [ownerRole.id]);
      const original = await createPerson(
        business,
        company,
        owner,
        { name: "Alex", email: "original@example.test" },
        async () => "fixture",
      );
      const definition = taskDefinition(contactId, original);
      const id = await changeAutomation(business, company, user, { op: "create", definition });
      const [first, second] = await readContactStatuses(business, company, owner);
      if (!id || !first || !second) throw new Error("Missing task rule or statuses");
      await setContactStatus(business, company, owner, contactId, second.id);
      await setContactStatus(business, company, owner, contactId, first.id);
      expect(
        await changeAutomation(business, company, owner, {
          op: "edit",
          id,
          revision: (await read(id)).revision,
          definition: {
            name: definition.name,
            label: "Replacement",
            value: { ...definition.value, assignee: owner.id },
          },
        }),
      ).toBe(id);
      await setPersonRoles(business, company, owner, user.id, []);
      if (state === "deactivated") await deactivatePerson(business, company, owner, original);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("access");
      expect(await read(id)).toMatchObject({ paused: true, resultVersion: 1 });
      expect(await assign(id, owner.id)).toBe(id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await read(id)).toMatchObject({ resultVersion: state === "active" ? 1 : 3 });

      // The correction covers only the event that the worker actually refused.
      if (state === "deactivated") {
        expect(await runAutomation(jobs, company)).toBe("access");
        expect(await read(id)).toMatchObject({ paused: true, resultVersion: 1 });
        expect(await assign(id, owner.id)).toBe(id);
        await due(id);
      }
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await read(id)).toMatchObject({ resultVersion: state === "active" ? 1 : 4 });
      expect(await runAutomation(jobs, company)).toBe("idle");
      const task = {
        created_by: owner.id,
        assignee: state === "active" ? original : owner.id,
        title: state === "active" ? definition.label : "Replacement",
      };
      expect(
        (await admin.query("select created_by,assignee,title from weft.activities")).rows,
      ).toEqual([task, task]);
    } finally {
      await db.drop();
    }
  },
);

it.each(["before", "after"] as const)(
  "retries only the refused task with an assignee corrected %s the worker pass",
  { timeout: 60000 },
  async (timing) => {
    const { db, business, company, owner, user, admin, contactId, jobs, read, due, assign } =
      await setup({ plugin: false, owned: true });
    try {
      const definition = taskDefinition(contactId, user.id);
      const id = await changeAutomation(business, company, owner, { op: "create", definition });
      const [first, second] = await readContactStatuses(business, company, owner);
      if (!id || !first || !second) throw new Error("Missing task rule or statuses");
      const edit = async (label: string) =>
        changeAutomation(business, company, owner, {
          op: "edit",
          id,
          revision: (await read(id)).revision,
          definition: {
            name: definition.name,
            label,
            value: { ...definition.value, assignee: owner.id },
          },
        });
      await setContactStatus(business, company, owner, contactId, second.id);
      await deactivatePerson(business, company, owner, user.id);
      if (timing === "before") expect(await edit("Corrected")).toBe(id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("access");
      expect(await read(id)).toMatchObject({ paused: true, resultVersion: 1 });
      expect((await admin.query("select from weft.activities")).rowCount).toBe(0);
      await setContactStatus(business, company, owner, contactId, first.id);
      if (timing === "after") expect(await edit("Corrected")).toBe(id);
      await setContactStatus(business, company, owner, contactId, second.id);
      expect(await assign(id, owner.id)).toBe(id);
      expect(await read(id)).toMatchObject({ paused: false, version: 3, resultVersion: 1 });
      // A later edit must not change the correction approved on resume.
      expect(await edit("Future")).toBe(id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await read(id)).toMatchObject({ paused: false, version: 4, resultVersion: 3 });
      expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("idle");
      const results = (
        await admin.query(
          `select number,outcome,occurrence from weft.automation_results
      where rule_id=$1 order by at_time`,
          [id],
        )
      ).rows;
      expect(results).toEqual([
        { number: 1, outcome: "access", occurrence: expect.any(String) },
        { number: 3, outcome: "saved", occurrence: results[0].occurrence },
      ]);
      expect((await admin.query("select assignee,title from weft.activities")).rows).toEqual([
        { assignee: owner.id, title: "Corrected" },
      ]);
      await setContactStatus(business, company, owner, contactId, first.id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await read(id)).toMatchObject({ resultVersion: 4 });
      expect((await admin.query("select title from weft.activities order by title")).rows).toEqual([
        { title: "Corrected" },
        { title: "Future" },
      ]);
    } finally {
      await db.drop();
    }
  },
);

it("notifies a colleague once like a manual task, even across a rollback and racing workers", {
  timeout: 60000,
}, async () => {
  const { db, business, company, owner, user, admin, contactId, jobs, due } = await setup({
    plugin: false,
  });
  try {
    const definition = taskDefinition(contactId, user.id);
    const notices = async () =>
      (
        await admin.query(
          `select n.actor,n.recipient,n.in_bell,n.emailed,a.title
      from weft.notifications n join weft.activities a on a.company_id=n.company_id and a.id=n.subject_id
      where n.kind='task_assigned' and a.contact_id=$1 order by a.title`,
          [contactId],
        )
      ).rows;
    await addContactActivity(business, company, owner, contactId, {
      ...definition.value,
      title: "Manual",
    });
    const notice = { actor: owner.id, recipient: user.id, in_bell: true, emailed: false };
    expect(await notices()).toEqual([{ ...notice, title: "Manual" }]);
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    const [, second] = await readContactStatuses(business, company, owner);
    if (!id || !second) throw new Error("Missing rule or status");
    await setContactStatus(business, company, owner, contactId, second.id);
    await due(id);
    await expect(
      withCompany(jobs, company, async (c) => {
        expect((await c.query("select weft.automation_run() result")).rows[0].result).toBe("saved");
        throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    expect(await notices()).toEqual([{ ...notice, title: "Manual" }]);
    const results = await Promise.all([
      runAutomation(jobs, company),
      runAutomation(db.pool(JOBS_ROLE), company),
    ]);
    expect(results.sort()).toEqual(["idle", "saved"]);
    await due(id);
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("idle");
    expect(await notices()).toEqual([
      { ...notice, title: definition.label },
      { ...notice, title: "Manual" },
    ]);
  } finally {
    await db.drop();
  }
});

it("previews only declared choices without writing even a session proof", {
  timeout: 30000,
}, async () => {
  const { db, business, company, owner, definition, admin, contactId, card, jobs, due } =
    await setup();
  try {
    const read = db.pool(BUSINESS_ROLE, 1);
    await read.query("set default_transaction_read_only=on");
    const snapshot = async () =>
      (
        await admin.query(`
      select (select count(*) from weft.automation_rules) as rules,
        (select count(*) from weft.automation_revisions) as revisions,
        (select count(*) from weft.automation_results) as results,
        (select count(*) from weft.plugin_data) as records,
        (select count(*) from weft.audit_facts) as facts,
        (select count(*) from weft.action_attempts) as attempts,
        (select count(*) from weft.jobs) as jobs,
        (select count(*) from weft.outbox) as outbox,
        (select count(*) from weft.external_effects) as effects,
        (select array_agg(id order by id) from weft.session_proofs) as proofs`)
      ).rows;
    const before = await snapshot();
    const choices = await automationCatalog(read, company, owner, contactId);
    const expected = [definition.trigger, "daily", "every5m"].map((trigger) => ({
      plugin: card.id,
      pluginRevision: expect.any(String),
      resource: definition.resource,
      action: definition.action,
      trigger,
    }));
    expect(choices).toEqual([...expected, taskOption, noticeOption]);
    const preview = (patch: Record<string, unknown>) =>
      previewAutomation(read, company, owner, { ...definition, ...patch });
    for (const patch of [
      { trigger: "core.contact.activity_completed@1" },
      { trigger: "24:00Z" },
      { action: "shelf.add@2" },
      { resource: "saluti.other" },
      { plugin: "com.example.other" },
      { value: Array(2700).fill(0) },
      { value: "x".repeat(8191) },
      { value: "invalid\0text" },
      { code: "unsupported" },
    ])
      expect(await preview(patch)).toBeNull();
    const toJSON = vi.fn(() => "untrusted");
    expect(await preview({ value: { toJSON } })).toBeNull();
    expect(toJSON).not.toHaveBeenCalled();
    expect(await preview({ trigger: "23:59Z", value: null })).toMatchObject({
      change: { definition: { trigger: "23:59Z" } },
      effect: { value: null },
    });
    expect(await preview({})).toMatchObject({ change: { definition } });
    const plan = await preview({ trigger: "every5m" });
    if (!plan) throw new Error("Missing preview");
    expect(plan.effect).toEqual({
      kind: "core.plugin.record.created@1",
      contactId,
      plugin: card.id,
      resource: definition.resource,
      label: definition.label,
      value: definition.value,
    });
    expect(await snapshot()).toEqual(before);
    const id = await changeAutomation(business, company, owner, plan.change);
    if (!id) throw new Error("Missing rule");
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(
      (await admin.query("select contact_id,resource,label,value from weft.plugin_data")).rows,
    ).toEqual([
      {
        contact_id: contactId,
        resource: plan.effect.resource,
        label: plan.effect.label,
        value: plan.effect.value,
      },
    ]);
  } finally {
    await db.drop();
  }
});

it("checks the live declaration and grants again when saving a preview", {
  timeout: 30000,
}, async () => {
  const { db, business, company, owner, user, definition, admin, contactId, card, list } =
    await setup();
  try {
    const catalog = async () =>
      (await automationCatalog(business, company, owner, contactId)).filter(
        (c) => c.plugin !== null,
      );
    const preview = () => previewAutomation(business, company, owner, definition);
    const ownerRole = (await readRoles(business, company, owner)).find(
      (r) => r.readyKey === "owner",
    );
    if (!ownerRole) throw new Error("Missing owner role");
    await setPersonRoles(business, company, owner, user.id, [ownerRole.id]);
    const delegated = await previewAutomation(business, company, user, definition);
    if (!delegated) throw new Error("Missing second owner's preview");
    await setPersonRoles(business, company, owner, user.id, []);
    await expect(automationCatalog(business, company, user, contactId)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(changeAutomation(business, company, user, delegated.change)).rejects.toMatchObject(
      { code: "42501" },
    );
    const original = await preview();
    if (!original) throw new Error("Missing preview");
    await changePlugin(business, company, owner, "disable", card.id);
    expect(await catalog()).toEqual([]);
    expect(await preview()).toBeNull();
    await changePlugin(business, company, owner, "enable", card.id);
    expect(await changeAutomation(business, company, owner, original.change)).toBeNull();
    const current = await preview();
    if (!current) throw new Error("Missing refreshed preview");
    const update = (manifest: unknown) =>
      admin.query("update weft.plugins set manifest=$1 where plugin_id=$2", [manifest, card.id]);
    const activity = "core.contact.activity_completed@1";
    await update({
      ...card,
      events: {
        emits: [],
        subscribes: [{ id: "core.contact.activity_completed", version: 1, fields: ["contact_id"] }],
      },
    });
    expect((await catalog()).map((c) => c.trigger)).toEqual([activity, "daily", "every5m"]);
    expect(
      await previewAutomation(business, company, owner, { ...definition, trigger: activity }),
    ).toMatchObject({ change: { definition: { trigger: activity } } });
    expect(await preview()).toBeNull();
    expect(await changeAutomation(business, company, owner, current.change)).toBeNull();
    await update({ ...card, actions: card.actions.map((a) => ({ ...a, calls: [] })) });
    expect(await catalog()).toEqual([]);
    await update({
      ...card,
      data: { ...card.data, grants: card.data.grants.filter((g) => g.op !== "create") },
    });
    expect(await catalog()).toEqual([]);
    await update(card);
    const allowed = await preview();
    if (!allowed) throw new Error("Missing preview before revocation");
    await admin.query(`update weft.role_grants g set fields=array_remove(fields,'status')
      from weft.roles r where r.id=g.role_id and r.ready_key='owner' and g.resource='contact'
      and g.operation='read' and 'status'=any(g.fields)`);
    expect((await catalog()).map((c) => c.trigger)).toEqual(["daily", "every5m"]);
    expect(await preview()).toBeNull();
    expect(await changeAutomation(business, company, owner, allowed.change)).toBeNull();
    const clock = await previewAutomation(business, company, owner, {
      ...definition,
      trigger: "every5m",
    });
    if (!clock) throw new Error("Missing clock preview");
    await admin.query(`delete from weft.role_grants g using weft.roles r where r.id=g.role_id
      and r.ready_key='owner' and g.resource='contact' and g.operation='update'`);
    expect(await catalog()).toEqual([]);
    expect(await preview()).toBeNull();
    expect(await changeAutomation(business, company, owner, clock.change)).toBeNull();
    expect(await list()).toHaveLength(0);
  } finally {
    await db.drop();
  }
});

it("keeps the catalog and preview in the full web owner's company", {
  timeout: 30000,
}, async () => {
  const { db, business, company, owner, user, definition, contactId } = await setup();
  try {
    for (const actor of [
      user,
      { ...owner, credential: user.credential },
      {
        ...owner,
        credential: { kind: "web" as const, session: await openPasswordSession(db, owner.id) },
      },
    ]) {
      await expect(automationCatalog(business, company, actor, contactId)).rejects.toMatchObject({
        code: "42501",
      });
      await expect(previewAutomation(business, company, actor, definition)).rejects.toMatchObject({
        code: "42501",
      });
    }
    for (const role of [RUNTIME_ROLE, JOBS_ROLE, ASSISTANT_ROLE] as const) {
      const pool = db.pool(role);
      await expect(
        pool.query("select * from weft.automation_catalog(null,null,null)"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(pool.query("select weft.automation_create(null,null)")).rejects.toMatchObject({
        code: "42501",
      });
    }
    const other = await setup();
    try {
      await expect(
        automationCatalog(business, other.company, owner, contactId),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        previewAutomation(other.business, other.company, owner, definition),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await automationCatalog(business, company, owner, other.contactId)).toEqual([]);
      expect(await previewAutomation(business, company, owner, other.definition)).toBeNull();
      const plan = await previewAutomation(business, company, owner, definition);
      if (!plan) throw new Error("Missing preview");
      expect(
        await changeAutomation(other.business, other.company, other.owner, {
          ...plan.change,
          definition: other.definition,
        }),
      ).toBeNull();
      expect(await other.list()).toEqual([]);
    } finally {
      await other.db.drop();
    }
  } finally {
    await db.drop();
  }
});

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
    // A paused plugin rule still requires the existing author's access on edit.
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id: daily,
        revision: (await read(daily)).revision,
        definition: { name: "Update", label: "Entry", value: { ready: true } },
      }),
    ).toBeNull();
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

it("keeps the plugin cursor and pending revision when upgrading to native tasks", {
  timeout: 60000,
}, async () => {
  const {
    db,
    business,
    company,
    owner,
    contactId,
    jobs,
    admin,
    due,
    create,
    definition,
    count,
    read,
  } = await setup({ legacy: true });
  try {
    const id = await create(definition.trigger);
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!id || !first || !second) throw new Error("Missing statuses or rule");
    const migrator = await db.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 206);
    expect(
      await previewAutomation(business, company, owner, taskDefinition(contactId, owner.id)),
    ).toBeNull();
    await setContactStatus(business, company, owner, contactId, second.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    const before = (await admin.query("select * from weft.automation_rules")).rows;
    await setContactStatus(business, company, owner, contactId, first.id);
    await migrate(migrator, shipped);
    expect((await admin.query("select * from weft.automation_rules")).rows).toEqual(
      before.map((row) => ({
        ...row,
        last_record_skip: null,
        service_id: null,
        service_scope: null,
        service_rights: null,
        service_hold: null,
        service_block: null,
      })),
    );
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: { name: "New", label: "Later", value: {} },
      }),
    ).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await count()).toBe(2);
    expect((await admin.query("select label from weft.plugin_data")).rows).toEqual([
      { label: "Entry" },
      { label: "Entry" },
    ]);
    expect(await read(id)).toMatchObject({ version: 2, resultVersion: 1 });
  } finally {
    await db.drop();
  }
});

it("upgrades rules without moving their cursor and rejects a stale edit", {
  timeout: 60000,
}, async () => {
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
    count,
    contactId,
    definition,
  } = await setup({ legacy: true });
  try {
    const id = await create("every5m");
    if (!id) throw new Error("Missing rule");
    await due(id);
    const before = (await admin.query("select * from weft.automation_rules where id=$1", [id]))
      .rows[0];
    const client = await db.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(client, shipped, 205);
    expect(await automationCatalog(business, company, owner, contactId)).toEqual([]);
    expect(await previewAutomation(business, company, owner, definition)).toBeNull();
    expect(
      await changeAutomation(business, company, owner, {
        op: "create",
        definition,
        pluginRevision: randomUUID(),
      }),
    ).toBeNull();
    expect((await read(id)).version).toBe(1);
    await migrate(client, shipped);
    expect((await migrate(client, shipped)).applied).toEqual([]);
    expect(
      (await admin.query("select * from weft.automation_rules where id=$1", [id])).rows[0],
    ).toEqual({
      ...before,
      last_record_skip: null,
      service_id: null,
      service_scope: null,
      service_rights: null,
      service_hold: null,
      service_block: null,
    });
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

const noticeOption = {
  ...taskOption,
  action: "core.contact.status_notified@1",
  resource: "notifications",
} as const;
const fieldOption = {
  ...taskOption,
  action: "core.contact.custom_value_changed@1",
  resource: "custom_fields",
} as const;

function notice(contactId: string, recipient: string) {
  return {
    name: "Status notice",
    label: "Status",
    contactId,
    plugin: null,
    trigger: taskOption.trigger,
    action: noticeOption.action,
    resource: noticeOption.resource,
    value: { recipient },
  } as const;
}

function fieldChange(contactId: string, fieldId: string, value: string) {
  return {
    name: "Change a field",
    label: "Update",
    contactId,
    plugin: null,
    trigger: taskOption.trigger,
    action: fieldOption.action,
    resource: fieldOption.resource,
    value: { fieldId, value },
  } as const;
}

type Fixture = Awaited<ReturnType<typeof setup>>;
const schema = (properties: Record<string, unknown>) =>
  JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    additionalProperties: false,
  });
async function publish({ business, company, owner, contactId }: Fixture) {
  const fields = {
    first: { type: "string", title: "First" },
    second: { type: "string", title: "Second" },
  };
  await publishContactFields(business, company, owner, schema(fields), "team");
  await publishContactFields(
    business,
    company,
    owner,
    schema({ ...fields, hidden: { type: "string", title: "Private" } }),
    "owner",
  );
  const view = await readContactCustomFields(business, company, owner, contactId);
  const id = (key: string) => {
    const field = view?.fields.find((f) => f.key === key);
    if (!field) throw new Error(key);
    return field.id;
  };
  return { first: id("first"), second: id("second"), hidden: id("hidden") };
}

describe.each(["eligible", "roleless", "deactivated"])(
  "status effects with %s author",
  (author) => {
    let fixture: Fixture;
    let fields: Awaited<ReturnType<typeof publish>>;
    beforeAll(async () => {
      fixture = await setup({ plugin: false });
      fields = await publish(fixture);
    }, 60000);
    afterAll(async () => fixture?.db.drop());
    it.each(
      ["recipient", "lost recipient", "self", "field", "lost field"].flatMap((target) =>
        [true, false].flatMap((active) =>
          [true, false].map((pending) => ({ target, active, pending })),
        ),
      ),
    )(
      "repairs $target active=$active pending=$pending",
      { timeout: 60000 },
      async ({ target, active, pending }) => {
        const { business, company, owner, user, admin, jobs, site, read, due, assign } = fixture;
        const person = async (name: string) => {
          const id = await createPerson(
            business,
            company,
            owner,
            { name, email: `${randomUUID()}@example.test` },
            async () => "fixture",
          );
          const role = (await readRoles(business, company, owner)).find(
            (r) => r.readyKey === "owner",
          );
          if (!role) throw new Error("Missing role");
          await setPersonRoles(business, company, owner, id, [role.id]);
          return id;
        };
        const responsible = await person("Alex");
        const recipient =
          target === "self"
            ? responsible
            : target === "lost recipient"
              ? await person("Sam")
              : user.id;
        const contact = await createContact(business, company, user, {
          name: "Example",
          kind: "person",
          siteId: site,
        });
        const field = target.endsWith("field");
        const definition = field
          ? fieldChange(contact, fields.first, '"initial"')
          : notice(contact, recipient);
        const id = await changeAutomation(business, company, owner, { op: "create", definition });
        const [, second] = await readContactStatuses(business, company, owner);
        if (!id || !second) throw new Error("Missing rule or status");
        expect(await assign(id, responsible)).toBe(id);
        const event = () => setContactStatus(business, company, owner, contact, second.id);
        if (pending) await event();
        if (target === "lost field")
          await admin.query(
            "update weft.contact_custom_fields set grant_field='private_custom_fields' where id=$1",
            [fields.first],
          );
        if (target === "lost recipient")
          await deactivatePerson(business, company, owner, recipient);
        if (author === "roleless") await setPersonRoles(business, company, owner, responsible, []);
        if (author === "deactivated") await deactivatePerson(business, company, owner, responsible);
        const invalid = target.startsWith("lost") || (target === "self" && author !== "eligible");
        const edit = async (targetId: string) =>
          changeAutomation(business, company, owner, {
            op: "edit",
            id,
            revision: (await read(id)).revision,
            definition: {
              name: definition.name,
              label: definition.label,
              value: field ? { fieldId: targetId, value: '"fixed"' } : { recipient: targetId },
            },
          });
        if (active || (!invalid && author === "eligible")) {
          expect(
            await changeAutomation(business, company, owner, {
              op: "pause",
              id,
              revision: (await read(id)).revision,
            }),
          ).toBe(id);
        } else {
          await due(id);
          expect(await runAutomation(jobs, company)).toBe("access");
          expect(await read(id)).toMatchObject({ paused: true, resultVersion: 2 });
        }
        if (invalid) expect(await assign(id, owner.id)).toBeNull();
        expect(await edit(field ? fields.hidden : randomUUID())).toBeNull();
        expect(await edit(field ? fields.second : owner.id)).toBe(id);
        expect((await read(id)).paused).toBe(true);
        if (author !== "eligible") expect(await assign(id, responsible)).toBeNull();
        expect(await assign(id, owner.id)).toBe(id);
        await due(id);
        if (!pending) {
          expect(await runAutomation(jobs, company)).toBe("idle");
          await event();
          await due(id);
        } else if (active && invalid) {
          expect(await runAutomation(jobs, company)).toBe("access");
          expect(await assign(id, owner.id)).toBe(id);
          await due(id);
        }
        expect(await runAutomation(jobs, company)).toBe("saved");
        await due(id);
        expect(await runAutomation(jobs, company)).toBe("idle");
        const preserved = pending && !invalid;
        if (field) {
          expect(
            (
              await admin.query(
                "select field_id,data from weft.contact_custom_values where contact_id=$1",
                [contact],
              )
            ).rows,
          ).toEqual([
            {
              field_id: preserved ? fields.first : fields.second,
              data: preserved ? "initial" : "fixed",
            },
          ]);
        } else {
          expect(
            (
              await admin.query(
                "select recipient,emailed from weft.notifications where subject_id=$1",
                [contact],
              )
            ).rows,
          ).toEqual([{ recipient: preserved ? recipient : owner.id, emailed: false }]);
        }
        await admin.query(
          "update weft.contact_custom_fields set grant_field='custom_fields' where id=$1",
          [fields.first],
        );
        await admin.query("update weft.automation_rules set next_due='infinity' where id=$1", [id]);
      },
    );
  },
);

it("requires status read access for the notification fact and admits only the system writer", {
  timeout: 60000,
}, async () => {
  const { db, business, company, owner, user, contactId, jobs, admin, due } = await setup({
    plugin: false,
  });
  try {
    const warehouse = (await readRoles(business, company, owner)).find(
      (r) => r.readyKey === "warehouse",
    );
    const [, next] = await readContactStatuses(business, company, owner);
    if (!warehouse || !next) throw new Error("Missing role or status");
    const action = "core.contact.status_notified";
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    await expect(
      admin.query("select weft.audit_registered('user',$1,$2,1,'contact',$3)", [
        owner.id,
        action,
        contactId,
      ]),
    ).rejects.toMatchObject({ code: "42501", message: "the action does not allow this actor" });
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: notice(contactId, user.id),
    });
    if (!id) throw new Error("Missing notification rule");
    await setContactStatus(business, company, owner, contactId, next.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    const history = (after?: string) =>
      readRecordHistory(business, company, user, "contact", contactId, after);
    const fact = (await history())?.rows.find((row) => row.action === action);
    if (!fact) throw new Error("Missing status notification in sales history");
    expect(await readUnreadNotificationCount(business, company, user)).toBe(1);

    // A visible change after the notice must survive a hidden pagination anchor.
    await changeContactDetails(business, company, user, contactId, [
      { field: "name", from: "Ada", to: "Adele" },
    ]);
    // Keep the site and the contact. Only the built-in Warehouse role remains.
    await setPersonRoles(business, company, owner, user.id, [warehouse.id]);
    const visible = await history();
    expect(visible?.rows.map((row) => row.action)).toEqual([
      "core.contact.details_changed",
      "core.contact.created",
    ]);
    expect(visible?.next).toBeNull();
    expect(await history(fact.id)).toEqual(visible);
    expect(await readNotifications(business, company, user)).toMatchObject({ rows: [], unread: 0 });
    expect(await readUnreadNotificationCount(business, company, user)).toBe(0);
    expect(await markAllNotificationsRead(business, company, user)).toBe(0);
    expect(await personRights(business, company, user, contactId, "export")).toBeNull();
    await expect(
      searchAuditActor(business, company, user, owner.id, "Review"),
    ).rejects.toBeInstanceOf(ActionDeniedError);
    const audit = await searchAuditActor(business, company, owner, owner.id, "Review");
    expect(audit.rows.map((row) => row.action)).not.toContain(action);
  } finally {
    await db.drop();
  }
});

it("previews two effects read-only, rolls them back, races workers and hides a delivered notice after revocation", {
  timeout: 60000,
}, async () => {
  const fixture = await setup({ plugin: false });
  const { db, business, company, owner, user, contactId, jobs, admin, due } = fixture;
  try {
    const { first, hidden } = await publish(fixture);
    const reader = db.pool(BUSINESS_ROLE, 1);
    await reader.query("set default_transaction_read_only=on");
    expect(await automationCatalog(reader, company, owner, contactId)).toEqual([
      taskOption,
      fieldOption,
      noticeOption,
    ]);
    const large = JSON.stringify("a".repeat(16382));
    const field = fieldChange(contactId, first, large);
    for (const definition of [
      fieldChange(contactId, hidden, '"no"'),
      fieldChange(contactId, randomUUID(), '"no"'),
      fieldChange(contactId, first, "false"),
      fieldChange(contactId, first, "1e1000"),
      fieldChange(contactId, first, JSON.stringify("a".repeat(16383))),
      notice(contactId, randomUUID()),
    ]) {
      expect(await previewAutomation(reader, company, owner, definition)).toBeNull();
      expect(
        await changeAutomation(business, company, owner, { op: "create", definition }),
      ).toBeNull();
    }
    for (const resource of ["consents", "prices", "private_custom_fields", "status", "protected"]) {
      const definition = { ...field, resource } as typeof field;
      expect(await previewAutomation(reader, company, owner, definition)).toBeNull();
      expect(
        await changeAutomation(business, company, owner, { op: "create", definition }),
      ).toBeNull();
    }
    const ids: string[] = [];
    for (const definition of [notice(contactId, user.id), field]) {
      const preview = await previewAutomation(reader, company, owner, definition);
      expect(preview?.effect).toEqual({
        kind: definition.action,
        contactId,
        resource: definition.resource,
        value: definition.value,
      });
      if (!preview) throw new Error("Missing preview");
      const id = await changeAutomation(business, company, owner, preview.change);
      if (!id) throw new Error("Missing rule");
      ids.push(id);
      await due(id);
    }
    for (const invalid of [
      { fieldId: first },
      { fieldId: first, extra: "x".repeat(9000) },
      { fieldId: first, value: null },
    ]) {
      await expect(
        admin.query("update weft.automation_rules set value=$1 where id=$2", [invalid, ids[1]]),
      ).rejects.toMatchObject({ code: "23514", constraint: "automation_rules_value_check" });
    }
    const [, second] = await readContactStatuses(business, company, owner);
    if (!second) throw new Error("Missing status");
    await setContactStatus(business, company, owner, contactId, second.id);
    await expect(
      withCompany(jobs, company, async (c) => {
        for (const _id of ids)
          expect((await c.query("select weft.automation_run() result")).rows[0].result).toBe(
            "saved",
          );
        throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    const counts = async () =>
      (
        await admin.query(`select
    (select count(*) from weft.notifications) notices,
    (select count(*) from weft.contact_custom_values) fields,
    (select count(*) from weft.automation_results) results,
    (select count(*) from weft.notification_emails) mail,
    (select count(*) from weft.external_effects) external`)
      ).rows[0];
    expect(await counts()).toEqual({
      notices: "0",
      fields: "0",
      results: "0",
      mail: "0",
      external: "0",
    });
    expect(
      await Promise.all([runAutomation(jobs, company), runAutomation(db.pool(JOBS_ROLE), company)]),
    ).toEqual(["saved", "saved"]);
    for (const id of ids) {
      await due(id);
      expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("idle");
    }
    expect(await counts()).toEqual({
      notices: "1",
      fields: "1",
      results: "2",
      mail: "0",
      external: "0",
    });
    expect(
      (
        await admin.query(
          `select f.action_id,h.acting_for,h.number from weft.audit_facts f
    join weft.automation_results h on f.id=h.id where f.target_id=$1 and f.actor_name='automation' order by f.action_id`,
          [contactId],
        )
      ).rows,
    ).toEqual(
      ["core.contact.custom_value_changed", "core.contact.status_notified"].map((action_id) => ({
        action_id,
        acting_for: owner.id,
        number: 1,
      })),
    );
    expect(
      (await readContactCustomFields(business, company, owner, contactId))?.fields.find(
        (f) => f.id === first,
      )?.value,
    ).toBe(large);
    const page = await readNotifications(business, company, user);
    expect(page.rows).toEqual([
      {
        id: expect.any(String),
        createdAt: expect.any(String),
        kind: "contact_status",
        read: false,
      },
    ]);
    const entry = page.rows[0];
    if (!entry) throw new Error("Missing notification");
    expect(await openNotification(business, company, owner, entry.id)).toBeNull();
    expect(await openNotification(business, company, user, entry.id)).toBe(contactId);
    await setPersonRoles(business, company, owner, user.id, []);
    expect((await readNotifications(business, company, user)).rows).toEqual([]);
    expect(await readNotification(business, company, user, entry.id)).toBeNull();
    expect(await openNotification(business, company, user, entry.id)).toBeNull();
    expect(await previewAutomation(reader, company, owner, notice(contactId, user.id))).toBeNull();
  } finally {
    await db.drop();
  }
});

it("checks ordinary field and status grants on save and execution and preserves exact JSON", {
  timeout: 60000,
}, async () => {
  const fixture = await setup({ plugin: false });
  const { db, business, company, owner, user, contactId, jobs, admin, due, read, assign } = fixture;
  try {
    await publishContactFields(
      business,
      company,
      owner,
      schema({
        details: {
          title: "Details",
          type: "object",
          properties: {
            values: { type: "array", items: { type: "number" } },
            done: { type: "boolean" },
            empty: { type: "null" },
          },
          additionalProperties: false,
        },
      }),
      "team",
    );
    const field = (await readContactCustomFields(business, company, owner, contactId))?.fields[0];
    const [first, second] = await readContactStatuses(business, company, owner);
    if (!field || !first || !second) throw new Error("Missing field or status");
    const raw = '{"values":[123456789012345.123456789012345,0],"done":false,"empty":null}';
    const manual = (value: string) =>
      setContactCustomValue(business, company, owner, contactId, field.id, "team", value);
    await manual(raw);
    const expected = (await readContactCustomFields(business, company, owner, contactId))?.fields[0]
      ?.value;
    expect(expected).toContain("123456789012345.123456789012345");
    await manual("{}");
    const definitions = [fieldChange(contactId, field.id, raw), notice(contactId, user.id)];
    const ids: string[] = [];
    for (const definition of definitions) {
      const id = await changeAutomation(business, company, owner, { op: "create", definition });
      if (!id) throw new Error("Missing rule");
      ids.push(id);
    }
    await setContactStatus(business, company, owner, contactId, second.id);
    await admin.query(`update weft.role_grants g set fields=array_remove(array_remove(fields,'custom_fields'),'status')
      from weft.roles r where r.id=g.role_id and r.ready_key='owner' and g.resource='contact'
      and g.operation='update' and fields && '{custom_fields,status}'`);
    await expect(manual(raw)).rejects.toBeInstanceOf(ActionDeniedError);
    await expect(
      setContactStatus(business, company, owner, contactId, first.id),
    ).rejects.toBeInstanceOf(ActionDeniedError);
    expect(await automationCatalog(business, company, owner, contactId)).toEqual([taskOption]);
    for (const definition of definitions) {
      expect(await previewAutomation(business, company, owner, definition)).toBeNull();
      expect(
        await changeAutomation(business, company, owner, { op: "create", definition }),
      ).toBeNull();
    }
    for (const id of ids) {
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("access");
      expect(await read(id)).toMatchObject({ paused: true, resultVersion: 1 });
    }
    expect(
      (await readContactCustomFields(business, company, owner, contactId))?.fields[0]?.value,
    ).toBe("{}");
    expect((await readNotifications(business, company, user)).rows).toEqual([]);
    for (const id of ids) {
      expect(await assign(id, user.id)).toBe(id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
    }
    expect(
      (await readContactCustomFields(business, company, owner, contactId))?.fields[0]?.value,
    ).toBe(expected);
    expect((await readNotifications(business, company, user)).rows).toHaveLength(1);
  } finally {
    await db.drop();
  }
});

it("rolls back both directions of a status feedback loop and records the stops", {
  timeout: 60000,
}, async () => {
  const fixture = await setup({ plugin: false });
  const { db, business, company, owner, user, site, contactId, jobs, admin, due, read, assign } =
    fixture;
  try {
    const { first, second } = await publish(fixture);
    const other = await createContact(business, company, user, {
      name: "Other",
      kind: "person",
      siteId: site,
    });
    const [start, next] = await readContactStatuses(business, company, owner);
    if (!start || !next) throw new Error("Missing statuses");
    const rules: string[] = [];
    for (const contact of [contactId, other]) {
      const id = await changeAutomation(business, company, owner, {
        op: "create",
        definition: fieldChange(contact, first, '"feedback"'),
      });
      if (!id) throw new Error("Missing rule");
      rules.push(id);
      await setContactStatus(business, company, owner, contact, next.id);
      await setContactStatus(business, company, owner, contact, start.id);
    }
    // The shipped actions cannot emit a status change. Use a test-only
    // trigger to deliver a real, audited second event on the other contact.
    await admin.query(`create table public.feedback as
     select distinct on (contact_id) * from weft.contact_status_changes order by contact_id,seq desc;
     delete from weft.contact_status_changes where id in (select id from public.feedback);
     create function public.feedback_event() returns trigger language plpgsql security definer set search_path='' as $$
     begin
       insert into weft.contact_status_changes(company_id,contact_id,from_status,to_status,changed_by,call_id)
       select company_id,contact_id,from_status,to_status,changed_by,call_id from public.feedback where contact_id<>new.contact_id;
       return new;
     end $$;
     create trigger feedback after insert on weft.contact_custom_values for each row
       when (new.field_id='${first}') execute function public.feedback_event()`);
    for (const id of rules) {
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("error");
      expect(await read(id)).toMatchObject({ paused: true, result: "error", resultVersion: 1 });
    }
    expect((await admin.query("select outcome,number from weft.automation_results")).rows).toEqual([
      { outcome: "cycle", number: 1 },
      { outcome: "cycle", number: 1 },
    ]);
    expect((await admin.query("select from weft.contact_custom_values")).rowCount).toBe(0);
    expect((await admin.query("select from weft.contact_status_changes")).rowCount).toBe(2);
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("idle");

    // Leave the feedback trigger in place. Only a corrected target can succeed.
    for (const id of rules) {
      expect(
        await changeAutomation(business, company, owner, {
          op: "edit",
          id,
          revision: (await read(id)).revision,
          definition: {
            name: "Corrected",
            label: "Update",
            value: { fieldId: second, value: '"fixed"' },
          },
        }),
      ).toBe(id);
      expect(await assign(id, owner.id)).toBe(id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await read(id)).toMatchObject({ paused: false, resultVersion: 3 });
    }
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(
      (await admin.query("select field_id,data from weft.contact_custom_values")).rows,
    ).toEqual([
      { field_id: second, data: "fixed" },
      { field_id: second, data: "fixed" },
    ]);
  } finally {
    await db.drop();
  }
});

it("rejects a retired or incompatible field, pins a repair to one event and skips the pause", {
  timeout: 60000,
}, async () => {
  const fixture = await setup({ plugin: false });
  const { db, business, company, owner, contactId, jobs, admin, due, read, assign } = fixture;
  try {
    const { first, second } = await publish(fixture);
    const [start, next] = await readContactStatuses(business, company, owner);
    if (!start || !next) throw new Error("Missing status");
    const definition = fieldChange(contactId, first, '"original"');
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    if (!id) throw new Error("Missing rule");
    const edit = async (value: string) =>
      changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: {
          name: definition.name,
          label: definition.label,
          value: { fieldId: second, value },
        },
      });
    await setContactStatus(business, company, owner, contactId, next.id);
    await setContactStatus(business, company, owner, contactId, start.id);
    // Published definitions are additive today. Simulate a later incompatible
    // publication and then a retirement without changing the saved UUID.
    await admin.query(`update weft.record_type_versions set schema=jsonb_set(schema,'{properties,first}','{"type":"boolean"}')
   where schema->'properties' ? 'first'`);
    expect(await previewAutomation(business, company, owner, definition)).toBeNull();
    expect(
      await changeAutomation(business, company, owner, { op: "create", definition }),
    ).toBeNull();
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("access");
    expect(await edit('"fixed"')).toBe(id);
    await setContactStatus(business, company, owner, contactId, next.id);
    expect(await assign(id, owner.id)).toBe(id);
    expect(await edit('"future"')).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 3 });
    expect((await admin.query("select data from weft.contact_custom_values")).rows).toEqual([
      { data: "fixed" },
    ]);
    await admin.query(
      `update weft.record_type_versions set schema=schema #- '{properties,first}' where schema->'properties' ? 'first'`,
    );
    expect(await runAutomation(jobs, company)).toBe("access");
    expect(await read(id)).toMatchObject({ resultVersion: 1, paused: true });
    expect(await assign(id, owner.id)).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 5 });
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect((await admin.query("select data from weft.contact_custom_values")).rows).toEqual([
      { data: "future" },
    ]);
  } finally {
    await db.drop();
  }
});

it("retains a pending 0207 task across migration and erases the new effects with their contact", {
  timeout: 60000,
}, async () => {
  const { db, business, company, owner, contactId, jobs, admin, due } = await setup({
    legacy: true,
    plugin: false,
  });
  try {
    const migrator = await db.connect(MIGRATOR_ROLE);
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped, 207);
    const task = await changeAutomation(business, company, owner, {
      op: "create",
      definition: taskDefinition(contactId, owner.id),
    });
    const [start, next] = await readContactStatuses(business, company, owner);
    if (!start || !next || !task) throw new Error("Missing task or status");
    await setContactStatus(business, company, owner, contactId, next.id);
    const definition = notice(contactId, owner.id);
    expect(await previewAutomation(business, company, owner, definition)).toBeNull();
    await migrate(migrator, shipped);
    await due(task);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    if (!id) throw new Error("Missing notice rule");
    await setContactStatus(business, company, owner, contactId, start.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect((await readNotifications(business, company, owner)).rows).toHaveLength(1);
    const action = "core.contact.status_notified";
    const fact = (
      await readRecordHistory(business, company, owner, "contact", contactId)
    )?.rows.find((row) => row.action === action);
    if (!fact) throw new Error("Missing status notification in owner history");
    const exported = await personRights(business, company, owner, contactId, "export");
    expect(exported).toMatchObject({ review: true });
    expect(JSON.stringify(exported)).not.toContain(action);
    expect(JSON.stringify(exported)).not.toContain(fact.id);
    await personRights(business, company, owner, contactId, "erase");
    for (const table of [
      "notifications",
      "automation_rules",
      "automation_revisions",
      "automation_results",
    ]) {
      expect((await admin.query(`select from weft.${table}`)).rowCount).toBe(0);
    }
  } finally {
    await db.drop();
  }
});

it("enforces the ordinary unique index and accepts an explicit correction after conflict", {
  timeout: 60000,
}, async () => {
  const fixture = await setup({ plugin: false });
  const { db, business, company, owner, contactId, jobs, site, due, read, assign } = fixture;
  try {
    const { first } = await publish(fixture);
    const other = await createContact(business, company, owner, {
      name: "Other",
      kind: "person",
      siteId: site,
    });
    await setContactCustomValue(business, company, owner, other, first, "team", '"taken"');
    await requestContactIndex(business, company, owner, first, "unique");
    await runOnce(jobs, company, { indexer: db.pool(INDEXER_ROLE) });
    const definition = fieldChange(contactId, first, '"taken"');
    expect(await previewAutomation(business, company, owner, definition)).toBeNull();
    await expect(
      setContactCustomValue(
        business,
        company,
        owner,
        contactId,
        first,
        "team",
        definition.value.value,
      ),
    ).rejects.toMatchObject({ problem: "duplicate" });
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    const [, next] = await readContactStatuses(business, company, owner);
    if (!id || !next) throw new Error("Missing rule or status");
    await setContactStatus(business, company, owner, contactId, next.id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("conflict");
    expect(await read(id)).toMatchObject({ resultVersion: 1, paused: true });
    expect(
      await changeAutomation(business, company, owner, {
        op: "edit",
        id,
        revision: (await read(id)).revision,
        definition: {
          name: definition.name,
          label: definition.label,
          value: { fieldId: first, value: '"available"' },
        },
      }),
    ).toBe(id);
    expect(await assign(id, owner.id)).toBe(id);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await read(id)).toMatchObject({ resultVersion: 3 });
    expect(await searchContactIndex(business, company, owner, first, '"available"')).toEqual([
      { id: contactId, name: "Ada" },
    ]);
    expect(await searchContactIndex(business, company, owner, first, '"taken"')).toEqual([
      { id: other, name: "Other" },
    ]);
  } finally {
    await db.drop();
  }
});

async function recordSource({ business, company, owner, site }: Fixture) {
  const typeId = await writeRecordContract(business, company, owner, {
    operation: "define",
    name: randomUUID(),
    schema: schema({ code: { type: "string" } }),
  });
  const versionId = (await readRecordTypes(business, company, owner, typeId))?.selected?.versions[0]
    ?.id;
  if (!versionId) throw Error("Missing version");
  return { typeId, versionId, siteId: site };
}
function recordNotice(source: Awaited<ReturnType<typeof recordSource>>, recipient: string) {
  return {
    name: "Check a record",
    label: "Record notice",
    contactId: null,
    plugin: null,
    trigger: "core.record.saved@1",
    action: "core.record.notified@1",
    resource: "notifications",
    value: { ...source, recipient },
  } as const;
}

it("keeps the contact mandatory on plugin and native contact rules and the record queue private", async () => {
  const { db, business, company, owner, contactId, admin, create } = await setup();
  try {
    for (const id of [
      await create("every5m"),
      await create("core.contact.status_changed@1"),
      await changeAutomation(business, company, owner, {
        op: "create",
        definition: notice(contactId, owner.id),
      }),
    ]) {
      expect(id).toBeTruthy();
      await expect(
        admin.query("update weft.automation_rules set contact_id=null where id=$1", [id]),
      ).rejects.toMatchObject({ code: "23514", constraint: "automation_binding" });
    }
    for (const role of [
      RUNTIME_ROLE,
      BUSINESS_ROLE,
      JOBS_ROLE,
      ASSISTANT_ROLE,
      INDEXER_ROLE,
    ] as const) {
      const client = await db.connect(role);
      await expect(
        client.query("select * from weft.automation_record_events"),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        client.query("select last_record_skip from weft.automation_rules"),
      ).rejects.toMatchObject({ code: "42501" });
    }
  } finally {
    await db.drop();
  }
}, 60000);

it("does not enqueue historical imports or restored rows even with a matching rule enabled", async () => {
  const f = await setup({ plugin: false });
  const { db, business, company, owner, contactId, admin, jobs, due } = f;
  try {
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, owner.id),
    });
    if (!id) throw Error("Missing rule");
    const session = await openImportSession(business, company, owner, {
      source: "archive",
      adapterKind: "subject_records",
      batchKey: "notes",
    });
    expect(
      await importSubjectRecord(business, company, owner, session, {
        sourceTable: "archive",
        sourceKey: "note",
        kind: "note",
        contactId,
        createdAt: "2019-10-10T08:00:00Z",
        authorNotRecorded: true,
        body: "Archived note",
        policy: { subjects: [contactId], origin: "note", label: "operational" },
      }),
    ).toMatchObject({ outcome: "applied" });
    await closeImportSession(business, company, owner, session, "completed");
    // The historical adapter accepts notes and plugin data. Restoring a
    // native row directly must also bypass the live writer.
    await admin.query(
      "insert into weft.records(company_id,id,version_id,site_id,assignee,data) values($1,$2,$3,$4,$5,'{}')",
      [company, randomUUID(), source.versionId, source.siteId, owner.id],
    );
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(0);
    expect((await admin.query("select from weft.notifications")).rowCount).toBe(0);
  } finally {
    await db.drop();
  }
}, 60000);

it("record events use a read-only catalog, survive a killed worker and deliver once under concurrent retries", async () => {
  const f = await setup({ plugin: false });
  const { company, business, db, admin, user, owner, site, due, read } = f;
  try {
    const source = await recordSource(f);
    const definition = recordNotice(source, user.id);
    const reader = db.pool(BUSINESS_ROLE, 1);
    await reader.query("set default_transaction_read_only=on");
    expect(await automationCatalog(reader, company, owner, source)).toEqual([
      { ...noticeOption, trigger: definition.trigger, action: definition.action },
    ]);
    await expect(automationCatalog(reader, company, user, source)).rejects.toMatchObject({
      code: "42501",
    });
    for (const bad of [
      { versionId: randomUUID() },
      { typeId: randomUUID() },
      { siteId: f.other },
      { recipient: randomUUID() },
    ]) {
      const draft = { ...definition, value: { ...definition.value, ...bad } };
      expect(await previewAutomation(reader, company, owner, draft)).toBeNull();
      expect(
        await changeAutomation(business, company, owner, { op: "create", definition: draft }),
      ).toBeNull();
    }
    const preview = await previewAutomation(reader, company, owner, definition);
    expect(preview?.effect).toEqual({
      kind: definition.action,
      resource: "notifications",
      contactId: null,
      value: definition.value,
    });
    if (!preview) throw Error("Missing preview");
    const create = () =>
      writeRecordContract(business, company, user, {
        operation: "create",
        siteId: site,
        versionId: source.versionId,
        data: '{"code":"Original"}',
      });
    await create();
    const id = await changeAutomation(business, company, owner, preview.change);
    if (!id) throw Error("Missing rule");
    const record = await create();
    for (const code of ["Original", "Edit", "Again"])
      await writeRecordContract(business, company, user, {
        operation: "change",
        target: record,
        data: JSON.stringify({ code }),
      });
    const counts = async () =>
      (
        await admin.query(`select (select count(*)::int from weft.automation_record_events) pending,
   (select count(*)::int from weft.notifications) notices,
   (select count(*)::int from weft.automation_results) results,
   (select count(*)::int from weft.audit_facts where action_id='core.record.notified') facts,
   (select count(*)::int from weft.external_effects) external`)
      ).rows[0];
    expect(await counts()).toEqual({ pending: 3, notices: 0, results: 0, facts: 0, external: 0 });
    await due(id);
    const crash = await db.connect(JOBS_ROLE);
    await crash.query("begin");
    await crash.query("select set_config('weft.company_id',$1,true)", [company]);
    const {
      rows: [attempt],
    } = await crash.query("select weft.automation_run() result,pg_backend_pid() pid");
    expect(attempt.result).toBe("saved");
    await admin.query("select pg_terminate_backend($1,5000)", [attempt.pid]);
    expect(await counts()).toEqual({ pending: 3, notices: 0, results: 0, facts: 0, external: 0 });
    const runs = await Promise.all(
      Array.from({ length: 4 }, () => runAutomation(db.pool(JOBS_ROLE), company)),
    );
    expect(runs.sort()).toEqual(["idle", "saved", "saved", "saved"]);
    await due(id);
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("idle");
    expect(await counts()).toEqual({ pending: 0, notices: 3, results: 3, facts: 3, external: 0 });
    expect(await read(id)).toMatchObject({ result: "saved", resultVersion: 1, paused: false });
    const bell = await readNotifications(business, company, user);
    expect(bell.unread).toBe(3);
    expect(JSON.stringify(bell)).not.toMatch(/Original|Again|Edit/);
    const first = bell.rows[0];
    if (!first) throw Error("Missing notification");
    expect(Object.keys(first).sort()).toEqual(["createdAt", "id", "kind", "read"]);
    expect(await openNotificationTarget(business, company, user, first.id)).toEqual({
      kind: "record",
      id: record,
    });
    const history = (after?: string) =>
      readRecordHistory(business, company, user, "record", record, after);
    expect((await history())?.rows.filter((r) => r.action === "core.record.notified")).toHaveLength(
      3,
    );
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    await expect(
      admin.query("select weft.audit_registered('user',$1,'core.record.notified',1,'record',$2)", [
        user.id,
        record,
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await setPersonSites(business, company, owner, user.id, [f.other]);
    expect(await readNotifications(business, company, user, first.id)).toMatchObject({
      rows: [],
      unread: 0,
    });
    expect(await readUnreadNotificationCount(business, company, user)).toBe(0);
    expect(await markAllNotificationsRead(business, company, user)).toBe(0);
    expect(await readNotification(business, company, user, first.id)).toBeNull();
    expect(await openNotificationTarget(business, company, user, first.id)).toBeNull();
    expect(await history(first.id)).toEqual(
      await readRecordHistory(business, company, user, "record", randomUUID()),
    );
    await expect(listAutomations(business, company, user)).rejects.toMatchObject({ code: "42501" });
    const exported = await personRights(business, company, owner, f.contactId, "export");
    expect(JSON.stringify(exported)).not.toContain(first.id);
    expect(JSON.stringify(exported)).not.toContain(record);
  } finally {
    await db.drop();
  }
}, 60000);

it("record events discard other sites, incompatible versions and invisible records without a public trace", async () => {
  const f = await setup({ plugin: false });
  const { company, business, db, admin, owner, user, due, read, jobs } = f;
  try {
    const source = await recordSource(f);
    const definition = recordNotice(source, owner.id);
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    if (!id) throw Error("Missing rule");
    const before = await read(id);
    const create = (siteId = f.site, versionId = source.versionId) =>
      writeRecordContract(business, company, owner, {
        operation: "create",
        siteId,
        versionId,
        data: "{}",
      });
    const old = await create(f.other);
    const skip = async (reason: string) => {
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("idle");
      expect(await read(id)).toEqual(before);
      expect(
        (await admin.query("select last_record_skip from weft.automation_rules where id=$1", [id]))
          .rows[0].last_record_skip,
      ).toBe(reason);
      expect((await admin.query("select from weft.automation_results")).rowCount).toBe(0);
      expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(0);
    };
    await skip("site");
    await writeRecordContract(business, company, owner, {
      operation: "publish",
      target: source.typeId,
      schema: schema({ code: { type: "string" }, extra: { type: "boolean" } }),
    });
    const next = (await readRecordTypes(business, company, owner, source.typeId))?.selected
      ?.versions[0]?.id;
    if (!next || next === source.versionId) throw Error("Missing new version");
    await create(f.site, next);
    await skip("version");
    const hidden = await writeRecordContract(business, company, user, {
      operation: "create",
      siteId: f.site,
      versionId: source.versionId,
      data: "{}",
      policy: { subjects: [f.contactId], origin: "health", label: "operational" },
    });
    // No new skip reason at all. A record deleted after enqueue still
    // exercises the worker's unreadable branch.
    await skip("version");
    const deleted = await create();
    await writeRecordContract(business, company, owner, { operation: "delete", target: deleted });
    await skip("unreadable");
    expect(await readRecordHistory(business, company, owner, "record", hidden)).toBeNull();
    expect(await readUnreadNotificationCount(business, company, owner)).toBe(0);
    await writeRecordContract(business, company, owner, {
      operation: "change",
      target: old,
      data: '{"code":"Still south"}',
    });
    await skip("site");
    await create();
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await readUnreadNotificationCount(business, company, owner)).toBe(1);
  } finally {
    await db.drop();
  }
}, 60000);

it("retains a pending status across a merge refusal, undo and resume", async () => {
  const f = await setup({ plugin: false });
  const { company, business, db, contactId, owner, user, jobs, read, due, assign } = f;
  try {
    const survivor = await createContact(business, company, user, {
      name: "Ada",
      kind: "person",
      siteId: f.site,
    });
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: notice(contactId, user.id),
    });
    const [, next] = await readContactStatuses(business, company, owner);
    if (!id || !next) throw Error("Missing status");
    await setContactStatus(business, company, owner, contactId, next.id);
    await mergeContacts(business, company, owner, survivor, contactId);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("access");
    expect((await read(id)).paused).toBe(true);
    await unmergeContacts(business, company, owner, survivor, contactId);
    expect(await assign(id, owner.id)).toBe(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await readUnreadNotificationCount(business, company, user)).toBe(1);
  } finally {
    await db.drop();
  }
}, 60000);

describe.each(["live", "published", "retired", "withdrawn"])(
  "record events with %s source",
  (sourceState) => {
    let f: Fixture;
    let source: Awaited<ReturnType<typeof recordSource>>;
    let replacement: typeof source;
    beforeAll(async () => {
      f = await setup({ plugin: false });
      source = await recordSource(f);
      replacement = await recordSource(f);
      if (sourceState === "published")
        await writeRecordContract(f.business, f.company, f.owner, {
          operation: "publish",
          target: source.typeId,
          schema: schema({ code: { type: "string" }, extra: { type: "boolean" } }),
        });
    }, 60000);
    afterAll(async () => f?.db.drop());
    it.each(
      ["eligible", "roleless", "deactivated"].flatMap((author) =>
        ["eligible", "lost", "self"].flatMap((recipient) =>
          [true, false].flatMap((active) =>
            [true, false].map((pending) => ({ author, recipient, active, pending })),
          ),
        ),
      ),
    )(
      "repairs author=$author recipient=$recipient active=$active pending=$pending",
      { timeout: 60000 },
      async ({ author, recipient, active, pending }) => {
        const { admin, company, owner, business, jobs, read, assign, due } = f;
        const manager = (await readRoles(business, company, owner)).find(
          (r) => r.readyKey === "site_manager",
        );
        if (!manager) throw Error("Missing role");
        const person = async () => {
          const id = await createPerson(
            business,
            company,
            owner,
            { name: "Manager", email: `${randomUUID()}@example.test` },
            async () => "fixture",
          );
          await setPersonRoles(business, company, owner, id, [manager.id]);
          await setPersonSites(business, company, owner, id, [f.site]);
          return id;
        };
        const responsible = await person();
        const initial =
          recipient === "self" ? responsible : recipient === "lost" ? await person() : owner.id;
        const definition = recordNotice(source, initial);
        const id = await changeAutomation(business, company, owner, { op: "create", definition });
        if (!id) throw Error("Missing rule");
        expect(await assign(id, responsible)).toBe(id);
        const pause = async () =>
          changeAutomation(business, company, owner, {
            op: "pause",
            id,
            revision: (await read(id)).revision,
          });
        const event = (v = source) =>
          writeRecordContract(business, company, owner, {
            operation: "create",
            siteId: f.site,
            versionId: v.versionId,
            data: "{}",
          });
        const retired = sourceState === "retired" || sourceState === "withdrawn";
        const target = retired ? replacement : source;
        const edit = async () =>
          changeAutomation(business, company, owner, {
            op: "edit",
            id,
            revision: (await read(id)).revision,
            definition: {
              name: definition.name,
              label: definition.label,
              value: { ...target, recipient: owner.id },
            },
          });
        const invalidRecipient =
          recipient === "lost" || (recipient === "self" && author !== "eligible");
        const changeSource = async (on: boolean) => {
          if (sourceState === "retired")
            await admin.query("update weft.record_types set active=$1 where id=$2", [
              on,
              source.typeId,
            ]);
          if (sourceState === "withdrawn")
            await admin.query("update weft.record_type_versions set active=$1 where id=$2", [
              on,
              source.versionId,
            ]);
        };
        try {
          if (pending) await event();
          if (!active) expect(await pause()).toBe(id);
          if (recipient === "lost") await deactivatePerson(business, company, owner, initial);
          if (author === "roleless")
            await setPersonRoles(business, company, owner, responsible, []);
          if (author === "deactivated")
            await deactivatePerson(business, company, owner, responsible);
          await changeSource(false);
          if (active) {
            if (retired) expect(await edit()).toBeNull();
            if (retired || invalidRecipient || author !== "eligible") {
              await due(id);
              expect(await runAutomation(jobs, company)).toBe("access");
              expect(await read(id)).toMatchObject({ paused: true, resultVersion: 2 });
            } else expect(await pause()).toBe(id);
          }
          if (retired || invalidRecipient) expect(await assign(id, owner.id)).toBeNull();
          expect(await edit()).toBe(id);
          expect((await read(id)).paused).toBe(true);
          await event(target);
          if (author !== "eligible") expect(await assign(id, responsible)).toBeNull();
          expect(await assign(id, owner.id)).toBe(id);
          await due(id);
          if (pending && !retired) {
            expect(await runAutomation(jobs, company)).toBe("saved");
            expect((await read(id)).resultVersion).toBe(
              invalidRecipient ? (await read(id)).version : 2,
            );
          }
          expect(await runAutomation(jobs, company)).toBe("idle");
          await event(target);
          await due(id);
          expect(await runAutomation(jobs, company)).toBe("saved");
          expect(await runAutomation(jobs, company)).toBe("idle");
          const receipts = await admin.query(
            "select n.recipient from weft.notifications n join weft.automation_results h on n.id=h.id where h.rule_id=$1 order by h.at_time",
            [id],
          );
          expect(receipts.rows.map((r) => r.recipient)).toEqual([
            ...(pending && !retired ? [invalidRecipient ? owner.id : initial] : []),
            owner.id,
          ]);
          expect((await read(id)).paused).toBe(false);
        } finally {
          await changeSource(true);
          await admin.query("delete from weft.automation_rules where id=$1", [id]);
        }
      },
    );
  },
);

it("record events stop feedback with the effect rolled back and discard pending retries on copy recovery", async () => {
  const f = await setup({ plugin: false });
  const { company, business, db, admin, owner, jobs, read, due, assign } = f;
  try {
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, owner.id),
    });
    if (!id) throw Error("Missing rule");
    const event = () =>
      writeRecordContract(business, company, owner, {
        operation: "create",
        siteId: f.site,
        versionId: source.versionId,
        data: "{}",
      });
    const original = await event();
    await admin.query(`create function public.feedback() returns trigger language plpgsql as $$
 begin
 insert into weft.automation_record_events(company_id,rule_id,call_id,record_id,site_id,version_id)
 select company_id,rule_id,gen_random_uuid(),record_id,site_id,version_id from weft.automation_record_events;
 return new;
 end $$;
 create trigger feedback after insert on weft.notifications for each row execute function public.feedback()`);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("error");
    expect(await read(id)).toMatchObject({ result: "cycle", resultVersion: 1, paused: true });
    expect((await admin.query("select from weft.notifications")).rowCount).toBe(0);
    expect(
      (await admin.query("select from weft.audit_facts where action_id='core.record.notified'"))
        .rowCount,
    ).toBe(0);
    expect((await admin.query("select record_id from weft.automation_record_events")).rows).toEqual(
      [{ record_id: original }],
    );
    await event();
    await checkRecovery();
    await admin.query("drop trigger feedback on weft.notifications");
    expect(await assign(id, owner.id)).toBe(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    await event();
    await checkRecovery();
    async function checkRecovery() {
      await admin.query("select set_config('weft.company_id',$1,false)", [company]);
      expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(1);
      await admin.query("begin");
      try {
        await applyState(admin, await currentState(admin));
        expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(0);
        expect((await admin.query("select paused from weft.automation_rules")).rows).toEqual([
          { paused: true },
        ]);
      } finally {
        await admin.query("rollback");
      }
    }
  } finally {
    await db.drop();
  }
}, 60000);

it("record events follow commit order even when the first writer starts before the first consumed save", async () => {
  const f = await setup({ plugin: false });
  const { business, company, owner, admin, db, jobs, due } = f;
  const blocker = await db.connect("admin");
  try {
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, owner.id),
    });
    if (!id) throw Error("Missing rule");
    const create = (code: string) =>
      writeRecordContract(business, company, owner, {
        operation: "create",
        siteId: f.site,
        versionId: source.versionId,
        data: JSON.stringify({ code }),
      });
    // Stall the first admitted call before it takes the team lock. Its audit
    // timestamp will precede a save which a worker has already consumed.
    await admin.query(`do $$ begin execute replace(
   pg_get_functiondef('weft.record_contract_write(uuid,text,uuid,jsonb)'::regprocedure),
   '  perform weft.lock_team', $gate$  if p_input->>'data' like '%Slow%' then
     perform pg_advisory_xact_lock(209,1);
   end if;
   perform weft.lock_team$gate$); end $$`);
    await blocker.query("select pg_advisory_lock(209,1)");
    const slow = create("Slow");
    let fast: string;
    try {
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                "select from pg_locks where locktype='advisory' and classid=209 and objid=1 and not granted and database=(select oid from pg_database where datname=current_database())",
              )
            ).rowCount,
        )
        .toBe(1);
      fast = await create("Fast");
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
    } finally {
      await blocker.query("select pg_advisory_unlock(209,1)");
    }
    const later = await slow;
    expect(await runAutomation(db.pool(JOBS_ROLE), company)).toBe("saved");
    expect(await runAutomation(jobs, company)).toBe("idle");
    expect(
      (await admin.query("select subject_id from weft.notifications order by created_at")).rows,
    ).toEqual([{ subject_id: fast }, { subject_id: later }]);
    expect(
      (
        await admin.query(
          "select target_id from weft.audit_facts where action_id='core.record.created' order by occurred_at",
        )
      ).rows,
    ).toEqual([{ target_id: later }, { target_id: fast }]);
  } finally {
    await db.drop();
  }
}, 60000);

async function attachSubject(f: Fixture, record: string, restricted: boolean) {
  await f.admin.query("select set_config('weft.company_id',$1,false)", [f.company]);
  await f.admin.query(
    `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       values ($1,'record',$2,$3,'record','operational',$4)`,
    [f.company, record, f.contactId, restricted],
  );
}

async function recordState(f: Fixture) {
  return {
    rules: await f.list(),
    // Text preserves PostgreSQL's full timestamp precision.
    schedule: (
      await f.admin.query(`select id,next_due::text,last_at::text,last_seq,last_record_skip
      from weft.automation_rules order by id`)
    ).rows,
    pending: (await f.admin.query("select * from weft.automation_record_events")).rows,
    results: (await f.admin.query("select * from weft.automation_results order by id")).rows,
  };
}

it.each([false, true])(
  "record events exclude zero, one, three and twenty restricted saves without changing the schedule, disk full=%s",
  { timeout: 60000 },
  async (full) => {
    const f = await setup({ plugin: false });
    const { business, company, owner, user, contactId, admin } = f;
    try {
      const source = await recordSource(f);
      for (const recipient of [user, owner]) {
        const id = await changeAutomation(business, company, owner, {
          op: "create",
          definition: recordNotice(source, recipient.id),
        });
        if (!id) throw Error("Missing rule");
        expect(await f.assign(id, recipient.id)).toBe(id);
      }
      const baseline = await recordState(f);
      expect(baseline.pending).toEqual([]);
      expect(baseline.results).toEqual([]);
      let count = 0;
      let target: string | undefined;
      for (const saves of [0, 1, 3, 20]) {
        for (; count < saves; count++) {
          if (!target)
            target = await writeRecordContract(business, company, user, {
              operation: "create",
              siteId: f.site,
              versionId: source.versionId,
              data: "{}",
              policy: { subjects: [contactId], origin: "health", label: "operational" },
            });
          else
            await writeRecordContract(business, company, user, {
              operation: "change",
              target,
              data: JSON.stringify({ code: String(count) }),
            });
        }
        // The disk cap takes effect after the writes, before any worker
        // attempt. Compare the entire view without moving the deadline.
        const measure = (used: number) =>
          admin.query("select weft.record_disk_measurement(0,0,$1,0,0,10000000000,4000000000)", [
            used,
          ]);
        if (full) await measure(5000000000);
        expect(await recordState(f)).toEqual(baseline);
        if (full) await measure(0);
      }
      expect(await readUnreadNotificationCount(business, company, user)).toBe(0);
    } finally {
      await f.db.drop();
    }
  },
);

it("record events exclude ordinary subjects outside the owner's sites and new subjects before delivery", async () => {
  const f = await setup({ plugin: false });
  const { business, company, owner, user, contactId, admin, site, other, jobs } = f;
  try {
    await setPersonSites(business, company, owner, owner.id, [other]);
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, user.id),
    });
    if (!id) throw Error("Missing rule");
    expect(await f.assign(id, user.id)).toBe(id);
    const create = (linked = false) =>
      writeRecordContract(business, company, user, {
        operation: "create",
        siteId: site,
        versionId: source.versionId,
        data: "{}",
        ...(linked
          ? { policy: { subjects: [contactId], origin: "record", label: "operational" } }
          : {}),
      });
    const before = await recordState(f);
    const linked = await create(true);
    expect(
      (
        await admin.query("select restricted from weft.record_subjects where record_id=$1", [
          linked,
        ])
      ).rows,
    ).toEqual([{ restricted: false }]);
    expect(await readRecordForm(business, company, owner, linked)).toBeNull();
    expect(await readRecordHistory(business, company, owner, "record", linked)).toBeNull();
    expect(await readRecordForm(business, company, user, linked)).not.toBeNull();
    expect(await recordState(f)).toEqual(before);
    const plain = await create();
    expect(await readRecordForm(business, company, owner, plain)).not.toBeNull();
    expect(await readRecordHistory(business, company, owner, "record", plain)).not.toBeNull();
    for (const restricted of [true, false]) {
      const pending = await create();
      expect((await recordState(f)).pending.map((r) => r.record_id)).toContain(pending);
      await attachSubject(f, pending, restricted);
      // Both readers can still read. The new subject alone excludes the save.
      expect(await readRecordForm(business, company, user, pending)).not.toBeNull();
    }
    await f.due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    const delivered = await f.read(id);
    for (let i = 0; i < 2; i++) expect(await runAutomation(jobs, company)).toBe("idle");
    expect(await f.read(id)).toEqual(delivered);
    expect((await recordState(f)).pending).toEqual([]);
    expect((await admin.query("select subject_id from weft.notifications")).rows).toEqual([
      { subject_id: plain },
    ]);
    expect(
      (
        await admin.query(
          "select target_id from weft.audit_facts where action_id='core.record.notified'",
        )
      ).rows,
    ).toEqual([{ target_id: plain }]);
    await setPersonSites(business, company, owner, owner.id, [site, other]);
    expect(await readRecordForm(business, company, owner, linked)).not.toBeNull();
  } finally {
    await f.db.drop();
  }
}, 60000);

it("record events use the final subjects even when changed after the record write in the same transaction", async () => {
  const f = await setup({ plugin: false });
  const { business, company, owner, user, contactId, admin, site } = f;
  try {
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, user.id),
    });
    if (!id) throw Error("Missing rule");
    // Run after the writer and its subject policy, before commit. One
    // save gains a subject, the other loses its only active subject.
    await admin.query(`create function public.toggle_subject() returns trigger language plpgsql as $$
    begin
      update weft.record_subjects set ended_at=clock_timestamp()
        where kind='record' and record_id=new.target_id;
      if not found then
        insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
          values(new.company_id,'record',new.target_id,'${contactId}','record','operational',false);
      end if;
      return null;
    end $$;
    create trigger toggle_subject after update of recorded on weft.team_effects for each row
      when (new.recorded and new.action_id='core.record.created') execute function public.toggle_subject()`);
    const args = {
      operation: "create",
      siteId: site,
      versionId: source.versionId,
      data: "{}",
    } as const;
    await writeRecordContract(business, company, user, args);
    expect((await recordState(f)).pending).toEqual([]);
    const unlinked = await writeRecordContract(business, company, user, {
      ...args,
      policy: { subjects: [contactId], origin: "health", label: "operational" },
    });
    expect((await recordState(f)).pending.map((r) => r.record_id)).toEqual([unlinked]);
  } finally {
    await f.db.drop();
  }
}, 60000);

it.each(["disk", "error"])(
  "record events show the %s pause to the owner without naming the record",
  async (reason) => {
    const f = await setup({ plugin: false });
    const { business, company, owner, admin, site, jobs } = f;
    try {
      const source = await recordSource(f);
      const id = await changeAutomation(business, company, owner, {
        op: "create",
        definition: recordNotice(source, owner.id),
      });
      if (!id) throw Error("Missing rule");
      const target = await writeRecordContract(business, company, owner, {
        operation: "create",
        siteId: site,
        versionId: source.versionId,
        data: "{}",
      });
      await f.due(id);
      if (reason === "disk")
        await admin.query(
          "select weft.record_disk_measurement(0,0,5000000000,0,0,10000000000,4000000000)",
        );
      else
        await admin.query(`create function public.stop_notice() returns trigger language plpgsql as $$
      begin raise exception 'cannot deliver'; end $$;
      create trigger stop_notice before insert on weft.notifications for each row execute function public.stop_notice()`);
      expect(await runAutomation(jobs, company)).toBe(reason);
      const state = await recordState(f);
      expect(state.rules).toMatchObject([{ paused: true, result: reason, resultVersion: 1 }]);
      expect(state.pending).toHaveLength(1);
      expect(JSON.stringify([state.rules, state.results])).not.toContain(target);
      const entry = async () =>
        (await automationRegister(business, company, owner)).find((r) => r.id === id);
      expect(await entry()).toMatchObject({
        result: reason,
        resultVersion: 1,
        at: expect.any(String),
      });
      await attachSubject(f, target, true);
      expect(await entry()).toMatchObject({ result: null, at: null, resultVersion: null });
      expect((await admin.query("select from weft.notifications")).rowCount).toBe(0);
    } finally {
      await f.db.drop();
    }
  },
  60000,
);

it("record events read one receipt for the rule list even after 5000 earlier results", async () => {
  const f = await setup({ plugin: false });
  const { business, company, owner, admin, site, jobs } = f;
  try {
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, owner.id),
    });
    if (!id) throw Error("Missing rule");
    await writeRecordContract(business, company, owner, {
      operation: "create",
      siteId: site,
      versionId: source.versionId,
      data: "{}",
    });
    await f.due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    const before = await f.read(id);
    // Count rows visited instead of comparing wall times on a busy runner.
    const cost = () =>
      asViewer(business, company, owner, async (c) => {
        const visited = async () =>
          (
            await c.query(`select (seq_tup_read + idx_tup_fetch)::int as cost
            from pg_stat_xact_all_tables where relid='weft.automation_results'::regclass`)
          ).rows[0].cost;
        const start = await visited();
        const list = await c.query("select weft.automation_list() as rule");
        expect(list.rows).toEqual([{ rule: before }]);
        return (await visited()) - start;
      });
    expect(await cost()).toBe(1);
    await admin.query(
      `insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,occurrence)
      select company_id,id,1,last_at - n * interval '1 second','saved',n::text
      from weft.automation_rules cross join generate_series(1,5000) n where id=$1`,
      [id],
    );
    await admin.query("analyze weft.automation_results");
    expect(await cost()).toBe(1);
  } finally {
    await f.db.drop();
  }
}, 60000);

it("record events never reveal a restricted save to an owner through the last result, history, search or export", async () => {
  const f = await setup({ plugin: false });
  const { business, company, owner, user, db, jobs, read, assign, due, contactId } = f;
  try {
    const source = await recordSource(f);
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: recordNotice(source, user.id),
    });
    if (!id) throw Error("Missing rule");
    expect(await assign(id, user.id)).toBe(id);
    const create = (hidden: boolean) =>
      writeRecordContract(business, company, user, {
        operation: "create",
        siteId: f.site,
        versionId: source.versionId,
        data: "{}",
        ...(hidden
          ? { policy: { subjects: [contactId], origin: "health", label: "operational" } }
          : {}),
      });
    const earlier = await create(false);
    await due(id);
    expect(await runAutomation(jobs, company)).toBe("saved");
    const visible = await read(id);
    expect(visible.result).toBe("saved");
    const register = async () =>
      (await automationRegister(business, company, owner)).find((r) => r.id === id);
    const exposed = await register();
    expect(exposed).toMatchObject({
      result: "saved",
      at: visible.at,
      resultVersion: visible.resultVersion,
    });
    const hidden = await create(true);
    await f.admin.query(
      "select weft.record_disk_measurement(0,0,5000000000,0,0,10000000000,4000000000)",
    );
    expect(await runAutomation(jobs, company)).toBe("idle");
    await f.admin.query("select weft.record_disk_measurement(0,0,0,0,0,10000000000,4000000000)");
    expect(await read(id)).toEqual(visible);
    expect(await register()).toEqual(exposed);
    const excluded = await readRecordHistory(business, company, user, "record", hidden);
    expect(excluded?.rows.map((r) => r.action)).not.toContain("core.record.notified");
    // The historical fact for a previously eligible save must stay private
    // when the same subject is later attached to that record.
    await attachSubject(f, earlier, true);
    expect(await register()).toMatchObject({ result: null, at: null, resultVersion: null });
    const history = await readRecordHistory(business, company, user, "record", earlier);
    const receipt = history?.rows.find((r) => r.action === "core.record.notified");
    if (!receipt) throw Error("Missing record receipt");
    expect(
      await readRecordHistory(business, company, owner, "record", earlier, receipt.id),
    ).toBeNull();
    const audit = await searchAuditActor(business, company, owner, user.id, "Review");
    expect(audit.rows.map((r) => r.target)).not.toContain(hidden);
    expect(audit.rows.map((r) => r.target)).not.toContain(earlier);
    const exported = await personRights(business, company, owner, contactId, "export");
    expect(JSON.stringify(exported)).not.toContain(receipt.id);
    expect(JSON.stringify(exported)).not.toContain(hidden);
    expect(JSON.stringify(exported)).not.toContain(earlier);
    expect(await readUnreadNotificationCount(business, company, user)).toBe(1);
    expect(await readUnreadNotificationCount(business, company, owner)).toBe(0);
  } finally {
    await db.drop();
  }
}, 60000);

it.each(["author", "recipient", "both"])(
  "shows the same refusal and requires one resumption after losing %s with zero, one, three or twenty hidden saves",
  { timeout: 90000 },
  async (lost) => {
    const f = await setup({ plugin: false });
    const { business, company, user, owner, db, admin, jobs, read, due, assign } = f;
    try {
      const source = await recordSource(f);
      const manager = (await readRoles(business, company, owner)).find(
        (role) => role.readyKey === "site_manager",
      );
      if (!manager) throw Error("Missing role");
      const person = async (name: string) => {
        const id = await createPerson(
          business,
          company,
          owner,
          { name, email: `${name}@example.test` },
          async () => "fixture",
        );
        await setPersonSites(business, company, owner, id, [f.site]);
        return id;
      };
      const author = lost === "recipient" ? user.id : await person("Alex");
      const recipient = lost === "author" ? user.id : await person("Robin");
      const leaving = [author, recipient].filter((person) => person !== user.id);
      const timelines = [];
      for (const count of [0, 1, 3, 20]) {
        for (const person of leaving)
          await setPersonRoles(business, company, owner, person, [manager.id]);
        const definition = recordNotice(source, recipient);
        const id = await changeAutomation(business, company, owner, { op: "create", definition });
        if (!id) throw Error("Missing rule");
        expect(await assign(id, author)).toBe(id);
        const create = (hidden: boolean) =>
          writeRecordContract(business, company, user, {
            operation: "create",
            siteId: f.site,
            versionId: source.versionId,
            data: "{}",
            ...(hidden
              ? { policy: { subjects: [f.contactId], origin: "health", label: "operational" } }
              : {}),
          });
        await create(false);
        await due(id);
        expect(await runAutomation(jobs, company)).toBe("saved");
        const visible = await read(id);
        expect(visible.result).toBe("saved");
        const before = await recordState(f);
        for (let k = 0; k < count; k++) {
          const hidden = await create(true);
          expect(await readRecordHistory(business, company, owner, "record", hidden)).toBeNull();
        }
        expect(await recordState(f)).toEqual(before);
        expect(await read(id)).toEqual(visible);
        for (const person of leaving) await setPersonRoles(business, company, owner, person, []);
        expect(await runAutomation(jobs, company)).toBe("access");
        const refused = await read(id);
        const { rows } = await admin.query(
          "select occurrence,to_jsonb(at_time) as at from weft.automation_results where rule_id=$1 and outcome='access'",
          [id],
        );
        expect(rows).toEqual([{ occurrence: null, at: refused.at }]);
        expect(refused).toMatchObject({ paused: true, result: "access", resultVersion: 2 });
        expect(refused.at).not.toBe(visible.at);
        if (recipient !== user.id) {
          expect(
            await changeAutomation(business, company, owner, {
              op: "edit",
              id,
              revision: refused.revision,
              definition: {
                name: definition.name,
                label: definition.label,
                value: { ...source, recipient: user.id },
              },
            }),
          ).toBe(id);
        }
        expect(await assign(id, user.id)).toBe(id);
        const resumed = await read(id);
        expect(resumed).toMatchObject({ paused: false, result: "access", at: refused.at });
        expect(await runAutomation(jobs, company)).toBe("idle");
        expect(await read(id)).toEqual(resumed);
        const delivered = await admin.query(
          `select n.subject_id,n.recipient from weft.notifications n join weft.automation_results h on n.id=h.id
            where h.rule_id=$1 and h.outcome='saved' order by h.at_time offset 1`,
          [id],
        );
        expect(delivered.rows).toEqual([]);
        // Across independent rules only the generated IDs and actual
        // refusal time differ. Within each rule recordState compares
        // all timestamps and the exact schedule across excluded saves.
        timelines.push({ views: [refused, resumed], at: rows[0].at });
        await admin.query("delete from weft.automation_rules where id=$1", [id]);
      }
      for (const timeline of timelines.slice(1)) {
        expect(timeline.views).toEqual(
          timelines[0]?.views.map((view, i) => ({
            ...view,
            id: timeline.views[i]?.id,
            revision: timeline.views[i]?.revision,
            at: timeline.at,
          })),
        );
      }
    } finally {
      await db.drop();
    }
  },
);

it.each([false, true])(
  "keeps a valid revision and repairs five pending saves once, replacing source=%s",
  async (replace) => {
    const f = await setup({ plugin: false });
    const { business, company, user, owner, jobs, admin, read, due, assign } = f;
    try {
      const source = await recordSource(f);
      const next = replace ? await recordSource(f) : source;
      const definition = recordNotice(source, owner.id);
      const id = await changeAutomation(business, company, owner, { op: "create", definition });
      if (!id) throw Error("Missing rule");
      const target = await writeRecordContract(business, company, owner, {
        operation: "create",
        siteId: f.site,
        versionId: source.versionId,
        data: "{}",
      });
      const edit = async (value: typeof definition.value) =>
        changeAutomation(business, company, owner, {
          op: "edit",
          id,
          revision: (await read(id)).revision,
          definition: { name: definition.name, label: definition.label, value },
        });
      expect(await edit({ ...source, recipient: user.id })).toBe(id);
      for (let n = 0; n < 5; n++)
        await writeRecordContract(business, company, owner, {
          operation: "change",
          target,
          data: JSON.stringify({ code: String(n) }),
        });
      await deactivatePerson(business, company, owner, user.id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("access");
      expect(await read(id)).toMatchObject({ paused: true, resultVersion: 2 });
      expect(await edit({ ...next, recipient: owner.id })).toBe(id);
      expect(await assign(id, owner.id)).toBe(id);
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect((await read(id)).resultVersion).toBe(1);
      for (let n = 0; n < 5; n++)
        expect(await runAutomation(jobs, company)).toBe(replace ? "idle" : "saved");
      expect(await runAutomation(jobs, company)).toBe("idle");
      expect((await read(id)).paused).toBe(false);
      expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(0);
      const receipts = await admin.query(
        `select h.number,n.recipient,n.subject_id from weft.automation_results h join weft.notifications n on n.id=h.id
    where h.rule_id=$1 order by h.at_time`,
        [id],
      );
      expect(receipts.rows).toEqual(
        (replace ? [1] : [1, 4, 4, 4, 4, 4]).map((number) => ({
          number,
          recipient: owner.id,
          subject_id: target,
        })),
      );
    } finally {
      await f.db.drop();
    }
  },
  60000,
);

it("runs every supported effect with only its service permissions and retains attribution after closing", async () => {
  const f = await setup();
  const { admin, owner, company, business, jobs, user, contactId, site, due } = f;
  try {
    const fields = await publish(f);
    const source = await recordSource(f);
    const statuses = await readContactStatuses(business, company, owner);
    const choices = [
      [notice(contactId, user.id), ["status", "writeStatus", "notify"]],
      [fieldChange(contactId, fields.first, '"ok"'), ["status", "field", "writeField"]],
      [recordNotice(source, owner.id), ["schema", "record", "notify"]],
      [f.definition, ["status", "notes", "writeNotes", "plugin"]],
      [{ ...f.definition, trigger: "every5m" }, ["notes", "writeNotes", "plugin"]],
    ] as const;
    for (const [definition, rights] of choices) {
      const id = await changeAutomation(business, company, owner, { op: "create", definition });
      if (!id) throw Error("Missing automation");
      const read = async () => {
        const r = (await automationRegister(business, company, owner)).find((r) => r.id === id);
        if (r?.kind !== "rule") throw Error("Missing rule");
        return r;
      };
      const { offer, revision } = await read();
      expect(offer?.rights).toEqual(rights);
      if (!offer) throw Error("Missing permissions");
      expect(
        await changeAutomation(business, company, owner, {
          op: "service",
          id,
          revision,
          token: offer.token,
        }),
      ).toBe(id);
      const service = await read();
      let record = contactId;
      if (definition.contactId === null) {
        record = await writeRecordContract(business, company, owner, {
          operation: "create",
          versionId: source.versionId,
          siteId: site,
          data: "{}",
        });
      } else if (definition.trigger !== "every5m") {
        const current = (
          await admin.query("select status_id from weft.contacts where id=$1", [contactId])
        ).rows[0].status_id;
        const next = statuses.find((s) => s.id !== current);
        if (!next) throw Error("Missing status");
        await setContactStatus(business, company, owner, contactId, next.id);
      }
      await due(id);
      expect(await runAutomation(jobs, company)).toBe("saved");
      expect(await runAutomation(jobs, company)).toBe("idle");
      expect(
        await changeAutomation(business, company, owner, {
          op: "close",
          id,
          revision: service.revision,
        }),
      ).toBe(id);
      expect(await read()).toMatchObject({ serviceRun: { id: service.serviceId, by: "Marco" } });
      if (!definition.plugin) {
        const history = await readRecordHistory(
          business,
          company,
          owner,
          record === contactId ? "contact" : "record",
          record,
        );
        expect(history?.rows.map((r) => r.service)).toContainEqual({
          id: service.serviceId,
          version: 2,
          by: "Marco",
        });
      } else {
        const row = await admin.query(
          "select body from weft.audit_content where body->>'rule'=$1",
          [id],
        );
        expect(row.rows[0].body).toMatchObject({
          service: service.serviceId,
          entrusted_by: owner.id,
          version: 2,
        });
      }
      await admin.query("delete from weft.automation_rules where id=$1", [id]);
    }
  } finally {
    await f.db.drop();
  }
}, 60000);

it("keeps an earlier record recipient and order across a service review and handback", async () => {
  const f = await setup({ plugin: false });
  const { business, company, owner, user, admin, jobs, site, due } = f;
  try {
    const source = await recordSource(f);
    const definition = recordNotice(source, user.id);
    const id = await changeAutomation(business, company, owner, { op: "create", definition });
    if (!id) throw Error("Missing rule");
    const read = async () => {
      const r = (await automationRegister(business, company, owner)).find((r) => r.id === id);
      if (r?.kind !== "rule") throw Error("Missing rule");
      return r;
    };
    const approve = async (warning: boolean) => {
      const { offer, revision } = await read();
      expect(offer?.warning).toBe(warning);
      if (!offer) throw Error("Missing offer");
      expect(
        await changeAutomation(business, company, owner, {
          op: "service",
          id,
          revision,
          token: offer.token,
        }),
      ).toBe(id);
    };
    const create = () =>
      writeRecordContract(business, company, user, {
        operation: "create",
        siteId: site,
        versionId: source.versionId,
        data: "{}",
      });
    const run = async () => {
      await due(id);
      return runAutomation(jobs, company);
    };
    await approve(false);
    await create();
    await create();
    await changeAutomation(business, company, owner, {
      op: "edit",
      id,
      revision: (await read()).revision,
      definition: {
        name: definition.name,
        label: definition.label,
        value: { ...source, recipient: owner.id },
      },
    });
    expect(await read()).toMatchObject({ paused: true, hold: "review" });
    await approve(true);
    await create();
    expect(await run()).toBe("access");
    expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(3);
    expect((await admin.query("select from weft.notifications")).rowCount).toBe(0);
    expect(await read()).toMatchObject({ paused: true, hold: "backlog", canDecline: false });
    expect(
      await changeAutomation(business, company, owner, {
        op: "assign",
        id,
        revision: (await read()).revision,
        author: owner.id,
      }),
    ).toBe(id);
    expect(await run()).toBe("saved");
    expect(await run()).toBe("saved");
    expect((await readNotifications(business, company, user)).unread).toBe(2);
    await approve(false);
    expect(await run()).toBe("saved");
    expect(await run()).toBe("idle");
    expect((await readNotifications(business, company, owner)).unread).toBe(1);
    expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(0);
  } finally {
    await f.db.drop();
  }
}, 60000);

it("composes all five effects, proves without writing and executes just the confirmed revision", async () => {
  const fixture = await setup();
  const { company, business, jobs, admin, owner, contactId, db, due, user, read } = fixture;
  try {
    const { first } = await publish(fixture);
    const record = await recordSource(fixture);
    const choices = await readAutomationComposer(business, company, owner, { contactId });
    const plugin = choices?.effects.find((x) => x.kind === "plugin" && x.trigger === "status");
    if (!plugin) throw Error("No plugin choice");
    expect(choices?.fields.map((x) => x.name)).toEqual(["First", "Second"]);
    const effects = ["task", "notify", "field", "record", plugin.id];
    const send = (cmd: ComposerCommand) => composeAutomation(business, company, owner, cmd);
    const snapshot = async () =>
      (
        await admin.query(`select
   (select count(*) from weft.session_proofs) proofs,(select count(*) from weft.automation_rules) rules,
   (select count(*) from weft.automation_revisions) revisions,(select count(*) from weft.automation_results) results,
   (select count(*) from weft.notifications) notices,(select count(*) from weft.activities) tasks,
   (select count(*) from weft.contact_custom_values) fields,(select count(*) from weft.plugin_data) records,
   (select count(*) from weft.audit_facts) facts`)
      ).rows[0];
    const ids: string[] = [];
    for (const effect of effects) {
      const draft: AutomationDraft = {
        stream: effect === "record" ? "record" : "contact",
        source: effect === "record" ? `${record.versionId}.${record.siteId}` : "",
        contactId: effect === "record" ? "" : contactId,
        name: "Follow up",
        label: "Review",
        recipient: owner.id,
        effect,
        fieldId: first,
        text: "Test",
        time: "2030-01-02T10:00",
      };
      const before = await snapshot();
      const trial = await send({ op: "try", draft });
      expect(trial, effect).toHaveProperty("proof");
      if (!("proof" in trial)) throw Error("Missing trial");
      expect(trial.sample).toBeNull();
      expect(await snapshot()).toEqual(before);
      expect(await send({ op: "activate", draft, proof: trial.proof })).toHaveProperty("error");
      const created = await send({ op: "create", draft, proof: trial.proof });
      if (!("saved" in created))
        throw Error("error" in created ? created.error : "Unexpected result");
      const id = created.saved;
      ids.push(id);
      const saved = await read(id);
      expect(saved).toMatchObject({ paused: true, version: 1 });
      const current = await readAutomationComposer(business, company, owner, { id });
      if (!current?.initial) throw Error("No initial draft");
      const original = { id, revision: saved.revision, draft: current.initial };
      expect(await send({ ...original, op: "activate" })).toHaveProperty("error");
      expect(await send({ ...original, op: "activate", proof: trial.proof })).toHaveProperty(
        "error",
      );
      const edit = { ...original, draft: { ...original.draft, name: "Revised" } };
      expect(await send({ ...edit, op: "edit" })).toHaveProperty("error");
      const plan = await send({ ...edit, op: "try" });
      if (!("proof" in plan)) throw Error("error" in plan ? plan.error : "Unexpected result");
      expect(await send({ ...edit, op: "activate", proof: plan.proof })).toHaveProperty("error");
      const submit = { ...edit, op: "edit" as const, proof: plan.proof };
      expect(await send(submit)).toEqual({ saved: id });
      expect(await send(submit)).toEqual({ error: "stale" });
      const changed = await read(id);
      expect(changed).toMatchObject({ paused: true, version: 2, name: "Revised" });
      const command = { ...edit, revision: changed.revision };
      const check = await send({ ...command, op: "try" });
      if (!("proof" in check)) throw Error("error" in check ? check.error : "Unexpected result");
      expect(await send({ ...command, op: "activate", proof: check.proof })).toEqual({ saved: id });
      expect(await read(id)).toMatchObject({ paused: false, version: 3 });
    }
    const [, status] = await readContactStatuses(business, company, owner);
    if (!status) throw Error("Missing status");
    await setContactStatus(business, company, owner, contactId, status.id);
    await writeRecordContract(business, company, owner, {
      operation: "create",
      siteId: record.siteId,
      versionId: record.versionId,
      data: '{"code":"Receipt"}',
    });
    for (const id of ids) await due(id);
    for (const id of ids) expect(await runAutomation(jobs, company), id).toBe("saved");
    for (const id of ids)
      expect(await read(id)).toMatchObject({ result: "saved", resultVersion: 3 });
    expect((await admin.query("select label,value from weft.plugin_data")).rows).toEqual([
      { label: "Review", value: "Test" },
    ]);
    expect(
      (await admin.query("select title from weft.activities where contact_id=$1", [contactId]))
        .rows,
    ).toEqual([{ title: "Review" }]);
    expect(
      (await admin.query("select data from weft.contact_custom_values where field_id=$1", [first]))
        .rows,
    ).toEqual([{ data: "Test" }]);
    expect(
      (await admin.query("select from weft.automation_results where outcome='saved'")).rowCount,
    ).toBe(5);
    await expect(readAutomationComposer(business, company, user, {})).rejects.toMatchObject({
      code: "42501",
    });
  } finally {
    await db.drop();
  }
}, 120000);

it("keeps a paused revision when the destination, field, type, plugin or owner permission changes", async () => {
  const f = await setup();
  const { company, business, owner, user, contactId, admin, db, card } = f;
  try {
    const { first } = await publish(f);
    const record = await recordSource(f);
    const catalog = await readAutomationComposer(business, company, owner, { contactId });
    const plugin = catalog?.effects.find((x) => x.kind === "plugin" && x.trigger === "status");
    if (!plugin) throw Error("Missing plugin");
    const send = (cmd: ComposerCommand) => composeAutomation(business, company, owner, cmd);
    const paused = async (effect: string, recipient = owner.id) => {
      const draft: AutomationDraft = {
        name: "Review",
        label: "Entry",
        contactId: effect === "record" ? "" : contactId,
        source: effect === "record" ? `${record.versionId}.${record.siteId}` : "",
        stream: effect === "record" ? "record" : "contact",
        effect,
        recipient,
        fieldId: first,
        text: "Ready",
        time: "",
      };
      const created = await send({ op: "create", draft });
      if (!("saved" in created))
        throw Error("error" in created ? created.error : "Unexpected result");
      const id = created.saved;
      const view = await readAutomationComposer(business, company, owner, { id });
      if (!view?.initial || !view.rule) throw Error("Missing draft");
      const command = { draft: view.initial, revision: view.rule.revision, id };
      const trial = await send({ ...command, op: "try" });
      if (!("proof" in trial)) throw Error("error" in trial ? trial.error : "Unexpected result");
      return async (error: string) => {
        expect(await send({ ...command, op: "activate", proof: trial.proof })).toEqual({ error });
        const row = await admin.query(
          "select revision,paused from weft.automation_rules where id=$1",
          [id],
        );
        expect(row.rows).toEqual([{ revision: command.revision, paused: true }]);
      };
    };
    const structured = await f.create(f.definition.trigger);
    if (!structured) throw Error("Missing structured rule");
    const readonly = await readAutomationComposer(business, company, owner, { id: structured });
    expect(readonly).toMatchObject({
      initial: null,
      rule: { name: "Shelf", history: [{ number: 1 }] },
    });
    expect(JSON.stringify(readonly)).not.toContain('"ready":true');
    const changedPlugin = await paused(plugin.id);
    await changePlugin(business, company, owner, "disable", card.id);
    await changePlugin(business, company, owner, "enable", card.id);
    await changedPlugin("plugin");
    const type = await paused("record");
    await writeRecordContract(business, company, owner, {
      operation: "publish",
      target: record.typeId,
      schema: schema({ code: { type: "string" }, extra: { type: "boolean" } }),
    });
    await type("source");
    const field = await paused("field");
    await admin.query(
      "update weft.contact_custom_fields set grant_field='private_custom_fields' where id=$1",
      [first],
    );
    await field("fieldId");
    const notify = await paused("notify", user.id);
    await setPersonRoles(business, company, owner, user.id, []);
    await notify("recipient");
    const rights = await paused("notify");
    await admin.query(`update weft.role_grants g set fields=array_remove(fields,'status')
      from weft.roles r where r.id=g.role_id and r.ready_key='owner' and g.resource='contact'
      and g.operation='read' and 'status'=any(g.fields)`);
    await rights("access");
  } finally {
    await db.drop();
  }
}, 120000);

it("uses the same directory and example for a site owner whether hidden data exists or not", async () => {
  const f = await setup({ plugin: false });
  const { owner, company, business, user, site, other, db, admin, contactId } = f;
  try {
    const { hidden } = await publish(f);
    const source = await recordSource(f);
    await setPersonSites(business, company, owner, owner.id, [site]);
    await setPersonSites(business, company, owner, user.id, [other]);
    const secret = await createContact(business, company, owner, {
      name: "Invisible",
      kind: "person",
      siteId: other,
    });
    await writeRecordContract(business, company, owner, {
      operation: "create",
      versionId: source.versionId,
      siteId: other,
      data: '{"code":"Hidden sample"}',
    });
    await admin.query(`update weft.role_grants g set scope='site'
      from weft.roles r where r.id=g.role_id and r.ready_key='owner'
      and g.resource in ('contact','site','user','record') and g.scope='all'`);
    const view = await readAutomationComposer(business, company, owner, { contactId });
    expect(view?.contacts.map((x) => x.name)).toEqual(["Ada"]);
    expect(view?.people.map((x) => x.name)).toEqual(["Marco"]);
    for (const text of [
      hidden,
      user.id,
      other,
      secret,
      "Invisible",
      "Private",
      "South",
      "Elena",
      "Hidden sample",
    ])
      expect(JSON.stringify(view)).not.toContain(text);
    const search = (search: string) => readAutomationComposer(business, company, owner, { search });
    expect(await search("Invisible")).toEqual(await search("Missing"));
    const lookup = (contactId: string) =>
      readAutomationComposer(business, company, owner, { contactId });
    expect(await lookup(secret)).toEqual(await lookup(randomUUID()));
    const sample = () =>
      composeAutomation(business, company, owner, {
        op: "try",
        draft: {
          name: "Review",
          label: "Entry",
          contactId: "",
          stream: "record",
          source: `${source.versionId}.${site}`,
          effect: "record",
          recipient: owner.id,
          text: "",
          fieldId: "",
          time: "",
        },
      });
    expect(await sample()).toMatchObject({ sample: null });
    await writeRecordContract(business, company, owner, {
      operation: "create",
      versionId: source.versionId,
      siteId: site,
      data: '{"code":"Visible sample"}',
    });
    expect(await sample()).toMatchObject({ sample: "Visible sample" });
  } finally {
    await db.drop();
  }
}, 60000);

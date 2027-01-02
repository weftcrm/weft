// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { runAutomation } from "../../src/automation/engine.ts";
import {
  ASSISTANT_ROLE,
  type AutomationChange,
  automationRegister,
  BUSINESS_ROLE,
  changeAutomation,
  createContact,
  createPerson,
  createSite,
  deactivatePerson,
  INDEXER_ROLE,
  importTeamRecord,
  JOBS_ROLE,
  listAutomations,
  MIGRATOR_ROLE,
  openImportSession,
  RUNTIME_ROLE,
  readContactStatuses,
  readRoles,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import { applyState, currentState } from "../../src/recovery-state.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";
import { interactiveTeam } from "./interactive-fixture.ts";

async function setup() {
  const db = await createTestDatabase();
  onTestFinished(() => db.drop());
  const company = randomUUID();
  const { admin, owner, seller, business, jobs, site } = await interactiveTeam(
    db,
    company,
    "sample",
    "sample",
  );
  const contactId = await createContact(business, company, owner, {
    kind: "person",
    siteId: site,
    name: "Private contact",
  });
  const statuses = await readContactStatuses(business, company, owner);
  const [first, second] = statuses;
  if (!first || !second) throw Error("Missing statuses");
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "owner");
  if (!role) throw Error("Missing role");
  const promote = () => setPersonRoles(business, company, owner, seller.id, [role.id]);
  const statusIds = [first.id, second.id] as const;
  let toggle = false;
  async function events(count: number) {
    for (let i = 0; i < count; i++) {
      toggle = !toggle;
      await setContactStatus(business, company, owner, contactId, statusIds[toggle ? 1 : 0]);
    }
  }
  const task = (assignee: string) => ({
    name: "Call back",
    label: "Private task",
    value: { kind: "task" as const, localTime: "2030-01-02T10:00", assignee },
  });
  async function create(assignee = owner.id) {
    const id = await changeAutomation(business, company, owner, {
      op: "create",
      definition: {
        ...task(assignee),
        plugin: null,
        contactId,
        trigger: "core.contact.status_changed@1",
        action: "core.contact.activity_added@1",
        resource: "activities",
      },
    });
    if (!id) throw Error("Missing rule");
    return id;
  }
  async function read(id: string, actor = owner) {
    const r = (await automationRegister(business, company, actor)).find((r) => r.id === id);
    if (r?.kind !== "rule") throw Error("Missing rule");
    return r;
  }
  const change = (c: AutomationChange, actor = owner) =>
    changeAutomation(business, company, actor, c);
  async function delegate(id: string, actor = owner) {
    const { revision, offer } = await read(id, actor);
    if (!offer) throw Error("Missing proposal");
    return change({ op: "service", id, revision, token: offer.token }, actor);
  }
  async function run(id: string) {
    await admin.query("update weft.automation_rules set next_due=now() where id=$1", [id]);
    return runAutomation(jobs, company);
  }
  const count = async (id: string) =>
    (
      await admin.query(
        "select count(*)::int n from weft.activities a join weft.automation_results h on h.id=a.id where h.rule_id=$1",
        [id],
      )
    ).rows[0].n;
  return {
    company,
    db,
    admin,
    owner,
    seller,
    business,
    jobs,
    role,
    site,
    task,
    create,
    delegate,
    read,
    change,
    promote,
    events,
    run,
    count,
  };
}

it("binds a service to a single rule without creating a colleague or delegating the sponsor's account", async () => {
  const {
    db,
    company,
    business,
    owner,
    seller,
    admin,
    create,
    delegate,
    read,
    change,
    promote,
    events,
    run,
    count,
  } = await setup();
  const id = await create();
  const start = await read(id);
  expect(start.offer).toMatchObject({
    site: "Bottega",
    rights: ["status", "activities", "task"],
    warning: false,
  });
  expect(JSON.stringify(start)).not.toContain("Private");
  const action = {
    op: "service",
    id,
    revision: start.revision,
    token: start.offer?.token ?? "",
  } as const;
  await expect(change(action, seller)).rejects.toMatchObject({ code: "42501" });
  expect(await change({ ...action, token: "a".repeat(32) })).toBeNull();
  await promote();
  await events(1);
  expect(await delegate(id, seller)).toBe(id);
  expect(await change(action)).toBeNull();
  const service = await read(id);
  expect(service).toMatchObject({
    sponsor: "Giulia",
    paused: false,
    serviceId: expect.any(String),
  });
  expect(
    (await admin.query("select from weft_auth.users where id=$1", [service.serviceId])).rowCount,
  ).toBe(0);
  expect(service.choices.map((c) => c.id)).not.toContain(service.serviceId);
  for (const role of [
    RUNTIME_ROLE,
    BUSINESS_ROLE,
    JOBS_ROLE,
    ASSISTANT_ROLE,
    INDEXER_ROLE,
  ] as const) {
    const c = await db.connect(role);
    await expect(c.query("select weft.service_guard()")).rejects.toMatchObject({ code: "42501" });
    await expect(
      c.query("update weft.automation_rules set service_rights=null"),
    ).rejects.toMatchObject({ code: "42501" });
  }
  await deactivatePerson(business, company, owner, seller.id);
  expect(await run(id)).toBe("saved");
  expect(await read(id)).toMatchObject({
    resultVersion: 1,
    serviceRun: { by: "Giulia", id: service.serviceId },
  });
  expect(await count(id)).toBe(1);
  await events(2);
  expect(await change({ op: "revoke", id, revision: service.revision, right: "status" })).toBe(id);
  expect(await read(id)).toMatchObject({
    paused: true,
    hold: "revoked",
    rights: ["activities", "task"],
    serviceLog: expect.arrayContaining([
      expect.objectContaining({ op: "revoke", by: "Marco", right: "status" }),
    ]),
  });
  await admin.query(
    "update weft.automation_rules set service_rights='{status,activities,task}' where id=$1",
    [id],
  );
  expect(await run(id)).toBe("idle");
  await events(1);
  await delegate(id);
  await Promise.all([run(id), run(id)]);
  await run(id);
  expect(await count(id)).toBe(3);
  const second = await create();
  await delegate(second);
  expect((await read(second)).serviceId).not.toBe(service.serviceId);
  expect(await change({ op: "close", id, revision: (await read(id)).revision })).toBe(id);
  expect(await read(id)).toMatchObject({
    paused: true,
    hold: "closed",
    serviceId: null,
    rights: null,
    serviceRun: { id: service.serviceId },
  });
  expect(
    await change({ op: "assign", id, revision: (await read(id)).revision, author: owner.id }),
  ).toBe(id);
  expect(await read(id)).toMatchObject({ authorId: owner.id, paused: false, serviceId: null });
}, 60000);

it("uses the final grants and site, holds real offline losses and requires explicit review after restore", async () => {
  const { admin, company, db, role, owner, business, create, delegate, change, read, run } =
    await setup();
  const id = await create();
  await delegate(id);
  const before = await read(id);
  const revoke =
    "update weft.role_grants set fields=array_remove(fields,'activities') where operation='update' and resource='contact' and role_id=$1";
  const restore =
    "update weft.role_grants set fields=fields||array['activities'] where operation='update' and resource='contact' and role_id=$1";
  await admin.query("begin");
  await admin.query(revoke, [role.id]);
  await admin.query(restore, [role.id]);
  await admin.query("commit");
  expect(await read(id)).toEqual(before);
  await admin.query(revoke, [role.id]);
  await admin.query(restore, [role.id]);
  expect(await read(id)).toMatchObject({ paused: true, hold: "access" });
  await delegate(id);
  await admin.query("update weft.roles set ready_key=null,name='Former' where id=$1", [role.id]);
  await admin.query("update weft.roles set ready_key='owner',name=null where id=$1", [role.id]);
  expect(await run(id)).toBe("idle");
  await delegate(id);
  const other = await createSite(business, company, owner, "Elsewhere");
  const current = await read(id);
  await admin.query("update weft.contacts set site_id=$1", [other]);
  expect(
    await change({
      op: "service",
      id,
      revision: current.revision,
      token: current.offer?.token ?? "",
    }),
  ).toBeNull();
  expect(await read(id)).toMatchObject({ paused: true, offer: { site: "Elsewhere" } });
  await delegate(id);
  await withCompany(db.pool(MIGRATOR_ROLE), company, async (c) =>
    applyState(c, await currentState(c)),
  );
  expect(await run(id)).toBe("idle");
  expect(
    (
      await admin.query(
        "select paused,service_hold,service_rights,service_scope from weft.automation_rules",
      )
    ).rows,
  ).toEqual([{ paused: true, service_hold: "review", service_rights: null, service_scope: null }]);
  // Simulate the end of the account review without restoring an old web session.
  await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [owner.id]);
  const reviewed = {
    ...owner,
    credential: { kind: "web" as const, session: await openFullSession(db, owner.id) },
  };
  expect(await run(id)).toBe("idle");
  expect(await delegate(id, reviewed)).toBe(id);
  expect(await read(id, reviewed)).toMatchObject({ paused: false, serviceId: before.serviceId });
}, 60000);

it.each([1, 3])(
  "stops before %i older permissions, allows a successor or a confirmed refusal and never skips ahead",
  async (n) => {
    const { admin, owner, seller, events, create, task, read, change, delegate, run, count } =
      await setup();
    for (const lost of [false, true]) {
      const id = await create(seller.id);
      await delegate(id);
      await events(n);
      await change({
        id,
        revision: (await read(id)).revision,
        op: "edit",
        definition: task(owner.id),
      });
      expect(await read(id)).toMatchObject({
        paused: true,
        hold: "review",
        offer: { warning: true },
      });
      await delegate(id);
      await events(1);
      expect(await run(id)).toBe("access");
      expect(await count(id)).toBe(0);
      expect(await read(id)).toMatchObject({ paused: true, hold: "backlog", canDecline: false });
      if (lost) {
        await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [
          seller.id,
        ]);
        for (let i = 0; i < n; i++) {
          const r = await read(id);
          expect(r.canDecline).toBe(true);
          expect(await change({ id, revision: r.revision, op: "decline" })).toBe(id);
          await delegate(id);
          if (i + 1 < n) expect(await run(id)).toBe("access");
        }
        expect(
          (
            await admin.query(
              "select from weft.automation_results where rule_id=$1 and reason='declined' and decision_by=$2",
              [id, owner.id],
            )
          ).rowCount,
        ).toBe(n);
      } else {
        await change({ op: "assign", id, revision: (await read(id)).revision, author: owner.id });
        for (let i = 0; i < n; i++) expect(await run(id)).toBe("saved");
        await delegate(id);
      }
      expect(await run(id)).toBe("saved");
      expect(await run(id)).toBe("idle");
      expect(await count(id)).toBe(lost ? 1 : n + 1);
      await admin.query("delete from weft.automation_rules where id=$1", [id]);
    }
  },
  60000,
);

it("recovers every combination of person or service, departure, permission, pause and 0, 1 or 3 pending events", async () => {
  const {
    admin,
    db,
    company,
    business,
    owner,
    seller,
    promote,
    create,
    delegate,
    events,
    read,
    change,
    run,
    count,
  } = await setup();
  await promote();
  const recipient = await createPerson(
    business,
    company,
    owner,
    { name: "Alex", email: "alex@example.test" },
    async () => "fixture",
  );
  const flags = [false, true];
  for (const service of flags)
    for (const absent of flags)
      for (const left of flags)
        for (const revoked of flags)
          for (const paused of flags)
            for (const n of [0, 1, 3]) {
              const id = await create(recipient);
              const actor = {
                ...seller,
                credential: { kind: "web" as const, session: await openFullSession(db, seller.id) },
              };
              if (service) await delegate(id, actor);
              else
                await change({
                  id,
                  revision: (await read(id)).revision,
                  op: "assign",
                  author: seller.id,
                });
              await events(n);
              if (paused) await change({ id, revision: (await read(id)).revision, op: "pause" });
              if (revoked) {
                if (service)
                  await change({
                    id,
                    revision: (await read(id)).revision,
                    op: "revoke",
                    right: "task",
                  });
                else await setPersonRoles(business, company, owner, seller.id, []);
              }
              if (left || absent)
                await admin.query(
                  "update weft_auth.users set deactivated_at=now() where id=any($1::uuid[])",
                  [[...(left ? [seller.id] : []), ...(absent ? [recipient] : [])]],
                );
              const stopped = paused || revoked || absent || (!service && left);
              await run(id);
              expect(
                (await read(id)).paused,
                JSON.stringify({ service, absent, left, revoked, paused, n }),
              ).toBe(stopped);
              expect(await count(id)).toBe(!stopped && n ? 1 : 0);
              if (left || absent)
                await admin.query(
                  "update weft_auth.users set deactivated_at=null where id in ($1,$2)",
                  [seller.id, recipient],
                );
              if (!service && revoked) await promote();
              if (stopped) {
                expect(await run(id)).toBe("idle");
                if (service) expect(await delegate(id)).toBe(id);
                else
                  expect(
                    await change({
                      id,
                      revision: (await read(id)).revision,
                      op: "assign",
                      author: owner.id,
                    }),
                  ).toBe(id);
              }
              for (let i = 0; i < n; i++) await run(id);
              expect(await run(id)).toBe("idle");
              expect(await count(id)).toBe(n);
              await admin.query("delete from weft.automation_rules where id=$1", [id]);
            }
}, 180000);

it("checks a reimported task recipient at commit and holds an offline withdrawal until approval", async () => {
  const {
    company,
    business,
    role,
    site,
    admin,
    owner,
    create,
    delegate,
    read,
    run,
    events,
    count,
  } = await setup();
  const session = await openImportSession(business, company, owner, {
    source: "workshop",
    adapterKind: "team",
    batchKey: "batch-a",
  });
  const person = (name: string, active = true) =>
    importTeamRecord(business, company, owner, session, {
      kind: "person",
      name,
      active,
      email: "avery@example.test",
      sourceTable: "people",
      sourceKey: "p1",
      roleIds: [role.id],
      siteIds: [site],
    });
  const { targetId } = await person("Avery");
  const id = await create(targetId);
  await delegate(id);
  const original = await read(id);
  await person("Taylor");
  expect(await read(id)).toMatchObject({
    revision: original.revision,
    paused: false,
    serviceId: original.serviceId,
    hold: null,
  });
  await events(1);
  await person("Taylor", false);
  await person("Avery");
  expect(await read(id)).toMatchObject({ paused: true, hold: "access" });
  await delegate(id);
  await admin.query(
    "update weft.automation_rules set service_rights=array_remove(service_rights,'task') where id=$1",
    [id],
  );
  await admin.query(
    "update weft.automation_rules set service_rights=array_append(service_rights,'task') where id=$1",
    [id],
  );
  expect(await run(id)).toBe("idle");
  expect(await count(id)).toBe(0);
  expect(await read(id)).toMatchObject({ paused: true, hold: "access" });
  await delegate(id);
  expect(await run(id)).toBe("saved");
  expect(await count(id)).toBe(1);
}, 60000);

it("hides private outcomes, times, names, permission offers and service decisions from another owner", async () => {
  const {
    admin,
    company,
    owner,
    business,
    role,
    seller,
    create,
    delegate,
    promote,
    events,
    read,
    run,
    change,
  } = await setup();
  const id = await create();
  await delegate(id);
  await promote();
  await setPersonSites(business, company, owner, seller.id, []);
  await admin.query(
    "update weft.role_grants set scope='site' where role_id=$1 and resource='contact' and operation='read'",
    [role.id],
  );
  const legacy = async () =>
    (await listAutomations(business, company, seller)).find((r) => r.id === id);
  const masked = await legacy();
  expect(masked).toMatchObject({
    name: "",
    history: [],
    result: null,
    at: null,
    resultVersion: null,
  });
  const hidden = await read(id, seller);
  expect(hidden).toMatchObject({
    offer: null,
    name: null,
    result: null,
    at: null,
    serviceRun: null,
    serviceLog: [],
    rights: null,
    sponsor: null,
  });
  const visible = await read(id);
  if (!visible.offer) throw Error("Missing owner proposal");
  expect(
    await change(
      { op: "service", id, revision: visible.revision, token: visible.offer.token },
      seller,
    ),
  ).toBeNull();
  for (const n of [1, 3]) {
    await events(n);
    expect(await read(id, seller)).toEqual(hidden);
    expect(await run(id)).toBe("saved");
    expect(await read(id, seller)).toEqual(hidden);
    expect(await legacy()).toEqual(masked);
  }
}, 60000);

it("detects removal of the ceiling role, and checks actual rights before a deferred trigger fires", async () => {
  const { company, admin, role, create, delegate, events, run, count, read } = await setup();
  const id = await create();
  await delegate(id);
  await events(1);
  await admin.query("begin");
  try {
    await admin.query("select set_config('weft.company_id',$1,true)", [company]);
    await admin.query(
      "update weft.automation_rules set service_rights='{}',next_due=now() where id=$1",
      [id],
    );
    expect((await admin.query("select weft.automation_run() result")).rows[0].result).toBe(
      "access",
    );
    expect(await count(id)).toBe(0);
  } finally {
    await admin.query("rollback");
  }
  await admin.query("create temp table saved_roles as select * from weft.roles where id=$1", [
    role.id,
  ]);
  await admin.query(
    "create temp table saved_users as select * from weft.user_roles where role_id=$1",
    [role.id],
  );
  await admin.query(
    "create temp table saved_grants as select * from weft.role_grants where role_id=$1",
    [role.id],
  );
  await admin.query("begin");
  await admin.query("delete from weft.user_roles where role_id=$1", [role.id]);
  await admin.query("delete from weft.roles where id=$1", [role.id]);
  await admin.query("commit");
  expect(await run(id)).toBe("idle");
  await admin.query(
    "insert into weft.roles select * from saved_roles; insert into weft.role_grants select * from saved_grants; insert into weft.user_roles select * from saved_users",
  );
  expect(await read(id)).toMatchObject({ paused: true, hold: "access" });
  expect(await run(id)).toBe("idle");
  const loss = await admin.query(
    "select decision_role,reason,at_time from weft.automation_results where rule_id=$1",
    [id],
  );
  expect(loss.rows).toEqual([
    { decision_role: expect.any(String), reason: "access", at_time: expect.any(Date) },
  ]);
  await delegate(id);
  expect(await run(id)).toBe("saved");
  expect(await count(id)).toBe(1);
}, 60000);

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
  composeAutomation,
  createContact,
  createPerson,
  createSite,
  deactivatePerson,
  INDEXER_ROLE,
  importTeamRecord,
  JOBS_ROLE,
  listAutomations,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  personRights,
  publishContactFields,
  RUNTIME_ROLE,
  readAutomationComposer,
  readContactCustomFields,
  readContactStatuses,
  readRecordTypes,
  readRoles,
  requestContactIndex,
  runOnce,
  setContactCustomValue,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  withCompany,
  writeRecordContract,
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
    contactId,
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
    restricted: true,
    name: "",
    history: [],
    result: null,
    at: null,
    resultVersion: null,
  });
  const restricted = async () =>
    (await automationRegister(business, company, seller)).find((r) => r.id === id);
  const hidden = await restricted();
  expect(hidden).toEqual({ id, kind: "restricted" });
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
    expect(await restricted()).toEqual(hidden);
    expect(await run(id)).toBe("saved");
    expect(await restricted()).toEqual(hidden);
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

const schema = (properties: Record<string, unknown>) =>
  JSON.stringify({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    additionalProperties: false,
  });

it.each([1, 3])(
  "requires a fresh decision for each of %i earlier tasks, notices, records and fields",
  async (n) => {
    const {
      db,
      company,
      business,
      owner,
      seller,
      admin,
      role,
      site,
      task,
      create,
      delegate,
      change,
      read,
      run,
      events,
      contactId,
      promote,
    } = await setup();
    const blind = await createPerson(
      business,
      company,
      owner,
      { name: "Alex", email: "alex@example.test" },
      async () => "fixture",
    );
    await setPersonRoles(business, company, owner, blind, [role.id]);
    const limited = {
      ...owner,
      id: blind,
      credential: { kind: "web" as const, session: await openFullSession(db, blind) },
    };
    await promote();

    const source = async (name: string) => {
      const typeId = await writeRecordContract(business, company, owner, {
        operation: "define",
        name,
        schema: schema({ code: { type: "string" } }),
      });
      const versionId = (await readRecordTypes(business, company, owner, typeId))?.selected
        ?.versions[0]?.id;
      if (!versionId) throw Error("Missing record type");
      return { typeId, versionId, siteId: site };
    };
    const first = await source("Receipt"),
      second = await source("Return");
    await publishContactFields(
      business,
      company,
      owner,
      schema({
        first: { type: "string", title: "First" },
        second: { type: "string", title: "Second" },
      }),
      "team",
    );
    const fields = (await readContactCustomFields(business, company, owner, contactId))?.fields;
    await admin.query(
      "update weft.role_grants set scope='site' where role_id=$1 and resource in ('contact','record') and operation='read'",
      [role.id],
    );
    const field = (key: string) => ({
      fieldId: fields?.find((x) => x.key === key)?.id ?? "",
      value: '"ok"',
    });
    const base = {
      name: "Follow up",
      label: "Original",
      contactId,
      plugin: null,
      trigger: "core.contact.status_changed@1",
    } as const;
    for (const kind of ["task", "status", "record", "source", "field"]) {
      const record = kind === "record" || kind === "source";
      const id =
        kind === "task"
          ? await create(seller.id)
          : await change({
              op: "create",
              definition: record
                ? {
                    ...base,
                    contactId: null,
                    trigger: "core.record.saved@1",
                    action: "core.record.notified@1",
                    resource: "notifications",
                    value: { ...first, recipient: seller.id },
                  }
                : kind === "status"
                  ? {
                      ...base,
                      action: "core.contact.status_notified@1",
                      resource: "notifications",
                      value: { recipient: seller.id },
                    }
                  : {
                      ...base,
                      action: "core.contact.custom_value_changed@1",
                      resource: "custom_fields",
                      value: field("first"),
                    },
            });
      if (!id) throw Error("Missing automation");
      await delegate(id);
      const old = (await read(id)).revision;
      const legacy = async () =>
        (await listAutomations(business, company, limited)).find((x) => x.id === id);
      const initial = await legacy();
      const hidden = async () => {
        expect(
          (await automationRegister(business, company, limited)).find((x) => x.id === id),
        ).toEqual({ id, kind: "restricted" });
        expect(await legacy()).toEqual(initial);
        for (const revision of [old, (await read(id)).revision]) {
          for (const op of ["pause", "decline", "close"] as const)
            expect(await change({ id, revision, op }, limited)).toBeNull();
          expect(
            await change({ id, revision, op: "edit", definition: task(owner.id) }, limited),
          ).toBeNull();
        }
      };
      await hidden();
      if (record)
        for (let i = 0; i < n; i++)
          await writeRecordContract(business, company, owner, {
            operation: "create",
            siteId: site,
            versionId: first.versionId,
            data: "{}",
          });
      else await events(n);
      if (kind === "source") await change({ id, revision: old, op: "pause" });
      const value =
        kind === "task"
          ? { ...task(owner.id).value, localTime: "2030-02-10T12:15" }
          : kind === "field"
            ? field("second")
            : { ...(record ? (kind === "source" ? second : first) : {}), recipient: owner.id };
      expect(
        await change({
          id,
          revision: (await read(id)).revision,
          op: "edit",
          definition: { name: "New", label: "Changed", value },
        }),
      ).toBe(id);
      const offer = (await read(id)).offer;
      expect(offer?.warning).toBe(true);
      if (kind === "field") {
        expect(offer?.target.field).toContain("Second");
        expect(offer?.previous?.field).toContain("First");
      } else {
        expect(offer?.target.recipient).toContain("Marco");
        expect(offer?.previous?.recipient).toContain("Giulia");
        if (record) expect(offer?.target.type).toContain(kind === "source" ? "Return" : "Receipt");
        await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [
          seller.id,
        ]);
      }
      await hidden();
      const codes = new Set<string>();
      for (let i = 0; i < n; i++) {
        if (i === 0) await delegate(id);
        expect(await run(id)).toBe("access");
        for (let j = 0; j < 2; j++) {
          await hidden();
          expect(await delegate(id)).toBe(id);
          expect(await run(id)).toBe("access");
        }
        if (kind === "source" || kind === "record" || kind === "status") {
          const stopped = await read(id);
          expect(await change({ id, revision: stopped.revision, op: "close" })).toBe(id);
          const closed = await read(id);
          expect(closed).toMatchObject({ hold: "closed", event: stopped.event, choices: [] });
          expect(
            await change({ id, revision: closed.revision, op: "assign", author: owner.id }),
          ).toBeNull();
          expect(
            await change({
              id,
              revision: closed.revision,
              op: "edit",
              definition: { name: "Edited", label: "Edited", value },
            }),
          ).toBe(id);
          expect(await run(id)).toBe("idle");
          expect((await read(id)).event).toEqual(stopped.event);
          await hidden();
        }
        const { revision, event, offer } = await read(id);
        if (!offer) throw Error("Missing permissions");
        const retarget = { id, revision, op: "retarget", token: offer.token } as const;
        if (kind === "field") {
          expect(event).toBeNull();
          expect(await change(retarget)).toBeNull();
          expect(await change({ id, revision, op: "assign", author: owner.id })).toBe(id);
          for (let k = 0; k < n; k++) expect(await run(id)).toBe("saved");
          break;
        }
        expect(event).toMatchObject({
          version: 2,
          code: expect.any(String),
          at: expect.any(String),
          replaceable: kind !== "source",
        });
        if (!event) throw Error("Missing stopped event");
        codes.add(event.code);
        expect(await change({ id, revision, op: "assign", author: owner.id })).toBeNull();
        const decline = kind === "source" || i === 1;
        if (decline) {
          if (kind === "source") expect(await change(retarget)).toBeNull();
          expect(await change({ id, revision, op: "decline" })).toBe(id);
          await hidden();
          await delegate(id);
        } else {
          expect(await change(retarget)).toBe(id);
          expect(await change(retarget)).toBeNull();
          if (record || kind === "status") {
            expect(await run(id)).toBe("idle");
            expect(await delegate(id)).toBe(id);
          }
          expect(await run(id)).toBe("saved");
        }
        await hidden();
        expect((await read(id)).serviceLog).toContainEqual(
          expect.objectContaining({
            op: decline ? "decline" : "retarget",
            by: "Marco",
            at: expect.any(String),
            event: expect.objectContaining({ code: event.code, version: 2 }),
          }),
        );
      }
      if (kind !== "field") expect(codes.size).toBe(n);
      expect(await run(id)).toBe("idle");
      const saved = kind === "source" ? 0 : kind === "field" ? n : n === 3 ? 2 : 1;
      expect(
        (
          await admin.query(
            "select from weft.automation_results where rule_id=$1 and outcome='saved'",
            [id],
          )
        ).rowCount,
      ).toBe(saved);
      if (kind === "task")
        expect(
          (
            await admin.query(
              "select from weft.activities where assignee=$1 and title='Private task' and scheduled_local='2030-01-02 10:00'",
              [owner.id],
            )
          ).rowCount,
        ).toBe(saved);
      await admin.query("delete from weft.automation_rules where id=$1", [id]);
      await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [seller.id]);
    }
  },
  180000,
);

it.each([true, false])(
  "retains access decisions and sponsorship while a recipient is absent, external=%s",
  async (outside) => {
    const { admin, owner, seller, business, company, create, delegate, read } = await setup();
    const id = await create(seller.id);
    await delegate(id);
    if (outside)
      await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [seller.id]);
    else await deactivatePerson(business, company, owner, seller.id);
    expect(await read(id)).toMatchObject({
      hold: "access",
      name: "Call back",
      sponsor: "Marco",
      offer: null,
      serviceLog: [
        {
          op: "access",
          loss: "recipient",
          outside,
          by: outside ? null : "Marco",
          at: expect.any(String),
        },
        { op: "service", by: "Marco" },
      ],
    });
  },
  60000,
);

it("keeps other sites and deleted records invisible when a service changes recipients", async () => {
  const { company, business, owner, seller, site, admin, change, read, delegate, run } =
    await setup();
  const other = await createSite(business, company, owner, "Elsewhere");
  const typeId = await writeRecordContract(business, company, owner, {
    operation: "define",
    name: "Receipt",
    schema: schema({ code: { type: "string" } }),
  });
  const versionId = (await readRecordTypes(business, company, owner, typeId))?.selected?.versions[0]
    ?.id;
  if (!versionId) throw Error("Missing record type");
  const source = { typeId, versionId, siteId: site };
  const id = await change({
    op: "create",
    definition: {
      name: "Delivery",
      label: "Record",
      plugin: null,
      contactId: null,
      trigger: "core.record.saved@1",
      action: "core.record.notified@1",
      resource: "notifications",
      value: { ...source, recipient: seller.id },
    },
  });
  if (!id) throw Error("Missing rule");
  await delegate(id);
  const save = (siteId: string) =>
    writeRecordContract(business, company, owner, {
      operation: "create",
      siteId,
      versionId,
      data: "{}",
    });
  await save(other);
  const removed = await save(site);
  await writeRecordContract(business, company, owner, { operation: "delete", target: removed });
  expect(
    await change({
      id,
      revision: (await read(id)).revision,
      op: "edit",
      definition: { name: "New", label: "Changed", value: { ...source, recipient: owner.id } },
    }),
  ).toBe(id);
  expect((await read(id)).offer?.warning).toBe(false);
  await delegate(id);
  const before = await read(id);
  expect((await admin.query("select from weft.automation_record_events")).rowCount).toBe(2);
  for (let n = 0; n < 2; n++) {
    expect(await run(id)).toBe("idle");
    expect(await read(id)).toEqual(before);
  }
  expect((await admin.query("select from weft.automation_results")).rowCount).toBe(0);
}, 60000);

it("skips a single unreadable record silently and delivers both alternating eligible saves", async () => {
  const { company, business, owner, seller, site, admin, change, read, delegate, run } =
    await setup();
  const typeId = await writeRecordContract(business, company, owner, {
    operation: "define",
    name: "Order",
    schema: schema({ code: { type: "string" } }),
  });
  const versionId = (await readRecordTypes(business, company, owner, typeId))?.selected?.versions[0]
    ?.id;
  if (!versionId) throw Error("Missing version");
  const id = await change({
    op: "create",
    definition: {
      name: "Orders",
      label: "Order",
      plugin: null,
      contactId: null,
      trigger: "core.record.saved@1",
      action: "core.record.notified@1",
      resource: "notifications",
      value: { typeId, versionId, siteId: site, recipient: seller.id },
    },
  });
  if (!id) throw Error("Missing rule");
  await delegate(id);
  for (const actor of [owner, seller, owner, seller]) {
    const before = await read(id);
    await writeRecordContract(business, company, actor, {
      operation: "create",
      siteId: site,
      versionId,
      data: "{}",
    });
    expect(await read(id)).toEqual(before);
    expect(await run(id)).toBe(actor === seller ? "saved" : "idle");
    if (actor === owner) expect(await read(id)).toEqual(before);
  }
  expect(await read(id)).toMatchObject({
    paused: false,
    hold: null,
    event: null,
    offer: { warning: false },
  });
  expect(
    (await admin.query("select from weft.notifications where kind='record_saved'")).rowCount,
  ).toBe(2);
  expect((await admin.query("select outcome from weft.automation_results")).rows).toEqual([
    { outcome: "saved" },
    { outcome: "saved" },
  ]);
}, 60000);

it("uses the first task even after two decisions, a restore and a closed service", async () => {
  const {
    db,
    company,
    admin,
    business,
    owner,
    seller,
    events,
    task,
    create,
    delegate,
    run,
    read,
    change,
  } = await setup();
  const middle = await createPerson(
    business,
    company,
    owner,
    { name: "Alex", email: "alex@example.test" },
    async () => "fixture",
  );
  const id = await create(seller.id);
  await delegate(id);
  await events(1);
  const edit = async (assignee: string, year: number) =>
    change({
      op: "edit",
      id,
      revision: (await read(id)).revision,
      definition: {
        ...task(assignee),
        label: "Later",
        value: { ...task(assignee).value, localTime: `${year}-05-05T09:00` },
      },
    });
  await edit(middle, 2031);
  await deactivatePerson(business, company, owner, seller.id);
  await delegate(id);
  expect(await run(id)).toBe("access");
  const first = await read(id);
  expect(first.event?.version).toBe(2);
  expect(
    await change({ op: "retarget", id, revision: first.revision, token: first.offer?.token ?? "" }),
  ).toBe(id);
  await deactivatePerson(business, company, owner, middle);
  await edit(owner.id, 2032);
  await delegate(id);
  expect(await run(id)).toBe("access");
  expect((await read(id)).event).toEqual(first.event);
  await withCompany(db.pool(MIGRATOR_ROLE), company, async (c) =>
    applyState(c, await currentState(c)),
  );
  await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [owner.id]);
  const actor = {
    ...owner,
    credential: { kind: "web" as const, session: await openFullSession(db, owner.id) },
  };
  const restored = await read(id, actor);
  expect(restored).toMatchObject({ hold: "review", event: first.event, choices: [] });
  expect(
    await change({ id, revision: restored.revision, op: "assign", author: owner.id }, actor),
  ).toBeNull();
  expect(await change({ id, revision: restored.revision, op: "close" }, actor)).toBe(id);
  const closed = await read(id, actor);
  expect(closed).toMatchObject({ hold: "closed", event: first.event, choices: [] });
  expect(
    await change({ id, revision: closed.revision, op: "assign", author: owner.id }, actor),
  ).toBeNull();
  expect(
    await change(
      { id, revision: closed.revision, op: "retarget", token: closed.offer?.token ?? "" },
      actor,
    ),
  ).toBe(id);
  const chosen = await read(id, actor);
  expect(chosen).toMatchObject({
    paused: true,
    hold: "closed",
    serviceId: null,
    rights: null,
    event: null,
  });
  expect(chosen.serviceLog.filter((x) => x.op === "retarget").map((x) => x.event?.version)).toEqual(
    [2, 2],
  );
  expect(await run(id)).toBe("idle");
  expect(
    await change({ id, op: "assign", revision: chosen.revision, author: owner.id }, actor),
  ).toBe(id);
  expect(await run(id)).toBe("saved");
  expect(await run(id)).toBe("idle");
  expect(
    (await admin.query("select title,assignee,scheduled_local::text as due from weft.activities"))
      .rows,
  ).toEqual([{ title: "Private task", assignee: owner.id, due: "2030-01-02 10:00:00" }]);
}, 60000);

it("uses the surviving contact for history, and retains only a site-scoped closure after real erasure", async () => {
  const {
    admin,
    business,
    owner,
    seller,
    company,
    site,
    role,
    contactId,
    create,
    delegate,
    read,
    change,
    events,
    run,
    promote,
    db,
  } = await setup();
  await promote();
  await admin.query(
    "update weft.role_grants set scope='site' where role_id=$1 and resource='contact' and operation='read'",
    [role.id],
  );
  const surviving = await createContact(business, company, owner, {
    kind: "person",
    name: "Survivor",
    siteId: site,
  });
  const first = await create();
  const second = await create();
  await delegate(first);
  await delegate(second);
  await events(1);
  await mergeContacts(business, company, owner, surviving, contactId);
  expect(await run(first)).toBe("idle");
  const merged = await read(first);
  expect(merged).toMatchObject({
    merged: true,
    paused: true,
    name: "Call back",
    sponsor: "Marco",
    offer: null,
    serviceLog: [
      { op: "access", loss: "source" },
      { op: "service", by: "Marco" },
    ],
  });
  expect(await change({ op: "close", id: first, revision: merged.revision })).toBe(first);
  expect((await read(first)).serviceLog[0]?.op).toBe("close");
  const elsewhere = await createSite(business, company, owner, "Elsewhere");
  await setPersonSites(business, company, owner, owner.id, [site, elsewhere]);
  await admin.query("update weft.contacts set site_id=$1 where id=$2", [elsewhere, surviving]);
  const limited = {
    ...seller,
    credential: { kind: "web" as const, session: await openFullSession(db, seller.id) },
  };
  const visible = async (actor = owner) =>
    (await automationRegister(business, company, actor)).find((r) => r.id === second);
  expect(await visible(limited)).toEqual({ id: second, kind: "restricted" });
  await admin.query("update weft.contacts set site_id=$1 where id=$2", [site, surviving]);
  await setPersonSites(business, company, owner, seller.id, [elsewhere]);
  const outside = {
    ...seller,
    credential: { kind: "web" as const, session: await openFullSession(db, seller.id) },
  };
  const old = await read(second);
  expect(await personRights(business, company, owner, surviving, "erase", 2)).toEqual({
    review: false,
  });
  // No contact permission can resurrect this payload. Site membership
  // alone lets an owner close the opaque handle.
  await admin.query(
    "update weft.role_grants set fields=array_remove(fields,'status') where role_id=$1 and resource='contact' and operation='read'",
    [role.id],
  );
  const entry = await visible();
  expect(entry).toEqual({ kind: "erased", id: second, revision: expect.any(String) });
  if (entry?.kind !== "erased") throw Error("Missing closure");
  expect(await visible(outside)).toBeUndefined();
  expect(
    (await listAutomations(business, company, owner)).find((r) => r.id === second),
  ).toBeUndefined();
  for (const table of ["automation_rules", "automation_revisions", "automation_results"])
    expect((await admin.query(`select from weft.${table}`)).rowCount).toBe(0);
  const close = { op: "close", id: second, revision: entry.revision } as const;
  expect(await change({ ...close, revision: old.revision })).toBeNull();
  expect(await change(close, outside)).toBeNull();
  expect(await change(close)).toBe(second);
  expect(await change(close)).toBeNull();
  expect(await visible()).toBeUndefined();
}, 60000);

// Exercise each command independently. Seed real occurrences and receipts,
// project the owner/hold combinations in a rolled-back transaction and use
// a savepoint per command so no preceding choice changes the next case.
it.each(["ready", "own-only", "departed", "unconfirmed", "merged", "erased"])(
  "checks all owner, state and command combinations for the first %s event",
  async (kind) => {
    const {
      company,
      business,
      admin,
      owner,
      seller,
      site,
      task,
      create,
      delegate,
      events,
      change,
      read,
      run,
      contactId,
    } = await setup();
    const record = kind === "own-only";
    const blocked = kind === "departed" || kind === "unconfirmed";
    let id: string | null;
    if (record) {
      const typeId = await writeRecordContract(business, company, owner, {
        operation: "define",
        name: "Dispatch",
        schema: schema({ code: { type: "string" } }),
      });
      const versionId = (await readRecordTypes(business, company, owner, typeId))?.selected
        ?.versions[0]?.id;
      if (!versionId) throw Error("Missing version");
      id = await change({
        op: "create",
        definition: {
          name: "Dispatch",
          label: "Order",
          plugin: null,
          contactId: null,
          trigger: "core.record.saved@1",
          action: "core.record.notified@1",
          resource: "notifications",
          value: { typeId, versionId, siteId: site, recipient: seller.id },
        },
      });
      if (!id) throw Error("Missing rule");
      await delegate(id);
      await writeRecordContract(business, company, owner, {
        operation: "create",
        siteId: site,
        versionId,
        data: "{}",
      });
    } else {
      id = await create(blocked ? seller.id : owner.id);
      await delegate(id);
      await events(1);
    }
    const original = await read(id);
    if (blocked) {
      await change({ id, op: "edit", revision: original.revision, definition: task(owner.id) });
      if (kind === "departed") await deactivatePerson(business, company, owner, seller.id);
      await delegate(id);
      expect(await run(id)).toBe("access");
    } else if (kind === "merged") {
      const other = await createContact(business, company, owner, {
        name: "Other",
        siteId: site,
        kind: "person",
      });
      await mergeContacts(business, company, owner, other, contactId);
    }
    const commands = [
      "service",
      "retarget",
      "decline",
      "pause",
      "edit",
      "close",
      "assign",
    ] as const;
    const owners = ["service", "person", "none"] as const;
    const states = [
      "active",
      "paused",
      "backlog",
      "review",
      "revoked",
      "access",
      "restore",
      "declined",
      "closed",
    ] as const;
    let cells = 0;
    for (const who of owners)
      for (const state of states) {
        const service = who === "service";
        const person = who === "person";
        const active = state === "active";
        const valid = service
          ? state !== "closed" &&
            (state !== "backlog" || blocked || kind === "merged" || kind === "erased")
          : person
            ? ["active", "paused", "access", "restore"].includes(state)
            : state === "closed";
        if (!valid) continue;
        const pending = kind === "departed" && !person && state !== "declined";
        const choose = pending && !active;
        const live = kind !== "merged" && kind !== "erased";
        const expected = [
          live,
          choose,
          choose,
          active && kind !== "erased",
          live,
          service,
          live && !pending,
        ];
        await admin.query("begin");
        try {
          await admin.query("select set_config('weft.company_id',$1,true)", [company]);
          await admin.query("select weft.prove_session($1)", [owner.credential.session]);
          const hold =
            active || state === "paused" || person ? null : state === "restore" ? "review" : state;
          if (person || state === "declined")
            await admin.query("update weft.automation_rules set service_block=null");
          await admin.query(
            `update weft.automation_rules set paused=$1,service_hold=$2,
          service_id=case when $3 then service_id end,
          service_scope=case when $3 and $2 is distinct from 'review' then service_scope end,
          service_rights=case when $3 and $2 is distinct from 'review' then service_rights end`,
            [!active, hold, service],
          );
          if (kind === "erased") {
            await admin.query("update weft.contacts set erased_at=now() where id=$1", [contactId]);
            if (!service) await admin.query("delete from weft.automation_rules");
          }
          const {
            rows: [row],
          } = await admin.query(
            "select x->>'revision' revision,x#>>'{offer,token}' token from weft.automation_register() x where x->>'id'=$1",
            [id],
          );
          const value = (await admin.query("select value from weft.automation_rules")).rows[0]
            ?.value;
          for (const [index, op] of commands.entries()) {
            const context = [kind, who, state, op].join("/");
            const data =
              op === "edit"
                ? { name: "Renamed", label: "Private task", value }
                : { token: row?.token ?? "0".repeat(32) };
            await admin.query("savepoint before_command");
            const {
              rows: [result],
            } = await admin.query("select weft.automation_change($1,$2,$3,$4,$5) as changed", [
              op,
              data,
              id,
              row?.revision ?? original.revision,
              op === "assign" ? owner.id : null,
            ]);
            expect(result.changed, context).toBe(expected[index] ? id : null);
            if (result.changed && kind !== "erased") {
              const next = (
                await admin.query(
                  "select paused,service_id,service_hold from weft.automation_rules",
                )
              ).rows[0];
              const deferred = op === "retarget" && state !== "backlog" && state !== "paused";
              expect(next.paused, context).toBe(
                op === "edit" ? !active : deferred || ["close", "pause", "decline"].includes(op),
              );
              expect(!!next.service_id, context).toBe(
                op === "service" || (service && op !== "close" && op !== "assign"),
              );
              if (pending) {
                const { rows } = await admin.query(
                  "select from weft.automation_rules r cross join lateral weft.service_pending(r)",
                );
                expect(rows.length, context).toBe(op === "decline" ? 0 : 1);
              }
            }
            await admin.query("rollback to before_command");
            cells++;
          }
        } finally {
          await admin.query("rollback");
        }
      }
    if (kind === "departed") {
      const stopped = await read(id);
      expect(stopped).toMatchObject({
        name: "Call back",
        result: "access",
        at: expect.any(String),
        choices: [],
      });
      expect(await change({ id, revision: stopped.revision, op: "decline" })).toBe(id);
      const declined = await read(id);
      expect(declined).toMatchObject({ paused: true, hold: "declined", event: null });
      expect(
        await change({ id, revision: declined.revision, op: "assign", author: owner.id }),
      ).toBe(id);
      expect(await run(id)).toBe("idle");
    }
    expect(cells).toBe(
      (blocked || kind === "merged" || kind === "erased" ? 13 : 12) * commands.length,
    );
  },
  60000,
);

it("rechecks a successor's blocked occurrence if the recipient leaves between transfer and execution", async () => {
  const {
    admin,
    business,
    company,
    owner,
    seller,
    create,
    delegate,
    events,
    task,
    change,
    read,
    run,
  } = await setup();
  const id = await create(seller.id);
  await delegate(id);
  await events(1);
  await change({
    id,
    revision: (await read(id)).revision,
    op: "edit",
    definition: { ...task(owner.id), label: "Later" },
  });
  await delegate(id);
  expect(await run(id)).toBe("access");
  expect(
    await change({ id, revision: (await read(id)).revision, op: "assign", author: owner.id }),
  ).toBe(id);
  await deactivatePerson(business, company, owner, seller.id);
  expect(await run(id)).toBe("access");
  const stopped = await read(id);
  const [legacy] = await listAutomations(business, company, owner);
  expect(legacy).toMatchObject({ name: "Call back", result: "access", at: expect.any(String) });
  expect(legacy?.history.length).toBeGreaterThan(0);
  expect(stopped).toMatchObject({
    serviceId: null,
    name: "Call back",
    result: "access",
    at: expect.any(String),
    choices: [],
    event: { version: 2, replaceable: true },
  });
  expect(
    await change({ id, revision: stopped.revision, op: "assign", author: owner.id }),
  ).toBeNull();
  expect(
    await change({
      id,
      revision: stopped.revision,
      op: "retarget",
      token: stopped.offer?.token ?? "",
    }),
  ).toBe(id);
  expect(await run(id)).toBe("idle");
  expect(
    await change({ id, revision: (await read(id)).revision, op: "assign", author: owner.id }),
  ).toBe(id);
  expect(await run(id)).toBe("saved");
  expect(await run(id)).toBe("idle");
  expect((await admin.query("select title,assignee from weft.activities")).rows).toEqual([
    { title: "Private task", assignee: owner.id },
  ]);
}, 60000);

it("retries a corrected value on the blocked field after a human conflict", async () => {
  const {
    company,
    business,
    db,
    owner,
    site,
    contactId,
    jobs,
    events,
    change,
    read,
    delegate,
    run,
  } = await setup();
  await publishContactFields(
    business,
    company,
    owner,
    schema({
      first: { type: "string", title: "First" },
      second: { type: "string", title: "Second" },
    }),
    "team",
  );
  const fields = (await readContactCustomFields(business, company, owner, contactId))?.fields;
  const field = (key: string) => fields?.find((x) => x.key === key)?.id ?? "";
  const other = await createContact(business, company, owner, {
    kind: "person",
    siteId: site,
    name: "Another",
  });
  await setContactCustomValue(business, company, owner, other, field("first"), "team", '"taken"');
  await requestContactIndex(business, company, owner, field("first"), "unique");
  await runOnce(jobs, company, { indexer: db.pool(INDEXER_ROLE) });
  const def = (key: string, value: string) => ({
    name: "Reference",
    label: "Reference",
    value: { fieldId: field(key), value: JSON.stringify(value) },
  });
  const id = await change({
    op: "create",
    definition: {
      ...def("first", "taken"),
      plugin: null,
      contactId,
      trigger: "core.contact.status_changed@1",
      action: "core.contact.custom_value_changed@1",
      resource: "custom_fields",
    },
  });
  if (!id) throw Error("Missing rule");
  const edit = async (key: string) =>
    change({
      id,
      revision: (await read(id)).revision,
      op: "edit",
      definition: def(key, "available"),
    });
  const assign = async () =>
    change({ id, revision: (await read(id)).revision, op: "assign", author: owner.id });
  await delegate(id);
  await events(1);
  await edit("second");
  await delegate(id);
  expect(await run(id)).toBe("access");
  for (let i = 0; i < 2; i++) {
    expect(await assign()).toBe(id);
    expect(await run(id)).toBe("conflict");
  }
  expect(await edit("first")).toBe(id);
  expect(await assign()).toBe(id);
  expect(await run(id)).toBe("saved");
  expect(await run(id)).toBe("idle");
  expect(
    (await readContactCustomFields(business, company, owner, contactId))?.fields.find(
      (x) => x.key === "first",
    )?.value,
  ).toContain("available");
}, 60000);

it("allows immediate transfer after deletion of the stopped record", async () => {
  const { company, business, owner, site, seller, promote, change, read, delegate, run } =
    await setup();
  await promote();
  const typeId = await writeRecordContract(business, company, owner, {
    operation: "define",
    name: "Receipt",
    schema: schema({ code: { type: "string" } }),
  });
  const versionId = (await readRecordTypes(business, company, owner, typeId))?.selected?.versions[0]
    ?.id;
  if (!versionId || !typeId) throw Error("Missing version");
  const source = { typeId, versionId, siteId: site };
  const def = (recipient: string) => ({
    name: "Receipt",
    label: "Order",
    value: { ...source, recipient },
  });
  const id = await change({
    op: "create",
    definition: {
      ...def(seller.id),
      plugin: null,
      contactId: null,
      trigger: "core.record.saved@1",
      action: "core.record.notified@1",
      resource: "notifications",
    },
  });
  if (!id) throw Error("Missing rule");
  await delegate(id);
  const target = await writeRecordContract(business, company, owner, {
    operation: "create",
    siteId: site,
    versionId,
    data: "{}",
  });
  await change({ id, revision: (await read(id)).revision, op: "edit", definition: def(owner.id) });
  await deactivatePerson(business, company, owner, seller.id);
  await delegate(id);
  expect(await run(id)).toBe("access");
  expect((await read(id)).choices).toEqual([]);
  await writeRecordContract(business, company, owner, { operation: "delete", target });
  const after = await read(id);
  expect(after.event).toBeNull();
  expect(after.choices).toContainEqual(expect.objectContaining({ id: owner.id }));
  expect(await change({ id, revision: after.revision, op: "assign", author: owner.id })).toBe(id);
  expect(await run(id)).toBe("idle");
}, 60000);

it("serializes two owners' tested edits and holds a new service destination for approval", async () => {
  const { owner, seller, business, company, create, promote, read, delegate, events, run, admin } =
    await setup();
  await promote();
  const id = await create();
  const prepare = async (person: typeof owner, label: string, recipient?: string) => {
    const view = await readAutomationComposer(business, company, person, { id });
    if (!view?.rule || !view.initial) throw Error("Missing editor");
    const input = {
      id,
      revision: view.rule.revision,
      draft: { ...view.initial, label, recipient: recipient ?? view.initial.recipient },
    };
    const trial = await composeAutomation(business, company, person, { ...input, op: "try" });
    if (!("proof" in trial)) throw Error("Missing trial");
    return () =>
      composeAutomation(business, company, person, { ...input, op: "edit", proof: trial.proof });
  };
  const one = await prepare(owner, "First proposal");
  const two = await prepare(seller, "Another proposal");
  const answers = await Promise.all([one(), two()]);
  expect(answers).toContainEqual({ saved: id });
  expect(answers).toContainEqual({ error: "stale" });
  expect(await read(id)).toMatchObject({ version: 2, paused: false });
  expect(await delegate(id)).toBe(id);
  await events(1);
  const sameScope = await prepare(owner, "Future tasks");
  expect(await sameScope()).toEqual({ saved: id });
  expect(await read(id)).toMatchObject({ version: 4, paused: false, hold: null });
  expect(await run(id)).toBe("saved");
  const saved = await admin.query("select title from weft.activities");
  expect(saved.rows).toEqual([
    { title: "saved" in answers[0] ? "First proposal" : "Another proposal" },
  ]);
  const changeTarget = await prepare(owner, "Future tasks", seller.id);
  expect(await changeTarget()).toEqual({ saved: id });
  expect(await read(id)).toMatchObject({ version: 5, paused: true, hold: "review" });
  const view = await readAutomationComposer(business, company, owner, { id });
  if (!view?.rule || !view.initial) throw Error("Missing editor");
  expect(view.rule).toMatchObject({ service: true, mine: false, hold: "review" });
  const input = { id, revision: view.rule.revision, draft: view.initial };
  const trial = await composeAutomation(business, company, owner, { ...input, op: "try" });
  if (!("proof" in trial)) throw Error("Missing trial");
  expect(
    await composeAutomation(business, company, owner, {
      ...input,
      op: "activate",
      proof: trial.proof,
    }),
  ).toHaveProperty("error");
  expect(await read(id)).toMatchObject({ version: 5, paused: true, hold: "review" });
}, 90000);

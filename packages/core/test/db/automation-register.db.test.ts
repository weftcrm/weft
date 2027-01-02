// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { runAutomation } from "../../src/automation/engine.ts";
import {
  addContactActivity,
  automationRegister,
  CONVERSATIONS_ID,
  changeAutomation,
  changeConversationEnrollment,
  changeSequenceOwner,
  createContact,
  createSite,
  deactivatePerson,
  enrollConversationSequence,
  ensureDefaultConversationChannels,
  handOverContact,
  importTeamRecord,
  installOfficialPlugin,
  listConversationEnrollments,
  listConversationSequences,
  MIGRATOR_ROLE,
  openImportSession,
  readContactStatuses,
  readRoles,
  receiveConversationMessage,
  runConversationSequences,
  runConversationSequencesNow,
  saveConversationSequence,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
} from "../../src/index.ts";
import { createTestDatabase } from "../../src/testing.ts";
import { interactiveTeam } from "./interactive-fixture.ts";

function required<T>(value: T | undefined) {
  if (value === undefined) throw new Error("Missing test fixture");
  return value;
}

async function setup(legacy = false) {
  const db = await createTestDatabase({ migrate: false });
  onTestFinished(() => db.drop());
  const migrator = await db.connect(MIGRATOR_ROLE);
  const upgrade = async (version?: number) =>
    migrate(migrator, await loadShippedMigrations(), version);
  await upgrade(legacy ? 210 : undefined);
  const company = randomUUID();
  const { business, owner, seller, admin, jobs, site } = await interactiveTeam(
    db,
    company,
    "sample",
    "sample",
  );
  await installOfficialPlugin(business, company, owner, CONVERSATIONS_ID);
  await ensureDefaultConversationChannels(business, company, owner);
  const role = required(
    (await readRoles(business, company, owner)).find((r) => r.readyKey === "owner"),
  );
  const promote = () => setPersonRoles(business, company, owner, seller.id, [role.id]);
  const save = async (slug: string, actor = owner, active = true, delay = 0) =>
    (
      await saveConversationSequence(business, company, actor, {
        slug,
        name: "Private sequence title",
        channelKind: "simulated",
        lineKey: "sales",
        active,
        steps: [{ delayMinutes: delay, body: "Private message" }],
      })
    ).id;
  const enroll = async (sequenceId: string, actor = owner) => {
    const contactId = await createContact(business, company, actor, {
      kind: "person",
      siteId: site,
      name: "Private contact",
    });
    return enrollConversationSequence(business, company, actor, {
      sequenceId,
      contactId,
      intentId: randomUUID(),
    });
  };
  const list = async () =>
    (await automationRegister(business, company, owner)).map((entry) => {
      if (entry.kind === "restricted" || entry.kind === "erased")
        throw Error("Unexpected service in the sequence fixture");
      return entry;
    });
  const read = async (id: string) => required((await list()).find((r) => r.id === id));
  const change = async (
    id: string,
    op: "pause" | "assign" | "resume",
    author = owner.id,
    revision?: string,
  ) =>
    changeSequenceOwner(business, company, owner, {
      id,
      op,
      author,
      revision: revision ?? (await read(id)).revision,
    });
  const run = () => runConversationSequences(jobs, company);
  return {
    role,
    owner,
    seller,
    company,
    business,
    jobs,
    admin,
    site,
    promote,
    save,
    enroll,
    list,
    read,
    change,
    run,
    upgrade,
  };
}

it("upgrades without changing execution and prefers the last eligible editor, then creator", async () => {
  const { save, enroll, promote, seller, upgrade, read, run, owner, business, company, change } =
    await setup(true);
  await promote();
  const latest = await save("latest", seller);
  await save("latest");
  const fallback = await save("fallback");
  await save("fallback", seller);
  const orphan = await save("orphan", seller);
  const disabled = await save("disabled", seller, false);
  await enroll(orphan);
  await setPersonRoles(business, company, owner, seller.id, []);
  await upgrade();
  for (const id of [latest, fallback])
    expect(await read(id)).toMatchObject({ authorId: owner.id, version: 1, paused: false });
  expect(await read(orphan)).toMatchObject({ authorId: null, paused: false });
  expect(await read(disabled)).toMatchObject({ authorId: null, paused: true });
  expect((await run()).sent).toBe(1);
  await promote();
  expect(await change(disabled, "assign", seller.id)).toBe(true);
  expect(await read(disabled)).toMatchObject({ authorId: seller.id, paused: true });
});

it("keeps the register independent of enrollments, sender access and private content", async () => {
  const { save, enroll, list, business, company, owner, seller, site, change, read, admin, jobs } =
    await setup();
  const id = await save("secret");
  const contactId = await createContact(business, company, seller, {
    name: "Private contact",
    siteId: site,
    kind: "person",
  });
  await changeAutomation(business, company, owner, {
    op: "create",
    definition: {
      name: "Private rule title",
      label: "Private task",
      plugin: null,
      contactId,
      trigger: "core.contact.status_changed@1",
      action: "core.contact.activity_added@1",
      resource: "activities",
      value: { kind: "task", assignee: owner.id, localTime: "2030-01-02T10:00" },
    },
  });
  const empty = await list();
  expect(empty.map((r) => r.kind)).toEqual(["rule", "sequence"]);
  expect(empty.map((r) => r.name)).toEqual(["Private rule title", "Private sequence title"]);
  expect(JSON.stringify(empty)).not.toMatch(
    /Private (task|contact|message)|secret|sales|example\.test/,
  );
  await expect(automationRegister(business, company, seller)).rejects.toThrow();
  expect(await change(id, "assign", seller.id)).toBe(false);
  const statuses = await readContactStatuses(business, company, owner);
  await setContactStatus(business, company, owner, contactId, required(statuses[1]).id);
  await admin.query("update weft.automation_rules set next_due=now()");
  expect(await runAutomation(jobs, company)).toBe("saved");
  expect((await list())[0]).toMatchObject({
    result: "saved",
    at: expect.any(String),
    resultVersion: 1,
  });
  await admin.query(`update weft.role_grants g set scope='site' from weft.roles r
      where r.id=g.role_id and r.ready_key='owner' and g.resource='contact' and g.operation='read'`);
  const other = await createSite(business, company, owner, "Elsewhere");
  await setPersonSites(business, company, owner, owner.id, [other]);
  const restricted = await list();
  expect(restricted[0]).toMatchObject({ result: null, at: null, resultVersion: null });
  expect(restricted.map((r) => r.name)).toEqual([null, "Private sequence title"]);
  expect(JSON.stringify(restricted)).not.toContain("Private rule title");
  for (let n = 0; n < 3; n++) {
    await enroll(id, seller);
    expect(await list()).toEqual(restricted);
  }
  expect((await read(id)).choices.map((c) => c.id)).toEqual([owner.id]);
});

it("keeps a manual pause through a handover, rejects stale submissions and consumes each step once", async () => {
  const { save, enroll, promote, seller, read, run, owner, business, company, change, admin } =
    await setup();
  await promote();
  const id = await save("handover", seller);
  for (let i = 0; i < 3; i++) await enroll(id);
  expect(await change(id, "pause")).toBe(true);
  await deactivatePerson(business, company, owner, seller.id);
  expect(await read(id)).toMatchObject({ hold: "manual", paused: true });
  expect(await change(id, "assign")).toBe(true);
  await save("handover");
  expect((await run()).sent).toBe(0);
  expect((await runConversationSequencesNow(business, company, owner)).sent).toBe(0);
  const { revision } = await read(id);
  const resume = () => change(id, "resume", owner.id, revision);
  expect((await Promise.all([resume(), resume()])).sort()).toEqual([false, true]);
  expect(await read(id)).toMatchObject({ hold: "resuming", paused: true });
  expect((await runConversationSequencesNow(business, company, owner)).sent).toBe(0);
  expect((await Promise.all([run(), run()])).reduce((sum, r) => sum + r.sent, 0)).toBe(3);
  expect((await run()).sent).toBe(0);
  expect(
    (
      await admin.query(
        "select count(distinct client_key)::int as n from weft.conversation_messages",
      )
    ).rows[0].n,
  ).toBe(3);
});

it("rechecks the replacement and never reopens a stopped, paused or uncertain enrollment", async () => {
  const { save, enroll, promote, seller, read, run, owner, business, company, change, admin } =
    await setup();
  await promote();
  const id = await save("stop", seller);
  const [manual, reply, revoked, paused, uncertain] = await Promise.all(
    Array.from({ length: 6 }, () => enroll(id)),
  );
  await changeConversationEnrollment(business, company, owner, {
    op: "cancel",
    enrollmentId: required(manual),
  });
  await changeConversationEnrollment(business, company, owner, {
    op: "pause",
    enrollmentId: required(paused),
  });
  const lookup = await listConversationEnrollments(business, company, owner);
  const contactFor = (id: string) => required(lookup.find((e) => e.id === id)).contactId;
  await receiveConversationMessage(business, company, owner, {
    kind: "simulated",
    lineKey: "sales",
    contactId: contactFor(required(reply)),
    body: "STOP",
    externalId: randomUUID(),
  });
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await admin.query("select weft.hold_subject($1)", [contactFor(required(revoked))]);
  await admin.query(
    "update weft.conversation_sequence_enrollments set state='paused',uncertain_step=1,last_error='uncertain_step' where id=$1",
    [uncertain],
  );
  const list = () => listConversationEnrollments(business, company, owner);
  const frozen = (await list()).filter((e) => e.state !== "active");
  expect(frozen).toContainEqual(expect.objectContaining({ id: reply, state: "stopped_reply" }));
  const stopped = async () =>
    (
      await admin.query(
        "select state, next_due_at from weft.conversation_sequence_enrollments where id=$1",
        [revoked],
      )
    ).rows;
  const before = await stopped();
  expect(before[0]?.state).not.toBe("active");
  await setPersonRoles(business, company, owner, seller.id, []);
  expect(await read(id)).toMatchObject({ hold: "access", paused: true });
  expect((await run()).sent).toBe(0);
  await promote();
  expect(await change(id, "resume", seller.id)).toBe(true);
  await setPersonRoles(business, company, owner, seller.id, []);
  expect((await run()).sent).toBe(0);
  expect(await change(id, "resume", seller.id)).toBe(false);
  expect(await change(id, "resume")).toBe(true);
  expect((await run()).sent).toBe(1);
  expect((await list()).filter((e) => e.state !== "completed")).toEqual(frozen);
  expect(await stopped()).toEqual(before);
});

it("keeps future deadlines and recalculates a missed delay from resumption only once", async () => {
  const { save, enroll, change, run, admin, jobs, company } = await setup();
  const id = await save("delay", undefined, true, 30);
  const late = await enroll(id);
  const future = await enroll(id);
  const due = async (item: string) =>
    (
      await admin.query(
        "select next_due_at from weft.conversation_sequence_enrollments where id=$1",
        [item],
      )
    ).rows[0].next_due_at as Date;
  const original = await due(future);
  await change(id, "pause");
  await admin.query(
    "update weft.conversation_sequence_enrollments set next_due_at=now()-interval '1 day' where id=$1",
    [late],
  );
  await change(id, "resume");
  const now = Date.now();
  expect((await run()).sent).toBe(0);
  const next = await due(late);
  expect(next.getTime()).toBeGreaterThanOrEqual(now + 30 * 60_000 - 1000);
  expect(await due(future)).toEqual(original);
  expect((await run()).sent).toBe(0);
  expect(await due(late)).toEqual(next);
  const later = () =>
    runConversationSequences(jobs, company, new Date(next.getTime() + 60_000).toISOString());
  expect((await later()).sent).toBe(2);
  expect((await later()).sent).toBe(0);
});

it("separates definition and sender loss for active and paused sequences with zero, one or several due messages", async () => {
  const { promote, save, enroll, owner, seller, company, business, change, run, admin, list } =
    await setup();
  await promote();
  const cases: {
    id: string;
    lost: boolean;
    paused: boolean;
    senderLost: boolean;
    count: number;
  }[] = [];
  for (const lost of [false, true])
    for (const senderLost of [false, true])
      for (const paused of [false, true])
        for (const count of [0, 1, 3]) {
          const id = await save(`case_${cases.length}`, lost ? seller : owner);
          for (let i = 0; i < count; i++) await enroll(id, senderLost ? seller : owner);
          if (paused) expect(await change(id, "pause")).toBe(true);
          cases.push({ id, lost, paused, senderLost, count });
        }
  await deactivatePerson(business, company, owner, seller.id);
  const snapshot = await list();
  expect(snapshot).toHaveLength(24);
  for (const { id, lost, paused } of cases) {
    const row = required(snapshot.find((e) => e.id === id));
    expect(row).toMatchObject({
      paused: lost || paused,
      hold: paused ? "manual" : lost ? "access" : null,
    });
    if (lost || paused) expect(await change(id, "resume", owner.id, row.revision)).toBe(true);
  }
  expect((await run()).sent).toBe(16);
  expect((await run()).sent).toBe(0);
  for (const { id, count, senderLost } of cases) {
    const { rows } = await admin.query(
      "select state,author_id from weft.conversation_sequence_enrollments where sequence_id=$1",
      [id],
    );
    expect(rows).toEqual(
      Array(count).fill({
        state: senderLost ? "stopped_access" : "completed",
        author_id: senderLost ? seller.id : owner.id,
      }),
    );
  }
}, 90_000);

it("skips expired appointment reminders and records the terminal reason", async () => {
  const { company, business, owner, site, admin, change, run } = await setup();
  const contactId = await createContact(business, company, owner, {
    kind: "person",
    siteId: site,
    name: "Private contact",
  });
  const { id } = await saveConversationSequence(business, company, owner, {
    slug: "before",
    name: "Private",
    triggerKind: "before_appointment",
    channelKind: "simulated",
    lineKey: "sales",
    steps: [{ delayMinutes: -120, body: "Private" }],
  });
  await addContactActivity(business, company, owner, contactId, {
    kind: "meeting",
    title: "Meeting",
    localTime: "2054-03-30T10:00",
    assignee: null,
  });
  await change(id, "pause");
  // Move the enrollment clock past its anchor while the definition is paused.
  await admin.query(
    "update weft.conversation_sequence_enrollments set next_due_at=now()-interval '3 hours', anchor_at=now()-interval '1 hour' where sequence_id=$1",
    [id],
  );
  await change(id, "resume");
  expect((await run()).sent).toBe(0);
  expect(
    (
      await admin.query(
        "select state,stop_reason,next_due_at from weft.conversation_sequence_enrollments where sequence_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ state: "stopped_activity", stop_reason: "appointment_passed", next_due_at: null }]);
});

it("passes the contact independently before resuming when the same person owned and sent", async () => {
  const { company, business, owner, seller, promote, save, enroll, read, change, run } =
    await setup();
  await promote();
  const id = await save("single", seller);
  const enrollment = await enroll(id, seller);
  const item = async () =>
    required(
      (await listConversationEnrollments(business, company, owner)).find(
        (e) => e.id === enrollment,
      ),
    );
  const { contactId } = await item();
  await deactivatePerson(business, company, owner, seller.id);
  const held = await read(id);
  expect(held).toMatchObject({ hold: "access", paused: true });
  await handOverContact(business, company, owner, contactId, {
    from: seller.id,
    to: owner.id,
    reason: "given",
  });
  expect(await read(id)).toEqual(held);
  expect((await run()).sent).toBe(0);
  expect(await change(id, "resume")).toBe(true);
  expect((await run()).sent).toBe(1);
  expect((await run()).sent).toBe(0);
  expect(await item()).toMatchObject({ state: "completed" });
});

it.each([true, false])(
  "keeps an inactive definition paused across editor saves, upgraded=%s",
  async (legacy) => {
    const {
      company,
      business,
      owner,
      seller,
      promote,
      save,
      enroll,
      upgrade,
      admin,
      change,
      read,
      run,
      jobs,
    } = await setup(legacy);
    await promote();
    const id = await save("late", seller, true, 30);
    for (let n = 0; n < 3; n++) await enroll(id);
    await save("late", seller, false, 30);
    const inactive = await save("new_inactive", seller, false);
    if (legacy) {
      await setPersonRoles(business, company, owner, seller.id, []);
      await upgrade();
    }
    await admin.query(
      "update weft.conversation_sequence_enrollments set next_due_at=now()-interval '1 day' where sequence_id=$1",
      [id],
    );
    await save("late");
    await save("new_inactive");
    for (const sequence of [id, inactive])
      expect(await read(sequence)).toMatchObject({
        paused: true,
        hold: "manual",
        authorId: legacy ? null : seller.id,
      });
    expect((await runConversationSequencesNow(business, company, owner)).sent).toBe(0);
    expect((await run()).sent).toBe(0);
    expect(await change(id, "resume", legacy ? seller.id : randomUUID())).toBe(false);
    expect(await change(id, "resume")).toBe(true);
    expect((await run()).sent).toBe(0);
    const after = new Date(Date.now() + 31 * 60_000).toISOString();
    expect((await runConversationSequences(jobs, company, after)).sent).toBe(3);
    expect((await runConversationSequences(jobs, company, after)).sent).toBe(0);
  },
);

it.each(["manual", "worker"])(
  "rechecks offline account loss before %s dispatch and on the previous SQL path",
  async (via) => {
    const { company, business, owner, seller, promote, save, enroll, admin, change, read, run } =
      await setup();
    await promote();
    const id = await save("offline", seller);
    await enroll(id);
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query("update weft_auth.users set deactivated_at=clock_timestamp() where id=$1", [
        seller.id,
      ]);
      await expect(
        admin.query("select weft.conversation_sequences_run_internal(null)"),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await admin.query("rollback");
    }
    await admin.query("update weft_auth.users set deactivated_at=clock_timestamp() where id=$1", [
      seller.id,
    ]);
    expect(await read(id)).toMatchObject({ paused: true, hold: "access" });
    expect(await listConversationSequences(business, company, owner)).toMatchObject([
      { id, active: false, hold: "access" },
    ]);
    await admin.query("select set_config('weft.company_id',$1,false)", [company]);
    await admin.query("select weft.conversation_sequences_run_internal(null)");
    const pass =
      via === "manual" ? () => runConversationSequencesNow(business, company, owner) : run;
    expect((await pass()).sent).toBe(0);
    expect((await admin.query("select from weft.conversation_messages")).rowCount).toBe(0);
    await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [seller.id]);
    expect((await pass()).sent).toBe(0);
    expect(await change(id, "resume")).toBe(true);
    expect((await run()).sent).toBe(1);
    expect((await run()).sent).toBe(0);
  },
);

it("checks final membership after a team reimport and persists a later revocation outside a company session", async () => {
  const { company, business, owner, role, site, save, read, change, admin } = await setup();
  const session = await openImportSession(business, company, owner, {
    source: "workshop",
    adapterKind: "team",
    batchKey: "batch-a",
  });
  const data = {
    kind: "person",
    name: "Avery",
    email: "avery@example.test",
    active: true,
    sourceTable: "people",
    sourceKey: "p1",
    roleIds: [role.id],
    siteIds: [site],
  } as const;
  const { targetId } = await importTeamRecord(business, company, owner, session, data);
  const id = await save("team");
  expect(await change(id, "assign", targetId)).toBe(true);
  const before = await read(id);
  const contactId = await createContact(business, company, owner, {
    name: "Example",
    siteId: site,
    kind: "person",
  });
  const rule = await changeAutomation(business, company, owner, {
    op: "create",
    definition: {
      name: "Check in",
      label: "Example task",
      plugin: null,
      contactId,
      trigger: "core.contact.status_changed@1",
      action: "core.contact.activity_added@1",
      resource: "activities",
      value: { kind: "task", assignee: owner.id, localTime: "2030-01-02T10:00" },
    },
  });
  if (!rule) throw new Error("Missing rule");
  expect(
    await changeAutomation(business, company, owner, {
      op: "assign",
      id: rule,
      author: targetId,
      revision: (await read(rule)).revision,
    }),
  ).toBe(rule);
  const ruleBefore = await read(rule);
  expect(
    (await importTeamRecord(business, company, owner, session, { ...data, name: "Taylor" }))
      .outcome,
  ).toBe("updated");
  expect(await read(id)).toMatchObject({
    author: "Taylor",
    revision: before.revision,
    paused: false,
  });
  expect(await read(rule)).toMatchObject({
    author: "Taylor",
    revision: ruleBefore.revision,
    paused: false,
  });
  await admin.query("delete from weft.user_roles where user_id=$1", [targetId]);
  await admin.query("insert into weft.user_roles(company_id,user_id,role_id) values ($1,$2,$3)", [
    company,
    targetId,
    role.id,
  ]);
  expect(await read(id)).toMatchObject({ paused: true, hold: "access" });
});

it("closes definitions if the owner role itself loses its ready key", async () => {
  const { admin, save, read, role } = await setup();
  const id = await save("role");
  await admin.query("update weft.roles set ready_key=null,name='Former' where id=$1", [role.id]);
  await admin.query("update weft.roles set ready_key='owner',name=null where id=$1", [role.id]);
  expect(await read(id)).toMatchObject({ hold: "access", paused: true });
});

it("persists an offline departure even if the account returns before either dispatcher checks", async () => {
  const { admin, promote, save, seller, read, run, enroll, change } = await setup();
  await promote();
  const id = await save("offline-return", seller);
  await enroll(id);
  await admin.query("begin");
  await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [seller.id]);
  await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [seller.id]);
  await admin.query("commit");
  expect(await read(id)).toMatchObject({ hold: null, paused: false });
  await admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [seller.id]);
  await admin.query("update weft_auth.users set deactivated_at=null where id=$1", [seller.id]);
  expect(await read(id)).toMatchObject({ hold: "access", paused: true });
  expect((await run()).sent).toBe(0);
  await change(id, "resume");
  expect((await run()).sent).toBe(1);
}, 60000);

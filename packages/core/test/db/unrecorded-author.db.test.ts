// SPDX-License-Identifier: AGPL-3.0-only
// History whose author or assignee nobody wrote down (0173): an import says so with a field of its
// own, the database refuses the same hole in what a person writes in Weft, and every page, list,
// export and merge that reads these rows neither breaks nor hides them nor gives anybody a right.
//
// The database starts at 0171, with imported rows and two merges, and is upgraded.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import { applyTimeline } from "../../src/import/agenda.ts";
import { hashImportToken } from "../../src/import/session.ts";
import {
  addContactActivity,
  addContactNote,
  BUSINESS_ROLE,
  calendarAction,
  changeContactTask,
  changePlugin,
  closeImportSession,
  createContact,
  createOwner,
  createPerson,
  createSite,
  handOverContact,
  importAgenda,
  importStatusChange,
  importSubjectRecord,
  installOfficialPlugin,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  openImportSession,
  personRights,
  RUNTIME_ROLE,
  readAgenda,
  readAgendaDays,
  readContact,
  readContactActivities,
  readContactStatus,
  readContactStatuses,
  readContacts,
  readOverdueTasks,
  readRecordHistory,
  readRoles,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  unmergeContacts,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { applyMutant } from "./record-permission.mutants.ts";
import { AUTHOR_MUTANTS } from "./unrecorded-author.mutants.ts";

const COMPANY = randomUUID();
const DAY = "2019-10-10";
let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let sara: WebActor;
let luca: WebActor;
let milano = "";
let statuses: string[] = [];
type Kind = "timeline" | "subject_records";
let open: { kind: Kind; session: Awaited<ReturnType<typeof openImportSession>> } | undefined;
/** Written before the upgrade. */
const old = { contact: "", survivor: "", absorbed: "", again: "", apart: "", noteReceipt: {} };

const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
const newContact = (name: string, holder = giulia) =>
  createContact(business, COMPANY, holder, { kind: "person", name, siteId: milano });
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
/** Cancels an activity as a person does in Weft. Its triggers need the company. */
const cancelInWeft = async (id: string) => {
  await sql("begin");
  await sql("select set_config('weft.company_id',$1,true)", [COMPANY]);
  await sql("update weft.activities set calendar_cancelled=true where id=$1", [id]);
  await sql("commit");
};
/** The SQLSTATE of a refusal, also inside a failed action, or "done". */
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    (error) => String(error.code ?? error.cause?.code ?? error.constructor.name),
  );

type Values = Record<string, unknown>;
const NOBODY = { authorId: undefined, authorNotRecorded: true };
const UNASSIGNED = { assignee: undefined, assigneeNotRecorded: true };
const source = (contactId: string): Values => ({
  sourceTable: "archive",
  sourceKey: randomUUID(),
  contactId,
  authorId: giulia.id,
  createdAt: `${DAY}T08:00:00Z`,
});
/** Without a policy like this one, an imported text is only for who follows the contact. */
const ordinary = (contact: string, origin: "note" | "activity") => ({
  subjects: [contact],
  origin,
  label: "operational",
});
const noteRow = (contact: string, values: Values = {}) => ({
  ...source(contact),
  kind: "note",
  body: "Archived note",
  policy: ordinary(contact, "note"),
  ...values,
});
const activityRow = (contact: string, values: Values = {}) => ({
  ...source(contact),
  kind: "activity",
  activityKind: "task",
  title: "Archived task",
  assignee: giulia.id,
  completed: true,
  startsAt: `${DAY}T09:00:00Z`,
  timeZone: "Europe/Rome",
  policy: ordinary(contact, "activity"),
  ...values,
});
const statusRow = (contact: string, values: Values = {}) => ({
  ...source(contact),
  kind: "status_change",
  fromStatus: statuses[0],
  toStatus: statuses[1],
  ...values,
});
/** A company has one open import at a time, so another kind of rows closes the last one. */
async function session(kind: Kind) {
  if (open?.kind !== kind) {
    if (open) await closeImportSession(business, COMPANY, owner, open.session, "completed");
    const input = { source: "old", adapterKind: kind, batchKey: randomUUID() };
    open = { kind, session: await openImportSession(business, COMPANY, owner, input) };
  }
  return open.session;
}
// The rows of these tests are also wrong on purpose, so the database answers and not the types.
const importNote = async (row: Values) =>
  importSubjectRecord(business, COMPANY, owner, await session("subject_records"), row as never);
const importActivity = async (row: Values) =>
  importAgenda(business, COMPANY, owner, await session("timeline"), row as never);
const importStatus = async (row: Values) =>
  importStatusChange(business, COMPANY, owner, await session("timeline"), row as never);
const saved = async (work: Promise<{ outcome: string; targetId?: string }>) => {
  const answer = await work;
  if (answer.outcome !== "applied" || !answer.targetId) throw new Error(answer.outcome);
  return answer.targetId;
};
const activities = async (who: WebActor, contact: string) =>
  (await readContactActivities(business, COMPANY, who, contact)) ?? { rows: [], editableTasks: [] };
const notices = (contact: string) =>
  sql(
    `select from weft.notifications n where n.subject_id=$1
      or n.subject_id in (select a.id from weft.activities a where a.contact_id=$1)`,
    [contact],
  );
const agenda = async (who: WebActor, shop: string | null = null) =>
  (await readAgenda(business, COMPANY, who, DAY, null, shop)).rows;
const fact = async (who: WebActor, contact: string, action: string) => {
  const history = await readRecordHistory(business, COMPANY, who, "contact", contact);
  const found = history?.rows.find((row) => row.action === action);
  if (!found) throw new Error(`no ${action} in the history`);
  return found;
};

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  const runtime = database.pool(RUNTIME_ROLE);
  const migrator = await database.connect(MIGRATOR_ROLE);
  const shipped = await loadShippedMigrations();
  const at = shipped.findIndex(({ name }) => name === "0171_plugin_start_order") + 1;
  await migrate(migrator, shipped.slice(0, at));
  await withCompany(runtime, COMPANY, (client) =>
    client.query(
      "insert into weft.companies(id,name,time_zone) values($1,'Bottega Esempio','Europe/Rome')",
      [COMPANY],
    ),
  );
  const hash = async () => "scrypt:test-only-hash";
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  const torino = await createSite(business, COMPANY, owner, "Torino");
  await setPersonSites(business, COMPANY, owner, owner.id, [milano, torino]);
  const roles = await readRoles(business, COMPANY, owner);
  const member = async (name: string, key: string, site: string) => {
    const email = `${name.toLowerCase()}@example.test`;
    const id = await createPerson(business, COMPANY, owner, { name, email }, hash);
    const role = roles.find((item) => item.readyKey === key)?.id as string;
    await setPersonRoles(business, COMPANY, owner, id, [role]);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return signedIn(id);
  };
  giulia = await member("Giulia", "site_manager", milano);
  sara = await member("Sara", "site_manager", milano);
  luca = await member("Luca", "site_manager", torino);
  statuses = (await readContactStatuses(business, COMPANY, owner)).map(({ id }) => id);

  const fill = async (contact: string) => {
    await saved(importNote(noteRow(contact)));
    await saved(importActivity(activityRow(contact)));
    await saved(importStatus(statusRow(contact)));
    await addContactNote(business, COMPANY, giulia, contact, "Written here");
  };
  old.contact = await newContact("Before");
  await fill(old.contact);
  old.noteReceipt = await importNote(noteRow(old.contact, { sourceKey: "known" }));
  // One merge that stands at the upgrade, and one that was already undone.
  for (const [kept, gone, name] of [
    ["survivor", "absorbed", "Kept"],
    ["again", "apart", "Apart"],
  ] as const) {
    old[kept] = await newContact(name);
    old[gone] = await newContact(`${name} twin`);
    await fill(old[kept]);
    await fill(old[gone]);
    await mergeContacts(business, COMPANY, giulia, old[kept], old[gone]);
  }
  await unmergeContacts(business, COMPANY, giulia, old.again, old.apart);

  await migrate(migrator, shipped);
  await applyMutant(admin, AUTHOR_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});

afterAll(async () => database?.drop());

it("keeps what was imported before the upgrade, and undoes and repeats its merges", async () => {
  const before = await readContact(business, COMPANY, giulia, old.contact);
  expect(before?.notes.map(({ authorId }) => authorId)).toEqual([giulia.id, giulia.id, giulia.id]);
  expect((await activities(giulia, old.contact)).rows).toMatchObject([
    { originalAuthorName: "Giulia", assigneeName: "Giulia", imported: true },
  ]);
  expect((await activities(giulia, old.contact)).rows[0]).not.toHaveProperty("assigneeNotRecorded");
  expect(
    await importNote(noteRow(old.contact, { sourceKey: "known" })),
    "the same package",
  ).toEqual({ ...old.noteReceipt, outcome: "skipped" });

  expect(
    await outcome(unmergeContacts(business, COMPANY, giulia, old.survivor, old.absorbed)),
    "merge undone",
  ).toBe("done");
  expect((await readContact(business, COMPANY, giulia, old.absorbed))?.notes).toHaveLength(2);
  const undone = await fact(owner, old.again, "core.contact.unmerged");
  expect(undone.canUndo, "merge repeated").toBe(true);
  await undoHistory(business, COMPANY, owner, "contact", old.again, undone.id);
  expect((await readContact(business, COMPANY, giulia, old.again))?.notes).toHaveLength(4);
});

it("stops an import that has no author and does not say so, or says both", async () => {
  const contact = await newContact("Declared");
  const receipts = async () =>
    (await sql("select from weft.import_records r where r.source_table='refused'")).length;
  const wrong: [string, Values][] = [
    ["missing", { authorId: undefined }],
    ["null", { authorId: null }],
    ["both", { authorNotRecorded: true }],
    ["null and declared", { authorId: null, authorNotRecorded: true }],
    ["false", { authorId: undefined, authorNotRecorded: false }],
    ["text", { authorId: undefined, authorNotRecorded: "true" }],
    ["unknown person", { authorId: randomUUID() }],
  ];
  for (const [name, values] of wrong) {
    const row = { ...values, sourceTable: "refused" };
    expect(await outcome(importNote(noteRow(contact, row))), `note ${name}`).toBe("22023");
    expect(await outcome(importActivity(activityRow(contact, row))), `task ${name}`).toBe("22023");
    expect(await outcome(importStatus(statusRow(contact, row))), `status ${name}`).toBe("22023");
  }
  // Only a note, an activity and a change of status may be without an author.
  const plugin = noteRow(contact, {
    ...NOBODY,
    sourceTable: "refused",
    kind: "plugin",
    pluginId: "com.example.none",
    resource: "none.entry",
    recordKey: "one",
    label: "One",
    value: {},
  });
  expect(await outcome(importNote(plugin)), "record of a plugin").toBe("22023");
  expect(await receipts()).toBe(0);
});

it("refuses on a note and on a record of a plugin what only an activity can declare", async () => {
  const contact = await newContact("Declared for a note");
  const token = await session("subject_records");
  const plugin = {
    kind: "plugin",
    pluginId: "com.example.none",
    resource: "none.entry",
    recordKey: "one",
    label: "One",
    value: {},
  };
  /** Without the check of the adapter, as an older one would send it. */
  const direct = (row: Values) => {
    const { sourceTable, sourceKey, ...rest } = row;
    return asViewer(business, COMPANY, owner, (client) =>
      client.query("select weft.import_subject_record($1,$2,$3,$4,$5,1,$6)", [
        token.sessionId,
        hashImportToken(token.token),
        token.batchKey,
        sourceTable,
        sourceKey,
        JSON.stringify(rest),
      ]),
    );
  };
  for (const [name, values] of [
    ["cancelled", { cancelled: true }],
    ["not cancelled", { cancelled: false }],
    ["unassigned", { assigneeNotRecorded: true }],
  ] as [string, Values][]) {
    const note: Values = noteRow(contact, { ...values, sourceTable: "misplaced" });
    expect(await outcome(importNote(note)), `note ${name}`).toBe("ImportInputError");
    expect(await outcome(direct(note)), `database ${name}`).toBe("22023");
    const record = { ...note, ...plugin };
    expect(await outcome(importNote(record)), `plugin ${name}`).toBe("ImportInputError");
    expect(await outcome(direct(record)), `database plugin ${name}`).toBe("22023");
    expect(await sql("select from weft.import_records where source_table='misplaced'")).toEqual([]);
    // Nothing was kept, so the same source entry goes in once it is right.
    const right = { ...note, cancelled: undefined, assigneeNotRecorded: undefined };
    expect((await importNote(right)).outcome, `right ${name}`).toBe("applied");
    await sql("update weft.import_records set source_table='placed' where source_key=$1", [
      note.sourceKey,
    ]);
  }
});

it("imports a note, an activity and a change of status whose author is not recorded", async () => {
  const contact = await newContact("Anonymous");
  const note = noteRow(contact, NOBODY);
  const receipt = await importNote(note);
  expect(receipt.outcome).toBe("applied");
  expect(await importNote(note)).toEqual({ ...receipt, outcome: "skipped" });
  expect(await importNote({ ...note, extra: "changed" }), "extra field").toEqual({
    outcome: "conflict",
  });
  expect(
    await importNote({ ...note, policy: { ...note.policy, extra: "changed" } }),
    "extra policy field",
  ).toEqual({ outcome: "conflict" });
  // To learn the author later is a change of the source, like any other.
  expect(await importNote({ ...note, authorId: giulia.id, authorNotRecorded: undefined })).toEqual({
    outcome: "conflict",
  });
  await saved(importActivity(activityRow(contact, NOBODY)));
  await saved(importStatus(statusRow(contact, NOBODY)));
  await addContactNote(business, COMPANY, giulia, contact, "Written here");

  for (const reader of [giulia, sara]) {
    const page = await readContact(business, COMPANY, reader, contact);
    expect(page?.notes, "notes").toMatchObject([
      { body: "Written here", authorId: giulia.id, authorName: "Giulia" },
      { body: "Archived note", authorId: null, authorName: null },
    ]);
    expect((await activities(reader, contact)).rows, "activity").toMatchObject([
      { imported: true, originalAuthorName: null, originalAuthorNotRecorded: true },
    ]);
    const status = await readContactStatus(business, COMPANY, reader, contact);
    expect(status?.history, "status").toMatchObject([
      { imported: true, changedById: null, changedByName: null },
    ]);
  }
  // Nobody sees more, and nobody is told. Restricted text stays with who follows the contact.
  const secret = { ...NOBODY, body: "Private", policy: { subjects: [contact] } };
  await saved(importNote(noteRow(contact, secret)));
  const bodies = async (who: WebActor) =>
    (await readContact(business, COMPANY, who, contact))?.notes.map(({ body }) => body);
  expect(await bodies(giulia)).toContain("Private");
  expect(await bodies(sara), "restricted").not.toContain("Private");
  expect(await readContact(business, COMPANY, luca, contact)).toBeNull();
  expect(await readContactActivities(business, COMPANY, luca, contact)).toBeNull();
  expect(await notices(contact)).toEqual([]);
});

it("accepts an assignee who is not recorded only on what is closed or cancelled", async () => {
  const contact = await newContact("Unassigned");
  const unfinished: [string, Values][] = [
    ["task", { completed: false }],
    ["task with an outcome", { completed: false, outcome: "reached" }],
    ["call", { activityKind: "call", completed: false }],
    ["meeting", { activityKind: "meeting", completed: false }],
  ];
  for (const [name, values] of unfinished) {
    const row = activityRow(contact, { ...values, ...UNASSIGNED });
    expect(await outcome(importActivity(row)), `open ${name}`).toBe("22023");
  }
  for (const [name, values] of [
    ["missing", { assignee: undefined }],
    ["both", { assigneeNotRecorded: true }],
    ["false", { assignee: undefined, assigneeNotRecorded: false }],
  ] as [string, Values][])
    expect(await outcome(importActivity(activityRow(contact, values))), name).toBe("22023");
  expect(await outcome(importStatus(statusRow(contact, { assigneeNotRecorded: true })))).toBe(
    "22023",
  );

  await saved(importActivity(activityRow(contact, UNASSIGNED)));
  for (const activityKind of ["call", "meeting"])
    await saved(
      importActivity(
        activityRow(contact, { ...UNASSIGNED, activityKind, completed: false, outcome: "reached" }),
      ),
    );
  const { rows } = await activities(giulia, contact);
  expect(rows).toHaveLength(3);
  for (const row of rows)
    expect(row).toMatchObject({ assigneeName: null, assigneeNotRecorded: true });
  // The person who wrote it is known, so only the assignee is said to be missing.
  for (const row of rows) expect(row).not.toHaveProperty("originalAuthorNotRecorded");
});

it("imports a cancelled activity, which stays out of every list of work", async () => {
  const contact = await newContact("Cancelled");
  for (const [name, values] of [
    ["done", { cancelled: true, completed: true }],
    ["with an outcome", { cancelled: true, completed: false, outcome: "reached" }],
    ["text", { cancelled: "true", completed: false }],
    ["null", { cancelled: null, completed: false }],
  ] as [string, Values][])
    expect(await outcome(importActivity(activityRow(contact, values))), name).toBe("22023");
  expect(await outcome(importStatus(statusRow(contact, { cancelled: true })))).toBe("22023");
  const plain = await saved(
    importActivity(activityRow(contact, { cancelled: false, completed: false })),
  );

  const cancelled: string[] = [];
  for (const activityKind of ["task", "call", "meeting"])
    for (const values of [{}, { ...UNASSIGNED, ...NOBODY }])
      cancelled.push(
        await saved(
          importActivity(
            activityRow(contact, { ...values, activityKind, completed: false, cancelled: true }),
          ),
        ),
      );
  const view = await activities(giulia, contact);
  const shown = view.rows.filter((row) => row.cancelled).map(({ id }) => id);
  expect(shown.sort()).toEqual([...cancelled].sort());
  expect(view.editableTasks, "not to change").toEqual([plain]);
  for (const shop of [null, milano]) {
    const ids = (await agenda(giulia, shop)).map(({ id }) => id);
    expect(ids).toContain(plain);
    for (const id of cancelled) expect(ids).not.toContain(id);
    const late = (await readOverdueTasks(business, COMPANY, giulia, shop)).rows;
    expect(late.map(({ id }) => id)).toEqual([plain]);
  }
  // A cancelled task is history: nobody finishes, moves, passes or deletes it.
  const [task] = cancelled as [string];
  const row = view.rows.find(({ id }) => id === task);
  for (const change of [
    { operation: "complete" },
    { operation: "edit", title: "Other", localTime: "2030-01-01T10:00" },
    { operation: "reassign", assignee: sara.id },
    { operation: "delete" },
  ])
    expect(
      await outcome(
        changeContactTask(business, COMPANY, giulia, contact, {
          ...change,
          task,
          revision: row?.revision ?? task,
        } as never),
      ),
      `cancelled ${change.operation}`,
    ).toBe("ActionDeniedError");
  expect(await notices(contact)).toEqual([]);
});

it("keeps an imported cancellation out of Google Calendar, unless an event is linked to it", async () => {
  const google = "com.weft.google-calendar";
  await installOfficialPlugin(business, COMPANY, owner, google);
  await changePlugin(business, COMPANY, owner, "enable", google);
  await sql(
    "insert into weft.calendar_accounts(company_id,person,identity_hash,sealed) values($1,$2,'example','sealed')",
    [COMPANY, giulia.id],
  );
  const jobs = database.pool(JOBS_ROLE);
  const job = async (version: string | null, result: unknown) => {
    await sql("update weft.calendar_accounts set due=now()");
    return withCompany(jobs, COMPANY, async (client) => {
      const answer = await client.query("select weft.calendar_job($1,$2) as value", [
        version,
        result,
      ]);
      return answer.rows[0].value;
    });
  };
  const contact = await newContact("Calendar");
  const visit = (values: Values = {}) =>
    saved(
      importActivity(
        activityRow(contact, {
          activityKind: "meeting",
          completed: false,
          startsAt: "2090-05-10T09:00:00Z",
          ...values,
        }),
      ),
    );
  const past = { cancelled: true, startsAt: `${DAY}T09:00:00Z` };
  const planned = await visit();
  const cancelled = [
    await visit(past),
    await visit({ ...past, activityKind: "call" }),
    await visit({ cancelled: true }),
  ];
  const before = await job(null, null);
  expect(before.items[planned], "planned").toMatchObject({ cancelled: false, editable: true });
  for (const id of cancelled) expect(before.items, "not in the feed").not.toHaveProperty(id);

  // One that arrives while a synchronization is under way does not make it stale.
  await visit(past);
  const link = { item: planned, etag: "1", start: 1, end: 2, actual: false };
  const result = {
    before: before.items,
    moves: [],
    links: { event: link },
    cursor: "next",
    today: before.today,
    privateEvents: {},
  };
  expect(await job(before.version, result), "comparison").toBe(true);

  // An imported appointment that had its event, cancelled in Weft: Google still has to learn it.
  await cancelInWeft(planned);
  const linked = await job(null, null);
  expect(linked.items[planned], "linked").toMatchObject({ cancelled: true });
  expect(await job(linked.version, { ...result, before: linked.items })).toBe(true);
  // A different account on the same calendar has no event for this old cancellation.
  await sql("update weft.calendar_accounts set sealed=null where person=$1", [giulia.id]);
  await sql(
    "insert into weft.calendar_accounts(company_id,person,identity_hash,sealed) values($1,$2,'another','sealed')",
    [COMPANY, giulia.id],
  );
  const other = await job(null, null);
  expect(other.items, "disconnected event").not.toHaveProperty(planned);
  await sql("delete from weft.calendar_accounts where identity_hash='another'");
  await sql("update weft.calendar_accounts set sealed='sealed' where person=$1", [giulia.id]);
  // Its event also offers to bring it back, as for every cancellation of the calendar.
  const [account] = await sql<{ version: string }>("select version from weft.calendar_accounts");
  const context = { business, companyId: COMPANY, actor: giulia };
  await calendarAction(context, "undo", { event: "event", version: account?.version });
  expect(
    await sql("select calendar_cancelled as cancelled from weft.activities where id=$1", [planned]),
    "brought back",
  ).toEqual([{ cancelled: false }]);
  // What a person cancelled in Weft stays in the feed as before, with an event or without.
  await addContactActivity(business, COMPANY, giulia, contact, {
    kind: "meeting",
    title: "Visit",
    assignee: giulia.id,
    localTime: "2090-05-11T10:00",
  });
  const [written] = await sql<{ id: string }>(
    "select id from weft.activities where contact_id=$1 and receipt_id is null",
    [contact],
  );
  await cancelInWeft(written?.id ?? "");
  expect((await job(null, null)).items[written?.id ?? ""], "of Weft").toMatchObject({
    cancelled: true,
  });
  await changePlugin(business, COMPANY, owner, "disable", google);
});

it("refuses in the database an empty author on what was not imported", async () => {
  const contact = await newContact("Constraint");
  await addContactNote(business, COMPANY, giulia, contact, "Written here");
  await addContactActivity(business, COMPANY, giulia, contact, {
    kind: "task",
    title: "Here",
    localTime: "2030-01-01T10:00",
    assignee: giulia.id,
  });
  const here = "where contact_id=$1 and receipt_id is null";
  const violated = async (text: string, values: unknown[] = [contact]) => {
    try {
      await admin.query(text, values);
      return "done";
    } catch (error) {
      return (error as { constraint?: string }).constraint;
    }
  };
  expect(await violated(`update weft.notes set author=null ${here}`), "note").toBe(
    "notes_author_recorded",
  );
  expect(await violated(`update weft.activities set created_by=null ${here}`), "activity").toBe(
    "activities_author_recorded",
  );
  // Also when it is done: the assignee of what Weft wrote is always known.
  expect(
    await violated(`update weft.activities set assignee=null,completed=true ${here}`),
    "assignee",
  ).toBe("activities_assignee_recorded");
  expect(
    await violated(
      `insert into weft.contact_status_changes(company_id,id,contact_id,from_status,to_status,changed_by,call_id)
        values($2,gen_random_uuid(),$1,$3,$4,null,gen_random_uuid())`,
      [contact, COMPANY, statuses[0], statuses[1]],
    ),
    "status",
  ).toBe("contact_status_changes_author_recorded");
  // An imported activity that is open has an assignee too.
  for (const activityKind of ["task", "call"]) {
    const id = await saved(
      importActivity(activityRow(contact, { activityKind, completed: false, ...NOBODY })),
    );
    expect(
      await violated(
        `insert into weft.activities select (jsonb_populate_record(a,
          jsonb_build_object('id',gen_random_uuid(),'assignee',null))).* from weft.activities a where a.id=$1`,
        [id],
      ),
      `open ${activityKind}`,
    ).toBe("activities_assignee_recorded");
  }
});

it("shows a closed activity without an assignee in the shop, and in nobody's own Agenda", async () => {
  const contact = await newContact("Shop");
  const day = "2018-05-07";
  const row = { ...UNASSIGNED, startsAt: `${day}T09:00:00Z` };
  const first = await saved(importActivity(activityRow(contact, row)));
  const read = (who: WebActor, shop: string | null, after: string | null = null) =>
    readAgenda(business, COMPANY, who, day, after, shop);
  const days = (who: WebActor, shop: string | null) =>
    readAgendaDays(business, COMPANY, who, day, day, false, shop);
  for (const who of [giulia, sara]) {
    expect((await read(who, milano)).rows, "shop").toMatchObject([
      { id: first, assigneeName: null, assigneeNotRecorded: true },
    ]);
    expect(await days(who, milano), "day of the shop").toEqual([day]);
    expect((await read(who, null)).rows, "own").toEqual([]);
    expect(await days(who, null), "own day").toEqual([]);
  }
  // The next page starts after a row, whoever had it.
  const later = await saved(
    importActivity(activityRow(contact, { ...row, startsAt: `${day}T10:00:00Z` })),
  );
  expect(
    (await read(giulia, milano, first)).rows.map(({ id }) => id),
    "next page",
  ).toEqual([later]);
});

it("gives a task back to nobody when its reassignment is undone", async () => {
  const contact = await newContact("Undo");
  const task = await saved(importActivity(activityRow(contact, UNASSIGNED)));
  const assign = async () => {
    const row = (await activities(giulia, contact)).rows[0];
    await changeContactTask(business, COMPANY, giulia, contact, {
      operation: "reassign",
      task,
      revision: row?.revision ?? "",
      assignee: giulia.id,
    });
  };
  await assign();
  const [row] = (await activities(giulia, contact)).rows;
  expect(row).toMatchObject({ assigneeName: "Giulia" });
  expect(row).not.toHaveProperty("assigneeNotRecorded");
  const change = await fact(giulia, contact, "core.contact.task_changed");
  expect(change.canUndo, "offered").toBe(true);
  expect(
    await outcome(undoHistory(business, COMPANY, giulia, "contact", contact, change.id)),
    "undone",
  ).toBe("done");
  expect((await activities(giulia, contact)).rows).toMatchObject([{ assigneeNotRecorded: true }]);
});

it("merges, separates, passes, exports and erases a contact with such rows", async () => {
  const kept = await newContact("Whole");
  const gone = await newContact("Whole twin");
  for (const contact of [kept, gone]) {
    await saved(importNote(noteRow(contact, NOBODY)));
    await saved(importActivity(activityRow(contact, { ...NOBODY, ...UNASSIGNED })));
    await saved(
      importActivity(
        activityRow(contact, { ...NOBODY, ...UNASSIGNED, completed: false, cancelled: true }),
      ),
    );
    await saved(importStatus(statusRow(contact, NOBODY)));
  }
  const count = async (contact: string, who = giulia) => [
    (await readContact(business, COMPANY, who, contact))?.notes.length,
    (await activities(who, contact)).rows.length,
    (await readContactStatus(business, COMPANY, who, contact))?.history.length,
  ];
  await mergeContacts(business, COMPANY, giulia, kept, gone);
  expect(await count(kept), "merged").toEqual([2, 4, 2]);
  await unmergeContacts(business, COMPANY, giulia, kept, gone);
  expect(await count(kept), "separated").toEqual([1, 2, 1]);
  expect(await count(gone), "separated").toEqual([1, 2, 1]);

  // The rows stay as they are: nobody becomes the author or the assignee of closed history.
  await handOverContact(business, COMPANY, giulia, kept, {
    from: giulia.id,
    to: sara.id,
    reason: "given",
    family: [],
  });
  expect(await count(kept, sara), "passed").toEqual([1, 2, 1]);
  expect(
    await sql(
      "select from weft.activities where contact_id=$1 and (assignee is not null or created_by is not null)",
      [kept],
    ),
  ).toEqual([]);

  const [person] = await readContacts(business, COMPANY, sara, { search: "Whole" });
  expect(person?.name).toBe("Whole");
  await admin.query("update weft.contacts set assignee=$2 where id=$1", [kept, owner.id]);
  const exported = (await personRights(business, COMPANY, owner, kept, "export")) as unknown as {
    data: { notes: string[]; activities: { completed: boolean; calendarCancelled: boolean }[] };
  };
  expect(exported.data.notes, "exported").toEqual(["Archived note"]);
  expect(exported.data.activities).toHaveLength(2);
  await personRights(business, COMPANY, owner, kept, "erase");
  for (const table of ["notes", "activities"])
    expect(await sql(`select from weft.${table} where contact_id=$1`, [kept]), table).toEqual([]);
});

it("refuses the wrong rows also without the checks of the library", async () => {
  const contact = await newContact("Boundary");
  const row = activityRow(contact, { ...UNASSIGNED, completed: false });
  await expect(
    applyTimeline(business, COMPANY, owner, await session("timeline"), row as never),
  ).rejects.toThrow(/^invalid timeline import$/);
});

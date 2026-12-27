// SPDX-License-Identifier: AGPL-3.0-only

// Handing a contact to a colleague, taking one over, and giving those of a colleague who leaves,
// against a real database (0144 to 0151):
// who may give and who may receive, every row that moves or stops with it, the
// two notices, the trace and its undo, the relatives that pass together, and
// two people who hand over the same contact at one moment.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import { performAction } from "../../src/core-actions.ts";
import {
  ActionDeniedError,
  addContactActivity,
  addContactNote,
  attachContactFile,
  BUSINESS_ROLE,
  CONTACT_TAKEN_REF,
  ContactInputError,
  canTakeCard,
  changeContactTask,
  checkContactDuplicates,
  createContact,
  createContactFileCapability,
  createOwner,
  createPerson,
  createSite,
  deactivatePerson,
  GiverLeftError,
  type GroupResult,
  handOverContact,
  handOverGroup,
  issueInstallCode,
  issuePluginContext,
  mergeContacts,
  openContactFileDownload,
  openNotification,
  personRights,
  projectPluginContact,
  RUNTIME_ROLE,
  readContact,
  readContactActivities,
  readContactFiles,
  readContactHandover,
  readContactHolder,
  readContactRelations,
  readContacts,
  readContactTake,
  readConversationThread,
  readHandoverGroup,
  readNotifications,
  readRecordHistory,
  readRoles,
  sendConversationReply,
  sendConversationReplyAgain,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  takeCard,
  takeContact,
  takeMarks,
  undoHistory,
  unmergeContacts,
  whatsappManage,
  withCompany,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { HANDOVER_MUTANTS } from "./contact-handover.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
const COMPANY = randomUUID();
const PLUGIN = randomUUID();
const site = { milano: "", torino: "" };
const roles: Record<string, string> = {};
type Name = "paolo" | "sara" | "giulia" | "marco" | "luca" | "nadia" | "carla";
/** Paolo owns; Sara is responsible for Milano; Giulia, Marco and Luca sell there; Nadia sells in Torino; Carla only reads. */
const who = {} as Record<Name, WebActor>;
const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});

async function newPerson(name: string, role: string, siteId: string): Promise<WebActor> {
  const email = `${name.toLowerCase()}@example.test`;
  const id = await createPerson(business, COMPANY, who.paolo, { name, email }, hash);
  await setPersonRoles(business, COMPANY, who.paolo, id, [roles[role] as string]);
  await setPersonSites(business, COMPANY, who.paolo, id, [siteId]);
  return signedIn(id);
}

const newContact = (owner: WebActor, name = "Anna", siteId = site.milano) =>
  createContact(business, COMPANY, owner, { kind: "person", name, siteId });
const give = (
  actor: WebActor,
  contact: string,
  from: WebActor,
  to: WebActor,
  family: { id: string; from: string }[] = [],
) =>
  handOverContact(business, COMPANY, actor, contact, {
    from: from.id,
    to: to.id,
    reason: "given",
    family,
  });
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
const assignee = async (contact: string) =>
  (await sql<{ assignee: string }>("select assignee from weft.contacts where id=$1", [contact]))[0]
    ?.assignee;
const reads = async (person: WebActor, contact: string) =>
  (await readContact(business, COMPANY, person, contact)) !== null;
/** The database refuses a call it had admitted when the right ended while it waited. */
const refusal = (error: unknown) => {
  const code = String((error as { cause?: { code?: string } }).cause?.code ?? error);
  return code === "42501" ? "denied" : code;
};
const refused = (action: Promise<unknown>) =>
  action.then(
    () => "done",
    (error: unknown) =>
      error instanceof ContactInputError
        ? error.problem
        : error instanceof ActionDeniedError
          ? "denied"
          : refusal(error),
  );
const bell = async (person: WebActor, contact?: string) => {
  const { rows } = await readNotifications(business, COMPANY, person);
  const own = contact
    ? await sql<{ id: string }>("select id from weft.notifications where subject_id=$1", [contact])
    : null;
  return rows.filter((row) => own === null || own.some(({ id }) => id === row.id));
};
const facts = (contact: string) =>
  sql<{ id: string; outcome: string; actor: string; previous: string[] | null }>(
    `select f.id,f.outcome,f.actor_name actor,array(select jsonb_array_elements_text(c.body->'previous')) previous
     from weft.audit_facts f left join weft.audit_content c on c.fact_id=f.id
     where f.action_id='core.contact.handed_over' and f.target_id=$1 order by f.occurred_at,f.id`,
    [contact],
  );

/** Calls that wait for the team lock now, in this database. */
const waiting = async () =>
  (
    await sql<{ n: number }>(
      "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
    )
  )[0]?.n ?? 0;

/**
 * Two calls on two connections, the second behind the first: both really wait
 * for the team lock, in this order, before either changes anything.
 */
/** The owner erases a contact of theirs, as from its page. */
const erase = async (contact: string) => {
  const done = await personRights(business, COMPANY, who.paolo, contact, "erase");
  if (!done) throw new ContactInputError("contact");
};
async function inOrder(first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const holder = await database.connect("admin");
  try {
    await holder.query("begin");
    await holder.query("select weft.lock_team($1)", [COMPANY]);
    const one = refused(first());
    await expect.poll(waiting, { timeout: 20_000 }).toBe(1);
    const two = refused(second());
    await expect.poll(waiting, { timeout: 20_000 }).toBe(2);
    await holder.query("commit");
    return [await one, await two];
  } finally {
    await holder.end();
  }
}

/** Holds the team lock until `wait` calls queue behind it, runs `between`, then lets them go. */
async function queued<T>(
  calls: (() => Promise<T>)[],
  between: (client: pg.Client) => Promise<unknown> = async () => undefined,
) {
  const holder = await database.connect("admin");
  try {
    await holder.query("begin");
    await holder.query("select weft.lock_team($1)", [COMPANY]);
    const running = calls.map((call) =>
      call().then(
        () => "done",
        (error: unknown) => refused(Promise.reject(error)),
      ),
    );
    await expect.poll(waiting, { timeout: 20_000 }).toBeGreaterThanOrEqual(calls.length);
    await between(holder);
    await holder.query("commit");
    return await Promise.all(running);
  } finally {
    await holder.end();
  }
}

/** An activity as it stands in the database, written by its author. */
async function activity(
  contact: string,
  kind: "task" | "call" | "meeting",
  owner: WebActor,
  at: string,
  more = "",
) {
  const [row] = await sql<{ id: string }>(
    `insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_at,scheduled_local,time_zone${more ? ",completed" : ""})
     values($1,gen_random_uuid(),$2,$2,$3,'Sample',$4,$4,now()+$5::interval,'2030-01-01','UTC'${more ? ",true" : ""}) returning id`,
    [COMPANY, contact, kind, owner.id, at],
  );
  return row?.id as string;
}
const holderOf = async (table: "activities" | "after_sales", id: string) =>
  (await sql<{ assignee: string }>(`select assignee from weft.${table} where id=$1`, [id]))[0]
    ?.assignee;

/** A thread of the contact on a new line: a mailbox, a WhatsApp line or an open one. */
async function thread(contact: string, kind: string, people: WebActor[]) {
  const channel = randomUUID();
  const line = `l${channel.replaceAll("-", "").slice(0, 12)}`;
  await sql(
    "insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values($1,$2,$3,$4,'Line',$5)",
    [COMPANY, channel, kind, line, who.paolo.id],
  );
  if (kind === "email")
    await sql(
      "insert into weft.mailboxes(company_id,channel_id,address,operator_id,site_id) values($1,$2,$3,$4,$5)",
      [COMPANY, channel, `${line}@example.test`, people[0]?.id, site.milano],
    );
  if (kind === "whatsapp_business") {
    await sql(
      "insert into weft.conversation_queues(company_id,channel_id,site_id,operators,delegated,purpose) values($1,$2,$3,$4,true,'archive')",
      [COMPANY, channel, site.milano, people.map(({ id }) => id)],
    );
    await sql(
      "insert into weft.wa_lines(company_id,channel_id,account,phone_id) select $1,$2,n,n from (select (390000000000+count(*))::text n from weft.wa_lines) x",
      [COMPANY, channel],
    );
  }
  const id = randomUUID();
  await sql(
    `insert into weft.conversation_threads(company_id,id,channel_id,contact_id,received_by,wa_peer)
     values($1,$2,$3,$4,$5,$6)`,
    [COMPANY, id, channel, contact, people[0]?.id, kind === "whatsapp_business" ? "390000" : null],
  );
  return { id, kind, line };
}
async function sequence(
  contact: string,
  author: WebActor,
  on: { id: string | null; kind: string; line: string },
) {
  const [row] = await sql<{ id: string }>(
    `with s as (insert into weft.conversation_sequences(company_id,slug,name,trigger_kind,channel_kind,line_key,steps,created_by,updated_by)
       values($1,'s'||substr(md5(random()::text),1,12),'Sample','manual',$4,$5,'[{"order":1,"delay_hours":1,"body":"Hello","variants":[]}]',$3,$3) returning id)
     insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,author_id,thread_id,channel_kind,line_key,step_snapshot,name_snapshot,next_due_at)
     select $1,s.id,$2,$3,$6,$4,$5,'[{"order":1,"delay_hours":1,"body":"Hello","variants":[]}]','Sample',now()+interval '1 day' from s returning id`,
    [COMPANY, contact, author.id, on.kind, on.line, on.id],
  );
  return row?.id as string;
}
const enrollment = async (id: string) =>
  (
    await sql<{ author_id: string; state: string; stop_reason: string | null }>(
      "select author_id,state,stop_reason from weft.conversation_sequence_enrollments where id=$1",
      [id],
    )
  )[0];

/** A quote written as a restore writes it: its triggers ask for the call of a person. */
async function newQuote(contact: string) {
  const quote = randomUUID();
  await sql("set session_replication_role=replica");
  await sql(
    "insert into weft.quotes(company_id,id,contact_id,title,number,number_year,number_seq,revision,lineage) select $1,$2,$3,'Quote','Q-'||n,2026,n,1,$2 from (select coalesce(max(number_seq),0)+1 n from weft.quotes) x",
    [COMPANY, quote, contact],
  );
  await sql("reset session_replication_role");
  return quote;
}

/** A live link and an open signing request of `issuer` on a new quote of the contact. */
async function quoteLinks(contact: string, issuer: WebActor) {
  const quote = await newQuote(contact);
  const asset = randomUUID();
  await sql(
    `insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,link_hash,expires_at)
     values($1,$2::uuid,'operational','application/pdf','quote.pdf',$2::text::bytea,sha256($2::text::bytea),sha256($3::text::bytea),now()+interval '1 day')`,
    [COMPANY, asset, quote],
  );
  await sql(
    `insert into weft.quote_shares(company_id,quote_id,asset_id,issuer,revision,seconds,max_opens,fields,source_hash,expires_at)
     values($1,$2,$3,$4,1,600,1,'{}',sha256('q'),now()+interval '1 day')`,
    [COMPANY, quote, asset, issuer.id],
  );
  await sql(
    `insert into weft.quote_signing_requests(company_id,id,quote_id,revision,number,document,document_digest,locale,consent_text,
       text_digest,signer_id,signer_name,adult_confirmed_by,channel_id,phone_key,phone_country,phone_last4,salesperson,token_hash,expires_at)
     values($1,gen_random_uuid(),$2::uuid,1,'1','{}',sha256('d'),'en','text',sha256('t'),$3,'Anna',$4,gen_random_uuid(),sha256('p'),'IT','0001',$4,sha256($2::text::bytea),now()+interval '1 hour')`,
    [COMPANY, quote, contact, issuer.id],
  );
  return async () =>
    (
      await sql(
        `select s.revoked_at is null link,a.link_hash is not null file,r.state signing from weft.quote_shares s
         join weft.private_assets a on a.id=s.asset_id join weft.quote_signing_requests r on r.quote_id=s.quote_id where s.quote_id=$1`,
        [quote],
      )
    )[0];
}
const consentRequest = (contact: string, operator: WebActor) =>
  sql(
    `insert into weft.consent_requests(company_id,plugin,purpose,subject,token_hash,operator,site,responder,role,channel,card_hash,previous,expires_at,shown_variant)
     values($1,$2,'archive',$3::uuid,sha256($3::text::bytea),$4,$5,$3::uuid,'self','link',sha256('k'),'none',now()+interval '1 hour','self')`,
    [COMPANY, PLUGIN, contact, operator.id, site.milano],
  );
const afterSales = async (contact: string, state: string, person: WebActor, at = site.milano) =>
  (
    await sql<{ id: string }>(
      `insert into weft.after_sales(company_id,contact_id,site_id,kind,detail,state,history,assignee,appointment)
       values($1,$2,$3,'ticket','Sample',$4,'[]',$5,now()) returning id`,
      [COMPANY, contact, at, state, person.id],
    )
  )[0]?.id as string;
/** Runs `during` while the plugin is off. */
async function without<T>(plugin: string, during: () => Promise<T>): Promise<T> {
  const state = (value: string) =>
    sql("update weft.plugins set state=$2 where plugin_id=$1", [plugin, value]);
  await state("disabled");
  try {
    return await during();
  } finally {
    await state("enabled");
  }
}
const share = (person: WebActor, resource: string, record: string) =>
  sql("insert into weft.record_shares(company_id,resource,record_id,user_id) values($1,$2,$3,$4)", [
    COMPANY,
    resource,
    record,
    person.id,
  ]);
/** A reply as its author left it: registered, or already handed to the channel. */
async function reply(on: { id: string }, author: WebActor, status: string, key = randomUUID()) {
  await sql("set session_replication_role=replica");
  const [row] = await sql<{ id: string }>(
    `insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,
       delivery_status,body,origin,label,restricted)
     select $1,t.channel_id,t.id,'outbound',$3,$4,$5,'See you on Monday','whatsapp','uncertain',true
       from weft.conversation_threads t where t.id=$2 returning id`,
    [COMPANY, on.id, author.id, key, status],
  );
  await sql(
    `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
     select $1,'conversation_message',$2,contact_id,'whatsapp','uncertain',true from weft.conversation_threads where id=$3`,
    [COMPANY, row?.id, on.id],
  );
  await sql("reset session_replication_role");
  return row?.id as string;
}
const messageState = async (id: string) =>
  (
    await sql<{ delivery_status: string; web_failure: string | null }>(
      "select delivery_status,web_failure from weft.conversation_messages where id=$1",
      [id],
    )
  )[0];
/** Marks an activity as one that only the person in charge reads. */
const restrict = (id: string, contact: string) =>
  sql(
    "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'activity',$2,$3,'manual','health',true)",
    [COMPANY, id, contact],
  );
/** Where an activity is: its contact, its person and the contacts it still names. */
const placeOf = async (id: string) =>
  (
    await sql<{ contact: string; origin: string; assignee: string; names: string[] }>(
      `select a.contact_id contact,a.origin_id origin,a.assignee,array(select s.subject_id from weft.record_subjects s
         where s.kind='activity' and s.record_id=a.id and s.ended_at is null order by s.subject_id)::text[] names
       from weft.activities a where a.id=$1`,
      [id],
    )
  )[0];
const titlesOf = async (person: WebActor, contact: string) =>
  (await readContactActivities(business, COMPANY, person, contact))?.rows.map(({ id }) => id);
/** Whether a person reads an activity, on whichever contact it is. */
const seesActivity = async (person: WebActor, id: string) =>
  (await titlesOf(person, (await placeOf(id))?.contact as string))?.includes(id) ?? false;
/** An open request about the personal data of the contact. */
const rightsRequest = (contact: string) =>
  sql(
    "insert into weft.person_rights(company_id,ordinal,operation,subject_id) select $1,coalesce(max(ordinal),0)+1,1,$2 from weft.person_rights where company_id=$1",
    [COMPANY, contact],
  );
const count = async (table: string, where: string, values: unknown[]) =>
  (await sql<{ n: number }>(`select count(*)::int n from weft.${table} where ${where}`, values))[0]
    ?.n;
const relate = (actor: WebActor, contact: string, relatedId: string, type: "family" | "related") =>
  setContactRelation(business, COMPANY, actor, contact, {
    relatedId,
    expectedRevision: null,
    type,
    direction: null,
  } as never);

beforeAll(async () => {
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE, 2);
  business = database.pool(BUSINESS_ROLE, 6);
  admin = await database.connect("admin");
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  who.paolo = await signedIn(
    await createOwner(runtime, COMPANY, { code, name: "Paolo", email: "paolo@example.test" }, hash),
  );
  site.milano = await createSite(business, COMPANY, who.paolo, "Milano");
  site.torino = await createSite(business, COMPANY, who.paolo, "Torino");
  await setPersonSites(business, COMPANY, who.paolo, who.paolo.id, [site.milano, site.torino]);
  for (const role of await readRoles(business, COMPANY, who.paolo))
    if (role.readyKey !== null) roles[role.readyKey] = role.id;
  who.sara = await newPerson("Sara", "site_manager", site.milano);
  who.giulia = await newPerson("Giulia", "sales", site.milano);
  who.marco = await newPerson("Marco", "sales", site.milano);
  who.luca = await newPerson("Luca", "sales", site.milano);
  who.nadia = await newPerson("Nadia", "sales", site.torino);
  who.carla = await newPerson("Carla", "read_only", site.milano);
  await sql(
    `insert into weft.plugins(company_id,id,plugin_id,manifest,state) values
       ($1,$2,'com.example.archive','{"id":"com.example.archive","data":{"grants":[{"resource":"core.contact","op":"read","fields":["name"]}]}}','enabled'),
       ($1,gen_random_uuid(),'com.weft.conversations','{"id":"com.weft.conversations","publisher":"weft","providesCapabilities":{"conversations.channel":"1"}}','enabled'),
       ($1,gen_random_uuid(),'com.weft.email','{"id":"com.weft.email","publisher":"weft"}','enabled'),
       ($1,gen_random_uuid(),'com.weft.whatsapp-business','{"id":"com.weft.whatsapp-business","publisher":"weft"}','enabled'),
       ($1,gen_random_uuid(),'com.weft.after-sales','{"id":"com.weft.after-sales","publisher":"weft"}','enabled')`,
    [COMPANY, PLUGIN],
  );
  // Rows written here pass the same triggers as those of the company.
  await sql("select set_config('weft.company_id',$1,false)", [COMPANY]);
  await applyMutant(admin, HANDOVER_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.drop();
});

describe("who gives and who receives", () => {
  it("passes the contact from the person in charge, who reads nothing more", async () => {
    const anna = await newContact(who.giulia);
    await addContactNote(business, COMPANY, who.giulia, anna, "Private note");
    await give(who.giulia, anna, who.giulia, who.marco);
    expect(await assignee(anna)).toBe(who.marco.id);
    expect(await reads(who.giulia, anna)).toBe(false);
    const seen = await readContact(business, COMPANY, who.marco, anna);
    expect(seen?.notes.map(({ body }) => body)).toEqual(["Private note"]);
    expect(seen?.siteId).toBe(site.milano);
  });

  it("lets the owner and the person responsible give, also to themselves, and nobody else", async () => {
    const anna = await newContact(who.giulia);
    expect(await refused(give(who.marco, anna, who.giulia, who.marco)), "colleague").toBe("denied");
    expect(await refused(give(who.carla, anna, who.giulia, who.marco)), "reader").toBe("denied");
    await give(who.sara, anna, who.giulia, who.marco);
    await give(who.paolo, anna, who.marco, who.luca);
    await give(who.sara, anna, who.luca, who.sara);
    expect(await assignee(anna)).toBe(who.sara.id);
    expect((await bell(who.luca, anna)).map(({ kind }) => kind)).toEqual(["contact_lost"]);
    expect(await bell(who.sara, anna), "own").toEqual([]);
  });

  it("asks the colleague for a role that reads the notes and works on the contact", async () => {
    const anna = await newContact(who.giulia);
    const half = async (name: string, operation: string, fields: string) => {
      const person = await newPerson(name, "read_only", site.milano);
      const [role] = await sql<{ id: string }>(
        "insert into weft.roles(company_id,name) values($1,$2) returning id",
        [COMPANY, name],
      );
      await sql(
        "insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope) values($1,$2,'contact',$3,$4,'site')",
        [COMPANY, role?.id, operation, fields],
      );
      await setPersonRoles(business, COMPANY, who.paolo, person.id, [role?.id as string]);
      return person;
    };
    const reader = await half("Rita", "read", "{name,notes,activities}");
    const writer = await half("Walter", "update", "{notes,activities}");
    expect(await refused(give(who.paolo, anna, who.giulia, reader)), "reads only").toBe("denied");
    expect(await refused(give(who.paolo, anna, who.giulia, writer)), "blind").toBe("denied");
  });

  it("refuses a person who cannot work on the contact, and changes nothing", async () => {
    const anna = await newContact(who.giulia);
    const away = await newPerson("Dario", "sales", site.milano);
    await deactivatePerson(business, COMPANY, who.paolo, away.id);
    const owner = await newPerson("Olga", "owner", site.torino);
    const answers = {
      "owner of another branch": owner,
      "another branch": who.nadia,
      inactive: away,
      "read only": who.carla,
      same: who.giulia,
    };
    for (const [why, person] of Object.entries(answers))
      expect(await refused(give(who.paolo, anna, who.giulia, person)), why).toBe("denied");
    expect(await assignee(anna)).toBe(who.giulia.id);
    const offered = await readContactHandover(business, COMPANY, who.paolo, anna);
    expect(
      offered?.people.map(({ name }) => name),
      "people",
    ).toEqual(["Luca", "Marco", "Paolo", "Sara"]);
  });

  it("refuses a manager who gives into a branch that is not theirs", async () => {
    const rosa = await newContact(who.nadia, "Rosa", site.torino);
    expect(await refused(give(who.sara, rosa, who.nadia, who.paolo)), "manager").toBe("denied");
    await give(who.paolo, rosa, who.nadia, who.paolo);
    expect(await assignee(rosa)).toBe(who.paolo.id);
  });

  it("gives a contact with an open personal data request to the owner only", async () => {
    const anna = await newContact(who.giulia);
    await rightsRequest(anna);
    expect(await refused(give(who.paolo, anna, who.giulia, who.marco)), "request").toBe("denied");
    await give(who.paolo, anna, who.giulia, who.paolo);
    expect(await assignee(anna)).toBe(who.paolo.id);
  });

  it("asks for the right to hand over, which a role of the company may lack", async () => {
    const anna = await newContact(who.giulia);
    const without =
      "update weft.role_grants set fields=array_remove(fields,'assignee') where role_id=$1 and resource='contact' and operation='update'";
    await sql(without, [roles.sales]);
    try {
      expect(await refused(give(who.giulia, anna, who.giulia, who.marco)), "role").toBe("denied");
      expect(await readContactHandover(business, COMPANY, who.giulia, anna), "offer").toBeNull();
    } finally {
      await sql(
        "update weft.role_grants set fields=fields||'{assignee}' where role_id=$1 and resource='contact' and operation='update'",
        [roles.sales],
      );
    }
  });

  it("gives only, and leaves taking a contact to its own call", async () => {
    const anna = await newContact(who.giulia);
    const taken = handOverContact(business, COMPANY, who.giulia, anna, {
      from: who.giulia.id,
      to: who.marco.id,
      reason: "taken" as never,
    });
    expect(await refused(taken), "reason").toBe("22023");
  });
});

describe("what moves", () => {
  it("moves the open tasks and the future calls and meetings of the old person only", async () => {
    const anna = await newContact(who.giulia);
    const moves = [
      await activity(anna, "task", who.giulia, "-1 day"),
      await activity(anna, "call", who.giulia, "1 day"),
      await activity(anna, "meeting", who.giulia, "2 days"),
    ];
    const done = await activity(anna, "task", who.giulia, "1 day", "completed");
    const past = await activity(anna, "call", who.giulia, "-1 day");
    const colleague = await activity(anna, "task", who.sara, "1 day");
    await give(who.giulia, anna, who.giulia, who.marco);
    for (const id of moves) expect(await holderOf("activities", id), "moved").toBe(who.marco.id);
    expect(await holderOf("activities", done), "completed task").toBe(who.giulia.id);
    expect(await holderOf("activities", past), "past call").toBe(who.giulia.id);
    expect(await holderOf("activities", colleague), "colleague").toBe(who.sara.id);
    const [fact] = await facts(anna);
    expect(fact?.previous).toEqual([
      who.giulia.id,
      who.marco.id,
      "given",
      ...moves.map((id) => `activity:${id}`).sort(),
    ]);
  });

  it("tells each person once, without the name of the contact", async () => {
    const anna = await newContact(who.giulia, "Unmistakable Name");
    await activity(anna, "task", who.giulia, "1 day");
    await activity(anna, "task", who.giulia, "2 days");
    const before = (await bell(who.marco)).length;
    await give(who.sara, anna, who.giulia, who.marco);
    expect((await bell(who.marco)).length - before, "one notice").toBe(1);
    const [received] = await bell(who.marco, anna);
    const [lost] = await bell(who.giulia, anna);
    expect(received).toMatchObject({ kind: "contact_received", canOpen: true, actorName: "Sara" });
    expect(lost, "lost").toMatchObject({ kind: "contact_lost", canOpen: false, actorName: "Sara" });
    expect(JSON.stringify([received, lost])).not.toContain("Unmistakable");
    expect(JSON.stringify(lost)).not.toContain(anna);
    expect(await bell(who.sara, anna)).toEqual([]);
    const open = (person: WebActor, id?: string) => openNotification(business, COMPANY, person, id);
    expect(await open(who.giulia, lost?.id), "open lost").toBeNull();
    expect(await open(who.giulia, received?.id), "not theirs").toBeNull();
    expect(await open(who.marco, received?.id)).toBe(anna);
    // The next hand-over replaces the word on this contact.
    await give(who.marco, anna, who.marco, who.giulia);
    expect(
      (await bell(who.giulia, anna)).map(({ kind }) => kind),
      "replaced",
    ).toEqual(["contact_received"]);
    expect(await bell(who.marco, anna)).toEqual([]);
  });

  it("does not let the undo of an older task change bring the old person back", async () => {
    const anna = await newContact(who.giulia);
    const add = { kind: "task", title: "Call back", localTime: "2030-01-01T10:00" } as const;
    await addContactActivity(business, COMPANY, who.giulia, anna, {
      ...add,
      assignee: who.giulia.id,
    });
    const rows = async (person: WebActor) =>
      (await readContactActivities(business, COMPANY, person, anna))?.rows ?? [];
    const [task] = await rows(who.giulia);
    await changeContactTask(business, COMPANY, who.sara, anna, {
      operation: "edit",
      task: task?.id as string,
      revision: task?.revision as string,
      title: "Call again",
      localTime: "2030-01-02T10:00",
    });
    const [edited] = await rows(who.giulia);
    await give(who.giulia, anna, who.giulia, who.marco);
    const undo = changeContactTask(business, COMPANY, who.sara, anna, {
      operation: "undo",
      revision: edited?.revision as string,
    });
    expect(await refused(undo), "task undo").toBe("denied");
    expect((await rows(who.marco))[0]?.title).toBe("Call again");
  });

  it("moves the after-sales cases that are still open", async () => {
    const anna = await newContact(who.giulia);
    const add = (state: string, person: WebActor) => afterSales(anna, state, person);
    const assigned = await add("assigned", who.giulia);
    const scheduled = await add("scheduled", who.giulia);
    const resolved = await add("resolved", who.giulia);
    const colleague = await add("assigned", who.sara);
    await give(who.sara, anna, who.giulia, who.marco);
    expect(await holderOf("after_sales", assigned), "assigned case").toBe(who.marco.id);
    expect(await holderOf("after_sales", scheduled)).toBe(who.marco.id);
    expect(await holderOf("after_sales", resolved), "closed case").toBe(who.giulia.id);
    expect(await holderOf("after_sales", colleague), "colleague case").toBe(who.sara.id);
    const [row] = await sql("select history from weft.after_sales where id=$1", [assigned]);
    expect(row?.history).toMatchObject([
      { state: "assigned", author: who.sara.id, assignee: who.marco.id, reason: null },
    ]);
  });

  it("moves the open cases also while the plugin is off", async () => {
    const anna = await newContact(who.giulia);
    const open = await afterSales(anna, "scheduled", who.giulia);
    await without("com.weft.after-sales", async () =>
      expect(await refused(give(who.giulia, anna, who.giulia, who.marco)), "plugin off").toBe(
        "done",
      ),
    );
    expect(await holderOf("after_sales", open)).toBe(who.marco.id);
  });

  it("refuses the whole hand-over when one open case would stay behind", async () => {
    const anna = await newContact(who.giulia);
    const task = await activity(anna, "task", who.giulia, "1 day");
    const elsewhere = await afterSales(anna, "assigned", who.giulia, site.torino);
    expect(await refused(give(who.sara, anna, who.giulia, who.marco)), "left behind").toBe("stays");
    expect(await assignee(anna)).toBe(who.giulia.id);
    expect(await holderOf("activities", task)).toBe(who.giulia.id);
    // The same work closed, or of another person, holds nothing back.
    await sql("update weft.after_sales set state='resolved' where id=$1", [elsewhere]);
    await afterSales(anna, "assigned", who.sara, site.torino);
    await give(who.sara, anna, who.giulia, who.marco);
    expect(await assignee(anna)).toBe(who.marco.id);
  });

  it("ends the shares of the old person on the contact and its records", async () => {
    const anna = await newContact(who.giulia);
    const quote = await newQuote(anna);
    const other = await newContact(who.luca, "Other");
    await share(who.giulia, "contact", anna);
    await share(who.giulia, "quote", quote);
    await share(who.giulia, "contact", other);
    await share(who.luca, "contact", anna);
    await give(who.giulia, anna, who.giulia, who.marco);
    expect(await reads(who.giulia, anna), "shared contact").toBe(false);
    expect(await count("record_shares", "record_id=$1", [quote]), "shared quote").toBe(0);
    expect(await reads(who.giulia, other), "other contact").toBe(true);
    expect(await reads(who.luca, anna), "other person").toBe(true);
  });

  it("moves an activity that only the person in charge reads, whoever gives", async () => {
    const anna = await newContact(who.giulia);
    const task = await activity(anna, "task", who.giulia, "1 day");
    await restrict(task, anna);
    const titles = async (person: WebActor) =>
      (await readContactActivities(business, COMPANY, person, anna))?.rows.map(({ id }) => id);
    expect(await titles(who.sara), "manager before").toEqual([]);
    expect(await refused(give(who.sara, anna, who.giulia, who.marco)), "restricted").toBe("done");
    expect(await holderOf("activities", task)).toBe(who.marco.id);
    expect(await titles(who.marco)).toEqual([task]);
    expect(await titles(who.sara), "manager after").toEqual([]);
    // Outside a hand-over the rule of the restricted task is the same as before.
    const change = sql("update weft.activities set assignee=$2 where id=$1", [task, who.luca.id]);
    expect(await refused(change), "outside a hand-over").not.toBe("done");
  });

  it("keeps an open restricted activity about another contact with the old person", async () => {
    const anna = await newContact(who.giulia, "Anna");
    const bruno = await newContact(who.giulia, "Bruno");
    const secret = await activity(anna, "task", who.giulia, "1 day");
    const theirs = await activity(bruno, "task", who.giulia, "1 day");
    const past = await activity(anna, "call", who.giulia, "-1 day");
    for (const id of [secret, theirs, past])
      for (const contact of [anna, bruno]) await restrict(id, contact);
    expect(await seesActivity(who.giulia, secret), "before").toBe(true);
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(view?.stays, "announced").toBe(2);
    expect(
      (await readContactHandover(business, COMPANY, who.sara, anna, who.marco.id))?.stays,
      "manager told",
    ).toBe(0);
    await give(who.giulia, anna, who.giulia, who.marco);
    for (const id of [secret, theirs]) {
      expect(await placeOf(id), "place").toEqual({
        contact: bruno,
        origin: bruno,
        assignee: who.giulia.id,
        names: [bruno],
      });
      expect(await seesActivity(who.giulia, id), "old person").toBe(true);
      expect(await seesActivity(who.marco, id), "new person").toBe(false);
    }
    expect(await titlesOf(who.marco, anna), "nothing told").toEqual([]);
    expect(await placeOf(past), "past work").toMatchObject({ contact: anna });
    expect((await facts(anna))[0]?.previous, "trace").toEqual(
      expect.arrayContaining([`stays:${secret}`, `stays:${theirs}`]),
    );
    // Its author can still finish it.
    await changeContactTask(business, COMPANY, who.giulia, bruno, {
      operation: "complete",
      task: secret,
      revision: secret,
    } as never);
    // Later the other contact passes too, and what is open passes with it.
    await give(who.giulia, bruno, who.giulia, who.luca);
    expect(await placeOf(theirs), "second transfer").toMatchObject({
      contact: bruno,
      assignee: who.luca.id,
    });
    expect(await seesActivity(who.luca, theirs)).toBe(true);
    // Giving the first one back moves nothing again.
    await give(who.marco, anna, who.marco, who.giulia);
    expect(await placeOf(theirs), "given back").toMatchObject({ contact: bruno, names: [bruno] });
    expect((await facts(anna))[1]?.previous?.join(), "given back").not.toContain("stays:");
  });

  it("leaves as it is an activity that was hidden before, and does not count it", async () => {
    const anna = await newContact(who.giulia, "Anna");
    const [mine, theirs] = [await newContact(who.giulia, "Mine"), await newContact(who.luca)];
    const hidden = await activity(anna, "task", who.giulia, "1 day");
    for (const contact of [anna, mine, theirs]) await restrict(hidden, contact);
    const before = await placeOf(hidden);
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(view?.stays, "hidden").toBe(0);
    expect(await refused(give(who.sara, anna, who.giulia, who.marco)), "hidden").toBe("done");
    expect(await placeOf(hidden), "hidden").toEqual(before);
    expect((await bell(who.giulia, anna))[0], "hidden").toMatchObject({ stays: 0 });
  });

  it("chooses the first of several other contacts, and says how many stay", async () => {
    const anna = await newContact(who.giulia, "Anna");
    const others = [await newContact(who.giulia), await newContact(who.giulia)].sort();
    const first = await activity(anna, "task", who.giulia, "1 day");
    const second = await activity(anna, "meeting", who.giulia, "1 day");
    for (const contact of [others[1] as string, anna, others[0] as string])
      for (const id of [first, second]) await restrict(id, contact);
    // One that is already on another contact stays on it.
    const placed = await activity(others[1] as string, "task", who.giulia, "1 day");
    for (const contact of [anna, ...others]) await restrict(placed, contact);
    // What the whole branch reads passes, also when it names two contacts.
    const plain = await activity(anna, "task", who.giulia, "1 day");
    for (const contact of [anna, ...others]) await restrict(plain, contact);
    await sql("update weft.record_subjects set restricted=false where record_id=$1", [plain]);
    await give(who.sara, anna, who.giulia, who.marco);
    expect(await placeOf(plain), "not restricted").toMatchObject({
      contact: anna,
      assignee: who.marco.id,
    });
    expect((await placeOf(placed))?.contact, "own place").toBe(others[1]);
    for (const id of [first, second])
      expect(await placeOf(id), "first").toMatchObject({ contact: others[0], names: others });
    // Only the person who had the contact is told, without a name.
    const [lost] = await bell(who.giulia, anna);
    expect(lost, "told").toMatchObject({ kind: "contact_lost", stays: 3, canOpen: false });
    expect(JSON.stringify(lost)).not.toContain("Anna");
    expect((await bell(who.marco, anna))[0], "new person").toMatchObject({ stays: 0 });
  });

  it("stops a reply that has not left, and lets the new person send it once", async () => {
    const anna = await newContact(who.giulia);
    const line = await thread(anna, "whatsapp_business", [who.giulia, who.marco]);
    const waiting = await reply(line, who.giulia, "queued");
    const left = await reply(line, who.giulia, "uncertain");
    const letter = await reply(line, who.giulia, "queued", `quote-letter:${randomUUID()}`);
    const colleague = await reply(line, who.sara, "queued");
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(view?.stops, "announced").toEqual(["replies"]);
    expect(await refused(give(who.giulia, anna, who.giulia, who.marco)), "gives").toBe("done");
    expect(await messageState(waiting), "not sent").toEqual({
      delivery_status: "failed",
      web_failure: "handed_over",
    });
    expect(await messageState(left), "handed to the channel").toEqual({
      delivery_status: "uncertain",
      web_failure: null,
    });
    expect((await messageState(colleague))?.delivery_status, "colleague reply").toBe("queued");
    // Its author cannot claim it any more, whenever the sender comes back.
    const claimed = await asViewer(business, COMPANY, who.giulia, (client) =>
      client.query("select weft.wa_dispatch('claim',$1,'{}') claim", [waiting]),
    );
    expect(claimed.rows[0]?.claim, "claim").toBeNull();
    const shown = async (person: WebActor) =>
      (await readConversationThread(business, COMPANY, person, line.id))?.messages;
    expect(await shown(who.giulia)).toBeUndefined();
    const seen = (await shown(who.marco))?.find(({ id }) => id === waiting);
    expect(seen).toMatchObject({ body: "See you on Monday", webFailure: "handed_over" });
    // The line is connected to a stand-in for the provider, inside its answer window.
    const [on] = await sql<{ account: string }>(
      "select account from weft.wa_lines l join weft.conversation_threads t on t.channel_id=l.channel_id where t.id=$1",
      [line.id],
    );
    await whatsappManage(
      { business, companyId: COMPANY, actor: who.paolo },
      "save",
      {
        account: on?.account,
        line: on?.account,
        site: site.milano,
        operators: [who.giulia.id, who.marco.id],
        delegated: true,
        purpose: "archive",
      },
      { app: randomUUID(), verify: randomUUID(), token: randomUUID() },
    );
    await sql(
      "update weft.conversation_threads set wa_last=now(),peer_phone='390000' where id=$1",
      [line.id],
    );
    const provider = vi.fn(async () => Response.json({ messages: [{ id: "wamid.again" }] }));
    const again = (id: string) =>
      sendConversationReplyAgain(business, COMPANY, who.marco, {
        threadId: line.id,
        messageId: id,
        whatsappTransport: provider,
      });
    const first = await again(waiting);
    const second = await again(waiting);
    expect(second.messageId, "once").toBe(first.messageId);
    expect(second.deduplicated).toBe(true);
    expect(provider, "sent once").toHaveBeenCalledTimes(1);
    expect(first.deliveryStatus).toBe("sent");
    const own = await sql("select author_id,body from weft.conversation_messages where id=$1", [
      first.messageId,
    ]);
    expect(own).toEqual([{ author_id: who.marco.id, body: "See you on Monday" }]);
    expect((await messageState(waiting))?.delivery_status).toBe("failed");
    // A message on its way and a quote letter have their own answers.
    await expect(again(left)).rejects.toThrow(RangeError);
    await expect(again(letter)).rejects.toThrow(RangeError);
  });

  it("checks the line of a sequence that has no thread yet", async () => {
    const anna = await newContact(who.giulia);
    const both = await thread(anna, "whatsapp_business", [who.giulia, who.marco]);
    const hers = await thread(anna, "whatsapp_business", [who.giulia]);
    const box = await thread(anna, "email", [who.giulia]);
    const passes = await sequence(anna, who.giulia, { ...both, id: null });
    await sql("update weft.conversation_threads set state='archived' where contact_id=$1", [anna]);
    const only = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(only?.stops).not.toContain("sequences");
    const phone = (change: string) =>
      sql(
        `update weft.role_grants set fields=${change} where role_id=$1 and resource='contact' and operation='read'`,
        [roles.sales],
      );
    await phone("array_remove(fields,'phone')");
    try {
      const blind = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
      expect(blind?.stops, "phone").toContain("sequences");
    } finally {
      await phone("fields||'{phone}'");
    }
    const mail = await sequence(anna, who.giulia, { ...box, id: null });
    // Sara may have a mailbox at this site, and this one is not theirs.
    const bruno = await newContact(who.giulia, "Bruno");
    await sequence(bruno, who.giulia, {
      ...(await thread(bruno, "email", [who.giulia])),
      id: null,
    });
    const boxed = await readContactHandover(business, COMPANY, who.giulia, bruno, who.sara.id);
    expect(boxed?.stops, "mailbox").toContain("sequences");
    const stops = await sequence(anna, who.giulia, { ...hers, id: null });
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(view?.stops, "announced").toContain("sequences");
    await give(who.giulia, anna, who.giulia, who.marco);
    expect(await enrollment(passes), "passes").toMatchObject({ author_id: who.marco.id });
    for (const id of [stops, mail])
      expect(await enrollment(id), "stops").toMatchObject({ state: "stopped_access" });
  });

  it("passes a waiting sequence also while its channel is off", async () => {
    const anna = await newContact(who.giulia);
    const both = await thread(anna, "whatsapp_business", [who.giulia, who.marco]);
    const passes = await sequence(anna, who.giulia, both);
    await without("com.weft.whatsapp-business", async () => {
      const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
      expect(view?.stops).toEqual([]);
      await give(who.giulia, anna, who.giulia, who.marco);
    });
    expect(await enrollment(passes)).toMatchObject({ author_id: who.marco.id, state: "active" });
  });

  it("closes every open consent request of the contact, whoever made it", async () => {
    const anna = await newContact(who.giulia);
    await consentRequest(anna, who.sara);
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(view?.stops).toEqual(["consents"]);
    await give(who.giulia, anna, who.giulia, who.marco);
    expect(await count("consent_requests", "subject=$1", [anna])).toBe(0);
  });

  it("passes a sequence where the new person writes on its line, and stops it elsewhere", async () => {
    const anna = await newContact(who.giulia);
    const both = await thread(anna, "whatsapp_business", [who.giulia, who.marco]);
    const hers = await thread(anna, "whatsapp_business", [who.giulia]);
    const box = await thread(anna, "email", [who.giulia]);
    const passes = await sequence(anna, who.giulia, both);
    const stops = await sequence(anna, who.giulia, hers);
    const mail = await sequence(anna, who.giulia, box);
    const other = await sequence(anna, who.sara, both);
    const reminder = await sequence(anna, who.giulia, both);
    await sql("set session_replication_role=replica");
    await sql(
      "update weft.conversation_sequences set web_site=$2 where id=(select sequence_id from weft.conversation_sequence_enrollments where id=$1)",
      [reminder, site.milano],
    );
    await sql("reset session_replication_role");
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(view?.stops, "announced").toEqual(["sequences", "chats", "mail"]);
    await give(who.giulia, anna, who.giulia, who.marco);
    expect(await enrollment(passes), "passes").toMatchObject({
      author_id: who.marco.id,
      state: "active",
    });
    for (const id of [stops, mail])
      expect(await enrollment(id), "stops").toEqual({
        author_id: who.giulia.id,
        state: "stopped_access",
        stop_reason: "contact_not_visible",
      });
    expect(await enrollment(other), "colleague sequence").toMatchObject({
      author_id: who.sara.id,
      state: "active",
    });
    // The author of an automatic reminder is chosen when it is sent.
    expect(await enrollment(reminder), "reminder").toMatchObject({ author_id: who.giulia.id });
    const visible = async (person: WebActor, id: string) =>
      (
        await withCompany(database.pool("weft_migrator", 1), COMPANY, (client) =>
          client.query<{ seen: boolean }>(
            "select weft.conversation_thread_visible($1,t) seen from weft.conversation_threads t where t.id=$2",
            [person.id, id],
          ),
        )
      ).rows[0]?.seen;
    expect(await visible(who.marco, both.id)).toBe(true);
    expect(await visible(who.marco, hers.id)).toBe(false);
    expect(await visible(who.marco, box.id)).toBe(false);
    expect(await visible(who.giulia, box.id)).toBe(false);
  });

  it("ends the links, signing requests and consent requests of the old person", async () => {
    const anna = await newContact(who.sara);
    const hers = await quoteLinks(anna, who.sara);
    const owners = await quoteLinks(anna, who.paolo);
    await consentRequest(anna, who.sara);
    expect(
      (await readContactHandover(business, COMPANY, who.paolo, anna, who.marco.id))?.stops,
    ).toEqual(["quotes", "consents"]);
    // Sara still reads the quotes of her site: the links end all the same.
    await give(who.paolo, anna, who.sara, who.marco);
    expect(await hers(), "old links").toEqual({ link: false, file: false, signing: "closed" });
    expect(await owners(), "other links").toEqual({ link: true, file: true, signing: "open" });
    expect(await count("consent_requests", "subject=$1", [anna])).toBe(0);
    expect(
      (await readContactHandover(business, COMPANY, who.paolo, anna, who.luca.id))?.stops,
    ).toEqual([]);
  });

  it("takes the contact out of the queue of requests without a person", async () => {
    const anna = await newContact(who.giulia);
    const other = await newContact(who.giulia, "Bea");
    for (const contact of [anna, other])
      await sql(
        "insert into weft.meta_requests(company_id,lead_key,lead,page,form,contact,site,queued) values($1,sha256($2::text::bytea),$2::text,'1','1',$2::uuid,$3,true)",
        [COMPANY, contact, site.milano],
      );
    await give(who.sara, anna, who.giulia, who.marco);
    expect(await count("meta_requests", "queued and contact=$1", [anna]), "queue").toBe(0);
    expect(await count("meta_requests", "queued and contact=$1", [other]), "other").toBe(1);
  });

  it("leaves the quotes with the contact", async () => {
    const anna = await newContact(who.giulia);
    const quote = await newQuote(anna);
    await give(who.giulia, anna, who.giulia, who.marco);
    const covers = async (person: WebActor) =>
      (
        await sql(
          "select weft.grant_covers($1,'quote','read','{title}',$2,array[$3::uuid],$4) ok",
          [person.id, quote, site.milano, await assignee(anna)],
        )
      )[0]?.ok;
    expect(await covers(who.marco)).toBe(true);
    expect(await covers(who.giulia)).toBe(false);
  });
});

describe("at one moment", () => {
  it("lets one of two people win and tells the other who has the contact", async () => {
    const anna = await newContact(who.giulia);
    const answers = await queued([
      () => give(who.sara, anna, who.giulia, who.marco),
      () => give(who.paolo, anna, who.giulia, who.luca),
    ]);
    expect([...answers].sort(), "one winner").toEqual(["done", "passed"]);
    const winner = answers[0] === "done" ? who.marco : who.luca;
    expect(await assignee(anna)).toBe(winner.id);
    expect((await facts(anna)).map(({ outcome }) => outcome).sort()).toEqual([
      "failed",
      "succeeded",
    ]);
    // The person who had it is refused too, and may learn who has it now.
    expect(await refused(give(who.giulia, anna, who.giulia, who.sara))).toBe("denied");
    const name = winner === who.marco ? "Marco" : "Luca";
    const holder = (person: WebActor) => readContactHolder(business, COMPANY, person, anna);
    expect(await holder(who.giulia)).toBe(name);
    expect(await holder(who.nadia), "stranger").toBeNull();
    await sql("set session_replication_role=replica");
    await sql(
      "update weft.audit_facts set occurred_at=now()-interval '2 hours' where target_id=$1",
      [anna],
    );
    await sql("reset session_replication_role");
    expect(await holder(who.giulia), "later").toBeNull();
  });

  it("refuses a session that ends while the call waits", async () => {
    const anna = await newContact(who.giulia);
    const [answer] = await queued([() => give(who.giulia, anna, who.giulia, who.marco)], (client) =>
      client.query("delete from weft_auth.sessions where user_id=$1", [who.giulia.id]),
    );
    who.giulia = await signedIn(who.giulia.id);
    expect(answer, "session").toBe("denied");
    expect(await assignee(anna)).toBe(who.giulia.id);
  });

  it("refuses a colleague who is deactivated or changes branch while the call waits", async () => {
    const anna = await newContact(who.giulia);
    const leaving = await newPerson("Elena", "sales", site.milano);
    const [first] = await queued([() => give(who.giulia, anna, who.giulia, leaving)], (client) =>
      client.query("update weft_auth.users set deactivated_at=now() where id=$1", [leaving.id]),
    );
    expect(first).toBe("denied");
    const moving = await newPerson("Fabio", "sales", site.milano);
    const [second] = await queued([() => give(who.giulia, anna, who.giulia, moving)], (client) =>
      client.query("update weft.user_sites set site_id=$2 where user_id=$1", [
        moving.id,
        site.torino,
      ]),
    );
    expect(second).toBe("denied");
    expect(await assignee(anna)).toBe(who.giulia.id);
  });
});

describe("while another call works on the contact", () => {
  const claim = (person: WebActor, message: string) => () =>
    asViewer(business, COMPANY, person, async (client) => {
      const { rows } = await client.query("select weft.wa_dispatch('claim',$1,'{}') claim", [
        message,
      ]);
      if (!rows[0]?.claim) throw new ContactInputError("contact");
    });

  it("keeps a note written first, and refuses the old person's note after", async () => {
    const anna = await newContact(who.giulia);
    const write = (body: string) => () => addContactNote(business, COMPANY, who.giulia, anna, body);
    const pass = () => give(who.giulia, anna, who.giulia, who.marco);
    expect(await inOrder(write("Before"), pass)).toEqual(["done", "done"]);
    const bea = await newContact(who.giulia, "Bea");
    const late = () => addContactNote(business, COMPANY, who.giulia, bea, "After");
    expect(
      await inOrder(() => give(who.giulia, bea, who.giulia, who.marco), late),
      "after",
    ).toEqual(["done", "denied"]);
    const notes = async (contact: string) =>
      (await readContact(business, COMPANY, who.marco, contact))?.notes.map(({ body }) => body);
    expect(await notes(anna)).toEqual(["Before"]);
    expect(await notes(bea)).toEqual([]);
  });

  it("lets a reply leave or stops it, never both", async () => {
    const prepared = async () => {
      const contact = await newContact(who.giulia);
      const line = await thread(contact, "whatsapp_business", [who.giulia, who.marco]);
      await sql("update weft.conversation_threads set wa_last=now() where id=$1", [line.id]);
      return { contact, message: await reply(line, who.giulia, "queued") };
    };
    const one = await prepared();
    expect(
      await inOrder(claim(who.giulia, one.message), () =>
        give(who.giulia, one.contact, who.giulia, who.marco),
      ),
    ).toEqual(["done", "done"]);
    expect((await messageState(one.message))?.delivery_status, "left").toBe("uncertain");
    const two = await prepared();
    expect(
      await inOrder(
        () => give(who.giulia, two.contact, who.giulia, who.marco),
        claim(who.giulia, two.message),
      ),
    ).toEqual(["done", "contact"]);
    expect(await messageState(two.message), "stopped").toEqual({
      delivery_status: "failed",
      web_failure: "handed_over",
    });
  });

  it("reads again a restricted activity that changes meanwhile", async () => {
    const shared = async () => {
      const [anna, bruno] = [await newContact(who.giulia), await newContact(who.giulia, "Bruno")];
      const id = await activity(anna, "task", who.giulia, "1 day");
      for (const contact of [anna, bruno]) await restrict(id, contact);
      const finish = () =>
        changeContactTask(business, COMPANY, who.giulia, anna, {
          operation: "complete",
          task: id,
          revision: id,
        } as never);
      return { anna, bruno, id, finish };
    };
    const one = await shared();
    const passes = (contact: string) => () => give(who.sara, contact, who.giulia, who.marco);
    expect(await inOrder(one.finish, passes(one.anna)), "finished first").toEqual(["done", "done"]);
    expect(await placeOf(one.id), "finished").toMatchObject({ contact: one.anna });
    const two = await shared();
    expect(await inOrder(passes(two.anna), two.finish), "passed first").toEqual(["done", "denied"]);
    expect(await placeOf(two.id), "open").toMatchObject({ contact: two.bruno });
    // The calendar cancels a meeting: its write takes the lock of the team too.
    const three = await shared();
    const calendar = await database.connect("admin");
    try {
      await calendar.query("begin");
      await calendar.query("select set_config('weft.company_id',$1,true)", [COMPANY]);
      await calendar.query("update weft.activities set calendar_cancelled=true where id=$1", [
        three.id,
      ]);
      const call = refused(passes(three.anna)());
      await expect
        .poll(
          async () =>
            (
              await sql<{ n: number }>(
                "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock'",
              )
            )[0]?.n,
          { timeout: 20_000 },
        )
        .toBeGreaterThan(0);
      await calendar.query("commit");
      expect(await call).toBe("done");
    } finally {
      await calendar.end();
    }
    expect((await placeOf(three.id))?.contact, "cancelled").toBe(three.anna);
    expect((await placeOf(three.id))?.names, "cancelled").toHaveLength(2);
  });

  it("does not record a reply of the old person after the hand-over", async () => {
    const anna = await newContact(who.giulia);
    const line = await thread(anna, "whatsapp_business", [who.giulia, who.marco]);
    const late = () =>
      sendConversationReply(business, COMPANY, who.giulia, {
        threadId: line.id,
        clientKey: randomUUID(),
        body: "Too late",
      });
    expect(await inOrder(() => give(who.giulia, anna, who.giulia, who.marco), late)).toEqual([
      "done",
      "denied",
    ]);
    expect(await count("conversation_messages", "thread_id=$1", [line.id])).toBe(0);
  });

  it("answers one of a hand-over and a merge of the same contact", async () => {
    const pair = async () =>
      [await newContact(who.giulia, "Main"), await newContact(who.giulia, "Absorbed")] as [
        string,
        string,
      ];
    const [main, absorbed] = await pair();
    expect(
      await inOrder(
        () => mergeContacts(business, COMPANY, who.giulia, main, absorbed),
        () => give(who.sara, absorbed, who.giulia, who.marco),
      ),
      "absorbed first",
    ).toEqual(["done", "denied"]);
    expect(await assignee(absorbed)).toBe(who.giulia.id);
    const [stays, given] = await pair();
    expect(
      await inOrder(
        () => give(who.sara, given, who.giulia, who.marco),
        () => mergeContacts(business, COMPANY, who.giulia, stays, given),
      ),
      "given first",
    ).toEqual(["done", expect.not.stringMatching("done")]);
    expect(await assignee(given)).toBe(who.marco.id);
    expect(await count("contacts", "id=$1 and merged_into is null", [given])).toBe(1);
  });

  it("asks for the right again after the wait, when a role or a share was taken back", async () => {
    const anna = await newContact(who.giulia);
    const role = (key: string) => () =>
      setPersonRoles(business, COMPANY, who.paolo, who.giulia.id, [roles[key] as string]);
    try {
      expect(
        await inOrder(role("read_only"), () => give(who.giulia, anna, who.giulia, who.marco)),
      ).toEqual(["done", "denied"]);
    } finally {
      await role("sales")();
    }
    expect(await assignee(anna)).toBe(who.giulia.id);
    // The colleague loses the role that works on the contact.
    const leaving = await newPerson("Gaia", "sales", site.milano);
    expect(
      await inOrder(
        () => setPersonRoles(business, COMPANY, who.paolo, leaving.id, [roles.read_only as string]),
        () => give(who.giulia, anna, who.giulia, leaving),
      ),
    ).toEqual(["done", "denied"]);
    expect(await assignee(anna)).toBe(who.giulia.id);
  });

  it("answers one of a hand-over and the erasure of the contact", async () => {
    const gone = await newContact(who.paolo);
    expect(
      await inOrder(
        () => erase(gone),
        () => give(who.sara, gone, who.paolo, who.marco),
      ),
      "erased first",
    ).toEqual(["done", "denied"]);
    expect(await assignee(gone)).toBe(who.paolo.id);
    const kept = await newContact(who.paolo, "Kept");
    expect(
      await inOrder(
        () => give(who.sara, kept, who.paolo, who.marco),
        () => erase(kept),
      ),
      "given first",
    ).toEqual(["done", "contact"]);
    expect(await count("contacts", "id=$1 and erased_at is null", [kept])).toBe(1);
  });
});

describe("after the hand-over", () => {
  it("closes pages, lists, files, links and issued contexts to the old person only", async () => {
    const root = await mkdtemp(join(tmpdir(), "weft-handover-"));
    try {
      const name = `Unique ${randomUUID().slice(0, 8)}`;
      const anna = await newContact(who.marco, name);
      const beside = await newContact(who.marco, "Beside");
      await relate(who.marco, beside, anna, "related");
      await addContactNote(business, COMPANY, who.marco, anna, "Private note");
      await sql(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         select company_id,'note',id,contact_id,'manual','health',true from weft.notes where contact_id=$1`,
        [anna],
      );
      const bytes = Buffer.from("%PDF-1.4\n%%EOF\n");
      const tempPath = join(root, "upload");
      await writeFile(tempPath, bytes);
      const file = await attachContactFile(
        database.pool(RUNTIME_ROLE, 1),
        business,
        COMPANY,
        who.marco,
        anna,
        {
          tempPath,
          byteSize: bytes.length,
          sha256: createHash("sha256").update(bytes).digest(),
          mediaType: "application/pdf",
          displayName: "map.pdf",
        },
        root,
      );
      const link = await createContactFileCapability(business, COMPANY, who.marco, anna, file);
      const target = (person: WebActor) =>
        ({
          companyId: COMPANY,
          actor: person,
          pluginId: "com.example.archive",
          operation: "core.contact.read@1",
          targetId: anna,
        }) as const;
      const context = await issuePluginContext(business, target(who.marco));
      // Who may open a personal document of the contact, apart from the consent behind it.
      const document = randomUUID();
      await sql("set session_replication_role=replica");
      await sql(
        `insert into weft.personal_documents(company_id,id,installation,contact,template,document,title,version,purpose,lang,content,person)
         values($1,$2,$2,$3,$2,'sample','{}','1.0.0','health','en','{}',$4)`,
        [COMPANY, document, anna, who.marco.id],
      );
      await sql("reset session_replication_role");
      const opens = async (person: WebActor) =>
        (
          await sql<{ yes: boolean }>(
            "select weft.personal_document_allowed($1,d) yes from weft.personal_documents d where d.id=$2",
            [person.id, document],
          )
        )[0]?.yes;
      const sees = async (person: WebActor) => {
        const page = await readContact(business, COMPANY, person, anna);
        const download = await openContactFileDownload(
          business,
          COMPANY,
          person,
          anna,
          file,
          link.token,
          root,
        );
        await download?.body.cancel();
        return {
          page: page !== null,
          restricted: page?.notes.length ?? 0,
          search: (await readContacts(business, COMPANY, person, { search: name })).length,
          activities: (await readContactActivities(business, COMPANY, person, anna)) !== null,
          history: (await readRecordHistory(business, COMPANY, person, "contact", anna)) !== null,
          files: (await readContactFiles(business, COMPANY, person, anna)).length,
          download: download !== undefined,
          newContext: (await issuePluginContext(business, target(person))) !== null,
          document: await opens(person),
        };
      };
      const related = async () =>
        JSON.stringify(await readContactRelations(business, COMPANY, who.marco, beside));
      const projected = () =>
        projectPluginContact(business, target(who.marco), context as string, ["name"]);
      const open = {
        page: true,
        restricted: 1,
        search: 1,
        activities: true,
        history: true,
        files: 1,
        download: true,
        newContext: true,
        document: true,
      };
      expect(await sees(who.marco)).toEqual(open);
      expect(await related()).toContain(name);
      expect(await projected()).toEqual({ answer: "ok", fields: { name } });
      await give(who.marco, anna, who.marco, who.luca);
      expect(await sees(who.marco), "old person").toEqual({
        page: false,
        restricted: 0,
        search: 0,
        activities: false,
        history: false,
        files: 0,
        download: false,
        newContext: false,
        document: false,
      });
      expect(await related()).not.toContain(name);
      expect(await projected(), "issued context").toEqual({ answer: "denied" });
      expect(await sees(who.luca), "new person").toEqual(open);
      // The person responsible reads the branch as before, without what is restricted.
      expect(await sees(who.sara)).toMatchObject({ page: true, restricted: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves the copy of the data to the person in charge", async () => {
    const anna = await newContact(who.paolo);
    const copy = () => personRights(business, COMPANY, who.paolo, anna, "export");
    expect(await copy()).not.toBeNull();
    await give(who.paolo, anna, who.paolo, who.marco);
    expect(await copy(), "export").toBeNull();
  });
});

describe("the family", () => {
  const family = async (actor: WebActor, contact: string, to: WebActor) =>
    (await readContactHandover(business, COMPANY, actor, contact, to.id))?.family;
  const ids = (members: readonly { id: string; from: string }[] | null | undefined) =>
    (members ?? []).map(({ id, from }) => ({ id, from }));

  it("offers all the relatives together, and passes them all or none", async () => {
    const [anna, bruno, carlo, friend, theirs] = [
      await newContact(who.giulia, "Anna"),
      await newContact(who.giulia, "Bruno"),
      await newContact(who.luca, "Carlo"),
      await newContact(who.giulia, "Friend"),
      await newContact(who.marco, "Already theirs"),
    ];
    await relate(who.paolo, anna, bruno, "family");
    await relate(who.paolo, anna, carlo, "family");
    await relate(who.paolo, anna, friend, "related");
    await relate(who.paolo, anna, theirs, "family");
    const seen = await family(who.paolo, anna, who.marco);
    expect(seen, "offered").toEqual([
      { id: bruno, name: "Bruno", from: who.giulia.id, stops: [] },
      { id: carlo, name: "Carlo", from: who.luca.id, stops: [] },
    ]);
    const all = ids(seen);
    const asked = (list: { id: string; from: string }[]) =>
      refused(give(who.paolo, anna, who.giulia, who.marco, list));
    expect(await asked(all.slice(0, 1)), "subset").toBe("family");
    expect(await asked([...all, { id: friend, from: who.giulia.id }]), "more").toBe("family");
    expect(await assignee(anna), "all or none").toBe(who.giulia.id);
    await give(who.paolo, anna, who.giulia, who.marco, [...all].reverse());
    for (const id of [anna, bruno, carlo]) expect(await assignee(id)).toBe(who.marco.id);
    expect(await assignee(friend)).toBe(who.giulia.id);
    expect((await facts(bruno)).map(({ outcome }) => outcome)).toEqual(["succeeded"]);
  });

  it("passes a restricted activity about two relatives with both, and keeps one about a third", async () => {
    const [anna, bruno, carlo, third] = [
      await newContact(who.giulia, "Anna"),
      await newContact(who.giulia, "Bruno"),
      await newContact(who.luca, "Carlo"),
      await newContact(who.giulia, "Third"),
    ];
    await relate(who.paolo, anna, bruno, "family");
    await relate(who.paolo, anna, carlo, "family");
    const naming = async (on: string, ...contacts: string[]) => {
      const id = await activity(on, "task", who.giulia, "1 day");
      for (const contact of contacts) await restrict(id, contact);
      return id;
    };
    const both = await naming(bruno, anna, bruno);
    const mixed = await naming(anna, anna, carlo);
    const brothers = await naming(bruno, bruno, carlo);
    const outside = await naming(bruno, bruno, third);
    const all = await naming(anna, anna, bruno, third);
    const page = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    expect(page, "alone").toMatchObject({ stays: 2, family: null });
    const seen = await readContactHandover(business, COMPANY, who.paolo, anna, who.marco.id);
    expect(seen, "manager").toMatchObject({ stays: 0, familyStays: 0 });
    await give(who.paolo, anna, who.giulia, who.marco, ids(seen?.family));
    for (const [id, contact] of [
      [both, bruno],
      [mixed, anna],
      [brothers, bruno],
    ] as const) {
      expect(await placeOf(id), "passes").toMatchObject({ contact, assignee: who.marco.id });
      expect((await placeOf(id))?.names, "both links").toHaveLength(2);
      expect(await seesActivity(who.marco, id), "read").toBe(true);
    }
    for (const id of [outside, all]) {
      expect(await placeOf(id), "third").toEqual({
        contact: third,
        origin: third,
        assignee: who.giulia.id,
        names: [third],
      });
      expect(await seesActivity(who.giulia, id)).toBe(true);
    }
  });

  it("tells the person who gives what stays, alone and with the relatives", async () => {
    const [anna, bruno, third] = [
      await newContact(who.giulia, "Anna"),
      await newContact(who.giulia, "Bruno"),
      await newContact(who.giulia, "Third"),
    ];
    await relate(who.giulia, anna, bruno, "family");
    const named = async (...contacts: string[]) => {
      const id = await activity(contacts[0] as string, "task", who.giulia, "1 day");
      for (const contact of contacts) await restrict(id, contact);
    };
    await named(anna, bruno);
    const told = async () => {
      const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
      return [view?.stays, view?.familyStays];
    };
    expect(await told(), "only the relative").toEqual([1, 0]);
    await named(bruno, third);
    await named(third, bruno);
    expect(await told(), "with a third").toEqual([1, 2]);
  });

  it("refuses everything when a link or a person changed since the page", async () => {
    const pair = async () => {
      const [anna, bruno] = [await newContact(who.giulia), await newContact(who.giulia, "Bruno")];
      await relate(who.giulia, anna, bruno, "family");
      return { anna, bruno, seen: ids(await family(who.paolo, anna, who.marco)) };
    };
    const gone = await pair();
    await sql("update weft.contact_relations set type=null where $1 in(first_id,second_id)", [
      gone.anna,
    ]);
    expect(
      await refused(give(who.paolo, gone.anna, who.giulia, who.marco, gone.seen)),
      "link",
    ).toBe("family");
    expect(await assignee(gone.bruno)).toBe(who.giulia.id);
    const passed = await pair();
    await give(who.giulia, passed.bruno, who.giulia, who.luca);
    expect(
      await refused(give(who.paolo, passed.anna, who.giulia, who.marco, passed.seen)),
      "person",
    ).toBe("family");
    const added = await pair();
    const carlo = await newContact(who.giulia, "Carlo");
    await relate(who.giulia, added.anna, carlo, "family");
    expect(
      await refused(give(who.paolo, added.anna, who.giulia, who.marco, added.seen)),
      "new relative",
    ).toBe("family");
    for (const { anna } of [gone, passed, added]) expect(await assignee(anna)).toBe(who.giulia.id);
    // Without the relatives the contact passes alone.
    await give(who.paolo, added.anna, who.giulia, who.marco);
    expect(await assignee(carlo)).toBe(who.giulia.id);
  });

  it("does not offer the relatives when one of them cannot pass, and says no more", async () => {
    const anna = await newContact(who.giulia, "Anna");
    const hers = await newContact(who.giulia, "Hers");
    const lucas = await newContact(who.luca, "Not hers");
    await relate(who.paolo, anna, hers, "family");
    await relate(who.paolo, anna, lucas, "family");
    // Giulia may read the names of the whole site, and still not give Luca's contact.
    await setPersonRoles(business, COMPANY, who.paolo, who.giulia.id, [
      roles.sales as string,
      roles.read_only as string,
    ]);
    const view = await readContactHandover(business, COMPANY, who.giulia, anna, who.marco.id);
    await setPersonRoles(business, COMPANY, who.paolo, who.giulia.id, [roles.sales as string]);
    expect(view?.family, "right").toBeNull();
    expect(JSON.stringify(view)).not.toContain(lucas);
    const list = [
      { id: hers, from: who.giulia.id },
      { id: lucas, from: who.luca.id },
    ];
    expect(await refused(give(who.giulia, anna, who.giulia, who.marco, list))).toBe("family");
    expect(await assignee(anna)).toBe(who.giulia.id);
    const away = await newContact(who.paolo, "Away", site.torino);
    const dario = await newContact(who.giulia, "Dario");
    await relate(who.paolo, dario, away, "family");
    expect(await family(who.paolo, dario, who.marco), "receiver").toBeNull();
    const many = await newContact(who.giulia, "Many");
    for (let count = 0; count < 11; count += 1)
      await relate(who.giulia, many, await newContact(who.giulia, `Relative ${count}`), "family");
    expect(await family(who.giulia, many, who.marco), "too many").toBeNull();
    // Alone it passes all the same.
    await give(who.giulia, dario, who.giulia, who.marco);
    expect(await assignee(dario)).toBe(who.marco.id);
  });
});

describe("what the page may show", () => {
  it("offers the relatives only to a person who reads their names", async () => {
    const anna = await newContact(who.giulia, "Anna");
    await relate(who.paolo, anna, await newContact(who.giulia, "Hers"), "family");
    const family = async () =>
      (await readContactHandover(business, COMPANY, who.giulia, anna, who.sara.id))?.family;
    expect(await family()).toHaveLength(1);
    const names = (change: string) =>
      sql(
        `update weft.role_grants set fields=${change} where role_id=$1 and resource='contact' and operation='read'`,
        [roles.sales],
      );
    await names("array_remove(fields,'name')");
    try {
      expect(await family(), "name").toBeNull();
    } finally {
      await names("fields||'{name}'");
    }
  });

  it("offers only the colleagues the person may name", async () => {
    const anna = await newContact(who.giulia);
    const [hidden] = await sql<{ operation: string }>(
      "update weft.role_grants set operation='update' where role_id=$1 and resource='user' and operation='read' returning operation",
      [roles.sales],
    );
    try {
      const view = await readContactHandover(business, COMPANY, who.giulia, anna);
      expect(view?.people, "names").toEqual([]);
    } finally {
      if (hidden)
        await sql(
          "update weft.role_grants set operation='read' where role_id=$1 and resource='user' and operation='update'",
          [roles.sales],
        );
    }
  });

  it("forgets an erased contact", async () => {
    const anna = await newContact(who.giulia);
    await give(who.giulia, anna, who.giulia, who.marco);
    expect(await bell(who.marco, anna)).toHaveLength(1);
    await sql("set session_replication_role=replica");
    await sql("update weft.contacts set erased_at=now() where id=$1", [anna]);
    await sql("reset session_replication_role");
    expect(await bell(who.marco, anna), "erased").toEqual([]);
    expect(await readContactHandover(business, COMPANY, who.paolo, anna), "erased page").toBeNull();
    expect(await refused(give(who.paolo, anna, who.marco, who.luca))).toBe("denied");
  });
});

describe("the trace", () => {
  it("shows from whom and to whom, and lets the new person or the manager give back", async () => {
    const anna = await newContact(who.giulia);
    const task = await activity(anna, "task", who.giulia, "1 day");
    await give(who.giulia, anna, who.giulia, who.marco);
    const history = async (person: WebActor) =>
      (await readRecordHistory(business, COMPANY, person, "contact", anna))?.rows.filter(
        ({ action }) => action === "core.contact.handed_over",
      ) ?? [];
    const [row] = await history(who.marco);
    expect(row).toMatchObject({
      actorName: "Giulia",
      handover: { from: "Giulia", to: "Marco" },
      canUndo: true,
    });
    expect((await history(who.carla))[0]?.canUndo, "reader").toBe(false);
    const undo = (person: WebActor, fact = row?.id) =>
      undoHistory(business, COMPANY, person, "contact", anna, fact as string);
    expect(await refused(undo(who.giulia)), "old person").toBe("denied");
    await undo(who.marco);
    expect(await assignee(anna)).toBe(who.giulia.id);
    expect(await holderOf("activities", task)).toBe(who.giulia.id);
    await give(who.giulia, anna, who.giulia, who.marco);
    const rows = await history(who.sara);
    expect(
      rows.map(({ canUndo }) => canUndo),
      "latest only",
    ).toEqual([true, false, false]);
    await undo(who.sara, rows[0]?.id);
    expect(await assignee(anna)).toBe(who.giulia.id);
  });

  it("does not give back a contact that another part of Weft assigned since", async () => {
    const anna = await newContact(who.giulia);
    await give(who.giulia, anna, who.giulia, who.marco);
    await sql("update weft.contacts set assignee=$2 where id=$1", [anna, who.luca.id]);
    const rows = (await readRecordHistory(business, COMPANY, who.sara, "contact", anna))?.rows;
    expect(
      rows?.find(({ action }) => action === "core.contact.handed_over")?.canUndo,
      "assigned since",
    ).toBe(false);
  });

  it("ends with the content of the fact", async () => {
    const anna = await newContact(who.giulia);
    await give(who.giulia, anna, who.giulia, who.marco);
    await sql("set session_replication_role=replica");
    await sql(
      "update weft.audit_content set expires_at=now() where fact_id=(select id from weft.audit_facts where target_id=$1 and action_id='core.contact.handed_over')",
      [anna],
    );
    await sql("reset session_replication_role");
    const rows = (await readRecordHistory(business, COMPANY, who.marco, "contact", anna))?.rows;
    const row = rows?.find(({ action }) => action === "core.contact.handed_over");
    expect(row?.canUndo, "expired").toBe(false);
    expect(row?.handover, "expired names").toBeUndefined();
  });

  it("does not give back to a person who cannot receive any more", async () => {
    const leaving = await newPerson("Ivo", "sales", site.milano);
    const anna = await newContact(leaving);
    await give(leaving, anna, leaving, who.marco);
    await deactivatePerson(business, COMPANY, who.paolo, leaving.id);
    const rows = (await readRecordHistory(business, COMPANY, who.marco, "contact", anna))?.rows;
    expect(rows?.find(({ action }) => action === "core.contact.handed_over")?.canUndo, "gone").toBe(
      false,
    );
  });
});

describe("merged contacts", () => {
  it("follows the main contact, and returns to its own person when the merge is undone", async () => {
    const main = await newContact(who.giulia, "Main");
    const absorbed = await newContact(who.luca, "Absorbed");
    await mergeContacts(business, COMPANY, who.paolo, main, absorbed);
    expect(await refused(give(who.paolo, absorbed, who.luca, who.marco)), "absorbed").toBe(
      "denied",
    );
    expect(
      await readContactHandover(business, COMPANY, who.paolo, absorbed),
      "absorbed page",
    ).toBeNull();
    await give(who.paolo, main, who.giulia, who.marco);
    expect(await assignee(absorbed)).toBe(who.luca.id);
    expect(await reads(who.luca, absorbed)).toBe(false);
    await unmergeContacts(business, COMPANY, who.paolo, main, absorbed);
    expect(await assignee(absorbed)).toBe(who.luca.id);
    expect(await reads(who.luca, absorbed)).toBe(true);
    expect(await assignee(main)).toBe(who.marco.id);
  });

  it("undoes a merge after a hand-over, and gives the open work back with the contact", async () => {
    const main = await newContact(who.giulia, "Main");
    const absorbed = await newContact(who.giulia, "Absorbed");
    const own = await activity(main, "task", who.giulia, "1 day");
    const task = await activity(absorbed, "task", who.giulia, "1 day");
    const secret = await activity(absorbed, "task", who.giulia, "2 days");
    await restrict(secret, absorbed);
    const past = await activity(absorbed, "call", who.giulia, "-1 day");
    const colleague = await activity(absorbed, "task", who.sara, "1 day");
    const open = await afterSales(absorbed, "assigned", who.giulia);
    await mergeContacts(business, COMPANY, who.giulia, main, absorbed);
    await give(who.sara, main, who.giulia, who.marco);
    for (const id of [own, task, secret])
      expect(await holderOf("activities", id)).toBe(who.marco.id);
    expect(await holderOf("after_sales", open)).toBe(who.marco.id);
    expect(
      await refused(unmergeContacts(business, COMPANY, who.sara, main, absorbed)),
      "undo",
    ).toBe("done");
    expect(await holderOf("activities", own), "stays").toBe(who.marco.id);
    for (const id of [task, secret, past])
      expect(await holderOf("activities", id), "returns").toBe(who.giulia.id);
    expect(await holderOf("activities", colleague), "colleague work").toBe(who.sara.id);
    expect(await holderOf("after_sales", open), "case returns").toBe(who.giulia.id);
  });

  it("undoes a merge whose activity stayed with the old person, and leaves it there", async () => {
    const main = await newContact(who.giulia, "Main");
    const absorbed = await newContact(who.giulia, "Absorbed");
    const other = await newContact(who.giulia, "Other");
    const secret = await activity(absorbed, "task", who.giulia, "1 day");
    for (const contact of [absorbed, other]) await restrict(secret, contact);
    await mergeContacts(business, COMPANY, who.giulia, main, absorbed);
    await give(who.sara, main, who.giulia, who.marco);
    const place = { contact: other, origin: other, assignee: who.giulia.id, names: [other] };
    expect(await placeOf(secret), "stays").toEqual(place);
    // Its person works on it: this is no more a change to what the merge moved.
    await changeContactTask(business, COMPANY, who.giulia, other, {
      operation: "edit",
      task: secret,
      revision: secret,
      title: "Later",
      localTime: "2030-01-02T10:00",
    } as never);
    expect(
      await refused(unmergeContacts(business, COMPANY, who.sara, main, absorbed)),
      "undo",
    ).toBe("done");
    expect(await placeOf(secret), "left there").toEqual(place);
  });

  it("divides the restricted work of two merged contacts between their persons", async () => {
    const main = await newContact(who.giulia, "Main");
    const absorbed = await newContact(who.giulia, "Absorbed");
    const [own, came, past] = [
      await activity(main, "task", who.giulia, "1 day"),
      await activity(absorbed, "task", who.giulia, "1 day"),
      await activity(main, "call", who.giulia, "-1 day"),
    ];
    for (const id of [own, came, past])
      for (const contact of [main, absorbed]) await restrict(id, contact);
    await mergeContacts(business, COMPANY, who.giulia, main, absorbed);
    await give(who.sara, main, who.giulia, who.marco);
    for (const id of [own, came])
      expect(await placeOf(id), "one contact").toMatchObject({ assignee: who.marco.id });
    // Its only link never ends: without one everybody would read it.
    const odd = await activity(main, "task", who.marco, "1 day");
    await restrict(odd, absorbed);
    await unmergeContacts(business, COMPANY, who.sara, main, absorbed);
    expect(await placeOf(own), "own").toMatchObject({ contact: main, names: [main] });
    expect(await seesActivity(who.marco, own), "new person").toBe(true);
    expect(await placeOf(came), "came").toMatchObject({ contact: absorbed, names: [absorbed] });
    expect(await seesActivity(who.giulia, came), "old person").toBe(true);
    expect((await placeOf(past))?.names, "past").toHaveLength(2);
    expect((await placeOf(odd))?.names, "only link").toEqual([absorbed]);
  });

  it("leaves every activity with its person when no hand-over came after the merge", async () => {
    const main = await newContact(who.giulia, "Main");
    await give(who.giulia, main, who.giulia, who.marco);
    const absorbed = await newContact(who.luca, "Absorbed");
    const task = await activity(absorbed, "task", who.marco, "1 day");
    await mergeContacts(business, COMPANY, who.paolo, main, absorbed);
    await unmergeContacts(business, COMPANY, who.paolo, main, absorbed);
    expect(await holderOf("activities", task), "no hand-over").toBe(who.marco.id);
  });

  it("still refuses to undo a merge whose activities someone changed", async () => {
    const main = await newContact(who.giulia, "Main");
    const absorbed = await newContact(who.giulia, "Absorbed");
    const task = await activity(absorbed, "task", who.giulia, "1 day");
    await mergeContacts(business, COMPANY, who.giulia, main, absorbed);
    await sql("update weft.activities set title='Changed' where id=$1", [task]);
    await give(who.giulia, main, who.giulia, who.marco);
    expect(
      await refused(unmergeContacts(business, COMPANY, who.sara, main, absorbed)),
      "changed activity",
    ).not.toBe("done");
  });
});

describe("taking a contact over", () => {
  let last = 0;
  /** A contact of `owner` with a phone number that nobody else has. */
  const customer = async (owner: WebActor, name = "Anna", more: object = {}) => {
    last += 1;
    const phone = `+39 02 5550 ${String(last).padStart(4, "0")}`;
    const about = { kind: "person", name, phone, siteId: site.milano, ...more } as never;
    return { id: await createContact(business, COMPANY, owner, about), phone, name: "" };
  };
  type Probe = { name?: string; phone?: string; email?: string };
  const offer = (person: WebActor, probe: Probe) =>
    readContactTake(business, COMPANY, person, { name: "", ...probe });
  /** Reads the offer as the page does, then confirms it. */
  const take = async (person: WebActor, probe: Probe, family = false) => {
    const found = await offer(person, probe);
    if (found?.state !== "ready") return found;
    const seen = takeMarks(found);
    return takeContact(business, COMPANY, person, { name: "", ...probe }, { seen, family });
  };
  /** The call itself, with whatever a page could never send. */
  const direct = (person: WebActor, contact: string, input: object) =>
    performAction(business, {
      companyId: COMPANY,
      actor: person,
      via: "web",
      action: CONTACT_TAKEN_REF,
      target: { kind: "contact", id: contact },
      input: { from: who.giulia.id, ...input } as never,
    });
  const replica = async (text: string, values: unknown[] = []) => {
    await sql("set session_replication_role=replica");
    await sql(text, values);
    await sql("reset session_replication_role");
  };

  beforeEach(async () => {
    // Neither limit is left over from the test before.
    await replica("delete from weft.duplicate_checks");
    await replica(
      "update weft.audit_facts set occurred_at=occurred_at-interval '2 days' where action_id='core.contact.taken'",
    );
  });

  it("takes a readable card alone and only at the same site", async () => {
    const { id } = await customer(who.giulia);
    expect(await refused(direct(who.marco, id, {}))).toBe("denied");
    await share(who.marco, "contact", id);
    await share(who.nadia, "contact", id);
    expect(await reads(who.marco, id)).toBe(true);
    expect(await refused(direct(who.nadia, id, {}))).toBe("denied");
    expect(await refused(direct(who.carla, id, {}))).toBe("denied");
    expect(await canTakeCard(business, COMPANY, who.marco, id)).toBe(true);
    expect(await canTakeCard(business, COMPANY, who.nadia, id)).toBe(false);
    const press = (from: string) =>
      takeCard(business, COMPANY, who.marco, id, takeMarks({ id, from, family: null }).contact);
    expect(await press(who.luca.id)).toBe("passed");
    expect(await press(who.giulia.id)).toBeUndefined();
    expect(await assignee(id)).toBe(who.marco.id);
    expect(await bell(who.giulia, id)).toContainEqual(
      expect.objectContaining({ kind: "contact_taken" }),
    );
    expect(await bell(who.sara, id)).toContainEqual(
      expect.objectContaining({ kind: "contact_taken_team" }),
    );
    for (const person of [who.sara, who.paolo]) {
      const other = await customer(who.giulia);
      await direct(person, other.id, {});
      expect(await assignee(other.id)).toBe(person.id);
    }
  });

  it("takes nothing when the contact is erased after the page was opened", async () => {
    const anna = await customer(who.paolo);
    const found = await offer(who.marco, anna);
    if (found?.state !== "ready") throw new Error("the offer is not ready");
    const probe = { name: "", phone: anna.phone };
    const press = { from: who.paolo.id, ...probe };
    expect(
      await inOrder(
        () => erase(anna.id),
        () => direct(who.marco, anna.id, press),
      ),
    ).toEqual(["done", "denied"]);
    const seen = { seen: takeMarks(found), family: false };
    const answer = await takeContact(business, COMPANY, who.marco, probe, seen);
    expect(answer?.state, "from the page").not.toBe("taken");
    expect(await assignee(anna.id)).toBe(who.paolo.id);
    expect(await bell(who.sara, anna.id), "no notice").toEqual([]);
  });

  it("takes the contact with the exact number at once, and tells who must know", async () => {
    const anna = await customer(who.giulia, "Unmistakable Name", { email: "anna@example.test" });
    const task = await activity(anna.id, "task", who.giulia, "1 day");
    expect(await offer(who.marco, { phone: `${anna.phone}9` }), "other number").toBeNull();
    expect(await offer(who.marco, { name: "Unmistakable Name" }), "name alone").toBeNull();
    const found = await offer(who.marco, { email: "ANNA@example.test" });
    expect(found).toEqual({
      state: "ready",
      id: anna.id,
      from: who.giulia.id,
      person: "Giulia",
      family: [],
    });
    expect(await take(who.marco, anna), "takes").toEqual({ state: "taken", id: anna.id });
    expect(await assignee(anna.id)).toBe(who.marco.id);
    expect(await holderOf("activities", task), "moves the work").toBe(who.marco.id);
    expect(await reads(who.giulia, anna.id)).toBe(false);
    const told = async (person: WebActor) => (await bell(person, anna.id))[0];
    const lost = await told(who.giulia);
    expect(lost, "former person").toMatchObject({ kind: "contact_taken", actorName: "Marco" });
    expect(JSON.stringify(lost), "no name").not.toContain("Unmistakable");
    for (const person of [who.sara, who.paolo])
      expect(await told(person), "responsible").toMatchObject({
        kind: "contact_taken_team",
        contactName: "Unmistakable Name",
        canOpen: true,
      });
    expect(await bell(who.marco, anna.id)).toEqual([]);
    expect(await bell(who.luca, anna.id), "colleagues").toEqual([]);
  });

  it("offers it to a colleague of the site who may receive it, and to nobody else", async () => {
    const anna = await customer(who.giulia);
    for (const person of [who.nadia, who.carla, who.giulia])
      expect(await offer(person, anna), "offer").toBeNull();
    const probe = { name: null, email: null, phone: anna.phone };
    for (const person of [who.nadia, who.carla])
      expect(await refused(direct(person, anna.id, { probe }))).toBe("denied");
    expect(
      await refused(direct(who.marco, anna.id, { probe: { ...probe, phone: `${anna.phone}9` } })),
      "wrong number",
    ).toBe("denied");
    expect(await refused(direct(who.marco, anna.id, {})), "no number").toBe("denied");
    // A role that does not hear of the contacts it does not see hears nothing here either.
    const hears = (change: string) =>
      sql(
        `update weft.role_grants set fields=${change} where role_id=$1 and resource='contact_duplicate'`,
        [roles.sales],
      );
    await hears("array_remove(fields,'assignee')");
    try {
      expect(await offer(who.marco, anna), "deaf role").toBeNull();
    } finally {
      await hears("fields||'{assignee}'");
    }
    expect(await assignee(anna.id)).toBe(who.giulia.id);
    const { rows } = await admin.query(
      `select has_function_privilege('weft_assistant',f,'execute') may from unnest(array[
         'weft.contact_take_for(text,text,text)',
         'weft.contact_take(uuid,uuid,uuid,text,text,text,text[],uuid)']) f`,
    );
    expect(rows, "assistants").toEqual([{ may: false }, { may: false }]);
  });

  it("does not tell who takes about a restricted activity that stays with the former person", async () => {
    const anna = await customer(who.giulia);
    const bruno = await customer(who.giulia, "Bruno");
    const other = await customer(who.giulia, "Other");
    await relate(who.giulia, anna.id, bruno.id, "family");
    const naming = async (...contacts: string[]) => {
      const id = await activity(contacts[0] as string, "task", who.giulia, "1 day");
      for (const contact of contacts) await restrict(id, contact);
      return id;
    };
    const both = await naming(bruno.id, anna.id);
    const before = await offer(who.marco, anna);
    const secret = await naming(anna.id, other.id);
    expect(await offer(who.marco, anna), "the same offer").toEqual(before);
    expect(await take(who.marco, anna, true), "the same answer").toEqual({
      state: "taken",
      id: anna.id,
    });
    expect(await placeOf(both), "relatives").toMatchObject({
      contact: bruno.id,
      assignee: who.marco.id,
    });
    expect(await seesActivity(who.marco, both), "relatives").toBe(true);
    expect(await placeOf(secret), "stays").toMatchObject({
      contact: other.id,
      assignee: who.giulia.id,
      names: [other.id],
    });
    expect(await seesActivity(who.giulia, secret)).toBe(true);
    expect(await seesActivity(who.marco, secret)).toBe(false);
    expect((await bell(who.giulia, anna.id))[0], "told").toMatchObject({
      kind: "contact_taken",
      stays: 1,
    });
    expect((await bell(who.sara, anna.id))[0], "responsible").toMatchObject({ stays: 0 });
  });

  it("leaves a contact with an open personal data request where it is", async () => {
    const anna = await customer(who.giulia);
    await rightsRequest(anna.id);
    expect(await offer(who.marco, anna), "open request").toBeNull();
    expect(await offer(who.paolo, anna)).toMatchObject({ state: "ready" });
  });

  it("asks also for the name when more people have the number", async () => {
    const anna = await customer(who.giulia, "Anna Bianchi");
    const { phone } = anna;
    await customer(who.giulia, "Bruno Bianchi", { phone });
    expect(await offer(who.marco, { phone }), "number alone").toBeNull();
    expect(await offer(who.marco, { phone, name: "Carla" }), "other name").toBeNull();
    const named = { phone, name: "anna bianchi" };
    expect(await offer(who.marco, named), "named").toMatchObject({ id: anna.id });
    const twin = await customer(who.luca, "Anna Bianchi", { phone });
    expect(await offer(who.marco, named), "twins").toBeNull();
    const probe = { name: "Anna Bianchi", email: null, phone };
    expect(await refused(direct(who.marco, twin.id, { from: who.luca.id, probe }))).toBe("denied");
  });

  it("says in the check on duplicates that it can be taken, for the price of that check", async () => {
    const anna = await customer(who.giulia);
    const spent = () => count("duplicate_checks", "person=$1", [who.marco.id]);
    const check = (probe: Probe, options?: { take: boolean }) =>
      checkContactDuplicates(business, COMPANY, who.marco, { name: "", ...probe }, options);
    expect(await check(anna, { take: true })).toEqual({
      state: "checked",
      seen: [],
      elsewhere: { siteName: "Milano", assigneeName: "Giulia" },
      take: true,
    });
    expect(await spent(), "one unit").toBe(1);
    expect(await check(anna), "not asked").not.toHaveProperty("take");
    expect(await check({ name: "Anna" }, { take: true }), "name alone").not.toHaveProperty("take");
    expect(await spent()).toBe(3);
    await offer(who.marco, anna);
    expect(await spent(), "the offer is a check too").toBe(4);
    await replica(
      "insert into weft.duplicate_checks(company_id,person) select $1,$2 from generate_series(1,26)",
      [COMPANY, who.marco.id],
    );
    expect(await offer(who.marco, anna), "thirty").toEqual({ state: "limited" });
    expect(await check(anna, { take: true })).toEqual({ state: "limited" });
  });

  it("stops at ten contacts in a day, and lets the last take bring its family", async () => {
    const [anna, bruno] = [await customer(who.giulia, "Anna"), await customer(who.giulia, "Bruno")];
    await relate(who.paolo, anna.id, bruno.id, "family");
    expect(await take(who.marco, anna, true)).toMatchObject({ state: "taken" });
    const byPhone = async () => {
      const { id, phone } = await customer(who.giulia);
      return { id, phone, call: () => direct(who.marco, id, { probe: { phone } }) };
    };
    // The two of the family and these seven.
    for (let taken = 2; taken < 9; taken += 1) await (await byPhone()).call();
    const tenth = await byPhone();
    expect(await offer(who.marco, tenth), "nine").toMatchObject({ state: "ready" });
    const more = await byPhone();
    // Two calls at one moment: the tenth passes and the next does not.
    const answers = await queued([tenth.call, more.call]);
    expect([...answers].sort(), "tenth").toEqual(["54000", "done"]);
    const left = answers[0] === "done" ? more : tenth;
    expect(await offer(who.marco, left), "limit").toEqual({ state: "spent" });
    expect(await assignee(left.id)).toBe(who.giulia.id);
    expect(await offer(who.luca, left), "other person").toMatchObject({ state: "ready" });
    await replica(
      "update weft.audit_facts set occurred_at=occurred_at-interval '25 hours' where action_id='core.contact.taken'",
    );
    expect(await offer(who.marco, left), "next day").toMatchObject({ state: "ready" });
    for (let taken = 0; taken < 9; taken += 1) await (await byPhone()).call();
    // Two relatives: the second one is asked for after the fact of the first.
    const carlo = await customer(who.giulia, "Carlo");
    const relatives = [await customer(who.giulia, "Dora"), await customer(who.giulia, "Ezio")];
    for (const { id } of relatives) await relate(who.paolo, carlo.id, id, "family");
    expect(await take(who.marco, carlo, true), "last family").toMatchObject({ state: "taken" });
    for (const { id } of relatives) expect(await assignee(id)).toBe(who.marco.id);
    expect(await offer(who.marco, left), "twelve").toEqual({ state: "spent" });
  });

  it("takes the contact of a colleague who has left, and says why it cannot go back", async () => {
    const leaving = await newPerson("Elio", "sales", site.milano);
    const anna = await customer(leaving, "Elio's customer");
    const taken = async (person: WebActor) =>
      (await readRecordHistory(business, COMPANY, person, "contact", anna.id))?.rows.find(
        ({ action }) => action === "core.contact.taken",
      );
    const undo = (person: WebActor, fact?: string) =>
      undoHistory(business, COMPANY, person, "contact", anna.id, fact as string);
    await deactivatePerson(business, COMPANY, who.paolo, leaving.id);
    expect(await offer(who.marco, anna)).toMatchObject({ state: "ready", person: "Elio" });
    expect(await take(who.marco, anna)).toEqual({ state: "taken", id: anna.id });
    expect(await assignee(anna.id)).toBe(who.marco.id);
    for (const person of [who.sara, who.paolo])
      expect((await bell(person, anna.id))[0], "responsible").toMatchObject({
        kind: "contact_taken_team",
        actorName: "Marco",
        contactName: "Elio's customer",
      });
    for (const person of [who.marco, who.sara]) {
      const row = await taken(person);
      expect(row, "trace").toMatchObject({
        actorName: "Marco",
        handover: { from: "Elio", to: "Marco", left: true },
        canUndo: false,
      });
      await expect(undo(person, row?.id), "undo").rejects.toBeInstanceOf(GiverLeftError);
    }
    // Who could not undo it anyway does not read that the colleague has left.
    const read = await taken(who.carla);
    expect(read?.handover?.left, "reader").toBe(false);
    const answer = await undo(who.carla, read?.id).catch((error: unknown) => error);
    expect(answer).toBeInstanceOf(ActionDeniedError);
    expect(answer).not.toBeInstanceOf(GiverLeftError);
    expect(await assignee(anna.id)).toBe(who.marco.id);
    await give(who.marco, anna.id, who.marco, who.luca);
    expect((await taken(who.sara))?.handover?.left, "passed on").toBe(false);
  });

  it("lets one of two people win and tells the other who has the contact", async () => {
    const anna = await customer(who.giulia);
    const read = async (person: WebActor) => {
      const found = await offer(person, anna);
      if (found?.state !== "ready") throw new Error("no offer");
      const seen = takeMarks(found);
      return () =>
        takeContact(
          business,
          COMPANY,
          person,
          { name: "", phone: anna.phone },
          {
            seen,
            family: false,
          },
        );
    };
    const results: unknown[] = [];
    const answer = (call: () => Promise<unknown>) => async () => {
      results.push(await call());
    };
    const calls = [answer(await read(who.marco)), answer(await read(who.luca))];
    const late = await read(who.sara);
    expect(await queued(calls)).toEqual(["done", "done"]);
    const holder = await assignee(anna.id);
    const person = holder === who.marco.id ? "Marco" : "Luca";
    expect(results, "one winner").toEqual(
      expect.arrayContaining([
        { state: "taken", id: anna.id },
        { state: "passed", person },
      ]),
    );
    expect(await late(), "older page").toEqual({ state: "passed", person });
    expect(await assignee(anna.id)).toBe(holder);
  });

  it("refuses a session that ends, and a person who leaves, while the call waits", async () => {
    const anna = await customer(who.giulia);
    const probe = { phone: anna.phone };
    const meanwhile = async (person: WebActor, change: string, values: unknown[]) =>
      (
        await queued([() => direct(person, anna.id, { probe })], (client) =>
          client.query(change, values),
        )
      )[0];
    const away = await newPerson("Dora", "sales", site.milano);
    expect(
      await meanwhile(away, "delete from weft_auth.sessions where user_id=$1", [away.id]),
      "session",
    ).toBe("denied");
    const leaving = await newPerson("Enea", "sales", site.milano);
    expect(
      await meanwhile(leaving, "update weft_auth.users set deactivated_at=now() where id=$1", [
        leaving.id,
      ]),
      "inactive",
    ).toBe("denied");
    const moving = await newPerson("Ugo", "sales", site.milano);
    expect(
      await meanwhile(moving, "update weft.user_sites set site_id=$2 where user_id=$1", [
        moving.id,
        site.torino,
      ]),
      "other branch",
    ).toBe("denied");
    expect(await assignee(anna.id)).toBe(who.giulia.id);
  });

  it("takes all the relatives or none, and counts them without a name", async () => {
    const anna = await customer(who.giulia, "Anna");
    const bruno = await newContact(who.giulia, "Bruno");
    const carlo = await newContact(who.luca, "Carlo");
    const friend = await newContact(who.giulia, "Friend");
    await relate(who.paolo, anna.id, bruno, "family");
    await relate(who.paolo, anna.id, carlo, "family");
    await relate(who.paolo, anna.id, friend, "related");
    const found = await offer(who.marco, anna);
    if (found?.state !== "ready") throw new Error("no offer");
    expect(found.family, "relatives").toHaveLength(2);
    expect(JSON.stringify(found), "no names").not.toMatch(/Bruno|Carlo/);
    const confirm = (seen = takeMarks(found)) =>
      takeContact(
        business,
        COMPANY,
        who.marco,
        { name: "", phone: anna.phone },
        {
          seen,
          family: true,
        },
      );
    // Someone unlinks a relative between the page and the confirmation.
    await sql("update weft.contact_relations set type='related' where $1 in(first_id,second_id)", [
      carlo,
    ]);
    expect(await confirm(), "changed").toEqual({ state: "family" });
    const family = [{ id: bruno, from: who.giulia.id }];
    const probe = { phone: anna.phone };
    expect(
      await refused(
        direct(who.marco, anna.id, {
          probe,
          family: [...family, { id: friend, from: who.giulia.id }],
        }),
      ),
      "not a relative",
    ).toBe("55006");
    expect(await assignee(bruno)).toBe(who.giulia.id);
    // A relative does not follow a call that is not running.
    expect(await refused(direct(who.marco, bruno, { via: randomUUID() })), "alone").toBe("denied");
    await sql("update weft.contact_relations set type='family' where $1 in(first_id,second_id)", [
      carlo,
    ]);
    expect(await confirm()).toEqual({ state: "taken", id: anna.id });
    for (const id of [anna.id, bruno, carlo]) expect(await assignee(id)).toBe(who.marco.id);
    expect(await assignee(friend)).toBe(who.giulia.id);
    expect((await bell(who.luca, carlo))[0]?.kind, "their own person").toBe("contact_taken");
    expect((await bell(who.sara, bruno))[0]).toMatchObject({ contactName: "Bruno" });
    // Nor one that has ended.
    const later = await newContact(who.giulia, "Later");
    await relate(who.paolo, anna.id, later, "family");
    const [ended] = await sql<{ id: string }>(
      "select id from weft.team_effects where target_id=$1 and action_id='core.contact.taken'",
      [anna.id],
    );
    expect(await refused(direct(who.marco, later, { via: ended?.id })), "ended call").toBe(
      "denied",
    );
  });

  it("does not offer the relatives when one of them cannot come along", async () => {
    const anna = await customer(who.giulia);
    await relate(who.paolo, anna.id, await newContact(who.paolo, "Away", site.torino), "family");
    expect(await offer(who.marco, anna), "closed").toMatchObject({ state: "ready", family: null });
    expect(await take(who.marco, anna, true), "asked anyway").toEqual({ state: "family" });
    expect(await take(who.marco, anna)).toMatchObject({ state: "taken" });
  });

  it("keeps the trace, and lets the new person or the responsible give it back", async () => {
    const anna = await customer(who.giulia);
    const history = async (person: WebActor) =>
      (await readRecordHistory(business, COMPANY, person, "contact", anna.id))?.rows.find(
        ({ action }) => action === "core.contact.taken",
      );
    const undo = async (person: WebActor, fact?: string) =>
      refused(undoHistory(business, COMPANY, person, "contact", anna.id, fact as string));
    for (const person of [who.marco, who.sara]) {
      expect(await take(who.marco, anna)).toMatchObject({ state: "taken" });
      const row = await history(person);
      expect(row, "trace").toMatchObject({
        actorName: "Marco",
        handover: { from: "Giulia", to: "Marco", left: false },
        canUndo: true,
      });
      expect((await history(who.carla))?.canUndo, "reader").toBe(false);
      expect(await readContactHolder(business, COMPANY, who.giulia, anna.id), "holder").toBe(
        "Marco",
      );
      expect(await undo(who.giulia, row?.id), "former person").toBe("denied");
      expect(await undo(person, row?.id), "gives back").toBe("done");
      expect(await assignee(anna.id)).toBe(who.giulia.id);
      expect((await bell(who.giulia, anna.id))[0]?.kind, "back").toBe("contact_received");
      await replica(
        "update weft.audit_facts set occurred_at=occurred_at-interval '3 days' where target_id=$1",
        [anna.id],
      );
    }
  });

  it("finds the main contact by the number of the merged one, and undoes the merge after", async () => {
    const main = await customer(who.giulia, "Main");
    const absorbed = await customer(who.giulia, "Absorbed");
    const task = await activity(absorbed.id, "task", who.giulia, "1 day");
    const secret = await activity(absorbed.id, "task", who.giulia, "2 days");
    await restrict(secret, absorbed.id);
    await mergeContacts(business, COMPANY, who.giulia, main.id, absorbed.id);
    expect(await take(who.marco, absorbed)).toEqual({ state: "taken", id: main.id });
    expect(await holderOf("activities", secret), "restricted").toBe(who.marco.id);
    await unmergeContacts(business, COMPANY, who.sara, main.id, absorbed.id);
    expect(await holderOf("activities", task), "returns").toBe(who.giulia.id);
    expect(await assignee(absorbed.id)).toBe(who.giulia.id);
  });

  it("tells the person in the export who had the contact, with the names the reader may see", async () => {
    const holders = async (contact: string) => {
      const given = await personRights(business, COMPANY, who.paolo, contact, "export");
      if (!given || !("data" in given)) throw new Error("No export");
      return (given.data as { holders: object[] }).holders;
    };
    const main = await customer(who.giulia, "Main");
    const absorbed = await customer(who.luca, "Absorbed");
    const other = await customer(who.giulia, "Other");
    await give(who.paolo, absorbed.id, who.luca, who.sara);
    await give(who.paolo, other.id, who.giulia, who.luca);
    await mergeContacts(business, COMPANY, who.paolo, main.id, absorbed.id);
    expect(await take(who.marco, main)).toMatchObject({ state: "taken" });
    // An export is for the owner in charge of every contact of the person.
    await give(who.paolo, main.id, who.marco, who.paolo);
    await sql("update weft.contacts set assignee=$2 where id=$1", [absorbed.id, who.paolo.id]);
    const at = expect.any(String);
    const all = [
      { at, taken: false, from: "Luca", to: "Sara" },
      { at, taken: true, from: "Giulia", to: "Marco" },
      { at, taken: false, from: "Marco", to: "Paolo" },
    ];
    expect(await holders(main.id)).toEqual(all);
    const grants = await sql(
      "delete from weft.role_grants where resource='user' and operation='read' returning *",
    );
    expect(grants.length).toBeGreaterThan(0);
    try {
      const seen = await holders(main.id);
      expect(seen).toHaveLength(3);
      expect(JSON.stringify(seen)).not.toMatch(/Luca|Sara|Giulia|Marco/);
    } finally {
      for (const row of grants)
        await sql(
          "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
          [JSON.stringify(row)],
        );
    }
    expect(await holders(main.id)).toEqual(all);
  });
});

/** A person whose role gives the contacts of the site and reads only their address. */
async function blindGiver(name: string) {
  const [role] = await sql<{ id: string }>(
    "insert into weft.roles(company_id,name) values($1,$2) returning id",
    [COMPANY, `Role of ${name}`],
  );
  await sql(
    "insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope) values($1,$2,'contact','update','{assignee}','site'),($1,$2,'contact','read','{address}','site')",
    [COMPANY, role?.id],
  );
  const person = await newPerson(name, "read_only", site.milano);
  await setPersonRoles(business, COMPANY, who.paolo, person.id, [role?.id as string]);
  return person;
}

describe("the contacts of a colleague who leaves", () => {
  const group = (actor: WebActor, from: WebActor, to: WebActor | null, contacts: string[]) =>
    readHandoverGroup(business, COMPANY, actor, { from: from.id, to: to?.id ?? null, contacts });
  const giveAll = (actor: WebActor, from: WebActor, to: WebActor, contacts: string[]) =>
    handOverGroup(business, COMPANY, actor, { from: from.id, to: to.id, contacts }, (error) => {
      throw error;
    });
  /** Every notice of `person` about more than one contact, also when they cannot sign in. */
  const groupNotices = (person: WebActor) =>
    sql<{ kind: string; contacts: number; stays: number }>(
      "select kind,contacts,stays from weft.notifications where recipient=$1 and contacts>1 order by created_at",
      [person.id],
    );
  const [passed, none] = [
    { stayed: [], gone: 0 },
    { passed: 0, stayed: [] },
  ];

  it("passes every contact with its open work, also after the person has left", async () => {
    const leaver = await newPerson("Ines", "sales", site.milano);
    const contacts = [];
    const tasks = [];
    for (const name of ["Anna", "Bruno", "Carlo"]) {
      const contact = await newContact(leaver, name);
      contacts.push(contact);
      tasks.push(await activity(contact, "task", leaver, "1 day"));
    }
    await deactivatePerson(business, COMPANY, who.paolo, leaver.id);
    const offered = await group(who.sara, leaver, null, contacts);
    expect(offered).toMatchObject({ person: "Ines", receiver: null, contacts: [] });
    expect(
      offered.people.map(({ name }) => name),
      "people",
    ).toEqual(expect.arrayContaining(["Luca", "Marco", "Paolo", "Sara"]));
    expect(offered.people.map(({ id }) => id)).not.toContain(leaver.id);
    const answer = await giveAll(who.sara, leaver, who.marco, contacts);
    expect(answer).toEqual({ receiver: "Marco", passed: 3, ...passed });
    for (const contact of contacts) {
      expect(await assignee(contact)).toBe(who.marco.id);
      expect(await facts(contact)).toMatchObject([{ outcome: "succeeded", actor: who.sara.id }]);
    }
    for (const task of tasks) expect(await holderOf("activities", task)).toBe(who.marco.id);
  });

  it("leaves out a contact erased after the page was opened, and passes the others", async () => {
    const [gone, kept] = [await newContact(who.paolo), await newContact(who.paolo, "Kept")];
    const contacts = [gone, kept];
    const shown = async () =>
      (await group(who.sara, who.paolo, who.marco, contacts)).contacts.map(({ id }) => id);
    expect((await shown()).sort()).toEqual([...contacts].sort());
    await erase(gone);
    const answer = await giveAll(who.sara, who.paolo, who.marco, contacts);
    expect(answer).toMatchObject({ passed: 1, gone: 1 });
    expect(await assignee(gone)).toBe(who.paolo.id);
    expect(await assignee(kept)).toBe(who.marco.id);
    // The call itself, for a page that asked before the erasure.
    const late = handOverContact(business, COMPANY, who.sara, gone, {
      from: who.paolo.id,
      to: who.marco.id,
      reason: "given",
      batch: randomUUID(),
    });
    expect(await refused(late), "the call").toBe("denied");
  });

  it("keeps the notice of a group when one of its contacts is erased, and shows the group in the export", async () => {
    const giver = await newPerson("Ulisse", "sales", site.milano);
    const contacts: string[] = [];
    for (const name of ["Anna", "Bruno"]) contacts.push(await newContact(giver, name));
    const [alone, first, second] = [await newContact(giver), ...contacts] as [
      string,
      string,
      string,
    ];
    await giveAll(who.paolo, giver, who.paolo, contacts);
    await giveAll(who.paolo, giver, who.paolo, [alone]);
    const notices = (contact: string) =>
      sql("select kind,contacts from weft.notifications where recipient=$1 and subject_id=$2", [
        giver.id,
        contact,
      ]);
    expect(await notices(alone), "one contact").toEqual([{ kind: "contact_lost", contacts: 1 }]);
    const given = await personRights(business, COMPANY, who.paolo, second, "export");
    expect(given).toMatchObject({
      data: { holders: [{ taken: false, from: "Ulisse", to: "Paolo" }] },
    });
    for (const contact of [alone, first, second]) await erase(contact);
    expect(await notices(alone), "goes with its contact").toEqual([]);
    // It says how many contacts passed, and names none of them.
    expect(await groupNotices(giver)).toEqual([{ kind: "contact_lost", contacts: 2, stays: 0 }]);
    const [notice, ...others] = await bell(giver);
    expect(others).toEqual([]);
    expect(notice).toMatchObject({ contacts: 2, canOpen: false });
    expect((await group(who.paolo, who.paolo, null, contacts)).contacts).toEqual([]);
  });

  it("tells each person once for the whole group, and opens none of the contacts", async () => {
    const receiver = await newPerson("Piero", "sales", site.milano);
    const giver = await newPerson("Quinto", "sales", site.milano);
    const contacts: string[] = [];
    for (const name of ["Anna", "Bruno", "Carlo"]) contacts.push(await newContact(giver, name));
    const third = await newContact(giver, "Third");
    const secret = await activity(contacts[1] as string, "task", giver, "1 day");
    for (const id of [contacts[1] as string, third]) await restrict(secret, id);
    await giveAll(who.sara, giver, receiver, contacts);
    const [received, ...others] = await bell(receiver);
    expect(others, "one notice").toEqual([]);
    expect(received, "count").toMatchObject({
      kind: "contact_received",
      contacts: 3,
      actorName: "Sara",
    });
    expect(received, "opens").toMatchObject({ canOpen: false });
    expect(await openNotification(business, COMPANY, receiver, received?.id)).toBeNull();
    expect(await groupNotices(giver), "lost").toEqual([
      { kind: "contact_lost", contacts: 3, stays: 1 },
    ]);
    // A second group, and a word on one of the contacts, leave the notice as it is.
    await giveAll(who.sara, receiver, giver, contacts.slice(0, 2));
    for (const contact of contacts.slice(0, 2)) await give(giver, contact, giver, receiver);
    expect(await groupNotices(receiver), "kept").toEqual([
      { kind: "contact_received", contacts: 3, stays: 0 },
      { kind: "contact_lost", contacts: 2, stays: 0 },
    ]);
    await sql("set session_replication_role=replica");
    await sql("update weft.contacts set erased_at=now() where id=any($1)", [contacts]);
    await sql("reset session_replication_role");
    expect(
      (await bell(receiver)).map((row) => "contacts" in row && row.contacts),
      "visible",
    ).toEqual([2, 3]);
  });

  it("lets only the owner and the person responsible give them", async () => {
    const [anna, rosa] = [
      await newContact(who.giulia),
      await newContact(who.nadia, "Rosa", site.torino),
    ];
    for (const person of [who.giulia, who.marco, who.carla]) {
      const { contacts, people } = await group(person, who.giulia, who.marco, [anna]);
      expect([contacts, people], "offer").toEqual([[], []]);
      expect(await giveAll(person, who.giulia, who.marco, [anna])).toMatchObject({
        ...none,
        gone: 1,
      });
    }
    // The person in charge gives one contact, but never as a group.
    const alone = handOverContact(business, COMPANY, who.giulia, anna, {
      from: who.giulia.id,
      to: who.marco.id,
      reason: "given",
      batch: randomUUID(),
    });
    expect(await refused(alone), "responsible").toBe("denied");
    expect(await assignee(anna)).toBe(who.giulia.id);
    // The manager of one branch says nothing of another.
    const other = await giveAll(who.sara, who.nadia, who.paolo, [rosa]);
    expect(other, "branch").toMatchObject({ ...none, gone: 1 });
    expect(await giveAll(who.paolo, who.nadia, who.paolo, [rosa])).toMatchObject({ passed: 1 });
  });

  it("leaves those that cannot pass, says why, and passes the others", async () => {
    const names = ["Moved", "Case", "Passes", "Request", "Merged"];
    const [moved, held, passes, request, merged] = (await Promise.all(
      names.map((name) => newContact(who.giulia, name)),
    )) as [string, string, string, string, string];
    const all = [moved, held, passes, request, merged];
    await afterSales(held, "assigned", who.giulia, site.torino);
    await rightsRequest(request);
    const [quote, stops] = [await quoteLinks(passes, who.giulia), ["quotes"]];
    const people = await group(who.sara, who.giulia, null, [request, passes]);
    expect(
      people.people.map(({ id }) => id),
      "request",
    ).toContain(who.marco.id);
    // Both changed while the page was open.
    await give(who.giulia, moved, who.giulia, who.luca);
    await mergeContacts(business, COMPANY, who.paolo, held, merged);
    const seen = await group(who.sara, who.giulia, who.marco, all);
    expect(seen.contacts, "offer").toEqual([
      { id: held, name: "Case", stops: [], family: null },
      { id: moved, name: "Moved", why: "passed", holder: "Luca" },
      { id: passes, name: "Passes", stops, family: null },
      { id: request, name: "Request", why: "receiver" },
    ]);
    expect(await giveAll(who.sara, who.giulia, who.marco, all), "result").toMatchObject({
      passed: 1,
      stayed: [
        { name: "Case", why: "stays" },
        { name: "Moved", why: "passed", holder: "Luca" },
        { name: "Request", why: "receiver" },
      ],
      gone: 1,
    });
    expect(await quote()).toMatchObject({ link: false });
    expect(await assignee(passes)).toBe(who.marco.id);
    expect(await assignee(moved)).toBe(who.luca.id);
    for (const id of [held, request]) expect(await assignee(id)).toBe(who.giulia.id);
  });

  it("names a contact only to a person who reads its name", async () => {
    const anna = await newContact(who.giulia, "Unmistakable Name");
    const person = await blindGiver("Remo");
    const seen = await group(person, who.giulia, who.nadia, [anna]);
    expect(seen.contacts, "name").toEqual([{ id: anna, name: null, why: "receiver" }]);
    expect((await group(person, who.giulia, null, [anna])).people, "people").toEqual([]);
  });

  it("refuses a colleague who is not active or works in another branch", async () => {
    const anna = await newContact(who.giulia);
    const away = await newPerson("Tullio", "sales", site.milano);
    await deactivatePerson(business, COMPANY, who.paolo, away.id);
    for (const person of [away, who.nadia, who.carla]) {
      const answer = await giveAll(who.paolo, who.giulia, person, [anna]);
      expect(answer).toMatchObject({ passed: 0, stayed: [{ name: "Anna", why: "receiver" }] });
    }
    expect(await assignee(anna)).toBe(who.giulia.id);
  });

  it("passes two relatives of the group together, and leaves out one of somebody else", async () => {
    const relatives = async () => {
      const [anna, bruno] = [
        await newContact(who.giulia, "Anna"),
        await newContact(who.giulia, "Bruno"),
      ];
      await relate(who.paolo, anna, bruno, "family");
      const both = await activity(anna, "task", who.giulia, "1 day");
      for (const id of [anna, bruno]) await restrict(both, id);
      return [anna, bruno, both] as const;
    };
    const [anna, bruno, both] = await relatives();
    const answer = await giveAll(who.sara, who.giulia, who.marco, [anna, bruno]);
    expect(answer).toMatchObject({ passed: 2, ...passed });
    expect((await placeOf(both))?.names, "together").toHaveLength(2);
    expect(await holderOf("activities", both)).toBe(who.marco.id);
    // Not chosen, or no longer of the colleague: it stays, and does not stop the other.
    const [carla, dino] = await relatives();
    expect(await giveAll(who.sara, who.giulia, who.marco, [carla])).toMatchObject({ passed: 1 });
    expect(await assignee(dino)).toBe(who.giulia.id);
    const [elsa, fino] = await relatives();
    await give(who.giulia, fino, who.giulia, who.luca);
    expect(await giveAll(who.sara, who.giulia, who.marco, [elsa, fino])).toMatchObject({
      passed: 1,
      stayed: [{ why: "passed", holder: "Luca" }],
    });
    expect(await assignee(fino)).toBe(who.luca.id);
  });

  it("lets the person responsible give their own contacts without notifying themselves", async () => {
    const receiver = await newPerson("Valerio", "sales", site.milano);
    const contacts: string[] = [];
    const tasks: string[] = [];
    for (const name of ["Proprio A", "Proprio B"]) {
      const contact = await newContact(who.paolo, name);
      contacts.push(contact);
      tasks.push(await activity(contact, "task", who.paolo, "1 day"));
    }
    const offered = await group(who.paolo, who.paolo, null, contacts);
    expect(offered).toMatchObject({ person: "Paolo", receiver: null, contacts: [] });
    expect(offered.people.map(({ id }) => id)).not.toContain(who.paolo.id);
    expect(offered.people.map(({ id }) => id)).toContain(receiver.id);

    const answer = await giveAll(who.paolo, who.paolo, receiver, contacts);
    expect(answer).toEqual({ receiver: "Valerio", passed: 2, ...passed });
    for (const contact of contacts) expect(await assignee(contact)).toBe(receiver.id);
    for (const task of tasks) expect(await holderOf("activities", task)).toBe(receiver.id);

    const [received, ...others] = await bell(receiver);
    expect(others, "one notice").toEqual([]);
    expect(received, "count").toMatchObject({
      kind: "contact_received",
      contacts: 2,
      actorName: "Paolo",
    });
    expect(
      await sql(
        "select kind,contacts from weft.notifications where recipient=$1 and kind='contact_lost' and subject_id=any($2)",
        [who.paolo.id, contacts],
      ),
      "no self notice",
    ).toEqual([]);
  });

  it("lets one of two people win each contact, and tells the other who has it", async () => {
    const contacts = [await newContact(who.giulia), await newContact(who.giulia)];
    const answers: GroupResult[] = [];
    const run = (actor: WebActor, to: WebActor) => async () => {
      answers.push(await giveAll(actor, who.giulia, to, contacts));
    };
    await queued([run(who.sara, who.marco), run(who.paolo, who.luca)]);
    expect(answers.reduce((sum, { passed }) => sum + passed, 0)).toBe(2);
    for (const { receiver, stayed } of answers)
      for (const contact of stayed)
        expect(contact).toMatchObject({
          why: "passed",
          holder: receiver === "Marco" ? "Luca" : "Marco",
        });
    for (const contact of contacts)
      expect((await facts(contact)).filter(({ outcome }) => outcome === "succeeded")).toHaveLength(
        1,
      );
  });

  it("changes nothing more when the session ends while the call waits", async () => {
    const contacts = [await newContact(who.giulia), await newContact(who.giulia)];
    let answer: GroupResult | undefined;
    const run = async () => {
      answer = await giveAll(who.sara, who.giulia, who.marco, contacts);
    };
    await queued([run], (client) =>
      client.query("delete from weft_auth.sessions where user_id=$1", [who.sara.id]),
    );
    who.sara = await signedIn(who.sara.id);
    expect(answer).toMatchObject({ ...none, gone: 2 });
    for (const contact of contacts) expect(await assignee(contact)).toBe(who.giulia.id);
  });

  it("takes a hundred contacts at most", async () => {
    const ids = (length: number) => Array.from({ length }, () => randomUUID());
    expect((await group(who.sara, who.giulia, who.marco, ids(100))).contacts).toEqual([]);
    const many = group(who.sara, who.giulia, who.marco, ids(101)).then(
      () => "done",
      (error: { code?: string }) => error.code,
    );
    expect(await many, "limit").toBe("22023");
  });
});

describe("the proposal of an assistant", () => {
  it("gives one contact alone, to a colleague, and only what its person reads", async () => {
    await sql(`create function weft.sample_plan(uuid,jsonb) returns jsonb language sql security definer
      set search_path='' as $$select weft.review_plan('core.contact.handed_over',$1,$2,null)$$;
      grant execute on function weft.sample_plan(uuid,jsonb) to ${BUSINESS_ROLE}`);
    const anna = await newContact(who.giulia);
    const plan = (person: WebActor, input: object, contact = anna) =>
      asViewer(business, COMPANY, person, async (client) => {
        const all = { from: who.giulia.id, to: who.marco.id, reason: "given", ...input };
        const { rows } = await client.query("select weft.sample_plan($1,$2) as plan", [
          contact,
          all,
        ]);
        return rows[0].plan.snapshot.view.handover;
      });
    const answer = (person: WebActor, input: object, contact?: string) =>
      plan(person, input, contact).catch((error: { code?: string }) => error.code);
    await quoteLinks(anna, who.giulia);
    expect(await answer(who.giulia, {})).toEqual({
      from: "Giulia",
      to: "Marco",
      stops: ["quotes"],
    });
    expect(await answer(who.sara, { to: who.sara.id }), "own person").toBe("42501");
    expect(await answer(who.giulia, { from: who.luca.id }), "exact").toBe("42501");
    expect(await answer(who.giulia, { reason: "taken" }), "exact").toBe("42501");
    expect(await answer(who.giulia, { family: [] }), "exact").toBe("42501");
    expect(await answer(who.giulia, { batch: randomUUID() }), "exact").toBe("42501");
    expect(await answer(who.giulia, { to: who.nadia.id }), "receiver").toBe("42501");
    expect(await answer(who.marco, { to: who.luca.id })).toBe("42501");
    // May give the contact, but not read what the review would show.
    expect(await answer(await blindGiver("Tina"), {}), "reader").toBe("42501");
    // Erased between the reading of the assistant and its proposal, or before the confirmation.
    const gone = await newContact(who.paolo);
    const mine = { from: who.paolo.id };
    expect(await answer(who.paolo, mine, gone)).toMatchObject({ from: "Paolo", to: "Marco" });
    await erase(gone);
    expect(await answer(who.paolo, mine, gone), "erased").toBe("42501");
  });
});

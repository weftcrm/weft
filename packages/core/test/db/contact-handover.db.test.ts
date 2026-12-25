// SPDX-License-Identifier: AGPL-3.0-only

// Handing a contact to a colleague against a real database (migration 0144):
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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  ActionDeniedError,
  addContactActivity,
  addContactNote,
  attachContactFile,
  BUSINESS_ROLE,
  ContactInputError,
  changeContactTask,
  createContact,
  createContactFileCapability,
  createOwner,
  createPerson,
  createQuote,
  createSite,
  deactivatePerson,
  handOverContact,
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
  readConversationThread,
  readNotifications,
  readRecordHistory,
  readRoles,
  sendConversationReply,
  sendConversationReplyAgain,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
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
    await sql(
      "insert into weft.person_rights(company_id,ordinal,operation,subject_id) select $1,coalesce(max(ordinal),0)+1,1,$2 from weft.person_rights where company_id=$1",
      [COMPANY, anna],
    );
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

  it("knows one reason only until a contact can be taken", async () => {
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
    const erase = (contact: string) => async () => {
      const done = await personRights(business, COMPANY, who.paolo, contact, "erase");
      if (!done) throw new ContactInputError("contact");
    };
    const gone = await newContact(who.paolo);
    expect(
      await inOrder(erase(gone), () => give(who.sara, gone, who.paolo, who.marco)),
      "erased first",
    ).toEqual(["done", "denied"]);
    expect(await assignee(gone)).toBe(who.paolo.id);
    const kept = await newContact(who.paolo, "Kept");
    expect(
      await inOrder(() => give(who.sara, kept, who.paolo, who.marco), erase(kept)),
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

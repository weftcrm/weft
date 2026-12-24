// SPDX-License-Identifier: AGPL-3.0-only

// Handing a contact to a colleague against a real database (migration 0136):
// who may give and who may receive, every row that moves or stops with it, the
// two notices, the trace and its undo, the relatives that pass together, and
// two people who hand over the same contact at one moment.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ActionDeniedError,
  addContactActivity,
  addContactNote,
  BUSINESS_ROLE,
  ContactInputError,
  changeContactTask,
  createContact,
  createOwner,
  createPerson,
  createQuote,
  createSite,
  deactivatePerson,
  handOverContact,
  issueInstallCode,
  mergeContacts,
  openNotification,
  RUNTIME_ROLE,
  readContact,
  readContactActivities,
  readContactHandover,
  readContactHolder,
  readNotifications,
  readRecordHistory,
  readRoles,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  unmergeContacts,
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
const refused = (action: Promise<unknown>) =>
  action.then(
    () => "done",
    (error: unknown) =>
      error instanceof ContactInputError
        ? error.problem
        : error instanceof ActionDeniedError
          ? "denied"
          : String((error as { cause?: { code?: string } }).cause?.code ?? error),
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
    await expect
      .poll(async () => {
        const [row] = await sql<{ n: number }>(
          "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
        );
        return row?.n ?? 0;
      })
      .toBeGreaterThanOrEqual(calls.length);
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
      "insert into weft.conversation_queues(company_id,channel_id,site_id,operators) values($1,$2,$3,$4)",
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
       ($1,$2,'com.example.archive','{"id":"com.example.archive"}','enabled'),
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
    const add = async (state: string, person: WebActor, at = site.milano) =>
      (
        await sql<{ id: string }>(
          `insert into weft.after_sales(company_id,contact_id,site_id,kind,detail,state,history,assignee,appointment)
           values($1,$2,$3,'ticket','Sample',$4,'[]',$5,now()) returning id`,
          [COMPANY, anna, at, state, person.id],
        )
      )[0]?.id as string;
    const assigned = await add("assigned", who.giulia);
    const scheduled = await add("scheduled", who.giulia);
    const resolved = await add("resolved", who.giulia);
    const colleague = await add("assigned", who.sara);
    const elsewhere = await add("assigned", who.giulia, site.torino);
    await give(who.sara, anna, who.giulia, who.marco);
    expect(await holderOf("after_sales", assigned), "assigned case").toBe(who.marco.id);
    expect(await holderOf("after_sales", scheduled)).toBe(who.marco.id);
    expect(await holderOf("after_sales", resolved), "closed case").toBe(who.giulia.id);
    expect(await holderOf("after_sales", colleague), "colleague case").toBe(who.sara.id);
    expect(await holderOf("after_sales", elsewhere), "other branch").toBe(who.giulia.id);
    const [row] = await sql("select history from weft.after_sales where id=$1", [assigned]);
    expect(row?.history).toMatchObject([
      { state: "assigned", author: who.sara.id, assignee: who.marco.id, reason: null },
    ]);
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

describe("the family", () => {
  it("offers the relatives the person can give, and passes them all or none", async () => {
    const [anna, bruno, friend, away] = [
      await newContact(who.giulia, "Anna"),
      await newContact(who.giulia, "Bruno"),
      await newContact(who.giulia, "Friend"),
      await newContact(who.paolo, "Away", site.torino),
    ];
    await relate(who.giulia, anna, bruno, "family");
    await relate(who.giulia, anna, friend, "related");
    await relate(who.paolo, anna, away, "family");
    const view = await readContactHandover(business, COMPANY, who.paolo, anna, who.marco.id);
    expect(view?.family, "offered").toEqual([
      { id: bruno, name: "Bruno", from: who.giulia.id, stops: [] },
    ]);
    // Bruno passed to Luca since the page was drawn: Anna stays too.
    await give(who.giulia, bruno, who.giulia, who.luca);
    const family = [{ id: bruno, from: who.giulia.id }];
    expect(await refused(give(who.paolo, anna, who.giulia, who.marco, family)), "stale").toBe(
      "passed",
    );
    expect(await assignee(anna), "all or none").toBe(who.giulia.id);
    await give(who.paolo, anna, who.giulia, who.marco, [{ id: bruno, from: who.luca.id }]);
    expect(await assignee(anna)).toBe(who.marco.id);
    expect(await assignee(bruno)).toBe(who.marco.id);
    expect((await facts(bruno)).filter(({ outcome }) => outcome === "succeeded")).toHaveLength(2);
  });

  it("refuses a relative the person cannot give", async () => {
    const anna = await newContact(who.giulia);
    const luca = await newContact(who.luca, "Not hers");
    const family = [{ id: luca, from: who.luca.id }];
    expect(await refused(give(who.giulia, anna, who.giulia, who.marco, family))).toBe("denied");
    expect(await assignee(anna)).toBe(who.giulia.id);
    expect(await assignee(luca)).toBe(who.luca.id);
  });
});

describe("what the page may show", () => {
  it("offers a relative only to a person who reads its name and may give it", async () => {
    const anna = await newContact(who.giulia, "Anna");
    const hers = await newContact(who.giulia, "Hers");
    const lucas = await newContact(who.luca, "Not hers");
    await relate(who.paolo, anna, hers, "family");
    await relate(who.paolo, anna, lucas, "family");
    await setPersonRoles(business, COMPANY, who.paolo, who.giulia.id, [
      roles.sales as string,
      roles.read_only as string,
    ]);
    const family = async () =>
      (await readContactHandover(business, COMPANY, who.giulia, anna, who.sara.id))?.family.map(
        ({ name }) => name,
      );
    try {
      expect(await reads(who.giulia, lucas)).toBe(true);
      expect(await family(), "right").toEqual(["Hers"]);
    } finally {
      await setPersonRoles(business, COMPANY, who.paolo, who.giulia.id, [roles.sales as string]);
    }
    const names = (change: string) =>
      sql(
        `update weft.role_grants set fields=${change} where role_id=$1 and resource='contact' and operation='read'`,
        [roles.sales],
      );
    await names("array_remove(fields,'name')");
    try {
      expect(await family(), "name").toEqual([]);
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
});

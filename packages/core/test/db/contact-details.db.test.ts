// SPDX-License-Identifier: AGPL-3.0-only

// Correcting the data of a contact against a real database (migration 0159): who may change which
// field, two people who save at one moment, the undo, and everything that a changed or removed
// number or address stops, closes or keeps.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import { linkMail } from "../../src/conversation-mail.ts";
import {
  ActionDeniedError,
  addSmsOpposition,
  BUSINESS_ROLE,
  type ContactDetailChange,
  type ContactDetailField,
  ContactInputError,
  changeContactDetails,
  changeContactPhone,
  createContact,
  createOwner,
  createPerson,
  createSite,
  handOverContact,
  installOfficialPlugin,
  issueInstallCode,
  MIGRATOR_ROLE,
  mergeContacts,
  personRights,
  RUNTIME_ROLE,
  readContact,
  readContactDetailsOpen,
  readConversationStart,
  readConversationState,
  readConversationThread,
  readRecordHistory,
  readRoles,
  saveSmsSettings,
  saveSmsTemplate,
  sendConversationReply,
  sendSmsServiceNotice,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  startConversation,
  undoHistory,
  whatsappManage,
  withCompany,
} from "../../src/index.ts";
import { applyRefused, currentRefused } from "../../src/recovery-state.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { DETAILS_MUTANTS } from "./contact-details.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
const COMPANY = randomUUID();
const PLUGIN = randomUUID();
let milano = "";
const roles: Record<string, string> = {};
/** Paolo owns; Giulia and Marco sell in Milano; Carla only reads there. */
const who = {} as Record<"paolo" | "giulia" | "marco" | "carla", WebActor>;
const hash = async () => "hash-of-a-fixture-password";
const signedIn = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(database, id) },
});
async function newPerson(name: string, role: string): Promise<WebActor> {
  const email = `${name.toLowerCase()}@example.test`;
  const id = await createPerson(business, COMPANY, who.paolo, { name, email }, hash);
  await setPersonRoles(business, COMPANY, who.paolo, id, [roles[role] as string]);
  await setPersonSites(business, COMPANY, who.paolo, id, [milano]);
  return signedIn(id);
}
const sql = async <Row extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await admin.query<Row>(text, values)).rows;
const count = async (table: string, where: string, values: unknown[]) =>
  (await sql<{ n: number }>(`select count(*)::int n from weft.${table} where ${where}`, values))[0]
    ?.n;
/** Rows as a restore writes them, without the call of a person. */
async function written<T>(during: () => Promise<T>): Promise<T> {
  await sql("set session_replication_role=replica");
  try {
    return await during();
  } finally {
    await sql("reset session_replication_role");
  }
}

let last = 0;
const phoneOf = () => `+39 333 ${String(1_000_000 + ++last)}`;
const mailOf = () => `anna${++last}@example.test`;
const digits = (phone: string) => phone.replace(/\D/g, "");
const newContact = (
  more: { phone?: string; email?: string; kind?: "person" | "company" } = {},
  person: WebActor = who.giulia,
) =>
  createContact(business, COMPANY, person, {
    kind: "person",
    name: "Anna",
    siteId: milano,
    ...more,
  });
const read = async (contact: string, person: WebActor = who.giulia) => {
  const found = await readContact(business, COMPANY, person, contact);
  if (found === null) throw new Error("the contact is not readable");
  return found;
};
const values = async (contact: string, kind: "email" | "phone") =>
  (await read(contact, who.paolo)).channels
    .filter((item) => item.kind === kind)
    .map((item) => item.value);
/** The change of one field from what the page shows now. */
async function change(
  contact: string,
  field: ContactDetailField,
  to: string | null,
  at = 0,
): Promise<ContactDetailChange> {
  const now = await read(contact, who.paolo);
  if (field !== "email" && field !== "phone") return { field, from: now[field], to };
  const channel = now.channels.filter((item) => item.kind === field)[at];
  if (channel === undefined) throw new Error("no such channel");
  return { field, id: channel.id, from: channel.value, to };
}
const save = (contact: string, changes: ContactDetailChange[], person: WebActor = who.giulia) =>
  changeContactDetails(business, COMPANY, person, contact, changes);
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
const history = async (contact: string, person: WebActor = who.giulia) =>
  (await readRecordHistory(business, COMPANY, person, "contact", contact))?.rows.filter(
    (row) => row.action === "core.contact.details_changed",
  ) ?? [];
const undo = async (contact: string, person: WebActor = who.giulia) => {
  const [row] = await history(contact, person);
  return refused(
    undoHistory(business, COMPANY, person, "contact", contact, row?.id ?? randomUUID()),
  );
};

/** Two calls, the second behind the first: both wait for the team lock before either writes. */
async function inOrder(first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const holder = await database.connect("admin");
  const waiting = async () =>
    (
      await sql<{ n: number }>(
        "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
      )
    )[0]?.n;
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
async function without<T>(
  role: string,
  operation: string,
  field: string,
  during: () => Promise<T>,
) {
  const set = (fields: string) =>
    sql(
      `update weft.role_grants set fields=${fields} where role_id=$1 and resource='contact' and operation=$2`,
      [roles[role], operation],
    );
  await set(`array_remove(fields,'${field}')`);
  try {
    return await during();
  } finally {
    await set(`fields||'{${field}}'`);
  }
}

/** A WhatsApp conversation of the contact with `phone`, inside its answer window. */
async function chat(contact: string, phone: string) {
  const channel = randomUUID();
  const line = `l${channel.replaceAll("-", "").slice(0, 12)}`;
  const account = String(700_000 + ++last);
  await sql(
    "insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values($1,$2,'whatsapp_business',$3,'Line',$4)",
    [COMPANY, channel, line, who.paolo.id],
  );
  await sql(
    "insert into weft.conversation_queues(company_id,channel_id,site_id,operators,delegated,purpose) values($1,$2,$3,$4,true,'archive')",
    [COMPANY, channel, milano, [who.giulia.id]],
  );
  await sql(
    "insert into weft.wa_lines(company_id,channel_id,account,phone_id) values($1,$2,$3,$3)",
    [COMPANY, channel, account],
  );
  await whatsappManage(
    { business, companyId: COMPANY, actor: who.paolo },
    "save",
    {
      account,
      line: account,
      site: milano,
      operators: [who.giulia.id],
      delegated: true,
      purpose: "archive",
    },
    { app: randomUUID(), verify: randomUUID(), token: randomUUID() },
  );
  const id = randomUUID();
  await sql(
    `insert into weft.conversation_threads(company_id,id,channel_id,contact_id,received_by,wa_peer,peer_phone,wa_last)
     values($1,$2,$3,$4,$5,$6,$7,now())`,
    [COMPANY, id, channel, contact, who.giulia.id, `p:${digits(phone)}`, digits(phone)],
  );
  return { id, channel, line, account };
}
/** Answers in the conversation: "sent", or why nothing left. */
async function answer(thread: string) {
  const provider = vi.fn(async () => Response.json({ messages: [{ id: `wamid.${++last}` }] }));
  const sent = await sendConversationReply(business, COMPANY, who.giulia, {
    threadId: thread,
    body: "See you on Monday",
    clientKey: randomUUID(),
    whatsappTransport: provider,
  }).then(
    (result) => result.deliveryStatus,
    () => "refused",
  );
  return provider.mock.calls.length === 0 ? "nothing left" : sent;
}
/** The consent of a contact to be written to first on the lines of the suite. */
async function consentToMessages(contact: string) {
  for (const resource of ["wa.proof", "wa.state"])
    await sql(
      `with r as (insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
         select company_id,id,$2,$2||'-'||$3::text,'evidence',$4 from weft.plugins
           where company_id=$1 and plugin_id='com.weft.conversations' returning id)
       insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         select $1,'plugin',r.id,$3::uuid,'whatsapp','uncertain',true from r`,
      [
        COMPANY,
        resource,
        contact,
        { use: "archive", withdrawn: false, proof: `wa.proof-${contact}` },
      ],
    );
}
/** What the page of Conversations offers for writing first on one line. */
const offer = async (contact: string, line: { channel: string }) =>
  (await readConversationStart(business, COMPANY, who.giulia, contact))?.channels.find(
    (one) => one.channelId === line.channel,
  );
const begin = (contact: string, line: { channel: string }) =>
  startConversation(business, COMPANY, who.giulia, {
    contactId: contact,
    channelId: line.channel,
  }).catch((error) => error.code as string);
const about = (thread: string, person = who.giulia) =>
  readConversationState(business, COMPANY, person, thread);
/** Sends an approved template in the conversation: the numbers that the provider got. */
async function first(thread: string) {
  const to: string[] = [];
  await sendConversationReply(business, COMPANY, who.giulia, {
    threadId: thread,
    body: "hello",
    clientKey: randomUUID(),
    approvedTemplate: { name: "hello", language: "it" },
    whatsappTransport: async (url, options) => {
      if (String(url).includes("message_templates"))
        return Response.json({ data: [{ name: "hello", language: "it", status: "APPROVED" }] });
      to.push(JSON.parse(String(options?.body)).to);
      return Response.json({ messages: [{ id: `wamid.${++last}` }] });
    },
  }).catch((error) => {
    // The gate of the database refuses, and nothing else may hide here.
    if (error.code !== "42501") throw error;
  });
  return to;
}
const opposeWhatsapp = (phone: string, how: "manual" | "stopped", changed = 1) =>
  sql(
    `insert into weft.wa_oppositions(company_id,identity_key,${how},changed) values($1,weft.wa_key($1,$2),true,$3)`,
    [COMPANY, `p:${digits(phone)}`, changed],
  );

/** An email conversation of the contact with `address`, in the mailbox of Paolo. */
async function letters(contact: string, address: string) {
  const channel = randomUUID();
  const line = `m${channel.replaceAll("-", "").slice(0, 12)}`;
  const box = `${line}@example.test`;
  await sql(
    "insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values($1,$2,'email',$3,'Box',$4)",
    [COMPANY, channel, line, who.paolo.id],
  );
  await sql(
    "insert into weft.mailboxes(company_id,channel_id,address,operator_id,site_id,delegated,consent_purpose) values($1,$2,$3,$4,$5,true,'archive')",
    [COMPANY, channel, box, who.paolo.id, milano],
  );
  const arrive = async (id: string, parents: string[] = []) => {
    const mail = {
      kind: "message",
      to: box,
      from: address,
      id,
      parents,
      authenticated: true,
      subject: "Question",
      body: "Hello",
      attachments: [],
    };
    const [row] = await sql<{ taken: boolean }>("select weft.mail_deliver($1) taken", [mail]);
    return row?.taken;
  };
  expect(await arrive(`<${channel}@example.test>`)).toBe(true);
  const [row] = await sql<{ id: string }>(
    "select id from weft.conversation_threads where channel_id=$1",
    [channel],
  );
  const thread = row?.id as string;
  await linkMail({ business, companyId: COMPANY, actor: who.paolo }, thread, contact);
  const allowed = async () =>
    (
      await sql<{ ok: boolean }>(
        "select weft.mail_allowed($1,t) ok from weft.conversation_threads t where id=$2",
        [who.paolo.id, thread],
      )
    )[0]?.ok;
  return { thread, channel, line, arrive, first: `<${channel}@example.test>`, allowed };
}

async function sequence(
  contact: string,
  on: { id: string; line: string },
  kind: string,
  author = who.giulia,
) {
  const [row] = await sql<{ id: string }>(
    `with s as (insert into weft.conversation_sequences(company_id,slug,name,trigger_kind,channel_kind,line_key,steps,created_by,updated_by)
       values($1,'s'||substr(md5(random()::text),1,12),'Sample','manual',$4,$5,'[{"order":1,"delay_hours":1,"body":"Hello","variants":[]}]',$3,$3) returning id)
     insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,author_id,thread_id,channel_kind,line_key,step_snapshot,name_snapshot,next_due_at)
     select $1,s.id,$2,$3,$6,$4,$5,'[{"order":1,"delay_hours":1,"body":"Hello","variants":[]}]','Sample',now()+interval '1 day' from s returning id`,
    [COMPANY, contact, author.id, kind, on.line, on.id],
  );
  // The check that every step makes before it sends.
  return async () =>
    (
      await sql<{ ok: boolean }>(
        `select weft.conversation_matches_thread(e.author_id,e.contact_id,e.thread_id,e.channel_kind,e.line_key) ok
         from weft.conversation_sequence_enrollments e where e.id=$1`,
        [row?.id],
      )
    )[0]?.ok;
}

const consentRequest = (subject: string, channel: string, responder = subject) =>
  sql(
    `insert into weft.consent_requests(company_id,plugin,purpose,subject,token_hash,operator,site,responder,role,channel,card_hash,previous,expires_at,shown_variant)
     values($1,$2,'archive',$3::uuid,sha256(gen_random_uuid()::text::bytea),$4,$5,$6,'self',$7,sha256('k'),'none',now()+interval '1 hour','self')`,
    [COMPANY, PLUGIN, subject, who.giulia.id, milano, responder, channel],
  );
const requests = (contact: string) => count("consent_requests", "subject=$1", [contact]);
/** A personal document of the contact with an open link. */
/** An open request of signature, sent to the phone number of the contact. */
const signature = (contact: string) =>
  written(() =>
    sql(
      `insert into weft.quote_signing_requests(company_id,id,quote_id,revision,number,document,document_digest,locale,consent_text,
         text_digest,signer_id,signer_name,adult_confirmed_by,channel_id,phone_key,phone_country,phone_last4,salesperson,token_hash,expires_at)
       select $1,gen_random_uuid(),gen_random_uuid(),1,'1','{}',sha256('d'),'en','text',sha256('t'),$2,'Anna',$3,
         coalesce((select id from weft.contact_channels where contact_id=$2 and kind='phone'),gen_random_uuid()),
         sha256('p'),'IT','0001',$3,sha256(gen_random_uuid()::text::bytea),now()+interval '1 hour'`,
      [COMPANY, contact, who.giulia.id],
    ),
  );

async function document(contact: string) {
  const id = randomUUID();
  await written(async () => {
    await sql(
      `insert into weft.personal_documents(company_id,id,installation,contact,template,document,title,version,purpose,lang,content,person)
       values($1,$2,$3,$4,gen_random_uuid(),'sheet','{}','1','archive','en','x',$5)`,
      [COMPANY, id, PLUGIN, contact, who.giulia.id],
    );
    await sql(
      "insert into weft.personal_document_links(company_id,document,digest) values($1,$2::uuid,sha256($2::text::bytea))",
      [COMPANY, id],
    );
  });
  return () => count("personal_document_links", "document=$1", [id]);
}
const askErasure = (contact: string) =>
  sql(
    "insert into weft.person_rights(company_id,ordinal,operation,subject_id) select $1,coalesce(max(ordinal),0)+1,1,$2 from weft.person_rights where company_id=$1",
    [COMPANY, contact],
  );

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
  milano = await createSite(business, COMPANY, who.paolo, "Milano");
  await setPersonSites(business, COMPANY, who.paolo, who.paolo.id, [milano]);
  for (const role of await readRoles(business, COMPANY, who.paolo))
    if (role.readyKey !== null) roles[role.readyKey] = role.id;
  who.giulia = await newPerson("Giulia", "sales");
  who.marco = await newPerson("Marco", "sales");
  who.carla = await newPerson("Carla", "read_only");
  await sql(
    `insert into weft.plugins(company_id,id,plugin_id,manifest,state) values
       ($1,$2,'com.example.archive','{"id":"com.example.archive","data":{"grants":[{"resource":"core.contact","op":"read","fields":["name"]}]}}','enabled'),
       ($1,gen_random_uuid(),'com.weft.conversations','{"id":"com.weft.conversations","publisher":"weft","providesCapabilities":{"conversations.channel":"1"},
         "data":{"consentEvidence":{"state":"wa.state","proof":"wa.proof","purposes":["archive"],"fields":{"purpose":"use","proofRef":"proof","revoked":"withdrawn"}}}}','enabled'),
       ($1,gen_random_uuid(),'com.weft.email','{"id":"com.weft.email","publisher":"weft"}','enabled'),
       ($1,gen_random_uuid(),'com.weft.whatsapp-business','{"id":"com.weft.whatsapp-business","publisher":"weft"}','enabled')`,
    [COMPANY, PLUGIN],
  );
  // Rows written here pass the same triggers as those of the company.
  await sql("select set_config('weft.company_id',$1,false)", [COMPANY]);
  await applyMutant(admin, DETAILS_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.drop();
});

describe("one save", () => {
  it("corrects every field together, shows both values and takes all of it back", async () => {
    const [phone, second, email] = [phoneOf(), phoneOf(), mailOf()];
    const anna = await newContact({ phone, email });
    const before = await read(anna);
    await save(anna, [
      await change(anna, "name", " Anna   Rossi "),
      await change(anna, "source", "referral"),
      await change(anna, "address", "Via Verdi 1, Milano"),
      await change(anna, "phone", null),
      { field: "phone", from: null, to: second },
      await change(anna, "email", "Anna.Rossi@Example.test"),
    ]);
    expect(await read(anna)).toMatchObject({
      name: "Anna Rossi",
      source: "referral",
      address: "Via Verdi 1, Milano",
    });
    expect(await values(anna, "phone")).toEqual([second]);
    expect(await values(anna, "email")).toEqual(["anna.rossi@example.test"]);
    const [row, ...others] = await history(anna);
    expect(others, "one entry").toEqual([]);
    expect(row).toMatchObject({ actorName: "Giulia", canUndo: true });
    expect(row?.details).toEqual([
      { field: "name", from: "Anna", to: "Anna Rossi" },
      { field: "source", from: null, to: "referral" },
      { field: "address", from: null, to: "Via Verdi 1, Milano" },
      { field: "phone", from: phone, to: null },
      { field: "phone", from: null, to: second },
      { field: "email", from: email, to: "anna.rossi@example.test" },
    ]);
    const [kept] = await sql<{ days: number }>(
      "select round(extract(epoch from a.expires_at-f.occurred_at)/86400)::int days from weft.audit_content a join weft.audit_facts f on f.id=a.fact_id where f.id=$1",
      [row?.id],
    );
    expect(kept?.days).toBe(365);
    expect(await undo(anna)).toBe("done");
    expect(await read(anna), "undone").toEqual(before);
  });

  it("does not take back a save when one of its fields changed after it", async () => {
    const anna = await newContact({ phone: phoneOf() });
    await save(anna, [
      await change(anna, "name", "Anna Rossi"),
      await change(anna, "address", "Via Verdi 1"),
    ]);
    const [first] = await history(anna);
    await save(anna, [await change(anna, "address", "Via Verdi 2")]);
    const rows = await history(anna);
    expect(
      rows.map((row) => row.canUndo),
      "changed since",
    ).toEqual([true, false]);
    expect(
      await refused(
        undoHistory(business, COMPANY, who.giulia, "contact", anna, first?.id as string),
      ),
    ).toBe("denied");
    expect((await read(anna)).name).toBe("Anna Rossi");
  });

  it("does not add twice a number that came back in another way", async () => {
    const phone = phoneOf();
    const anna = await newContact({ phone });
    await save(anna, [await change(anna, "phone", null)]);
    await save(anna, [{ field: "phone", from: null, to: phone }]);
    expect(
      (await history(anna)).map((row) => row.canUndo),
      "came back",
    ).toEqual([true, false]);
  });

  it("removes the last number and address, as a new contact may have none", async () => {
    const anna = await newContact({ phone: phoneOf(), email: mailOf() });
    await save(anna, [await change(anna, "phone", ""), await change(anna, "email", "")]);
    expect((await read(anna)).channels).toEqual([]);
  });

  it("lets two numbers change place, and never touches a row by another name", async () => {
    const [one, two, email] = [phoneOf(), phoneOf(), mailOf()];
    const anna = await newContact({ phone: one, email });
    await save(anna, [{ field: "phone", from: null, to: two }]);
    await save(anna, [await change(anna, "phone", two), await change(anna, "phone", one, 1)]);
    expect(await values(anna, "phone"), "swapped").toEqual([two, one]);
    expect(await undo(anna)).toBe("done");
    expect(await values(anna, "phone")).toEqual([one, two]);
    const mail = await change(anna, "email", null);
    await save(anna, [{ field: "name", id: mail.id as string, from: "Anna", to: "Anna Rossi" }]);
    expect(await values(anna, "email"), "another row").toEqual([email]);
    const other = await newContact({ phone: phoneOf() });
    expect(await refused(save(anna, [await change(other, "phone", null)])), "other contact").toBe(
      "changed",
    );
    expect(await values(other, "phone")).toHaveLength(1);
  });

  it("refuses a value that a new contact may not have, and writes nothing", async () => {
    const anna = await newContact({ phone: phoneOf() });
    const name = await change(anna, "name", "Anna Rossi");
    for (const [field, to] of [
      ["name", " "],
      ["source", "gossip"],
      ["kind", "robot"],
      ["address", "x".repeat(501)],
      ["phone", "call me"],
    ] as const)
      expect(await refused(save(anna, [name, await change(anna, field, to)])), field).toBe(field);
    expect(await refused(save(anna, [name, { field: "email", from: null, to: "no" }]))).toBe(
      "email",
    );
    expect((await read(anna)).name).toBe("Anna");
  });
});

describe("who corrects what", () => {
  it("offers and accepts only the fields that a role of the person changes", async () => {
    const anna = await newContact({ phone: phoneOf(), email: mailOf() });
    const offered = async (person: WebActor) =>
      (await readContactDetailsOpen(business, COMPANY, person, anna))?.fields;
    expect(await offered(who.giulia)).toEqual(["name", "source", "address", "email", "phone"]);
    expect(await offered(who.carla), "only reads").toBeUndefined();
    const name = await change(anna, "name", "Anna Rossi");
    expect(await refused(save(anna, [name], who.carla)), "only reads").toBe("denied");
    await without("sales", "update", "phone", async () => {
      expect(await offered(who.giulia), "offered").toEqual(["name", "source", "address", "email"]);
      const phone = await change(anna, "phone", phoneOf());
      expect(await refused(save(anna, [name, phone])), "one of two").toBe("denied");
      expect((await read(anna)).name).toBe("Anna");
    });
    await without("sales", "update", "name", async () => {
      expect(await refused(save(anna, [name])), "name").toBe("denied");
      expect(await refused(save(anna, [await change(anna, "kind", "company")])), "kind").toBe(
        "denied",
      );
      expect(await refused(save(anna, [await change(anna, "address", "Via Verdi 1")]))).toBe(
        "done",
      );
    });
    // A field the person cannot read is not theirs to write over.
    await without("sales", "read", "phone", async () => {
      expect(await offered(who.giulia), "unread").not.toContain("phone");
    });
  });

  it("shows in the history only the fields that its reader reads", async () => {
    const anna = await newContact({ phone: phoneOf() });
    await save(anna, [
      await change(anna, "name", "Anna Rossi"),
      await change(anna, "phone", phoneOf()),
    ]);
    await without("sales", "read", "phone", async () => {
      const [row] = await history(anna);
      expect(
        row?.details?.map((item) => item.field),
        "history",
      ).toEqual(["name"]);
      expect(row?.canUndo, "undo").toBe(false);
    });
  });

  it("refuses a merged, an erased and a given contact, and one with an open erasure", async () => {
    const [gone, main] = [await newContact(), await newContact()];
    const merged = await change(gone, "name", "Anna Rossi");
    await mergeContacts(business, COMPANY, who.paolo, main, gone);
    expect(await refused(save(gone, [merged], who.paolo)), "merged").toBe("denied");

    const given = await newContact();
    const late = await change(given, "name", "Anna Rossi");
    await handOverContact(business, COMPANY, who.giulia, given, {
      from: who.giulia.id,
      to: who.marco.id,
      reason: "given",
    });
    expect(await refused(save(given, [late])), "given").toBe("denied");
    expect((await read(given, who.marco)).name).toBe("Anna");

    const asked = await newContact();
    const held = await change(asked, "name", "Anna Rossi");
    await askErasure(asked);
    expect(await refused(save(asked, [held])), "held").toBe("held");

    const erased = await newContact({ phone: phoneOf() }, who.paolo);
    const old = await change(erased, "phone", phoneOf());
    expect(await personRights(business, COMPANY, who.paolo, erased, "erase")).toMatchObject({
      review: false,
    });
    expect(await refused(save(erased, [old], who.paolo)), "erased").toBe("denied");
    expect(await count("contact_channels", "contact_id=$1", [erased])).toBe(0);
  });
});

let smsReady = false;
/** Turns SMS on once, and sends one notice to a contact through a provider that is not real. */
async function sms() {
  if (!smsReady) await installOfficialPlugin(business, COMPANY, who.paolo, "com.weft.sms");
  const owner = { business, companyId: COMPANY, actor: who.paolo };
  expect(
    await saveSmsSettings(owner, {
      provider: "seven",
      apiKey: randomUUID(),
      webhookSecret: randomUUID(),
      allowedCountries: ["IT"],
      dailySpendCapCents: 1000,
      estimatedCostCents: 1,
      phoneCooldownSeconds: 0,
    }),
  ).toBe(true);
  expect(
    await saveSmsTemplate(owner, { key: "ready", kind: "service_notice", body: "It is ready." }),
  ).toBe(true);
  smsReady = true;
  const notice = async (contactId: string) => {
    const transport = vi.fn(async () => ({ status: 200, body: "{}" }));
    const result = await sendSmsServiceNotice(
      { business, companyId: COMPANY, actor: who.giulia },
      {
        effectKey: randomUUID(),
        templateKey: "ready",
        targetRef: "sample:1",
        siteId: milano,
        contactId,
        transport,
      },
    );
    return transport.mock.calls.length ? "left" : result.ok ? "left" : result.error;
  };
  return { owner, notice };
}

describe("at one moment", () => {
  it("tells the second person that the data changed, and loses nothing", async () => {
    const [phone, first, second] = [phoneOf(), phoneOf(), phoneOf()];
    const anna = await newContact({ phone });
    const hers = await change(anna, "phone", first);
    const his = [await change(anna, "phone", second), await change(anna, "address", "Via Verdi 1")];
    expect(
      await inOrder(
        () => save(anna, [hers]),
        () => save(anna, his, who.paolo),
      ),
      "same field",
    ).toEqual(["done", "changed"]);
    expect(await values(anna, "phone")).toEqual([first]);
    expect((await read(anna)).address, "nothing of the second").toBeNull();
    // Two fields that have nothing to do with each other are both kept.
    const name = await change(anna, "name", "Anna Rossi");
    const address = await change(anna, "address", "Via Verdi 1");
    expect(
      await inOrder(
        () => save(anna, [name]),
        () => save(anna, [address], who.paolo),
      ),
    ).toEqual(["done", "done"]);
    expect(await read(anna)).toMatchObject({ name: "Anna Rossi", address: "Via Verdi 1" });
    // The same new number from both arrives once.
    const added: ContactDetailChange = { field: "phone", from: null, to: second };
    expect(
      await inOrder(
        () => save(anna, [added]),
        () => save(anna, [added], who.paolo),
      ),
    ).toEqual(["done", "changed"]);
  });

  it("refuses a session that ends while the save waits", async () => {
    const anna = await newContact();
    const luca = await newPerson(`Luca${++last}`, "site_manager");
    const name = await change(anna, "name", "Anna Rossi");
    const session = (luca.credential as { session: { id?: string } }).session;
    expect(session).toBeDefined();
    const ends = () => sql("delete from weft_auth.sessions where user_id=$1", [luca.id]);
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select weft.lock_team($1)", [COMPANY]);
      const waiting = refused(save(anna, [name], luca));
      await expect
        .poll(
          async () =>
            (
              await sql<{ n: number }>(
                "select count(*)::int n from pg_locks where locktype='advisory' and not granted and database=(select oid from pg_database where datname=current_database())",
              )
            )[0]?.n,
          { timeout: 20_000 },
        )
        .toBeGreaterThan(0);
      await ends();
      await holder.query("commit");
      expect(await waiting).toBe("denied");
    } finally {
      await holder.end();
    }
    expect((await read(anna)).name).toBe("Anna");
  });
});

describe("person or company", () => {
  const needs: [string, (anna: string) => Promise<unknown>][] = [
    [
      "family",
      async (anna) =>
        setContactRelation(business, COMPANY, who.giulia, anna, {
          relatedId: await newContact(),
          expectedRevision: null,
          type: "family",
          direction: null,
        } as never),
    ],
    ["request", (anna) => consentRequest(anna, "tablet")],
    [
      "refusal",
      (anna) =>
        sql(
          "insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version) values($1,$2,'archive',$3,now(),'1')",
          [COMPANY, PLUGIN, anna],
        ),
    ],
    [
      "receipt",
      (anna) =>
        written(() =>
          sql(
            "insert into weft.consent_receipts(company_id,subject,responder,proof,state,body,digest) values($1,gen_random_uuid(),$2,gen_random_uuid(),gen_random_uuid(),'x',sha256('x'))",
            [COMPANY, anna],
          ),
        ),
    ],
    [
      "declaration",
      (anna) =>
        written(() =>
          sql(
            "insert into weft.consent_declarations(company_id,plugin,purpose,subject,declared_by,reason) values($1,$2,'archive',$3,$4,'Sample')",
            [COMPANY, PLUGIN, anna, who.giulia.id],
          ),
        ),
    ],
    [
      "sheet",
      (anna) =>
        written(() =>
          sql(
            "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',gen_random_uuid(),$2,'plugin','uncertain',true)",
            [COMPANY, anna],
          ),
        ),
    ],
    ["document", document],
    ["signature", signature],
  ];
  const offered = async (contact: string) =>
    (await readContactDetailsOpen(business, COMPANY, who.giulia, contact))?.kind;

  it.each(needs)("stays a person while something needs one: %s", async (need, make) => {
    const anna = await newContact();
    expect(await offered(anna)).toBe(true);
    const company = await change(anna, "kind", "company");
    await make(anna);
    expect(await offered(anna), need).toBe(false);
    expect(await refused(save(anna, [company])), need).toBe("kind_closed");
    expect((await read(anna)).kind).toBe("person");
  });

  it("changes a company to a person and back, and refuses the undo by the same rule", async () => {
    const shop = await newContact({ kind: "company" });
    await save(shop, [await change(shop, "kind", "person")]);
    expect(await undo(shop)).toBe("done");
    expect((await read(shop)).kind).toBe("company");
    for (const [need, make] of needs) {
      const next = await newContact({ kind: "company" });
      await save(next, [await change(next, "kind", "person")]);
      await make(next);
      expect(await undo(next), need).toBe("kind_closed");
      expect((await read(next)).kind).toBe("person");
    }
    const held = await newContact();
    await save(held, [await change(held, "name", "Anna Rossi")]);
    await askErasure(held);
    expect(await undo(held), "erasure asked").toBe("held");
  });
});

describe("a number that changed or was removed", () => {
  it("keeps the conversation readable and sends nothing more to the old number", async () => {
    const phone = phoneOf();
    const anna = await newContact({ phone });
    const line = await chat(anna, phone);
    const step = await sequence(anna, line, "whatsapp_business");
    expect(await answer(line.id), "before").toBe("sent");
    expect(await step()).toBe(true);
    // The same number written in another way is still the number of the person.
    await save(anna, [await change(anna, "phone", `00${digits(phone)}`)]);
    expect(await answer(line.id), "another writing").toBe("sent");
    const [queued] = await written(() =>
      sql<{ id: string }>(
        `insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,delivery_status,body,origin,label,restricted)
         values($1,$2,$3,'outbound',$4,gen_random_uuid(),'queued','Later','whatsapp','uncertain',true) returning id`,
        [COMPANY, line.channel, line.id, who.giulia.id],
      ),
    );
    await save(anna, [await change(anna, "phone", phoneOf())]);
    expect(await answer(line.id), "old number").toBe("nothing left");
    await expect(
      asViewer(business, COMPANY, who.giulia, (client) =>
        client.query("select weft.wa_dispatch('claim',$1,'{}')", [queued?.id]),
      ),
      "queued",
    ).rejects.toMatchObject({ code: "42501" });
    expect(await step(), "sequence").toBe(false);
    const seen = await readConversationThread(business, COMPANY, who.giulia, line.id);
    expect(seen?.messages.length, "readable").toBeGreaterThan(0);
    // The undo brings the number back, and with it the conversation.
    expect(await undo(anna)).toBe("done");
    expect(await answer(line.id), "undone").toBe("sent");
    await save(anna, [await change(anna, "phone", null)]);
    expect(await answer(line.id), "removed").toBe("nothing left");
  });

  it("starts a new conversation with the new number, and leaves the old one closed", async () => {
    const [phone, next] = [phoneOf(), phoneOf()];
    const anna = await newContact({ phone });
    await consentToMessages(anna);
    const line = await chat(anna, phone);
    expect(await offer(anna, line)).toMatchObject({ phone: digits(phone), thread: line.id });
    expect(await about(line.id)).toMatchObject({ mayAnswer: true, left: false });
    await save(anna, [await change(anna, "phone", next)]);
    expect(await offer(anna, line), "offered").toMatchObject({
      phone: digits(next),
      reason: null,
      thread: null,
    });
    const started = await begin(anna, line);
    expect(started, "another conversation").not.toBe(line.id);
    expect(await first(started), "new number").toEqual([digits(next)]);
    expect((await offer(anna, line))?.thread, "the open one").toBe(started);
    expect(await about(started)).toMatchObject({ left: false });
    // The old conversation takes neither a reply nor a template, and says so before anybody writes.
    expect(await about(line.id), "said before").toMatchObject({ mayAnswer: true, left: true });
    expect(await answer(line.id), "reply").toBe("nothing left");
    expect(await first(line.id), "template").toEqual([]);
    // The undo turns the two around.
    expect(await undo(anna)).toBe("done");
    expect(await begin(anna, line), "undone").toBe(line.id);
    expect(await first(line.id)).toEqual([digits(phone)]);
    expect(await first(started), "the number that left").toEqual([]);
  });

  it("opens no way around a refusal given from the old number", async () => {
    const [phone, next] = [phoneOf(), phoneOf()];
    const anna = await newContact({ phone });
    await consentToMessages(anna);
    const line = await chat(anna, phone);
    await opposeWhatsapp(phone, "stopped", 10);
    await save(anna, [await change(anna, "phone", next)]);
    expect((await offer(anna, line))?.reason, "why").toBe("opposed");
    expect(await begin(anna, line), "closed").toBe("42501");
    // The person wrote from the new number: the conversation says the refusal too.
    const later = await chat(anna, next);
    expect(await about(later.id), "said").toMatchObject({ opposed: true, left: false });
    expect(await first(later.id)).toEqual([]);
    // Only the person lifts it, and only for the number in use.
    await sql(
      "insert into weft.wa_oppositions(company_id,identity_key,stopped,changed) values($1,weft.wa_key($1,$2),false,11)",
      [COMPANY, `p:${digits(next)}`],
    );
    expect(await first(await begin(anna, line)), "resumed").toEqual([digits(next)]);
    expect(await about(later.id)).toMatchObject({ opposed: false });
    expect(await about(line.id), "the old one").toMatchObject({ opposed: true, left: true });
    expect(await answer(line.id)).toBe("nothing left");
    expect(await first(line.id)).toEqual([]);
  });

  it("matches nobody with a message from the old number", async () => {
    const [phone, next] = [phoneOf(), phoneOf()];
    const anna = await newContact({ phone });
    const line = await chat(anna, phone);
    const arrive = async (from: string) => {
      const id = `wamid.${++last}`;
      const payload = {
        kind: "message",
        id,
        phone: digits(from),
        time: String(Math.floor(Date.now() / 1000)),
        body: "Hello",
      };
      await sql(
        "insert into weft.wa_events(company_id,fingerprint,account,phone_id,external_id,payload) values($1,$2,$3,$3,encode(weft.wa_key($1,$2),'hex'),$4)",
        [COMPANY, id, line.account, payload],
      );
      const [row] = await sql<{ taken: boolean }>(
        "select weft.wa_deliver(e) taken from weft.wa_events e where fingerprint=$1",
        [id],
      );
      expect(row?.taken).toBe(true);
      const [message] = await sql<{ contact: string | null; thread: string }>(
        "select t.contact_id contact,t.id thread from weft.conversation_messages m join weft.conversation_threads t on t.id=m.thread_id where m.external_id=$1",
        [id],
      );
      return message;
    };
    expect(await arrive(phone)).toEqual({ contact: anna, thread: line.id });
    await save(anna, [await change(anna, "phone", next)]);
    const late = await arrive(phone);
    expect(late?.contact, "old number").toBeNull();
    expect(late?.thread).not.toBe(line.id);
    expect((await arrive(next))?.contact, "new number").toBe(anna);
  });

  it("keeps a WhatsApp opt-out through a correction, a removal and an undo", async () => {
    const [phone, next, third] = [phoneOf(), phoneOf(), phoneOf()];
    const anna = await newContact({ phone });
    await opposeWhatsapp(phone, "stopped", 10);
    await save(anna, [await change(anna, "phone", next)]);
    const line = await chat(anna, next);
    expect(await answer(line.id), "corrected").toBe("nothing left");
    await save(anna, [await change(anna, "phone", null)]);
    await save(anna, [{ field: "phone", from: null, to: third }]);
    const later = await chat(anna, third);
    expect(await answer(later.id), "removed and added").toBe("nothing left");
    // A newer resume from the number in use lifts a stop, as today on one number.
    await sql(
      "insert into weft.wa_oppositions(company_id,identity_key,stopped,changed) values($1,weft.wa_key($1,$2),false,11)",
      [COMPANY, `p:${digits(third)}`],
    );
    expect(await answer(later.id), "resumed").toBe("sent");
    await sql("update weft.wa_oppositions set manual=true where identity_key=weft.wa_key($1,$2)", [
      COMPANY,
      `p:${digits(phone)}`,
    ]);
    expect(await answer(later.id), "objection").toBe("nothing left");
    // An undo that brings the old number back finds its opt-out there.
    const bruno = await newContact({ phone: phoneOf() });
    const [old] = await values(bruno, "phone");
    const first = await chat(bruno, old as string);
    await opposeWhatsapp(old as string, "stopped");
    await save(bruno, [await change(bruno, "phone", phoneOf())]);
    expect(await undo(bruno)).toBe("done");
    expect(await answer(first.id), "undone").toBe("nothing left");
    // The number of the contact was written with 00 in place of +.
    const [zeros, now] = [phoneOf(), phoneOf()];
    const carla = await newContact({ phone: `00${digits(zeros)}` });
    await opposeWhatsapp(zeros, "stopped");
    await save(carla, [await change(carla, "phone", now)]);
    expect(await answer((await chat(carla, now)).id), "written with 00").toBe("nothing left");
  });

  it("keeps an SMS opt-out through a correction, and through its undo", async () => {
    const { owner, notice } = await sms();
    const phone = phoneOf();
    const anna = await newContact({ phone });
    expect(await notice(anna), "before").toBe("left");
    await addSmsOpposition(owner, phone);
    expect(await notice(anna)).toBe("channel_opposed");
    await save(anna, [await change(anna, "phone", phoneOf())]);
    expect(await notice(anna), "corrected").toBe("channel_opposed");
    expect(await undo(anna)).toBe("done");
    expect(await notice(anna), "undone").toBe("channel_opposed");
    // A correction alone stops nothing.
    const bruno = await newContact({ phone: phoneOf() });
    await save(bruno, [await change(bruno, "phone", phoneOf())]);
    expect(await notice(bruno)).toBe("left");
    // The former numbers of a contact answer only to a person who may write to it.
    const former = (person: WebActor, site: string) =>
      asViewer(business, COMPANY, person, (client) =>
        client.query<{ phones: string[] }>("select weft.sms_former_phones($1,$2) phones", [
          anna,
          site,
        ]),
      );
    await save(anna, [await change(anna, "phone", phoneOf())]);
    expect((await former(who.giulia, milano)).rows[0]?.phones).toContain(digits(phone));
    expect((await former(who.giulia, randomUUID())).rows[0]?.phones, "another site").toEqual([]);
  });

  it("closes an open signature of a quote that went to it, and for good", async () => {
    const anna = await newContact({ phone: phoneOf() });
    await signature(anna);
    const open = () => count("quote_signing_requests", "signer_id=$1 and state='open'", [anna]);
    await save(anna, [await change(anna, "address", "Via Esempio 1")]);
    expect(await open(), "address").toBe(1);
    await save(anna, [await change(anna, "phone", phoneOf())]);
    expect(await open(), "phone").toBe(0);
    expect(await undo(anna)).toBe("done");
    expect(await open(), "undone").toBe(0);
  });

  it("closes the links that went to it, never opens one again, and keeps the consents", async () => {
    const phone = phoneOf();
    const anna = await newContact({ phone });
    const son = await newContact();
    const link = await document(anna);
    await consentRequest(anna, "link");
    await consentRequest(son, "message", anna);
    const desk = await newContact({ phone: phoneOf() });
    await consentRequest(desk, "tablet");
    await save(anna, [await change(anna, "phone", digits(phone))]);
    expect(await requests(anna), "same number").toBe(1);
    expect(await link(), "same number").toBe(1);
    await save(anna, [await change(anna, "phone", phoneOf())]);
    expect(await requests(anna), "link").toBe(0);
    expect(await requests(son), "answered by them").toBe(0);
    expect(await link(), "document").toBe(0);
    await save(desk, [await change(desk, "phone", null)]);
    expect(await requests(desk), "at the desk").toBe(1);
    await sql(
      "insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version) values($1,$2,'archive',$3,now(),'1')",
      [COMPANY, PLUGIN, anna],
    );
    expect(await undo(anna)).toBe("done");
    expect(await requests(anna), "undone").toBe(0);
    expect(await link(), "undone").toBe(0);
    await save(anna, [await change(anna, "phone", null)]);
    expect(await count("consent_refusals", "subject=$1", [anna]), "refusal").toBe(1);
  });

  it("closes them also when an assistant or an import changes the number", async () => {
    const anna = await newContact({ phone: phoneOf(), email: mailOf() });
    const { id } = await change(anna, "phone", null);
    await consentRequest(anna, "message");
    // An import removes each value and writes it again: the same number closes nothing.
    await sql("begin");
    await sql(
      "with gone as (delete from weft.contact_channels where contact_id=$1 and kind='phone' returning *) select from gone",
      [anna],
    );
    await sql(
      "insert into weft.contact_channels(company_id,id,contact_id,kind,value) select $1,$2,$3,'phone','+'||phone from weft.web_reminder_numbers where contact_id=$3",
      [COMPANY, id, anna],
    );
    await sql("commit");
    expect(await requests(anna), "same number").toBe(1);
    await changeContactPhone(business, COMPANY, who.giulia, anna, id as string, phoneOf());
    expect(await requests(anna), "changed").toBe(0);
  });
});

describe("an address that changed or was removed", () => {
  it("keeps the conversation readable and answers no more to the old address", async () => {
    const email = mailOf();
    const anna = await newContact({ email }, who.paolo);
    const mail = await letters(anna, email);
    const step = await sequence(anna, { id: mail.thread, line: mail.line }, "email", who.paolo);
    expect(await mail.allowed(), "before").toBe(true);
    expect(await step()).toBe(true);
    await save(anna, [await change(anna, "email", mailOf())], who.paolo);
    expect(await mail.allowed(), "old address").toBe(false);
    expect(await step(), "sequence").toBe(false);
    const seen = await readConversationThread(business, COMPANY, who.paolo, mail.thread);
    expect(seen?.messages, "readable").toHaveLength(1);
    // An answer from the old address is received, in a conversation of nobody.
    expect(await mail.arrive("<late@example.test>", [mail.first]), "received").toBe(true);
    const [late] = await sql<{ contact: string | null; thread: string }>(
      "select t.contact_id contact,t.id thread from weft.conversation_messages m join weft.conversation_threads t on t.id=m.thread_id where m.external_id='<late@example.test>'",
    );
    expect(late?.contact, "of nobody").toBeNull();
    expect(late?.thread).not.toBe(mail.thread);
    expect(await undo(anna, who.paolo)).toBe("done");
    expect(await mail.allowed(), "undone").toBe(true);
  });

  it("keeps an email opt-out, and forgets it with the person", async () => {
    const [email, next] = [mailOf(), mailOf()];
    const anna = await newContact({ email }, who.paolo);
    const old = await letters(anna, email);
    await sql(
      "insert into weft.mail_oppositions(company_id,address) values($1,weft.mail_suppression_key($1,$2))",
      [COMPANY, email],
    );
    await save(anna, [await change(anna, "email", next)], who.paolo);
    const mail = await letters(anna, next);
    expect(await mail.allowed(), "corrected").toBe(false);
    expect(await about(mail.thread, who.paolo), "said").toMatchObject({
      opposed: true,
      left: false,
    });
    expect(await about(old.thread, who.paolo), "old address").toMatchObject({ left: true });
    expect(await undo(anna, who.paolo)).toBe("done");
    expect(await old.allowed(), "undone").toBe(false);
    // Another person at the new address did not refuse anything.
    const bruno = await newContact({ email: next }, who.paolo);
    expect(await (await letters(bruno, next)).allowed(), "somebody else").toBe(true);
    const kept = async (contact: string) =>
      (
        await sql<{ n: number }>(
          "select cardinality(former_mail) n from weft.contacts where id=$1",
          [contact],
        )
      )[0]?.n;
    const carlo = await newContact({ email: mailOf() }, who.paolo);
    await save(carlo, [await change(carlo, "email", null)], who.paolo);
    expect(await kept(carlo)).toBe(1);
    expect(await personRights(business, COMPANY, who.paolo, carlo, "erase")).toMatchObject({
      review: false,
    });
    expect(await kept(carlo), "erased").toBe(0);
  });
});

describe("after a restore from a copy that is older than the correction", () => {
  it("keeps the opt-outs given from the newer number and address", async () => {
    const { owner, notice } = await sms();
    const migrator = database.pool(MIGRATOR_ROLE);
    const [phone, next, free] = [phoneOf(), phoneOf(), phoneOf()];
    const [email, newer] = [mailOf(), mailOf()];
    const anna = await newContact({ phone });
    const dora = await newContact({ email }, who.paolo);
    const bruno = await newContact({ phone: phoneOf() });
    const carla = await newContact({ phone: phoneOf() });
    const before = (await values(bruno, "phone"))[0] as string;
    await save(anna, [await change(anna, "phone", next)]);
    await save(dora, [await change(dora, "email", newer)], who.paolo);
    await save(bruno, [await change(bruno, "phone", free)]);
    await addSmsOpposition(owner, next);
    await sql(
      "insert into weft.mail_oppositions(company_id,address) values($1,weft.mail_suppression_key($1,$2))",
      [COMPANY, newer],
    );
    const lists = await withCompany(migrator, COMPANY, currentRefused);

    // The copy never saw the corrections.
    await written(async () => {
      for (const [contact, was, now] of [
        [anna, phone, next],
        [dora, email, newer],
        [bruno, before, free],
      ])
        await sql("update weft.contact_channels set value=$2 where contact_id=$1 and value=$3", [
          contact,
          was,
          now,
        ]);
      await sql("delete from weft.web_reminder_numbers where phone=any($1)", [
        [digits(next), digits(free)],
      ]);
      await sql("update weft.contacts set former_mail='{}' where id=$1", [dora]);
    });
    await withCompany(migrator, COMPANY, (client) => applyRefused(client, lists));

    expect(await notice(anna), "older copy").toBe("channel_opposed");
    expect(await (await letters(dora, email)).allowed(), "older address").toBe(false);
    expect(await notice(carla), "never corrected").toBe("left");
    // Nobody can tell yet that Bruno refused nothing, and only a person who may write to him asks.
    expect(await notice(bruno), "unknown number").toBe("channel_opposed");
    const former = await asViewer(business, COMPANY, who.giulia, (client) =>
      client.query<{ phones: string[] | null }>("select weft.sms_former_phones($1,$2) phones", [
        bruno,
        randomUUID(),
      ]),
    );
    expect(former.rows[0]?.phones, "another site").toEqual([]);
    // With the number back on the contact, the server tells the one from the other.
    await save(anna, [await change(anna, "phone", next)]);
    await save(bruno, [await change(bruno, "phone", `00${digits(free)}`)]);
    expect(await notice(anna), "refused number").toBe("channel_opposed");
    expect(await notice(bruno), "number back").toBe("left");

    const erased = await newContact({}, who.paolo);
    await sql("update weft.contacts set missing_phones=array[sha256('x')] where id=$1", [erased]);
    expect(await personRights(business, COMPANY, who.paolo, erased, "erase")).toMatchObject({
      review: false,
    });
    expect(await count("contacts", "id=$1 and missing_phones<>'{}'", [erased]), "erased").toBe(0);
  });
});

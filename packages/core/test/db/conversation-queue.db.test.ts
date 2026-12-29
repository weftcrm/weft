// SPDX-License-Identifier: AGPL-3.0-only

// Conversations as a queue, against a real database: the times that come from the
// messages, "no reply needed", the choice of the text, what the list says of the customer of a
// colleague, its numbers, its search and its pages, and the conversations from before.
//
// Only invented people of "Bottega Esempio" appear, at example.test.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  CONVERSATIONS_ID,
  clearConversationQueue,
  configureMailbox,
  createContact,
  createOwner,
  createPerson,
  createSite,
  ensureDefaultConversationChannels,
  installOfficialPlugin,
  issueInstallCode,
  MIGRATOR_ROLE,
  mergeContacts,
  RUNTIME_ROLE,
  readConversationQueue,
  readConversationStart,
  readConversationState,
  readConversationThread,
  readRoles,
  receiveConversationMessage,
  sendConversationReply,
  setConversationText,
  setPersonRoles,
  setPersonSites,
  startConversation,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { saveWebLine } from "../../src/web-lines.ts";
import { whatsappManage } from "../../src/whatsapp.ts";
import { QUEUE_MUTANTS } from "./conversation-queue.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const COMPANY = randomUUID();
const WEB = "com.weft.whatsapp-web";
/** Many steps on the database: a slow computer needs more than the usual 5 seconds. */
const STEPS = 30_000;
let database: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let milano = "";
let torino = "";
let version = "";
/** Everybody but Luca works in Milano. Anna and Sara sell, Giulia and Luca answer for a site. */
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let anna: WebActor;
let sara: WebActor;
let reader: WebActor;

const list = (who: WebActor, filter: Parameters<typeof readConversationQueue>[3] = {}) =>
  readConversationQueue(business, COMPANY, who, filter);
const names = async (who: WebActor, filter: Parameters<typeof readConversationQueue>[3] = {}) =>
  (await list(who, filter)).rows.map((row) => row.contactName);
const contact = (who: WebActor, name: string, more: { phone?: string; email?: string } = {}) =>
  createContact(business, COMPANY, who, { kind: "person", siteId: milano, name, ...more });

/** A message on the simulated line, where a contact and its notes decide who reads. Only who answers for a site simulates one. */
const write = async (contactId: string, body: string, lineKey = "sales") =>
  (
    await receiveConversationMessage(business, COMPANY, giulia, {
      kind: "simulated",
      lineKey,
      contactId,
      body,
    })
  ).threadId;

/** A message placed at a moment, as another program or an earlier day left it. */
async function place(
  thread: string,
  minutesAgo: number,
  message: {
    direction?: "inbound" | "outbound";
    status?: string;
    author?: string | null;
    key?: string;
    imported?: boolean;
  } = {},
): Promise<string> {
  const direction = message.direction ?? "inbound";
  const { rows } = await admin.query(
    `insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,client_key,
       delivery_status,body,origin,label,imported,sent_at,created_at)
     select t.company_id,t.channel_id,t.id,$2,$3,$4,$5,'Placed','whatsapp','uncertain',$6,x.at,x.at
       from weft.conversation_threads t,(select now()-make_interval(mins=>$7) as at) x where t.id=$1 returning id`,
    [
      thread,
      direction,
      direction === "outbound" ? (message.author === undefined ? anna.id : message.author) : null,
      message.key ?? null,
      message.status ?? (direction === "inbound" ? "received" : "sent"),
      message.imported ?? false,
      minutesAgo,
    ],
  );
  return rows[0].id;
}

/** An empty conversation of a contact on the simulated line. */
async function empty(contactId: string | null, name = "Sconosciuto"): Promise<string> {
  const { rows } = await admin.query(
    `insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,peer_name)
     select company_id,id,$2,$3,$4 from weft.conversation_channels
       where company_id=$1 and kind='simulated' and line_key='support' returning id`,
    [COMPANY, giulia.id, contactId, name],
  );
  return rows[0].id;
}

/** How many minutes ago the wait of each side began. */
async function waits(thread: string): Promise<{ customer: number | null; unsent: number | null }> {
  const { rows } = await admin.query(
    `select round(extract(epoch from now()-queue_customer_since)/60)::integer as customer,
       round(extract(epoch from now()-queue_unsent_since)/60)::integer as unsent
     from weft.conversation_threads where id=$1`,
    [thread],
  );
  return rows[0];
}

/** Takes a field of the contacts from whoever answers for a site, and gives it back. */
const readable = (fields: string, where: string) =>
  `update weft.role_grants g set fields=${fields} from weft.roles r where r.id=g.role_id
     and r.ready_key='site_manager' and g.resource='contact' and g.operation='read' and ${where}`;
const hideField = (field: string) =>
  readable(`array_remove(g.fields,'${field}')`, `'${field}'=any(g.fields)`);
const showField = (field: string) =>
  readable(`g.fields||'{${field}}'`, `not '${field}'=any(g.fields)`);
/** How far a site manager reads the contacts. */
const contactScope = (from: string, to: string) =>
  `update weft.role_grants g set scope='${to}' from weft.roles r where r.id=g.role_id
     and r.ready_key='site_manager' and g.resource='contact' and g.operation='read' and g.scope='${from}'`;

/** A message on the shared WhatsApp Web line of Milano. */
async function deliver(phone: string, body: string, extra: Record<string, unknown> = {}) {
  const id = randomUUID();
  await withCompany(business, COMPANY, (client) =>
    client.query("select weft.web_receive('web:negozio',$1,$2,$3,null)", [
      version,
      randomUUID(),
      {
        kind: "message",
        id,
        phone,
        user: `${phone}@lid`,
        body,
        time: Math.floor(Date.now() / 1000),
        operation: "",
        ...extra,
      },
    ]),
  );
  const { rows } = await admin.query(
    "select thread_id from weft.conversation_messages where external_id=$1",
    [id],
  );
  return rows[0]?.thread_id as string;
}

beforeAll(async () => {
  vi.stubEnv("WEFT_VAULT_KEY", randomBytes(32).toString("hex"));
  database = await createTestDatabase();
  const runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  await applyMutant(admin, QUEUE_MUTANTS, process.env.WEFT_RECORD_MUTANT);
  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [COMPANY]),
  );
  // The rows that a test writes go through the same triggers, which work inside one company.
  await admin.query("select set_config('weft.company_id',$1,false)", [COMPANY]);
  const signIn = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(database, id) },
  });
  const code = await issueInstallCode(runtime, COMPANY);
  owner = await signIn(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco Esempio", email: "marco@example.test" },
      async () => "scrypt:test-only-hash",
    ),
  );
  milano = await createSite(business, COMPANY, owner, "Milano");
  torino = await createSite(business, COMPANY, owner, "Torino");
  const roles = await readRoles(business, COMPANY, owner);
  const person = async (name: string, role: string, site: string) => {
    const id = await createPerson(
      business,
      COMPANY,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      async () => "scrypt:test-only-hash",
    );
    const found = roles.find((r) => r.readyKey === role);
    if (!found) throw new Error(`missing role ${role}`);
    await setPersonRoles(business, COMPANY, owner, id, [found.id]);
    await setPersonSites(business, COMPANY, owner, id, [site]);
    return signIn(id);
  };
  giulia = await person("Giulia", "site_manager", milano);
  luca = await person("Luca", "site_manager", torino);
  anna = await person("Anna", "sales", milano);
  sara = await person("Sara", "sales", milano);
  reader = await person("Clara", "read_only", milano);
  for (const plugin of [CONVERSATIONS_ID, WEB])
    await installOfficialPlugin(business, COMPANY, owner, plugin);
  await ensureDefaultConversationChannels(business, COMPANY, owner);
  await saveWebLine(
    { business, companyId: COMPANY, actor: owner },
    {
      session: "negozio",
      phone: "12025550100",
      label: "WhatsApp Negozio",
      site: milano,
      operators: [anna.id, sara.id],
      purpose: "archive",
      delegated: true,
      ack: true,
      risk: false,
      minute: 20,
      daily: null,
    },
    { apiKey: randomUUID(), secret: randomUUID() },
  );
  await installOfficialPlugin(business, COMPANY, owner, "com.weft.email");
  await configureMailbox(
    { business, companyId: COMPANY, actor: owner },
    {
      address: "negozio@example.test",
      operator: giulia.id,
      site: milano,
      delegated: true,
      consentPurpose: "archive",
    },
  );
  version = (await admin.query("select version from weft.wa_keys where account='web:negozio'"))
    .rows[0].version;
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.drop();
});

describe("the times of the queue", () => {
  it("waits from the first message that nobody answered", async () => {
    const thread = await empty(null);
    expect(await waits(thread), "no message").toEqual({ customer: null, unsent: null });
    await place(thread, 90);
    await place(thread, 30);
    expect(await waits(thread), "first of two").toEqual({ customer: 90, unsent: null });
    await place(thread, 20, { direction: "outbound" });
    expect(await waits(thread), "answered").toEqual({ customer: null, unsent: null });
    await place(thread, 10);
    expect(await waits(thread), "after the answer").toEqual({ customer: 10, unsent: null });
  });

  it("takes for an answer only what a person wrote and what left", async () => {
    const waitsAfter = async (message: Parameters<typeof place>[2], automatic = "") => {
      const thread = await empty(null);
      await place(thread, 60);
      const id = await place(thread, 30, { direction: "outbound", ...message });
      if (automatic) {
        await admin.query(`update weft.conversation_messages set ${automatic} where id=$1`, [id]);
        await place(thread, 10, { direction: "outbound", status: "queued" });
      }
      return waits(thread);
    };
    for (const status of ["uncertain", "sent", "delivered", "read"])
      expect(await waitsAfter({ status }), `left: ${status}`).toEqual({
        customer: null,
        unsent: null,
      });
    for (const status of ["queued", "failed"])
      expect(await waitsAfter({ status }), `did not leave: ${status}`).toEqual({
        customer: 60,
        unsent: 30,
      });
    expect((await waitsAfter({ key: "seq:1:step:1" })).customer, "a step of a sequence").toBe(60);
    for (const column of ["web_appointment='{}'", "web_enrollment=gen_random_uuid()"])
      expect((await waitsAfter({}, column)).customer, `a reminder: ${column}`).toBe(60);
  });

  it("never lets the history of another program wait", async () => {
    const thread = await empty(null);
    await place(thread, 600, { imported: true });
    await place(thread, 500, { imported: true, direction: "outbound", status: "failed" });
    expect(await waits(thread), "imported").toEqual({ customer: null, unsent: null });
    await place(thread, 5);
    expect(await waits(thread), "under a new message").toEqual({ customer: 5, unsent: null });
  });

  it("brings the customer back with the old time when the answer did not arrive after all", async () => {
    const thread = await empty(null);
    await place(thread, 120);
    const answer = await place(thread, 60, { direction: "outbound" });
    expect((await waits(thread)).customer).toBeNull();
    await admin.query(
      "update weft.conversation_messages set delivery_status='failed' where id=$1",
      [answer],
    );
    expect(await waits(thread), "bounced").toEqual({ customer: 120, unsent: 60 });
    const again = await place(thread, 5, { direction: "outbound" });
    expect(await waits(thread), "sent again").toEqual({ customer: null, unsent: null });
    await admin.query("delete from weft.conversation_messages where id=$1", [again]);
    expect(await waits(thread), "deleted").toEqual({ customer: 120, unsent: 60 });
  });

  it("follows a message that moves, and one that the customer changes after the answer", async () => {
    const [from, to] = [await empty(null), await empty(null)];
    const message = await place(from, 40);
    await admin.query("update weft.conversation_messages set thread_id=$2 where id=$1", [
      message,
      to,
    ]);
    expect((await waits(from)).customer, "left").toBeNull();
    expect((await waits(to)).customer, "arrived").toBe(40);
    await place(to, 20, { direction: "outbound" });
    const change = (removed: boolean, minutes: number) =>
      admin.query(
        `update weft.conversation_messages set wa_removed=$2,
           wa_changed=extract(epoch from now()-make_interval(mins=>$3))::bigint where id=$1`,
        [message, removed, minutes],
      );
    await change(false, 10);
    expect((await waits(to)).customer, "changed").toBe(10);
    await change(true, 10);
    expect((await waits(to)).customer, "withdrawn").toBeNull();
    await change(false, -600);
    expect((await waits(to)).customer, "a clock of tomorrow").toBeNull();
  });

  it("takes a STOP out of the queue, and brings back what the person writes after it", async () => {
    const customer = await contact(anna, "Stefano Prova", { phone: "+12025550111" });
    const thread = await deliver("12025550111", "Buongiorno");
    const mine = async () =>
      (await list(anna)).rows.find((candidate) => candidate.contactId === customer);
    expect(await mine()).toMatchObject({ customerWaits: true, opposed: false });
    expect(await deliver("12025550111", " stop ", { stop: "true" })).toBe(thread);
    expect(await mine(), "after STOP").toMatchObject({ since: null, opposed: true });
    await deliver("12025550111", "Anzi, richiamatemi");
    expect(await mine(), "after more").toMatchObject({ customerWaits: true, opposed: true });
    // On a line where STOP is only a word, a person reads it.
    const word = await empty(null);
    await admin.query(
      `insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,delivery_status,body,origin,label)
         select company_id,channel_id,id,'inbound','received','STOP','whatsapp','uncertain'
           from weft.conversation_threads where id=$1`,
      [word],
    );
    expect((await waits(word)).customer, "only a word").toBe(0);
  });
});

describe("no reply needed", { timeout: STEPS }, () => {
  it("takes the conversation out until the customer writes again, says who did it, and goes back", async () => {
    const customer = await contact(anna, "Carla Prova");
    const thread = await write(customer, "Grazie mille");
    const row = async () => (await list(anna)).rows.find((candidate) => candidate.id === thread);
    const before = await row();
    expect(before?.since).not.toBeNull();
    expect(await clearConversationQueue(business, COMPANY, anna, thread)).toBe(true);
    expect(await row(), "cleared").toMatchObject({ since: null, cleared: { by: "Anna" } });
    const waiting = async () =>
      (
        await admin.query("select awaiting_reply from weft.conversation_threads where id=$1", [
          thread,
        ])
      ).rows[0].awaiting_reply;
    expect(await waiting(), "no alert for it").toBe(false);
    expect(await clearConversationQueue(business, COMPANY, anna, thread), "twice").toBe(false);
    expect(await clearConversationQueue(business, COMPANY, anna, thread, true)).toBe(true);
    expect(await row(), "undone").toMatchObject({ since: before?.since, cleared: null });
    expect(await waiting(), "the alert again").toBe(true);

    await clearConversationQueue(business, COMPANY, anna, thread);
    await write(customer, "Un'altra cosa");
    const again = await row();
    expect(Date.parse(again?.since ?? ""), "from the new message").toBeGreaterThan(
      Date.parse(before?.since ?? ""),
    );
    expect(again?.cleared, "wrote again").toBeNull();
    expect(
      await clearConversationQueue(business, COMPANY, anna, thread, true),
      "too late to undo",
    ).toBe(false);
    const { rows } = await admin.query(
      `select action_id,actor_name from weft.audit_facts where company_id=$1
         and action_id like 'core.conversations.queue.%' and action_id ~ '(cleared|restored)$' order by occurred_at`,
      [COMPANY],
    );
    expect(rows).toEqual(
      ["cleared", "restored", "cleared"].map((event) => ({
        action_id: `core.conversations.queue.${event}`,
        actor_name: anna.id,
      })),
    );
  });

  it("goes back only while nothing happened after it", async () => {
    const undo = (thread: string) => clearConversationQueue(business, COMPANY, anna, thread, true);
    const thread = await write(await contact(anna, "Bruno Prova"), "Va bene");
    await clearConversationQueue(business, COMPANY, anna, thread);
    await place(thread, -1, { direction: "outbound" });
    expect(await undo(thread), "answered meanwhile").toBe(false);
    const never = await write(await contact(anna, "Berta Prova"), "Va bene");
    await place(never, -1, { direction: "outbound" });
    expect(await undo(never), "never cleared").toBe(false);
    const changed = await write(await contact(anna, "Bice Prova"), "Va bene");
    await clearConversationQueue(business, COMPANY, anna, changed);
    await admin.query(
      `update weft.conversation_messages set wa_changed=extract(epoch from now())::bigint+5
         where thread_id=$1`,
      [changed],
    );
    expect((await waits(changed)).customer, "waits again").not.toBeNull();
    expect(await undo(changed), "changed after it").toBe(false);
  });

  it("belongs to whoever may answer, and to nobody else", async () => {
    const refused = async (who: WebActor, thread: string) =>
      (await clearConversationQueue(business, COMPANY, who, thread).catch(() => "refused")) ===
      "refused";
    const simulated = await write(await contact(anna, "Dario Prova"), "Domanda");
    expect(await refused(reader, simulated), "reads only").toBe(true);
    expect(await refused(luca, simulated), "another shop").toBe(true);
    expect(await refused(sara, simulated), "a colleague").toBe(true);
    await contact(anna, "Elio Prova", { phone: "+12025550112" });
    const shared = await deliver("12025550112", "Ci siete?");
    expect(await refused(giulia, shared), "reads the customer only").toBe(true);
    expect(await refused(anna, shared), "follows the customer").toBe(false);
    const unknown = await deliver("12025550113", "Chi parla?");
    expect(await refused(sara, unknown), "nobody took it yet").toBe(true);
    const stranger = await empty(null);
    await place(stranger, 1);
    const notes = (fields: string) =>
      admin.query(
        `update weft.role_grants g set fields=${fields} from weft.roles r where r.id=g.role_id
           and r.ready_key='site_manager' and g.resource='contact' and g.operation='update'`,
      );
    await notes("array_remove(g.fields,'notes')");
    try {
      expect(await refused(giulia, stranger), "reads an unknown sender").toBe(true);
    } finally {
      await notes("g.fields||'{notes}'");
    }
    expect(await refused(giulia, stranger), "answers an unknown sender").toBe(false);
    const { rows } = await admin.query(
      `insert into weft.conversation_threads(company_id,channel_id,received_by,peer_name,peer_address)
         select company_id,channel_id,operator_id,'Posta Prova','posta@example.test' from weft.mailboxes
           where company_id=$1 returning id`,
      [COMPANY],
    );
    await place(rows[0].id, 1);
    expect(await refused(sara, rows[0].id), "the mailbox of a colleague").toBe(true);
    expect((await names(sara, { search: "Posta Prova" })).length, "not in the list").toBe(0);
    expect((await list(giulia, { search: "posta@example" })).rows[0]).toMatchObject({
      follower: "Giulia",
      mine: true,
    });
    expect(await refused(giulia, rows[0].id), "their own mailbox").toBe(false);
    await admin.query("update weft.conversation_threads set state='archived' where id=$1", [
      simulated,
    ]);
    expect(await refused(anna, simulated), "archived").toBe(true);
  });
});

describe("what a person may do in an open conversation", { timeout: STEPS }, () => {
  const state = (who: WebActor, thread: string, phone?: string) =>
    readConversationState(business, COMPANY, who, thread, phone);

  it("says whether it waits, who may answer and what can go back", async () => {
    const thread = await write(await contact(anna, "Olga Prova"), "Domanda");
    expect(await state(anna, thread)).toEqual({
      waits: true,
      mayAnswer: true,
      left: false,
      opposed: false,
      cleared: null,
      contacts: [],
      others: [],
    });
    expect(await state(reader, thread), "reads only").toMatchObject({ mayAnswer: false });
    expect(await state(luca, thread), "another shop").toBeNull();
    await clearConversationQueue(business, COMPANY, anna, thread);
    expect(await state(anna, thread)).toMatchObject({ waits: false, cleared: { by: "Anna" } });
    await place(thread, -1, { direction: "outbound" });
    expect((await state(anna, thread))?.cleared, "too late to go back").toBeNull();
  });

  it("keeps the right to answer an archived conversation apart from the right to read it", async () => {
    const thread = await write(await contact(anna, "Oreste Prova"), "Domanda");
    await admin.query("update weft.conversation_threads set state='archived' where id=$1", [
      thread,
    ]);
    const reply = (who: WebActor) =>
      sendConversationReply(business, COMPANY, who, {
        threadId: thread,
        clientKey: `reply-${randomUUID()}`,
        body: "Buongiorno",
      }).then(
        () => true,
        () => false,
      );
    // The page shows the form exactly to who can send.
    for (const [name, who, may] of [
      ["archived, may answer", anna, true],
      ["archived, reads only", reader, false],
    ] as const) {
      expect((await state(who, thread))?.mayAnswer, name).toBe(may);
      expect(await reply(who), name).toBe(may);
    }
  });

  it("offers only the person's own contacts with the number or the address of the sender", async () => {
    const number = "+12025550150";
    const thread = await deliver("12025550150", "Chi sono?");
    await admin.query("update weft.conversation_threads set claimed_by=$2 where id=$1", [
      thread,
      anna.id,
    ]);
    const mine = await contact(anna, "Pia Prova", { phone: number });
    await contact(sara, "Pia di Sara", { phone: number });
    await contact(anna, "Altro Numero", { phone: "+12025550151" });
    const offered = async (who: WebActor, id: string, phone?: string) =>
      (await state(who, id, phone))?.contacts;
    expect(await offered(anna, thread), "by number").toEqual([{ id: mine, name: "Pia Prova" }]);
    await admin.query("update weft.conversation_threads set peer_phone=null where id=$1", [thread]);
    expect(await offered(anna, thread), "no number").toEqual([]);
    expect(await offered(anna, thread, "+1 202 555 0150"), "typed").toEqual([
      { id: mine, name: "Pia Prova" },
    ]);

    const address = "quinto@example.test";
    const known = await contact(giulia, "Quinto Prova", { email: address });
    await contact(sara, "Quinto di Sara", { email: address });
    const { rows } = await admin.query(
      `insert into weft.conversation_threads(company_id,channel_id,received_by,peer_address)
         select company_id,channel_id,operator_id,$2 from weft.mailboxes where company_id=$1 returning id`,
      [COMPANY, address],
    );
    expect(await offered(giulia, rows[0].id), "by address").toEqual([
      { id: known, name: "Quinto Prova" },
    ]);
  });

  it("offers to join only an open conversation of the same number", async () => {
    await contact(anna, "Rosa Prova", { phone: "+12025550160" });
    const thread = await deliver("12025550160", "Eccomi");
    const copy = async (change = "") => {
      const { rows } = await admin.query(
        `insert into weft.conversation_threads(company_id,channel_id,received_by,contact_id,wa_peer,peer_phone)
           select company_id,channel_id,received_by,contact_id,wa_peer${change},peer_phone
             from weft.conversation_threads where id=$1 returning id`,
        [thread],
      );
      return rows[0].id as string;
    };
    const others = async () => (await state(anna, thread))?.others.map((other) => other.id);
    expect(await others()).toEqual([]);
    const same = await copy();
    await copy("||'0'");
    expect(await others(), "the same number").toEqual([same]);
    // The line itself marks a new message as leaving.
    await place(same, 1, { direction: "outbound" });
    expect(await others(), "a message that is leaving").toEqual([]);
  });
});

describe("the customer of a colleague", () => {
  const PHONE = "12025550120";
  const gateCode = "QZ4711";
  let customer = "";
  let thread = "";

  beforeAll(async () => {
    customer = await contact(anna, "Fabia Riservata", { phone: `+${PHONE}` });
    thread = await deliver(PHONE, `Il codice del cancello è ${gateCode}`);
  });
  const rowOf = async (who: WebActor, filter = {}) =>
    (await list(who, filter)).rows.filter((row) => row.contactId === customer);

  it("tells a colleague who reads the customer that they wait, and nothing of the message", async () => {
    const [row, ...rest] = await rowOf(giulia);
    expect(rest).toEqual([]);
    // The whole row, so nothing can join it without a decision.
    expect(row, "the whole row").toEqual({
      opens: false,
      since: expect.any(String),
      channelKind: "whatsapp_web",
      lineKey: expect.any(String),
      channelLabel: "WhatsApp Negozio",
      contactId: customer,
      contactName: "Fabia Riservata",
      follower: "Anna",
      mine: false,
      canGive: true,
    });
    expect(await readConversationThread(business, COMPANY, giulia, thread)).toBeNull();
    expect((await rowOf(anna))[0]).toMatchObject({ opens: true, id: thread, mine: true });
  });

  it("tells it no more when the colleague turned the text on", async () => {
    const before = await rowOf(giulia);
    await setConversationText(business, COMPANY, giulia, true);
    try {
      const after = await list(giulia);
      expect(after.showText).toBe(true);
      expect(await rowOf(giulia), "same row").toEqual(before);
      expect(JSON.stringify(after), "no text").not.toContain("cancello");
      expect(JSON.stringify(after), "no gate code").not.toContain(gateCode);
    } finally {
      await setConversationText(business, COMPANY, giulia, false);
    }
  });

  it("tells nothing, not even in a number, to who does not read the customer", async () => {
    for (const [who, label] of [
      [sara, "a colleague"],
      [luca, "another shop"],
    ] as const) {
      const search = await list(who, { search: "Fabia" });
      expect(search.rows, `${label}: row`).toEqual([]);
      expect([search.waiting, search.first], `${label}: number`).toEqual([0, null]);
      expect(await rowOf(who), `${label}: list`).toEqual([]);
      const all = await list(who);
      expect(all.waiting, `${label}: all`).toBe(all.rows.filter((row) => row.since).length);
    }
    expect((await list(giulia, { search: "Fabia" })).waiting).toBe(1);
  });

  it("says nothing of a message that did not leave, and leaves with the wait", async () => {
    await admin.query(
      `update weft.conversation_threads set queue_unsent_since=queue_customer_since-interval '1 day' where id=$1`,
      [thread],
    );
    const { since } = (await rowOf(giulia))[0] ?? {};
    const { rows } = await admin.query(
      "select queue_customer_since as at from weft.conversation_threads where id=$1",
      [thread],
    );
    expect(Date.parse(since ?? ""), "the wait of the customer").toBe(rows[0].at.getTime());
    await admin.query(
      "update weft.conversation_threads set queue_customer_since=null where id=$1",
      [thread],
    );
    expect(await rowOf(giulia), "only unsent").toEqual([]);
    expect((await rowOf(anna))[0], "for who follows").toMatchObject({ customerWaits: false });
    await admin.query(
      `update weft.conversation_threads set queue_customer_since=now(),queue_unsent_since=null where id=$1`,
      [thread],
    );
  });

  it("needs a line that is on, a decided number and the notes of the customer", async () => {
    const without = async (change: string, back: string) => {
      await admin.query(change);
      try {
        return await rowOf(giulia);
      } finally {
        await admin.query(back);
      }
    };
    const set = (value: boolean) =>
      `update weft.conversation_threads set web_conflict=${value} where id='${thread}'`;
    expect(await without(set(true), set(false)), "undecided number").toEqual([]);
    const plugin = (state: string) =>
      `update weft.plugins set state='${state}' where plugin_id='${WEB}'`;
    expect(await without(plugin("disabled"), plugin("enabled")), "line off").toEqual([]);
    // A role that reaches the whole company still stops at the sites of the person.
    await admin.query(contactScope("site", "all"));
    try {
      const wide = (await list(luca, { search: "Fabia" })).rows;
      expect(wide, "a role of the whole company").toEqual([]);
    } finally {
      await admin.query(contactScope("all", "site"));
    }
    for (const field of ["notes", "name"])
      expect(await without(hideField(field), showField(field)), `no ${field}`).toEqual([]);
    expect(await rowOf(giulia)).toHaveLength(1);
  });
});

describe("the text of the last message", { timeout: STEPS }, () => {
  it("leaves the database only for who asked, and only where they open that message", async () => {
    const thread = await write(await contact(anna, "Gino Prova"), "Il mio IBAN è IT00");
    const row = async (who: WebActor) =>
      (await list(who)).rows.find((candidate) => candidate.id === thread);
    const off = await row(anna);
    expect(off).toBeDefined();
    expect(JSON.stringify(await list(anna)), "off at first").not.toContain("IBAN");
    expect(off, "no text at all").not.toHaveProperty("text");
    expect(off, "no sign of it").not.toHaveProperty("reserved");
    await setConversationText(business, COMPANY, anna, true);
    await setConversationText(business, COMPANY, giulia, true);
    try {
      expect(await row(anna), "on").toMatchObject({
        text: "Il mio IBAN è IT00",
        reserved: false,
      });
      // Giulia opens the conversation, but the message stays with who follows the contact.
      expect(await row(giulia), "reserved").toMatchObject({
        text: null,
        reserved: true,
        subject: null,
      });
      expect(JSON.stringify(await list(giulia))).not.toContain("IBAN");
      // A subject names the whole conversation, so it needs every message.
      await admin.query("update weft.conversation_threads set subject='Bonifico' where id=$1", [
        thread,
      ]);
      expect(await row(anna)).toMatchObject({ subject: "Bonifico" });
      await place(thread, -1);
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
           select company_id,'conversation_message',id,$2,'whatsapp','uncertain',false
             from weft.conversation_messages where thread_id=$1 and body='Placed'`,
        [thread, off?.contactId],
      );
      expect(await row(giulia), "the subject of a reserved message").toMatchObject({
        text: "Placed",
        reserved: false,
        subject: null,
      });
      await setConversationText(business, COMPANY, anna, false);
      expect((await list(anna)).showText, "own choice").toBe(false);
      expect((await list(giulia)).showText, "not of the others").toBe(true);
      // The choice belongs to the person and not to the session.
      const again: WebActor = {
        ...giulia,
        credential: { kind: "web", session: await openFullSession(database, giulia.id) },
      };
      expect((await list(again)).showText, "after a new sign-in").toBe(true);
    } finally {
      for (const who of [anna, giulia]) await setConversationText(business, COMPANY, who, false);
    }
  });

  it("keeps the choices inside the company and away from every role", async () => {
    const other = await withCompany(database.pool(MIGRATOR_ROLE), randomUUID(), (client) =>
      client.query("select from weft.conversation_choices"),
    );
    expect(other.rowCount).toBe(0);
    await expect(
      asViewer(business, COMPANY, anna, (client) =>
        client.query("select from weft.conversation_choices"),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("the list", { timeout: STEPS }, () => {
  it("starts from the longest wait, then goes on from the newest, page after page", async () => {
    for (let i = 0; i < 55; i += 1) {
      const thread = await empty(null, `Pagina ${String(i).padStart(2, "0")}`);
      // The first 52 wait, the last three had their answer.
      await place(thread, 1000 - i);
      if (i >= 52) await place(thread, 900 - i, { direction: "outbound" });
      await admin.query(
        "update weft.conversation_threads set last_message_at=now()-make_interval(mins=>$2) where id=$1",
        [thread, 1000 - i],
      );
    }
    const first = await list(giulia, { search: "Pagina" });
    expect(first.waiting).toBe(52);
    expect(first.hasNext).toBe(true);
    expect(first.rows).toHaveLength(50);
    expect(first.rows[0]?.contactName).toBe("Pagina 00");
    expect(first.first).toBe(first.rows[0]?.since);
    const second = await list(giulia, { search: "Pagina", page: 2 });
    expect(
      second.rows.map((row) => row.contactName),
      "the rest",
    ).toEqual(["Pagina 50", "Pagina 51", "Pagina 54", "Pagina 53", "Pagina 52"]);
    expect(second.hasNext).toBe(false);
    expect([second.waiting, second.first], "same number on each page").toEqual([52, first.first]);
    // Who writes on two channels appears twice.
    const twice = await contact(anna, "Doppia Prova");
    await write(twice, "Da qui", "sales");
    await write(twice, "E da qui", "support");
    expect(await names(anna, { search: "Doppia" })).toEqual(["Doppia Prova", "Doppia Prova"]);
    expect(
      await names(anna, { search: "Doppia", kind: "simulated", lineKey: "support" }),
    ).toHaveLength(1);
  });

  it("finds by the name, the number and the address that the person reads", async () => {
    await contact(anna, "Ilario Prova", { phone: "+12025550140", email: "ilario@example.test" });
    await deliver("12025550140", "Salve");
    for (const search of ["ILARIO", "555 0140", "ilario@example"])
      expect(await names(anna, { search }), search).toEqual(["Ilario Prova"]);
    expect(await names(anna, { search: "Salve" }), "never what they wrote").toEqual([]);
    expect(await names(sara, { search: "555 0140" }), "of a colleague").toEqual([]);
    expect(await names(giulia, { search: "555 0140" })).toEqual(["Ilario Prova"]);
    await admin.query(hideField("phone"));
    try {
      expect(await names(giulia, { search: "555 0140" }), "a hidden number").toEqual([]);
      expect(await names(giulia, { search: "Ilario" })).toEqual(["Ilario Prova"]);
    } finally {
      await admin.query(showField("phone"));
    }
    await write(await contact(anna, "Nome Nascosto"), "Salve");
    expect(await names(giulia, { search: "nascosto" })).toEqual(["Nome Nascosto"]);
    await admin.query(hideField("name"));
    try {
      expect(await names(giulia, { search: "nascosto" }), "a hidden name").toEqual([]);
    } finally {
      await admin.query(showField("name"));
    }
  });

  it("keeps the archived conversations apart, and out of the numbers", async () => {
    const customer = await contact(anna, "Livia Archiviata");
    const thread = await write(customer, "Vecchia domanda");
    await admin.query("update weft.conversation_threads set state='archived' where id=$1", [
      thread,
    ]);
    const open = await list(anna, { search: "Livia" });
    expect([open.rows, open.waiting], "not with the open ones").toEqual([[], 0]);
    // Without a search: the name that Sara does not read must not be what hides the row.
    const colleague = (await list(sara, { archived: true })).rows.map((row) => row.id);
    expect(colleague, "archived, of a colleague").not.toContain(thread);
    const archived = await list(anna, { search: "Livia", archived: true });
    expect(archived.rows.map((row) => [row.id, row.since])).toEqual([[thread, null]]);
    expect(archived.waiting).toBe(0);
    // An import or an erasure closes a conversation. It stays with the archived ones.
    await admin.query("update weft.conversation_threads set state='closed' where id=$1", [thread]);
    expect(await names(anna, { search: "Livia" }), "closed").toEqual([]);
    expect(await names(anna, { search: "Livia", archived: true })).toEqual(["Livia Archiviata"]);
  });

  it("leaves out a conversation without a message", async () => {
    const thread = await empty(await contact(giulia, "Vuota Prova"));
    expect(await names(giulia, { search: "Vuota" }), "nothing to show").toEqual([]);
    await place(thread, 5, { direction: "outbound" });
    expect(await names(giulia, { search: "Vuota" })).toEqual(["Vuota Prova"]);
  });

  it("shows the list of before on a database that does not have the queue yet", async () => {
    const thread = await write(await contact(anna, "Nora Prova"), "Salve");
    const list_ = "weft.conversation_queue_list";
    await admin.query(`alter function ${list_} rename to conversation_queue_list_off`);
    try {
      const before = await list(anna, { kind: "simulated", lineKey: "sales" });
      expect([before.ready, before.waiting]).toEqual([false, 0]);
      expect(before.rows.find((row) => row.id === thread)).toMatchObject({
        opens: true,
        since: null,
        contactName: "Nora Prova",
      });
    } finally {
      await admin.query(`alter function ${list_}_off rename to conversation_queue_list`);
    }
    expect((await list(anna)).ready).toBe(true);
  });

  it("answers a customer from the queue and takes them out of it", async () => {
    const thread = await write(await contact(anna, "Mirco Prova"), "A che ora aprite?");
    await sendConversationReply(business, COMPANY, anna, {
      threadId: thread,
      clientKey: `reply-${randomUUID()}`,
      body: "Alle nove.",
    });
    expect((await list(anna, { search: "Mirco" })).rows[0]).toMatchObject({
      since: null,
      lastDirection: "outbound",
      lastStatus: "sent",
    });
  });
});

describe("writing first", { timeout: STEPS }, () => {
  let line = "";
  let elena = "";

  const reasons = async (who: WebActor, contactId: string) =>
    Object.fromEntries(
      ((await readConversationStart(business, COMPANY, who, contactId))?.channels ?? []).map(
        (channel) => [channel.channelKind, channel.reason ?? channel.phone],
      ),
    );
  const start = (who: WebActor, contactId: string, channelId = line) =>
    startConversation(business, COMPANY, who, { contactId, channelId });
  const threads = async () =>
    (await admin.query("select from weft.conversation_threads where channel_id=$1", [line]))
      .rowCount;
  /** The consent of a contact, with its proof, as a plugin keeps it. */
  const consent = async (contactId: string) => {
    for (const resource of ["wa.proof", "wa.state"]) {
      const { rows } = await admin.query(
        `insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
         select company_id,id,$2,$3,'evidence',$4 from weft.plugins where company_id=$1 and plugin_id=$5 returning id`,
        [
          COMPANY,
          resource,
          `${resource}-${contactId}`,
          { use: "archive", withdrawn: false, proof: `wa.proof-${contactId}` },
          CONVERSATIONS_ID,
        ],
      );
      await admin.query(
        `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
         values($1,'plugin',$2,$3,'whatsapp','uncertain',true)`,
        [COMPANY, rows[0].id, contactId],
      );
    }
  };

  beforeAll(async () => {
    await installOfficialPlugin(business, COMPANY, owner, "com.weft.whatsapp-business");
    await whatsappManage(
      { business, companyId: COMPANY, actor: owner },
      "save",
      {
        account: "100",
        line: "200",
        site: milano,
        operators: [anna.id],
        delegated: true,
        purpose: "archive",
      },
      { app: randomUUID(), verify: randomUUID(), token: randomUUID() },
    );
    line = (
      await admin.query(
        "select channel_id from weft.wa_lines where company_id=$1 and account='100'",
        [COMPANY],
      )
    ).rows[0].channel_id;
    await admin.query(
      `update weft.plugins set manifest=jsonb_set(manifest,'{data,consentEvidence}',$2)
       where company_id=$1 and plugin_id=$3`,
      [
        COMPANY,
        {
          state: "wa.state",
          proof: "wa.proof",
          purposes: ["archive"],
          fields: { purpose: "use", proofRef: "proof", revoked: "withdrawn" },
        },
        CONVERSATIONS_ID,
      ],
    );
    elena = await contact(anna, "Elisa Prova", { phone: "+12025550177" });
    await consent(elena);
  }, STEPS);

  it("says for each channel why it is closed, and opens only with the consent of the contact", async () => {
    const asks = await contact(anna, "Elisa Nuova", { phone: "+12025550176" });
    expect(await reasons(anna, asks), "no consent").toMatchObject({
      whatsapp_business: "consent",
      whatsapp_web: "web",
      email: "mail",
    });
    const refused = await start(anna, asks).catch((error) => error.code);
    expect(refused, "refused without consent").toBe("42501");
    await consent(asks);
    expect((await reasons(anna, asks)).whatsapp_business, "with consent").toBe("12025550176");
    // The question itself writes nothing.
    expect(await threads(), "nothing written").toBe(0);
    const bare = await contact(anna, "Senza Numero");
    expect((await reasons(anna, bare)).whatsapp_business, "no number").toBe("phone");
    // A consent given by one contact opens nothing for another.
    const other = await contact(anna, "Elisa Altra", { phone: "+12025550178" });
    expect((await reasons(anna, other)).whatsapp_business, "consent of another").toBe("consent");
  });

  it("is only for the people of the line, and for who follows the contact", async () => {
    const hers = await contact(sara, "Cliente di Sara", { phone: "+12025550179" });
    await consent(hers);
    expect((await reasons(sara, hers)).whatsapp_business, "not on the line").toBe("line");
    await expect(start(sara, hers)).rejects.toMatchObject({ code: "42501" });
    await admin.query(
      "update weft.conversation_queues set operators=operators||$2::uuid where channel_id=$1",
      [line, giulia.id],
    );
    expect((await reasons(giulia, elena)).whatsapp_business, "does not follow").toBe("follow");
    await expect(start(giulia, elena)).rejects.toMatchObject({ code: "42501" });
    expect(await readConversationStart(business, COMPANY, luca, elena), "another shop").toBeNull();
    await expect(start(luca, elena)).rejects.toMatchObject({ code: "42501" });
    await admin.query(contactScope("site", "all"));
    try {
      const wide = await readConversationStart(business, COMPANY, luca, elena);
      expect(wide, "a role of the whole company").toBeNull();
    } finally {
      await admin.query(contactScope("all", "site"));
    }
    await admin.query(hideField("name"));
    try {
      expect(await readConversationStart(business, COMPANY, giulia, elena), "no name").toBeNull();
    } finally {
      await admin.query(showField("name"));
    }
  });

  it("stays closed on a line that is off, and on WhatsApp Web and mail", async () => {
    for (const [name, off, on] of [
      [
        "not delegated",
        "update weft.conversation_queues set delegated=false where channel_id=$1",
        "update weft.conversation_queues set delegated=true where channel_id=$1",
      ],
      [
        "not active",
        "update weft.conversation_channels set active=false where id=$1",
        "update weft.conversation_channels set active=true where id=$1",
      ],
    ] as const) {
      await admin.query(off, [line]);
      try {
        expect((await reasons(anna, elena)).whatsapp_business, name).toBe("off");
        await expect(start(anna, elena), name).rejects.toMatchObject({ code: "42501" });
      } finally {
        await admin.query(on, [line]);
      }
    }
    const { rows } = await admin.query(
      `select channel_id from weft.wa_lines where company_id=$1 and account like 'web:%'
       union all select channel_id from weft.mailboxes where company_id=$1 and channel_id is not null`,
      [COMPANY],
    );
    expect(rows).toHaveLength(2);
    // The line of WhatsApp Web gets the settings that open the other one: it still only answers.
    const web = (
      await admin.query(
        `select q.channel_id,q.operators,q.delegated,q.purpose from weft.conversation_queues q
       join weft.wa_lines l on l.channel_id=q.channel_id where l.company_id=$1 and l.account like 'web:%'`,
        [COMPANY],
      )
    ).rows[0];
    expect(web.operators).toContain(anna.id);
    const settings = (delegated: boolean, purpose: string | null) =>
      admin.query(
        "update weft.conversation_queues set delegated=$2,purpose=$3 where channel_id=$1",
        [web.channel_id, delegated, purpose],
      );
    await settings(true, "archive");
    try {
      for (const { channel_id } of rows) {
        const outcome = await start(anna, elena, channel_id).catch((error) => error.code);
        expect(outcome, "only answers").toBe("42501");
      }
    } finally {
      await settings(web.delegated, web.purpose);
    }
  });

  it("opens one conversation, gives it again, and keeps it out of the list until a message", async () => {
    const thread = await start(anna, elena);
    const again = await start(anna, elena).catch((error) => error.code);
    expect(again, "the same conversation").toBe(thread);
    expect(await threads()).toBe(1);
    expect(await names(anna, { search: "Elisa Prova" }), "nothing to show yet").toEqual([]);
    const channel = async (who: WebActor) =>
      (await readConversationStart(business, COMPANY, who, elena))?.channels.find(
        (one) => one.channelId === line,
      );
    expect(await channel(anna), "the open one").toMatchObject({ thread, reason: null });
    expect((await channel(giulia))?.thread, "of a colleague").toBeNull();
    expect(await readConversationThread(business, COMPANY, anna, thread)).toMatchObject({
      contactName: "Elisa Prova",
      messages: [],
    });
    // Without an approved template nothing leaves: the rule of an old conversation.
    await expect(
      sendConversationReply(business, COMPANY, anna, {
        threadId: thread,
        clientKey: `reply-${randomUUID()}`,
        body: "Buongiorno",
      }),
    ).rejects.toThrow();
  });

  it("gives the conversation of a contact that was merged into this one, and opens no second", async () => {
    const goes = await contact(anna, "Elda Prova", { phone: "+12025550181" });
    await consent(goes);
    const thread = await start(anna, goes);
    const stays = await contact(anna, "Elda Prova Bis");
    // A merge does not pass the consent on: the contact that stays gives its own.
    await consent(stays);
    await mergeContacts(business, COMPANY, owner, stays, goes);
    const before = await threads();
    const again = await start(anna, stays).catch((error) => error.code);
    expect(again, "the inherited conversation").toBe(thread);
    expect(await threads(), "no second one").toBe(before);
    const channels = (await readConversationStart(business, COMPANY, anna, stays))?.channels;
    const found = channels?.find((one) => one.channelId === line);
    expect(found?.thread, "shown for the contact that stays").toBe(thread);
  });

  it("stays closed for who asked to receive no messages", async () => {
    const stopped = await contact(anna, "Fermo Prova", { phone: "+12025550180" });
    await consent(stopped);
    await admin.query(
      `insert into weft.wa_oppositions(company_id,identity_key,manual)
       values($1,weft.wa_key($1,'p:12025550180'),true)`,
      [COMPANY],
    );
    expect((await reasons(anna, stopped)).whatsapp_business, "opposed").toBe("opposed");
    await expect(start(anna, stopped)).rejects.toMatchObject({ code: "42501" });
  });
});

describe("the conversations from before", () => {
  it("enter with their own time, and an old failure does not jump to the top", {
    timeout: 240_000,
  }, async () => {
    const old = await createTestDatabase({ migrate: false });
    try {
      const migrator = await old.connect(MIGRATOR_ROLE);
      const shipped = await loadShippedMigrations();
      const at = shipped.findIndex(({ name }) => name.endsWith("_conversation_queue"));
      await migrate(migrator, shipped.slice(0, at));
      const db = await old.connect("admin");
      const [company, person, channel] = [randomUUID(), randomUUID(), randomUUID()];
      // The rows are there from earlier days: no trigger of today sees them arrive.
      await db.query("set session_replication_role=replica");
      await db.query("insert into weft.companies(id,name) values($1,'Bottega Esempio')", [company]);
      await db.query(
        "insert into weft_auth.users(id,name,email) values($1,'Anna','a@example.test')",
        [person],
      );
      await db.query(
        "insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values($1,$2,'simulated','sales','Sales',$3)",
        [company, channel, person],
      );
      // Each: whether it awaits a reply today, then its messages as direction, status and minutes ago.
      const cases: Record<string, [boolean, [string, string, number, boolean?][]]> = {
        waits: [
          true,
          [
            ["inbound", "received", 40_000],
            ["inbound", "received", 10],
          ],
        ],
        answered: [
          false,
          [
            ["inbound", "received", 50],
            ["outbound", "sent", 40],
          ],
        ],
        "failed yesterday": [
          false,
          [
            ["inbound", "received", 1500],
            ["outbound", "failed", 1440],
          ],
        ],
        "failed long ago": [
          false,
          [
            ["inbound", "received", 60_000],
            ["outbound", "failed", 50_000],
          ],
        ],
        imported: [false, [["inbound", "received", 90_000, true]]],
      };
      const found: Record<string, string> = {};
      for (const [name, [awaiting, messages]] of Object.entries(cases)) {
        const id = randomUUID();
        found[id] = name;
        await db.query(
          "insert into weft.conversation_threads(company_id,id,channel_id,received_by,peer_name,awaiting_reply) values($1,$2,$3,$4,$5,$6)",
          [company, id, channel, person, name, awaiting],
        );
        for (const [direction, status, minutes, imported] of messages)
          await db.query(
            `insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,author_id,delivery_status,body,origin,label,imported,sent_at,created_at)
             values($1,$2,$3,$4,$5,$6,'Prima','whatsapp','uncertain',$7,now()-make_interval(mins=>$8),now()-make_interval(mins=>$8))`,
            [
              company,
              channel,
              id,
              direction,
              direction === "outbound" ? person : null,
              status,
              imported ?? false,
              minutes,
            ],
          );
      }
      await migrate(migrator, shipped);
      const { rows } = await db.query(
        `select id,round(extract(epoch from now()-least(queue_customer_since,queue_unsent_since))/60)::integer as wait,
           queue_cleared_at is not null as line,queue_cleared_by as by from weft.conversation_threads`,
      );
      const result = Object.fromEntries(
        rows.map((row) => [found[row.id], [row.wait, row.line, row.by]]),
      );
      const near = (minutes: number) => expect.closeTo(minutes, -1);
      expect(result).toEqual({
        waits: [near(40_000), false, null],
        answered: [null, false, null],
        "failed yesterday": [near(1500), false, null],
        "failed long ago": [null, true, null],
        imported: [null, false, null],
      });
      const forced = await db.query(
        `select relname from pg_class where relnamespace='weft'::regnamespace and not relforcerowsecurity
           and relname in('conversation_threads','conversation_messages','conversation_channels','contacts')`,
      );
      expect(forced.rows, "the policies are forced again").toEqual([]);
    } finally {
      await old.drop();
    }
  });
});

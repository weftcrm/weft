// SPDX-License-Identifier: AGPL-3.0-only
// The first step of a restored copy: what waits, who may enter, and the way in
// that the console gives to an owner.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATOR_ROLE, RUNTIME_ROLE, withCompany } from "../../src/index.ts";
import { createOwner, issueInstallCode } from "../../src/owner.ts";
import { completePasswordReset, resetLinkKey } from "../../src/password-reset.ts";
import {
  closeReview,
  type Decision,
  INTERNAL,
  inReview,
  readReview,
  renewOwner,
  reopenSetup,
  setPhase,
  WAITING,
} from "../../src/recovery-review.ts";
import { CUSTODY, OUTSIDE } from "../../src/recovery-state.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const [olga, otto, anna, bruno, custodian, contact, site] = Array.from({ length: 7 }, () =>
  randomUUID(),
) as [string, string, string, string, string, string, string];
const SECRET = "a".repeat(64);
const PAGE = "https://weft.example.org/reset-password";
let db: TestDatabase;
let migrator: pg.Pool;
let runtime: pg.Pool;

// One waiting row of each kind, and the internal work beside it.
const RESTORED = `
  insert into weft_auth.users(id,name,email,deactivated_at) values
    ('${olga}','Olga','olga@example.org','infinity'),('${otto}','Otto','otto@example.org','infinity'),('${anna}','Anna','anna@example.org','infinity'),
    ('${bruno}','Bruno','bruno@example.org','infinity'),
    ('${custodian}','Waiting for a holder','${CUSTODY}',now());
  insert into weft_auth.two_factors(user_id,secret) values ('${olga}',decode(repeat('01',48),'hex'));
  update weft_auth.users set two_factor_enabled=true where id='${olga}';
  insert into weft_auth.accounts(user_id,account_id,provider_id,password)
    select id,id::text,'credential','old' from weft_auth.users;
  insert into weft.user_roles(company_id,user_id,role_id) select '${company}',p::uuid,id from weft.roles,unnest(array['${olga}','${otto}']) p where ready_key='owner';
  insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
    select '${company}','${contact}','person','Mara','${site}','${custodian}','${olga}',id from weft.contact_statuses limit 1;
  insert into weft.jobs(company_id,kind,payload,state,finished_at,last_error) values
    ('${company}','core.password_reset.requested','{}','queued',null,null),('${company}','sample.later','{}','failed',now(),'x'),
    ('${company}','core.ping','{}','queued',null,null);
  insert into weft.outbox(company_id,kind,payload) values ('${company}','core.password_reset.requested','{}'),('${company}','core.ping','{}');
  insert into weft.schedules(company_id,kind,payload,next_run_at) values ('${company}','sample.report','{}',now());
  insert into weft.external_effects(company_id,effect_key,payload,idempotency_key,state) values
    ('${company}','mail.one','{"template":"password_reset"}','one','pending'),('${company}','mail.two','{"template":"task_assigned"}','two','pending'),
    ('${company}','mail.three','{"template":"task_assigned"}','three','pending');
  insert into weft.conversation_messages(company_id,thread_id,channel_id,direction,delivery_status,body,origin,label)
    values ('${company}',gen_random_uuid(),gen_random_uuid(),'outbound','queued','Sample','whatsapp','sample');
  insert into weft.conversation_sequence_enrollments(company_id,sequence_id,contact_id,thread_id,author_id,channel_kind,line_key,current_step,state,next_due_at,step_snapshot,name_snapshot)
    values ('${company}',gen_random_uuid(),'${contact}',gen_random_uuid(),'${olga}','email','main',1,'active',now(),'[]','Sample');
  insert into weft.plugin_jobs(company_id,plugin,job_key) values ('${company}',gen_random_uuid(),'nightly');
  insert into weft.wa_events(company_id,fingerprint,account,phone_id,external_id,payload) values ('${company}',sha256('e'),'one','two','three','{}');
  insert into weft.meta_requests(company_id,lead_key,lead) values ('${company}',sha256('l'),'4');`;

const LEFT = `select 'job' as what,kind||' '||state as v from weft.jobs
  union all select 'outbox',kind||' '||(dispatched_at is null) from weft.outbox
  union all select 'timer',state from weft.schedules
  union all select 'effect',effect_key||' '||state from weft.external_effects
  union all select 'message',delivery_status from weft.conversation_messages
  union all select 'sequence',state from weft.conversation_sequence_enrollments
  union all select 'plugin',state from weft.plugin_jobs
  union all select 'received',(payload is not null)::text from weft.wa_events
  union all select 'lead',(lead is not null)::text from weft.meta_requests order by 1,2`;

const undo = new Error("undo");
/** Runs as the migrator inside a transaction that never commits. */
async function trial(work: (client: pg.PoolClient) => Promise<void>) {
  await withCompany(migrator, company, async (client) => {
    await work(client);
    throw undo;
  }).catch((error) => {
    if (error !== undo) throw error;
  });
}
/** The role of an owner asks for a second factor: without it the sign-in is not complete. */
const signIn = (client: pg.ClientBase, person: string, complete = true) =>
  client.query(
    `insert into weft_auth.sessions(user_id,token,expires_at,credential_version,first_factor,second_factor_at)
       select id,gen_random_uuid()::text,now()+interval '1 hour',credential_version,'password',case when $2 then now() end
         from weft_auth.users where id=$1`,
    [person, complete],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  migrator = db.pool(MIGRATOR_ROLE);
  runtime = db.pool(RUNTIME_ROLE);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies(id,name) values ($1,'Sample')", [company]),
  );
  const admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await admin.query("set session_replication_role=replica");
  await admin.query(RESTORED);
}, 120_000);
afterAll(() => db?.drop());

/** An owner the console admitted enrols a new second factor and signs in. */
async function enter(client: pg.ClientBase, person = olga, complete = true) {
  await renewOwner(client, person, SECRET, PAGE);
  await client.query(
    "insert into weft_auth.two_factors(user_id,secret) values ($1,decode(repeat('02',48),'hex'))",
    [person],
  );
  await client.query("update weft_auth.users set two_factor_enabled=true where id=$1", [person]);
  await signIn(client, person, complete);
}
/** The decision of a person who saw everything, releases some rows and admits some people. */
async function decide(client: pg.ClientBase, release: RegExp | null, people: string[] = []) {
  const { waiting } = await readReview(client);
  return {
    shown: waiting.map((item) => item.id),
    release: waiting.filter((item) => release?.test(item.kind)).map((item) => item.id),
    enter: people,
  };
}

// The other tables a worker changes, or that hold a due time or a lease, with
// the reason why nothing leaves a restored copy from there.
const QUIET: Record<string, string> = {
  ...Object.fromEntries(Object.keys(OUTSIDE).map((table) => [table, "deleted by the restore"])),
  action_attempts: "calls in progress, closed by the worker",
  activities: "the agenda of a person",
  after_sales: "an erased contact",
  ai_accounts: "every account is being disconnected",
  ai_budget: "a counter",
  ai_reservations: "a counter",
  assistant_confirmation_steps: "every connection is revoked",
  audit_facts: "erasure",
  audit_retention: "erasure",
  automation_rules: "every rule is paused",
  conversation_threads: "the person who took a conversation",
  direct_calls: "a finished or lost call",
  duplicate_checks: "an erased contact",
  file_byte_drops: "erasure",
  file_capabilities: "revoked by the restore",
  file_uploads: "erasure",
  files: "erasure",
  index_builds: "internal work",
  notification_mail_sent: "a counter",
  notifications: "read inside Weft",
  plugin_event_contexts: "deleted by the restore",
  push_devices: "deleted by the restore",
  push_queue: "deleted with the devices",
  quote_line_facts: "internal work",
  quote_prints: "internal work",
  record_ai_events: "a finished answer",
  record_ai_turns: "a finished answer",
  sms_codes: "expired by the restore",
  task_changes: "erasure",
  team_effects: "a note of a finished change",
  wa_lines: "off until an owner connects it",
  web_reminder_sites: "settings",
};

it("knows every table where work waits for a worker", async () => {
  const { rows } = await migrator.query<{ name: string }>(
    `with work as (select coalesce(prosrc,'')||coalesce(pg_get_function_sqlbody(oid),'') as source from pg_proc p
         where pronamespace='weft'::regnamespace and prokind='f' and not has_function_privilege('weft_business',oid,'execute')
           and (has_function_privilege('weft_jobs',oid,'execute') or has_function_privilege('weft_indexer',oid,'execute')))
     select distinct c.relname as name from pg_class c where c.relnamespace='weft'::regnamespace and c.relkind='r' and (
       exists(select from work where source~('(update|delete from)\\s+(only\\s+)?weft\\.'||c.relname||'\\M'))
       or exists(select from pg_attribute a where a.attrelid=c.oid and a.attnum>0 and not attisdropped
         and a.attname~'(^due|lease|claim|available|^next|retry|queued|attempt|run_at|plan_at|scheduled|dispatched)')) order by 1`,
  );
  const names = rows.map((row) => row.name);
  const paused = WAITING.map((source) => source.from.replace("weft.", ""));
  expect(names.filter((name) => !paused.includes(name) && !QUIET[name])).toEqual([]);
  expect(Object.keys(QUIET).filter((name) => !names.includes(name) && !(name in OUTSIDE))).toEqual(
    [],
  );
});

it("shows each waiting row, the people, and what waits for a holder", async () => {
  await trial(async (client) => {
    const review = await readReview(client);
    expect(review.waiting.map((item) => item.kind)).toEqual([
      "job: core.password_reset.requested",
      "job: sample.later",
      "next job: core.password_reset.requested",
      "timer: sample.report",
      "message: password_reset",
      "message: task_assigned",
      "message: task_assigned",
      "conversation message: whatsapp",
      "sequence: email",
      "plugin job: nightly",
      "RECEIVED message: whatsapp",
      "RECEIVED lead: meta",
    ]);
    expect(new Set(review.waiting.map((item) => item.id)).size).toBe(12);
    expect(review.people.map((person) => person.name)).toEqual(["Anna", "Bruno"]);
    expect(review.owners.map((person) => [person.name, person.active])).toEqual([
      ["Olga", false],
      ["Otto", false],
    ]);
    expect(review).toMatchObject({ owner: false, codes: 0, custody: { contacts: 1 } });
  });
  expect(INTERNAL).not.toContain("core.password_reset.requested");
});

const left = async (client: pg.ClientBase) =>
  (await client.query<{ what: string; v: string }>(LEFT)).rows.map((row) => `${row.what} ${row.v}`);
const DONE = [
  "effect mail.one failed",
  "effect mail.three failed",
  "effect mail.two failed",
  "job core.password_reset.requested dead",
  "job core.ping queued",
  "job sample.later dead",
  "lead false",
  "message failed",
  "outbox core.password_reset.requested false",
  "outbox core.ping true",
  "plugin cancelled",
  "received false",
  "sequence stopped_manual",
  "timer paused",
];

it("cancels what nobody released, and lets in only who was named", async () => {
  await trial(async (client) => {
    await setPhase(client, "review");
    await enter(client);
    await closeReview(client, company, await decide(client, null, [anna]));
    expect(await left(client)).toEqual(DONE);
    expect(await inReview(client)).toBe(false);
    const { rows } = await client.query(
      "select name,deactivated_at is null as active,isfinite(deactivated_at) as dismissed from weft_auth.users where id<>$1 order by name",
      [custodian],
    );
    expect(rows).toEqual([
      { name: "Anna", active: true, dismissed: null },
      { name: "Bruno", active: false, dismissed: true },
      { name: "Olga", active: true, dismissed: null },
      // An owner nobody admitted stays out, like everybody else.
      { name: "Otto", active: false, dismissed: true },
    ]);
    const facts = await client.query(
      "select action_id||' '||target_id as v from weft.audit_facts where actor_name='recovery' order by 1",
    );
    expect(facts.rows.map((row) => row.v)).toEqual([
      `core.recovery.owner_renewed ${olga}`,
      `core.recovery.person_admitted ${anna}`,
      `core.recovery.review_closed ${company}`,
    ]);
  });
});

it("releases a row and not its kind", async () => {
  await trial(async (client) => {
    await setPhase(client, "review");
    await enter(client);
    const decision = await decide(client, /task_assigned/);
    const { rows } = await client.query(
      "select id from weft.external_effects where effect_key='mail.two'",
    );
    await closeReview(client, company, {
      ...decision,
      release: [`weft.external_effects:${rows[0]?.id}`],
    });
    expect(await left(client)).toEqual(
      DONE.map((line) => line.replace("two failed", "two pending")),
    );
  });
});

it("changes nothing when the set is not the one that was shown", async () => {
  await trial(async (client) => {
    await setPhase(client, "review");
    await enter(client);
    const before = await left(client);
    const decision = await decide(client, null);
    for (const changed of [
      { ...decision, shown: decision.shown.slice(1) },
      { ...decision, shown: [...decision.shown, `weft.jobs:${randomUUID()}`] },
      { ...decision, release: [`weft.jobs:${randomUUID()}`] },
      { ...decision, enter: [olga] },
      { ...decision, enter: [otto] },
      { ...decision, enter: [custodian] },
    ] satisfies Decision[])
      await expect(closeReview(client, company, changed)).rejects.toThrow("The review changed");
    // One that arrived between the list and the answer.
    await client.query(
      "insert into weft.jobs(company_id,kind,payload,state) values ($1,'sample.new','{}','queued')",
      [company],
    );
    await expect(closeReview(client, company, decision)).rejects.toThrow("The review changed");
    expect(await left(client)).toEqual([...before, "job sample.new queued"].sort());
    expect(await inReview(client)).toBe(true);
  });
});

it("closes only with an owner inside", async () => {
  await trial(async (client) => {
    await expect(closeReview(client, company, await decide(client, null))).rejects.toThrow(
      "No review is open",
    );
    await setPhase(client, "review");
    await renewOwner(client, olga, SECRET, PAGE);
    await expect(closeReview(client, company, await decide(client, null))).rejects.toThrow(
      "No owner has signed in",
    );
  });
  // A sign-in that still owes the second factor is not enough.
  await trial(async (client) => {
    await setPhase(client, "review");
    await enter(client, olga, false);
    await expect(closeReview(client, company, await decide(client, null))).rejects.toThrow(
      "No owner has signed in",
    );
  });
});

it("writes the phase with the decision or not at all", async () => {
  await trial(async (client) => {
    await setPhase(client, "review");
    await client.query("savepoint decision");
    await enter(client);
    await closeReview(client, company, await decide(client, null));
    expect(await inReview(client)).toBe(false);
    await client.query("rollback to savepoint decision");
    expect(await inReview(client)).toBe(true);
    expect((await readReview(client)).waiting).toHaveLength(12);
  });
  expect(await inReview(migrator as unknown as pg.ClientBase)).toBe(false);
});

it("lets nobody sign in who is suspended, owners included", async () => {
  for (const person of [olga, otto, anna])
    await expect(withCompany(runtime, company, (client) => signIn(client, person))).rejects.toThrow(
      "deactivated",
    );
});

it("admits one owner with a new sign-in and stops the old one", async () => {
  await withCompany(migrator, company, async (client) => {
    await client.query(
      "insert into weft_auth.recovery_codes(user_id,code_hash) values ($1,sha256('c'))",
      [olga],
    );
  });
  const link = await withCompany(migrator, company, (client) =>
    renewOwner(client, olga, SECRET, PAGE),
  );
  const state = async () =>
    (
      await migrator.query(
        `select u.two_factor_enabled as factor,u.credential_version as version,a.password,
           (select count(*)::integer from weft_auth.sessions where user_id=u.id) as sessions,
           (select count(*)::integer from weft_auth.recovery_codes where user_id=u.id) as codes
           from weft_auth.users u join weft_auth.accounts a on a.user_id=u.id where u.id=$1`,
        [olga],
      )
    ).rows[0];
  expect(await state()).toEqual({
    factor: false,
    version: 2,
    password: "reset required",
    sessions: 0,
    codes: 0,
  });
  expect(link).toMatch(/^https:\/\/weft\.example\.org\/reset-password#token=wpr_/);
  const token = link.split("#token=")[1];
  expect(
    await completePasswordReset(
      runtime,
      company,
      resetLinkKey(SECRET),
      { token },
      async () => "new hash",
    ),
  ).toMatchObject({ ok: true });
  expect(await state()).toMatchObject({ password: "new hash", version: 3 });
  await withCompany(migrator, company, async (client) => {
    for (const person of [anna, custodian])
      await expect(renewOwner(client, person, SECRET, PAGE)).rejects.toThrow("Not an owner");
    expect((await readReview(client)).owners.map((person) => person.active)).toEqual([true, false]);
    await expect(reopenSetup(client, company)).rejects.toThrow("An owner is active");
  });
});

it("lets a new person become the owner when no owner is left", async () => {
  await migrator.query("update weft_auth.users set deactivated_at=now() where id=$1", [olga]);
  // Otto is still suspended. The page of the first owner works.
  await withCompany(migrator, company, (client) => reopenSetup(client, company));
  const code = await issueInstallCode(migrator, company);
  const created = await createOwner(
    runtime,
    company,
    { code, name: "Nora", email: "nora@example.org" },
    async () => "hash",
  );
  const { rows } = await migrator.query(
    "select id,deactivated_at is null as active from weft_auth.users where name in ('Nora','Olga') order by name",
  );
  expect(rows).toEqual([
    { id: created, active: true },
    { id: olga, active: false },
  ]);
  await withCompany(migrator, company, async (client) => {
    await expect(reopenSetup(client, company)).rejects.toThrow("An owner is active");
    // A dismissed owner never comes back.
    await expect(renewOwner(client, olga, SECRET, PAGE)).rejects.toThrow("Not an owner");
  });
});

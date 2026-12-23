// SPDX-License-Identifier: AGPL-3.0-only
// The first step of a restored copy: what the database refuses to the web, what
// waits, who may enter, and the way in for an owner without a sign-in.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { BUSINESS_ROLE, MIGRATOR_ROLE, RUNTIME_ROLE, withCompany } from "../../src/index.ts";
import { createOwner, issueInstallCode } from "../../src/owner.ts";
import { completePasswordReset, resetLinkKey } from "../../src/password-reset.ts";
import {
  CLOSED,
  closeReview,
  type Decision,
  INTERNAL,
  inReview,
  readReview,
  renewOwner,
  reopenSetup,
  startReview,
  WAITING,
} from "../../src/recovery-review.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const [olga, anna, bruno, contact] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const SECRET = "a".repeat(64);
const PAGE = "https://weft.example.org/reset-password";
let db: TestDatabase;
let migrator: pg.Pool;
let runtime: pg.Pool;

// One waiting row of each kind, and the internal work beside it.
const RESTORED = `
  insert into weft_auth.users(id,name,email,deactivated_at) values
    ('${olga}','Olga','olga@example.org',null),('${anna}','Anna','anna@example.org','infinity'),
    ('${bruno}','Bruno','bruno@example.org','infinity');
  insert into weft_auth.two_factors(user_id,secret) values ('${olga}',decode(repeat('01',48),'hex'));
  update weft_auth.users set two_factor_enabled=true where id='${olga}';
  insert into weft_auth.accounts(user_id,account_id,provider_id,password)
    select id,id::text,'credential','old' from weft_auth.users;
  insert into weft.user_roles(company_id,user_id,role_id) select '${company}','${olga}',id from weft.roles where ready_key='owner';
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
  insert into weft.plugin_jobs(company_id,plugin,job_key) values ('${company}',gen_random_uuid(),'nightly');`;

const LEFT = `select 'job' as what,kind||' '||state as v from weft.jobs
  union all select 'outbox',kind||' '||(dispatched_at is null) from weft.outbox
  union all select 'timer',state from weft.schedules
  union all select 'effect',effect_key||' '||state from weft.external_effects
  union all select 'message',delivery_status from weft.conversation_messages
  union all select 'sequence',state from weft.conversation_sequence_enrollments
  union all select 'plugin',state from weft.plugin_jobs order by 1,2`;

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

it("closes exactly the listed functions, and gives them back", async () => {
  const granted = async (client: pg.ClientBase) =>
    (
      await client.query<{ v: string }>(
        `select r||' '||p.oid::regprocedure as v from pg_proc p,unnest($1::text[]) r
           where has_function_privilege(r,p.oid,'execute') and pronamespace='weft'::regnamespace order by 1`,
        [[BUSINESS_ROLE, RUNTIME_ROLE]],
      )
    ).rows.map((row) => row.v);
  await trial(async (client) => {
    const before = await granted(client);
    expect(await inReview(client)).toBe(false);
    await startReview(client);
    expect(await inReview(client)).toBe(true);
    const after = await granted(client);
    const name = (value: string) => value.replace(/^(\w+) (?:weft\.)?(\w+)\(.*$/, "$1 $2");
    expect([...new Set(before.filter((v) => !after.includes(v)).map(name))].sort()).toEqual(
      Object.entries(CLOSED)
        .flatMap(([role, names]) => names.map((item) => `${role} ${item}`))
        .sort(),
    );
    await signIn(client, olga);
    await closeReview(client, company, { release: [], enter: [] });
    expect(await inReview(client)).toBe(false);
    expect(await granted(client)).toEqual(before);
  });
});

// These work without a signed-in person and stay open: limits, text helpers,
// and the answer to whether the mail plugin exists.
const HARMLESS = [
  "disk_admits",
  "disk_admits_action",
  "document_key",
  "document_trim",
  "file_limits",
  "mail_gateway",
  "record_contract_limits",
  "tax_div_half_up",
];

it("leaves no web function open that works without a signed-in person", async () => {
  const { rows } = await migrator.query<{ name: string; source: string; web: boolean }>(
    `select proname as name,coalesce(prosrc,'')||coalesce(pg_get_function_sqlbody(oid),'') as source,
       has_function_privilege($1,oid,'execute') as web
       from pg_proc where pronamespace in ('weft'::regnamespace,'weft_auth'::regnamespace) and prokind='f'`,
    [BUSINESS_ROLE],
  );
  const source = new Map<string, string>();
  for (const row of rows)
    source.set(row.name, (source.get(row.name) ?? "") + row.source.replace(/--.*/g, ""));
  const proves = new Map<string, boolean>();
  const proven = (name: string): boolean => {
    const known = proves.get(name);
    if (known !== undefined) return known;
    proves.set(name, false);
    const text = source.get(name) ?? "";
    const calls = [...text.matchAll(/weft(?:_auth)?\.([a-z_0-9]+)\s*\(/g)].map((m) => m[1] ?? "");
    const answer =
      /session_proofs/.test(text) || calls.some((call) => source.has(call) && proven(call));
    proves.set(name, answer);
    return answer;
  };
  const open = [...new Set(rows.filter((row) => row.web).map((row) => row.name))]
    .filter((name) => !proven(name) && !CLOSED[BUSINESS_ROLE]?.includes(name))
    .sort();
  expect(open).toEqual(HARMLESS);
});

// A table with a due time or a lease is work. Each is paused, or named here
// with the reason why it cannot reach anybody from a restored copy.
const QUIET: Record<string, string> = {
  action_attempts: "calls in progress, closed by the worker",
  activities: "the agenda of a person",
  ai_accounts: "every account is being disconnected",
  assistant_confirmation_steps: "every connection is revoked",
  audit_retention: "erasure",
  automation_rules: "every rule is paused",
  calendar_accounts: "disconnected with the plugin",
  calendar_revocations: "gives a permission back to the provider",
  conversation_threads: "the person who took a conversation",
  direct_calls: "a finished or lost call",
  file_byte_drops: "erasure",
  inbound_keys: "deleted by the restore",
  meta_forms: "deleted with the plugin",
  meta_requests: "waits for the plugin and its keys",
  push_queue: "deleted with the devices",
  sms_codes: "expired by the restore",
  sms_settings: "deleted with the plugin",
  wa_events: "a download, waits for the plugin",
  web_reminder_sites: "settings",
};

it("knows every table that can start work", async () => {
  const { rows } = await migrator.query<{ name: string }>(
    `select distinct c.relname as name from pg_class c join pg_attribute a on a.attrelid=c.oid and a.attnum>0
       where c.relnamespace='weft'::regnamespace and c.relkind='r'
         and a.attname~'(^due|lease|claim|available|^next|retry|queued|attempt|run_at|plan_at|scheduled|dispatched)' order by 1`,
  );
  const paused = WAITING.map((source) => source.from.replace("weft.", ""));
  expect(rows.map((row) => row.name).filter((name) => !paused.includes(name))).toEqual(
    Object.keys(QUIET).sort(),
  );
});

it("counts outside work by kind and never the internal work", async () => {
  await trial(async (client) => {
    const { waiting, people, owner } = await readReview(client);
    expect(waiting).toEqual([
      { kind: "job: core.password_reset.requested", count: 1 },
      { kind: "job: sample.later", count: 1 },
      { kind: "next job: core.password_reset.requested", count: 1 },
      { kind: "timer: sample.report", count: 1 },
      { kind: "message: password_reset", count: 1 },
      { kind: "message: task_assigned", count: 2 },
      { kind: "conversation message: whatsapp", count: 1 },
      { kind: "sequence: email", count: 1 },
      { kind: "plugin job: nightly", count: 1 },
    ]);
    expect(people.map((person) => person.name)).toEqual(["Anna", "Bruno"]);
    expect(owner).toBe(false);
  });
  expect(INTERNAL).not.toContain("core.password_reset.requested");
});

async function closed(client: pg.ClientBase, decision: Decision) {
  await startReview(client);
  await signIn(client, olga);
  await closeReview(client, company, decision);
  const left = (await client.query<{ what: string; v: string }>(LEFT)).rows;
  return left.map((row) => `${row.what} ${row.v}`);
}
const DONE = [
  "effect mail.one failed",
  "effect mail.three failed",
  "effect mail.two failed",
  "job core.password_reset.requested dead",
  "job core.ping queued",
  "job sample.later dead",
  "message failed",
  "outbox core.password_reset.requested false",
  "outbox core.ping true",
  "plugin cancelled",
  "sequence stopped_manual",
  "timer paused",
];

it("cancels what nobody released, and lets in only who was named", async () => {
  await trial(async (client) => {
    expect(await closed(client, { release: [], enter: [anna] })).toEqual(DONE);
    const { rows } = await client.query(
      "select name,deactivated_at is null as active,isfinite(deactivated_at) as dismissed from weft_auth.users order by name",
    );
    expect(rows).toEqual([
      { name: "Anna", active: true, dismissed: null },
      { name: "Bruno", active: false, dismissed: true },
      { name: "Olga", active: true, dismissed: null },
    ]);
    const facts = await client.query(
      "select action_id||' '||target_id as v from weft.audit_facts where actor_name='recovery' order by 1",
    );
    expect(facts.rows.map((row) => row.v)).toEqual([
      `core.recovery.person_admitted ${anna}`,
      `core.recovery.review_closed ${company}`,
    ]);
  });
});

it("releases one kind and cancels the others", async () => {
  await trial(async (client) => {
    expect(await closed(client, { release: ["message: task_assigned"], enter: [] })).toEqual(
      DONE.map((line) => line.replace(/(three|two) failed/, "$1 pending")),
    );
  });
});

it("closes only with an owner inside, and only what it showed", async () => {
  const nothing = { release: [], enter: [] };
  await trial(async (client) => {
    await expect(closeReview(client, company, nothing)).rejects.toThrow("No review is open");
    await startReview(client);
    await expect(closeReview(client, company, nothing)).rejects.toThrow("No owner has signed in");
    await signIn(client, olga);
    for (const changed of [
      { release: ["job: other"], enter: [] },
      { release: [], enter: [olga] },
    ])
      await expect(closeReview(client, company, changed)).rejects.toThrow("The review changed");
  });
  // A sign-in that still owes the second factor is not enough.
  await trial(async (client) => {
    await startReview(client);
    await signIn(client, olga, false);
    expect(await readReview(client)).toMatchObject({ owner: false, codes: 1 });
    await expect(closeReview(client, company, nothing)).rejects.toThrow("No owner has signed in");
  });
});

it("refuses the web and the people who are suspended", async () => {
  await withCompany(migrator, company, startReview);
  try {
    for (const [role, sql] of [
      [BUSINESS_ROLE, "select weft.team_reactivate_person(gen_random_uuid(),gen_random_uuid())"],
      [BUSINESS_ROLE, "select weft.sms_webhook_load()"],
      [RUNTIME_ROLE, "select weft.oauth_client(gen_random_uuid())"],
    ] as const)
      await expect(
        withCompany(db.pool(role), company, (client) => client.query(sql)),
      ).rejects.toMatchObject({ code: "42501" });
    await expect(withCompany(runtime, company, (c) => signIn(c, anna))).rejects.toThrow(
      "deactivated",
    );
  } finally {
    await withCompany(migrator, company, async (client) => {
      await signIn(client, olga);
      await closeReview(client, company, { release: [], enter: [] });
    });
  }
});

it("gives an active owner a new sign-in and stops the old one", async () => {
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
    await expect(renewOwner(client, anna, SECRET, PAGE)).rejects.toThrow("Not an active owner");
    await expect(reopenSetup(client, company)).rejects.toThrow("An owner is active");
  });
});

it("lets a new person become the owner when no owner is left", async () => {
  await migrator.query("update weft_auth.users set deactivated_at=now() where id=$1", [olga]);
  // During the review: the page of the first owner still works.
  await withCompany(migrator, company, async (client) => {
    await startReview(client);
    await reopenSetup(client, company);
  });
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
  });
});

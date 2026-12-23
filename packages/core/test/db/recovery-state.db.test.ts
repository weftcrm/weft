// SPDX-License-Identifier: AGPL-3.0-only
// A copy restored from an older archive takes the decisions made after it. The
// same scenario runs once per mutant: one changed fragment of one statement
// must change exactly the fact that statement protects.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATOR_ROLE, RUNTIME_ROLE, withCompany } from "../../src/index.ts";
import {
  applyState,
  currentState,
  openReviews,
  type RecoveryState,
} from "../../src/recovery-state.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const ids = new Map<string, string>();
const id = (name: string) => {
  if (!ids.has(name)) ids.set(name, randomUUID());
  return ids.get(name) as string;
};
const names = (values: string[]) =>
  values.map((value) => [...ids].find(([, item]) => item === value)?.[0] ?? value).sort();
const PEOPLE = ["olga", "otto", "anna", "bruno", "carla", "dario", "elena"];
let db: TestDatabase;
let migrator: pg.Pool;
let state: RecoveryState;

// What the archive holds. Foreign keys are off: each row stands for a record
// the application creates with many others around it.
const ARCHIVE = () => `
  insert into weft_auth.users(id,name,email,credential_version,two_factor_enabled,deactivated_at) values
    ${PEOPLE.map((name) => `('${id(name)}','${name}','${name}@example.org',1,${name === "dario" || name === "carla"},${name === "elena" ? "now()" : "null"})`)};
  insert into weft_auth.accounts(user_id,account_id,provider_id,password)
    select id,id::text,'credential','old' from weft_auth.users;
  insert into weft_auth.two_factors(user_id,secret) values ('${id("dario")}',decode(repeat('01',48),'hex')),('${id("carla")}',decode(repeat('02',48),'hex'));
  insert into weft_auth.recovery_codes(user_id,code_hash) values ('${id("dario")}',sha256('code'));
  insert into weft_auth.sessions(user_id,token,expires_at,credential_version,first_factor)
    select id,name,now()+interval '1 day',1,'password' from weft_auth.users where name='anna';
  insert into weft_auth.password_resets(id,user_id,token_hash,credential_version,expires_at)
    values (gen_random_uuid(),'${id("anna")}',sha256('reset'),1,now()+interval '1 hour');
  insert into weft.install_codes(company_id,code_hash,expires_at) values ('${company}',sha256('code'),now()+interval '1 day');
  insert into weft.sites(company_id,id,name) values ('${company}','${id("north")}','North'),('${company}','${id("south")}','South');
  insert into weft.roles(company_id,id,name,assistants_allowed,second_factor_required)
    values ('${company}','${id("own")}','Own',true,false);
  insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope) values
    ('${company}','${id("own")}','contact','read',array['name'],'all'),
    ('${company}','${id("own")}','contact','update',array['name'],'all');
  insert into weft.user_roles(company_id,user_id,role_id)
    select '${company}',u.id,r.id from weft_auth.users u join weft.roles r on r.company_id='${company}'
    where (u.name in ('olga','otto') and r.ready_key='owner') or (u.name in ('anna','bruno','carla','dario') and r.id='${id("own")}')
      or (u.name='anna' and r.ready_key='owner');
  insert into weft.user_sites(company_id,user_id,site_id) values ('${company}','${id("anna")}','${id("north")}');
  insert into weft.record_shares(company_id,id,resource,record_id,user_id) values
    ('${company}','${id("shared")}','contact','${id("mara")}','${id("anna")}'),
    ('${company}','${id("unshared")}','contact','${id("mara")}','${id("bruno")}');
  insert into weft.assistant_connections(company_id,id,person,label,kind,level,state,credential_version,generation)
    values ('${company}','${id("assistant")}','${id("anna")}','Assistant','access','read','live',1,0);
  insert into weft.assistant_tokens(company_id,connection,token_hash,audience,expires_at,read_only)
    values ('${company}','${id("assistant")}',sha256('token'),'mcp',now()+interval '1 hour',true);
  insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id)
    select '${company}',c.id::uuid,'person',c.name,'${id("north")}','${id("anna")}','${id("anna")}',(select id from weft.contact_statuses limit 1)
    from (values ('${id("mara")}','Mara'),('${id("nadia")}','Nadia')) c(id,name);
  insert into weft.contact_channels(company_id,contact_id,kind,value) values ('${company}','${id("mara")}','phone','+39 000 0000001');
  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,link_hash,expires_at)
    select '${company}',a.id::uuid,'consent','image/png','sample.png','x',sha256('x'),'archive',
      case when a.linked then sha256(a.id::bytea) end,case when a.linked then now()+interval '1 day' end
    from (values ('${id("quote document")}',true),('${id("erased original")}',false),('${id("kept original")}',false),('${id("loose original")}',false)) a(id,linked);
  insert into weft.quote_shares(company_id,quote_id,asset_id,issuer,revision,seconds,max_opens,fields,source_hash)
    values ('${company}','${randomUUID()}','${id("quote document")}','${id("anna")}',1,60,1,'[]',sha256('q'));
  insert into weft.quote_signing_requests(company_id,id,quote_id,revision,number,document,document_digest,locale,consent_text,
      text_digest,signer_id,signer_name,adult_confirmed_by,channel_id,phone_key,phone_country,phone_last4,salesperson,token_hash,expires_at,state)
    values ('${company}','${randomUUID()}','${randomUUID()}',1,'1','{}',sha256('d'),'en','text',sha256('t'),'${id("mara")}','Mara',
      '${id("anna")}','${randomUUID()}',sha256('p'),'IT','0001','${id("anna")}',sha256('s'),now()+interval '1 hour','open');
  insert into weft.file_capabilities(company_id,file_id,token_hash,expires_at,created_by)
    values ('${company}','${randomUUID()}',sha256('f'),now()+interval '1 hour','${id("anna")}');
  insert into weft.import_sessions(company_id,id,opened_by,source,adapter_kind,adapter_version,batch_key,token_hash,state,expires_at)
    values ('${company}','${randomUUID()}','${id("olga")}','sample','sample',1,'one',sha256('i'),'open',now()+interval '1 hour');
  insert into weft.plugins(company_id,id,plugin_id,manifest,state)
    values ('${company}','${id("plugin")}','com.example.archive','{"id":"com.example.archive"}','enabled');
  insert into weft.consent_requests(company_id,plugin,purpose,subject,token_hash,operator,site,responder,role,channel,card_hash,previous,expires_at,shown_variant)
    values ('${company}','${id("plugin")}','archive','${id("mara")}',sha256('c'),'${id("anna")}','${id("north")}','${id("mara")}','self','link',sha256('k'),'none',now()+interval '1 hour','self');
  insert into weft.consent_declarations(company_id,id,plugin,purpose,subject,declared_by,reason)
    values ('${company}','${id("declaration")}','${id("plugin")}','archive','${id("mara")}','${id("anna")}','Said yes');
  insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values ('${company}','${id("line")}','whatsapp_web','main','Main','${id("olga")}');
  insert into weft.wa_lines(company_id,channel_id,id,account,phone_id) values ('${company}','${id("line")}','${id("web line")}','web:one','web:390000000009');
  insert into weft.purpose_erasures(company_id,id,subject_id,plugin,plugin_name,purpose,source,status)
    values ('${company}','${id("erasure")}','${id("mara")}','${id("plugin")}','Archive','archive','owner','review');
  insert into weft.purpose_erasure_items(company_id,id,erasure_id,kind,record_id,outcome,reason) values
    ('${company}','${id("erased item")}','${id("erasure")}','original','${id("erased original")}','review','owner_unknown'),
    ('${company}','${id("kept item")}','${id("erasure")}','original','${id("kept original")}','review','owner_unknown');`;

// What the people of the company did between that archive and the disaster.
const LATER = () => `
  update weft_auth.users set deactivated_at=now(),credential_version=2 where name='bruno';
  update weft_auth.users set deactivated_at=null,credential_version=2 where name='elena';
  update weft_auth.users set credential_version=4 where name in ('carla','otto');
  update weft_auth.two_factors set secret=decode(repeat('09',48),'hex') where user_id='${id("dario")}';
  delete from weft.user_roles where user_id='${id("anna")}' and role_id in (select id from weft.roles where ready_key='owner');
  insert into weft.user_roles(company_id,user_id,role_id) values ('${company}','${id("elena")}','${id("own")}');
  delete from weft.user_sites; insert into weft.user_sites(company_id,user_id,site_id) values ('${company}','${id("anna")}','${id("south")}');
  delete from weft.record_shares where id='${id("unshared")}';
  delete from weft.role_grants where role_id='${id("own")}' and operation='update';
  update weft.roles set assistants_allowed=false,second_factor_required=true where id='${id("own")}';
  update weft.companies set assistants_enabled=false;
  insert into weft.mail_oppositions(company_id,address) values ('${company}',weft.mail_suppression_key('${company}','mara@example.org'));
  insert into weft.sms_oppositions(company_id,phone_key) values ('${company}',sha256('sms'));
  update weft.contact_channels set value='+39 000 0000002';
  insert into weft.contact_channels(company_id,contact_id,kind,value) values ('${company}','${id("nadia")}','phone','+39 000 0000003');
  insert into weft.wa_oppositions(company_id,identity_key,manual,stopped,changed) values
    ('${company}',weft.wa_key('${company}','lid:mara'),false,true,5),('${company}',weft.wa_key('${company}','p:390000000003'),true,false,0),
    ('${company}',weft.wa_key('${company}','p:390000000007'),false,true,7);
  insert into weft.wa_numbers(company_id,channel_id,identity_key,phone)
    values ('${company}','${id("line")}',weft.wa_key('${company}','lid:mara'),weft.wa_key('${company}','p:390000000002'));
  insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version)
    values ('${company}','${id("plugin")}','archive','${id("mara")}',now(),'1');
  update weft.consent_declarations set ended_at=now(),ended_by='no',reason='Changed her mind';
  update weft.purpose_erasure_items set outcome='erased',decided_by='${id("olga")}',decided_at=now() where id='${id("erased item")}';
  update weft.purpose_erasure_items set outcome='kept',note='A written reason',decided_by='${id("olga")}',decided_at=now() where id='${id("kept item")}';
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,outcome,decided_by,decided_at)
    values ('${company}','${id("erasure")}','original','${id("loose original")}','erased','${id("olga")}',now());
  update weft.plugins set state='disabled';`;

const LIVE = `select jsonb_build_object(
  'sessions',(select count(*) from weft_auth.sessions),
  'resets',(select count(*) from weft_auth.password_resets where revoked_at is null),
  'installs',(select count(*) from weft.install_codes where revoked_at is null),
  'assistants',(select count(*) from weft.assistant_connections where state in ('live','pending')),
  'tokens',(select count(*) from weft.assistant_tokens),
  'shares',(select count(*) from weft.quote_shares where revoked_at is null),
  'links',(select count(*) from weft.private_assets where link_hash is not null),
  'signing',(select count(*) from weft.quote_signing_requests where state='open'),
  'questions',(select count(*) from weft.consent_requests),
  'capabilities',(select count(*) from weft.file_capabilities where revoked_at is null),
  'imports',(select count(*) from weft.import_sessions where state='open')) as value`;

async function observe(client: pg.ClientBase) {
  const list = async (sql: string) => (await client.query<{ v: string }>(sql)).rows.map((r) => r.v);
  return {
    open: (await client.query(LIVE)).rows[0]?.value,
    active: await list(
      "select name as v from weft_auth.users where deactivated_at is null order by 1",
    ),
    roles: await list(
      "select u.name||' '||coalesce(r.ready_key,r.name) as v from weft.user_roles m join weft_auth.users u on u.id=m.user_id join weft.roles r on r.id=m.role_id order by 1",
    ),
    sites: await list(
      "select name as v from weft.sites where id in (select site_id from weft.user_sites)",
    ),
    shared: names(await list("select id::text as v from weft.record_shares")),
    grants: await list(
      `select operation as v from weft.role_grants where role_id='${id("own")}' order by 1`,
    ),
    policy: await list(
      `select concat_ws(' ',assistants_allowed,second_factor_required,(select assistants_enabled from weft.companies)) as v from weft.roles where id='${id("own")}'`,
    ),
    passwords: await list(
      "select u.name as v from weft_auth.accounts a join weft_auth.users u on u.id=a.user_id where a.password='reset required' order by 1",
    ),
    factors: await list(
      "select name as v from weft_auth.users u where two_factor_enabled and exists(select from weft_auth.two_factors where user_id=u.id) order by 1",
    ),
    versions: await list(
      "select name||' '||credential_version as v from weft_auth.users where name in ('carla','otto','olga') order by 1",
    ),
    mail: await list(
      `select (address=weft.mail_suppression_key('${company}','mara@example.org'))::text as v from weft.mail_oppositions`,
    ),
    sms: await list("select count(*)::text as v from weft.sms_oppositions"),
    // The number the archive knows, the one she wrote STOP from, and a sender
    // identity the last known state links to it.
    stopped: await list(
      `select p as v from unnest(array['p:390000000001','p:390000000002','p:390000000007','p:390000000008']) p where weft.wa_opposed('${company}',p) order by 1`,
    ),
    refusals: names(await list("select subject::text as v from weft.consent_refusals")),
    declarations: await list(
      "select coalesce(ended_by,'open') as v from weft.consent_declarations",
    ),
    originals: names(
      await list("select id::text as v from weft.private_assets where link_hash is null"),
    ),
    reviews: await openReviews(client),
  };
}

const EXPECTED = {
  open: Object.fromEntries(
    "sessions resets installs assistants tokens shares links signing questions capabilities imports"
      .split(" ")
      .map((key) => [key, 0]),
  ),
  active: ["anna", "carla", "dario", "elena", "olga", "otto"],
  roles: [
    "anna Own",
    "bruno Own",
    "carla Own",
    "dario Own",
    "elena Own",
    "olga owner",
    "otto owner",
  ],
  sites: ["South"],
  shared: ["shared"],
  grants: ["read"],
  policy: ["f t f"],
  passwords: ["carla", "dario", "elena"],
  factors: ["carla"],
  versions: ["carla 5", "olga 1", "otto 5"],
  mail: ["true"],
  sms: ["1"],
  stopped: ["p:390000000001", "p:390000000002", "p:390000000007"],
  refusals: ["mara"],
  declarations: ["no"],
  originals: ["kept original", "quote document"],
  reviews: 0,
};

type Fact = keyof typeof EXPECTED;
const MUTANTS: [Fact, string, string][] = [
  ["open", "delete from weft_auth.sessions", "select 1"],
  [
    "open",
    "update weft_auth.password_resets set revoked_at=clock_timestamp()",
    "update weft_auth.password_resets set revoked_at=null",
  ],
  [
    "open",
    "update weft.install_codes set revoked_at=clock_timestamp()",
    "update weft.install_codes set revoked_at=null",
  ],
  [
    "open",
    "update weft.quote_shares set revoked_at=clock_timestamp()",
    "update weft.quote_shares set revoked_at=null",
  ],
  ["open", "set link_hash=null,expires_at=null", "set link_hash=link_hash"],
  ["open", "where state='open' order by id", "where false"],
  ["open", "delete from weft.consent_requests", "select 1"],
  [
    "open",
    "update weft.file_capabilities set revoked_at=clock_timestamp()",
    "update weft.file_capabilities set revoked_at=null",
  ],
  ["open", "where state='open'", "where false"],
  ["active", "where deactivated_at is null and not", "where false and not"],
  ["active", "where deactivated_at is not null and", "where false and"],
  ["roles", "delete from weft.user_roles where", "delete from weft.user_roles where false and"],
  ["roles", "join weft.roles t on", "join weft.roles t on false and"],
  ["sites", "delete from weft.user_sites where", "delete from weft.user_sites where false and"],
  [
    "shared",
    "delete from weft.record_shares where",
    "delete from weft.record_shares where false and",
  ],
  ["grants", "where r.id=g.role_id and r.ready_key is null", "where false"],
  ["policy", "r.assistants_allowed and (p.value->>0)::boolean", "r.assistants_allowed"],
  ["policy", "r.second_factor_required or (p.value->>1)::boolean", "r.second_factor_required"],
  ["policy", "set assistants_enabled=false", "set assistants_enabled=true"],
  ["passwords", "u.credential_version<>(p.value->>0)::integer", "false"],
  ["passwords", "set password='reset required'", "set password=password"],
  ["factors", "then 'both'", "then 'password'"],
  ["versions", "greatest(u.credential_version,p.version)+1", "u.credential_version+1"],
  [
    "mail",
    "address) select weft.require_company(),decode(p,'hex')",
    "address) select weft.require_company(),decode(reverse(p),'hex')",
  ],
  [
    "sms",
    "from jsonb_array_elements_text($1::jsonb) p on conflict do nothing",
    "from jsonb_array_elements_text($1::jsonb) p where false on conflict do nothing",
  ],
  [
    "stopped",
    "select weft.require_company(),decode(key,'hex'),manual,stopped,changed",
    "select weft.require_company(),decode(key,'hex'),false,false,changed",
  ],
  ["stopped", "join weft.wa_lines l on l.channel_id=p.line", "join weft.wa_lines l on false"],
  ["stopped", "where not weft.wa_opposed(weft.require_company(),peer)", "where false"],
  ["refusals", "join weft.contacts c on c.id=p.subject and", "join weft.contacts c on false and"],
  ["declarations", "where d.id=p.id and", "where false and"],
  [
    "originals",
    "delete from weft.private_assets where id in",
    "delete from weft.private_assets where false and id in",
  ],
  ["reviews", "set outcome=p.outcome", "set outcome=i.outcome"],
];

/** Applies the state to the archive, observes, and leaves the archive as it was. */
async function restored(change = (sql: string) => sql, carried = state) {
  const undo = new Error("undo");
  let seen: Awaited<ReturnType<typeof observe>> | undefined;
  let notices: string[] = [];
  await withCompany(migrator, company, async (client) => {
    const query = client.query.bind(client) as (sql: string, values?: unknown[]) => unknown;
    const changed = Object.create(client, {
      query: { value: (sql: string, values?: unknown[]) => query(change(sql), values) },
    });
    notices = await applyState(changed, carried);
    seen = await observe(client);
    throw undo;
  }).catch((error) => {
    if (error !== undo) throw error;
  });
  return { seen, notices };
}

beforeAll(async () => {
  db = await createTestDatabase();
  migrator = db.pool(MIGRATOR_ROLE);
  await withCompany(db.pool(RUNTIME_ROLE), company, (client) =>
    client.query("insert into weft.companies(id,name) values ($1,'Sample')", [company]),
  );
  const admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await admin.query("update weft.companies set assistants_enabled=true");
  await admin.query("set session_replication_role=replica");
  await admin.query(ARCHIVE());
  await admin.query("begin");
  await admin.query(LATER());
  state = await currentState(admin);
  await admin.query("rollback");
}, 120_000);
afterAll(() => db?.drop());

it("carries later decisions into an older copy without a name, a number or a note", async () => {
  expect(JSON.stringify(state)).not.toMatch(/mara|bruno|example\.org|\+39|reason|her mind/i);
  const { seen, notices } = await restored();
  expect(seen).toEqual(EXPECTED);
  const text = notices.join("\n");
  expect(text).toMatch(/3 person\(s\) changed the password/);
  expect(text).toContain(
    `WARNING: 1 owner(s) changed the password or authenticator after the backup, and the OLD ones work again. Change them at the first sign-in: ${id("otto")}`,
  );
  expect(text).toContain("1 permission(s)");
  expect(text).toContain("1 contact(s) said STOP from a number this copy does not have");
  expect(text).toContain("1 original(s) stay because an owner decided so");
  expect(text).toContain(`changed or removed after the backup: plugins ${id("plugin")}`);
  expect(text).not.toMatch(/no active owner|newer release|mara|bruno|example\.org/i);
});

it("closes every session and link when the copy is as recent as the state", async () => {
  const same = await withCompany(migrator, company, currentState);
  const { seen, notices } = await restored(undefined, same);
  expect(seen?.open).toEqual(EXPECTED.open);
  expect(seen).toMatchObject({ passwords: [], factors: ["carla", "dario"], mail: [] });
  expect(notices).toEqual([]);
  // The new policies close the assistants too: only this case shows the order itself.
  const weaker = await restored(
    (sql) => sql.replace("weft.revoke_ineligible(null,true)", "1"),
    same,
  );
  expect(weaker.seen?.open).toEqual({ ...EXPECTED.open, assistants: 1 });
});

it("reports what a newer release sent and what an older one did not", async () => {
  const { users: _, ...older } = state;
  const { seen, notices } = await restored(undefined, { ...older, future: [] });
  expect(seen?.active).toContain("bruno");
  expect(notices.join("\n")).toMatch(/this one cannot apply: future/);
});

it("says when no active owner is left", async () => {
  const users = Object.fromEntries(
    Object.entries(state.users as object).filter(
      ([key]) => ![id("olga"), id("otto")].includes(key),
    ),
  );
  expect((await restored(undefined, { ...state, users })).notices.join("\n")).toMatch(
    /no active owner is left/,
  );
});

it.each(MUTANTS)("catches a weaker statement by %s: %s", async (fact, from, to) => {
  let hits = 0;
  const { seen } = await restored((sql) => {
    if (sql.includes(from)) hits++;
    return sql.replace(from, to);
  });
  expect(hits).toBeGreaterThan(0);
  expect(seen?.[fact]).not.toEqual(EXPECTED[fact]);
});

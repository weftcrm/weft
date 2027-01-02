// SPDX-License-Identifier: AGPL-3.0-only
// A copy restored from an older archive takes the decisions made after it. The
// same scenario runs once per mutant: one changed fragment of one statement
// must change exactly the fact that statement protects.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MIGRATOR_ROLE, RUNTIME_ROLE, withCompany } from "../../src/index.ts";
import {
  applyRefused,
  applyState,
  CUSTODY,
  checkState,
  currentRefused,
  currentState,
  HELD,
  OUTSIDE,
  openReviews,
  type RecoveryState,
  type Refused,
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
let refused: Refused;
/** What each changed fragment of the reading makes of its section. */
const misread: { list: keyof Refused; from: string; pairs: string[] }[] = [];
const pairs = (from: Refused, list: keyof Refused) =>
  from[list].map(({ contact, key }) => `${names([contact])} ${key}`).sort();
const READING: [keyof Refused, string, string][] = [
  ["mail", " and m.address=h.key", ""],
  ["mail", "unnest(c.former_mail)", "unnest('{}'::bytea[])"],
  ["mail", "h.top=o.top\n    join weft.mail", "h.top=c.id\n    join weft.mail"],
  ["mail", "m.address=h.key where c.erased_at is null", "m.address=h.key"],
  ["sms", "h.contact is distinct from c.id", "false"],
  ["sms", "h.added>c.created_at", "false"],
  ["sms", "h.added>c.created_at", "true"],
  ["sms", "unnest(c.missing_phones)", "unnest('{}'::bytea[])"],
  ["sms", "where c.erased_at is null and (h", "where (h"],
];

// What the archive holds. Foreign keys are off: each row stands for a record
// the application creates with many others around it.
const ARCHIVE = () => `
  insert into weft_auth.users(id,name,email,credential_version,two_factor_enabled,deactivated_at) values
    ${PEOPLE.map((name) => `('${id(name)}','${name}','${name}@example.org',1,${name === "dario" || name === "carla"},${name === "elena" ? "now()" : "null"})`)};
  insert into weft_auth.accounts(user_id,account_id,provider_id,password)
    select id,id::text,'credential','old' from weft_auth.users;
  insert into weft_auth.two_factors(user_id,secret) values ('${id("dario")}',decode(repeat('01',48),'hex')),('${id("carla")}',decode(repeat('02',48),'hex'));
  update weft_auth.accounts set access_token='old',refresh_token='old',id_token='old' where user_id='${id("olga")}';
  insert into weft_auth.recovery_codes(user_id,code_hash) values ('${id("dario")}',sha256('code'));
  insert into weft_auth.sessions(user_id,token,expires_at,credential_version,first_factor)
    select id,name,now()+interval '1 day',1,'password' from weft_auth.users where name='anna';
  insert into weft_auth.password_resets(id,user_id,token_hash,credential_version,expires_at)
    values (gen_random_uuid(),'${id("anna")}',sha256('reset'),1,now()+interval '1 hour');
  insert into weft.install_codes(company_id,code_hash,expires_at) values ('${company}',sha256('code'),now()+interval '1 day');
  insert into weft.sites(company_id,id,name) values ('${company}','${id("north")}','North'),('${company}','${id("south")}','South');
  insert into weft.web_keys(company_id,site_id,digest,author) values ('${company}','${id("north")}',sha256('w'),'${id("olga")}');
  insert into weft.web_keys(company_id,site_id,digest,author,active) values ('${company}','${id("south")}',sha256('x'),'${id("olga")}',false);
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
    from (values ('${id("mara")}','Mara'),('${id("nadia")}','Nadia'),('${id("pia")}','Pia'),('${id("late")}','Late')) c(id,name);
  insert into weft.records(company_id,id,version_id,site_id,assignee,data)
    values ('${company}','${id("record")}','${randomUUID()}','${id("north")}','${id("anna")}','{}');
  insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_at,scheduled_local,time_zone)
    select '${company}',a.id::uuid,'${id("mara")}','${id("mara")}',a.kind,a.title,'${id("anna")}','${id("anna")}',now(),'2030-01-01','UTC'
    from (values ('${id("moved task")}','task','moved'),('${id("lost task")}','task','lost'),('${id("call")}','call','call')) a(id,kind,title);
  insert into weft.after_sales(company_id,id,contact_id,site_id,kind,detail,state,history,assignee)
    select '${company}',a.id::uuid,'${id("mara")}','${id("north")}','ticket',a.detail,'assigned','[]','${id("anna")}'
    from (values ('${id("moved visit")}','moved'),('${id("lost visit")}','lost')) a(id,detail);
  insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id,merged_into)
    select '${company}','${id("twin")}','person','Twin',site_id,assignee,created_by,status_id,id from weft.contacts where id='${id("pia")}';
  insert into weft.contact_channels(company_id,contact_id,kind,value) values ('${company}','${id("mara")}','phone','+39 000 0000001'),
    ('${company}','${id("mara")}','email','mara.old@example.org'),('${company}','${id("pia")}','email','pia@example.org');
  insert into weft.web_reminder_numbers(company_id,contact_id,phone,added_at) values ('${company}','${id("mara")}','390000000001',null),
    ('${company}','${id("pia")}','390000000004',now()+interval '1 minute'),('${company}','${id("pia")}','390000000005',now());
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
    values ('${company}','${id("plugin")}','com.example.archive','{"id":"com.example.archive"}','enabled'),
      ('${company}','${id("outside")}','com.example.outside','{"id":"com.example.outside","connectors":[]}','enabled'),
      ('${company}',gen_random_uuid(),'com.weft.conversations','{"id":"com.weft.conversations"}','enabled');
  insert into weft.connector_keys(company_id,plugin,connector,id,origin,key_id,sealed,delegations)
    values ('${company}','${id("outside")}','one',gen_random_uuid(),'https://api.example.org',repeat('a',32),decode(repeat('01',40),'hex'),'{"reply":"yes"}');
  insert into weft.inbound_keys(company_id,plugin,connector,action,reference,key_id,sealed,proof_hash)
    values ('${company}','${id("outside")}','one','receive',gen_random_uuid(),repeat('a',32),decode(repeat('01',40),'hex'),sha256('i'));
  insert into weft.direct_keys(company_id,revision,settings,sealed) values ('${company}',gen_random_uuid(),'{"active":true}',decode(repeat('01',40),'hex'));
  insert into weft.calendar_accounts(company_id,person,identity_hash,sealed) values ('${company}','${id("olga")}','one','x');
  insert into weft.calendar_revocations(company_id,sealed) values ('${company}','x');
  insert into weft.meta_apps(company_id,sealed,proof) values ('${company}','x','x');
  insert into weft.meta_forms(company_id,page,form,account,label,site,author,sealed,mapping,routes)
    values ('${company}','1','1','1','Form','${id("north")}','${id("olga")}','x','{}','{}');
  insert into weft.sms_settings(company_id,provider,sealed_api_key,sealed_webhook_secret,webhook_proof,key_id)
    values ('${company}','seven','x','x',sha256('x'),'one');
  insert into weft.wa_keys(company_id,account,version,sealed) values ('${company}','one',gen_random_uuid(),'x');
  insert into weft.ai_accounts(company_id,person,provider,key_id,directory) values ('${company}','${id("olga")}','sample',repeat('a',32),repeat('a',64));
  insert into weft.automation_rules(company_id,name,created_by,author,contact_id,installation,plugin_revision,action_ref,resource,label,value,trigger_ref,next_due)
    values ('${company}','Rule','${id("olga")}','${id("olga")}','${id("mara")}','${id("plugin")}',gen_random_uuid(),'sample','contact','Sample','1','every5m',now());
  insert into weft.consent_requests(company_id,plugin,purpose,subject,token_hash,operator,site,responder,role,channel,card_hash,previous,expires_at,shown_variant)
    values ('${company}','${id("plugin")}','archive','${id("pia")}',sha256('c'),'${id("anna")}','${id("north")}','${id("pia")}','self','link',sha256('k'),'none',now()+interval '1 hour','self');
  insert into weft.consent_declarations(company_id,id,plugin,purpose,subject,declared_by,reason)
    values ('${company}','${id("declaration")}','${id("plugin")}','archive','${id("mara")}','${id("anna")}','Said yes');
  insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values ('${company}','${id("line")}','whatsapp_web','main','Main','${id("olga")}');
  insert into weft.wa_lines(company_id,channel_id,id,account,phone_id,web_reminders) values ('${company}','${id("line")}','${id("web line")}','web:one','web:390000000009',true);
  insert into weft.conversation_queues(company_id,channel_id,site_id,operators,delegated,purpose)
    values ('${company}','${id("line")}','${id("north")}',array['${id("anna")}','${id("bruno")}']::uuid[],true,'reply');
  insert into weft.conversation_channels(company_id,id,kind,line_key,label,updated_by) values ('${company}','${id("mailbox")}','email','box','Box','${id("olga")}');
  insert into weft.mailboxes(company_id,channel_id,address,operator_id,site_id,delegated,consent_purpose)
    values ('${company}','${id("mailbox")}','box@example.org','${id("anna")}','${id("north")}',true,'reply');
  insert into weft.conversation_threads(company_id,id,channel_id,received_by,claimed_by) values
    ('${company}','${id("released thread")}','${id("line")}','${id("olga")}','${id("anna")}'),
    ('${company}','${id("taken thread")}','${id("line")}','${id("olga")}',null);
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
  insert into weft_auth.users(id,name,email) values ('${id("frida")}','frida','frida@example.org');
  insert into weft.sites(company_id,id,name) values ('${company}','${id("west")}','West');
  update weft.contacts set assignee='${id("carla")}',site_id='${id("west")}' where id='${id("mara")}';
  update weft.contacts set assignee='${id("frida")}' where id='${id("nadia")}';
  delete from weft.contacts where id='${id("late")}';
  update weft.records set assignee='${id("carla")}',site_id='${id("south")}';
  update weft.activities set assignee='${id("carla")}' where title='moved';
  update weft.activities set assignee='${id("frida")}' where title='lost';
  update weft.after_sales set assignee='${id("carla")}',site_id='${id("south")}' where detail='moved';
  update weft.after_sales set assignee=null,state='open' where detail='lost';
  update weft.conversation_threads set received_by='${id("carla")}' where id='${id("taken thread")}';
  update weft.conversation_threads set received_by='${id("frida")}' where id='${id("released thread")}';
  update weft.conversation_threads set claimed_by=null where id='${id("released thread")}';
  update weft.conversation_threads set claimed_by='${id("carla")}' where id='${id("taken thread")}';
  update weft.conversation_queues set operators=array['${id("carla")}','${id("frida")}']::uuid[];
  update weft.mailboxes set operator_id='${id("frida")}';
  delete from weft.record_shares where id='${id("unshared")}';
  delete from weft.role_grants where role_id='${id("own")}' and operation='update';
  update weft.roles set assistants_allowed=false,second_factor_required=true where id='${id("own")}';
  insert into weft.mail_oppositions(company_id,address) values ('${company}',weft.mail_suppression_key('${company}','mara@example.org'));
  insert into weft.sms_oppositions(company_id,phone_key) values ('${company}',sha256('sms'));
  insert into weft.mail_oppositions(company_id,address) values ('${company}',weft.mail_suppression_key('${company}','pia@example.org'));
  update weft.contact_channels set value='mara@example.org' where value='mara.old@example.org';
  update weft.contact_channels set value='pia.new@example.org' where value='pia@example.org';
  update weft.contacts set former_mail=array[weft.mail_suppression_key('${company}','mara.old@example.org')] where id='${id("mara")}';
  update weft.contacts set former_mail=array[weft.mail_suppression_key('${company}','pia@example.org')],
    missing_phones=array[weft.wa_key('${company}','p:390000000006')] where id='${id("pia")}';
  update weft.contact_channels set value='+39 000 0000002' where kind='phone';
  insert into weft.web_reminder_numbers(company_id,contact_id,phone,added_at)
    values ('${company}','${id("mara")}','00390000000002',now()+interval '1 minute');
  update weft.contacts set merged_into='${id("mara")}' where id='${id("nadia")}';
  insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by,status_id,merged_into,erased_at)
    select company_id,'${id("gone")}','person','Gone',site_id,assignee,created_by,status_id,id,now() from weft.contacts where id='${id("mara")}';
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
    values ('${company}','${id("erasure")}','original','${id("loose original")}','erased','${id("olga")}',now());`;

/** What reaches outside, by the setting that starts it. */
const REACHES = `select jsonb_build_object(
  'plugins',(select jsonb_agg(plugin_id) from weft.plugins where state='enabled'),
  ${Object.keys(OUTSIDE)
    .map((table) => `'${table}',(select count(*) from weft.${table}),`)
    .join("")}
  'provider',(select count(*) from weft_auth.accounts where coalesce(access_token,refresh_token,id_token) is not null),
  'accounts',(select count(*) from weft.ai_accounts where retry_at is null),
  'mailboxes',(select count(*) from weft.mailboxes where delegated),
  'queues',(select count(*) from weft.conversation_queues where delegated),
  'channels',(select count(*) from weft.conversation_channels where active),
  'reminders',(select count(*) from weft.wa_lines where web_reminders),
  'rules',(select count(*) from weft.automation_rules where not paused)) as value`;
const HOLDERS = () => `
  select c.name||' '||u.name||' '||s.name as v from weft.contacts c join weft_auth.users u on u.id=c.assignee join weft.sites s on s.id=c.site_id
  union all select 'record '||u.name||' '||s.name from weft.records c join weft_auth.users u on u.id=c.assignee join weft.sites s on s.id=c.site_id
  union all select 'thread '||(t.id='${id("taken thread")}')||' '||u.name from weft.conversation_threads t join weft_auth.users u on u.id=t.claimed_by
  union all select 'received '||u.name from weft.conversation_threads t join weft_auth.users u on u.id=t.received_by
  union all select 'activity '||a.title||' '||u.name from weft.activities a join weft_auth.users u on u.id=a.assignee
  union all select 'visit '||a.detail||' '||u.name||' '||s.name from weft.after_sales a join weft_auth.users u on u.id=a.assignee join weft.sites s on s.id=a.site_id
  union all select 'operator '||u.name from weft.conversation_queues q join weft_auth.users u on u.id=any(q.operators)
  union all select 'mailbox '||u.name from weft.mailboxes q join weft_auth.users u on u.id=q.operator_id order by 1`;

const LIVE = `select jsonb_build_object(
  'sessions',(select count(*) from weft_auth.sessions),
  'codes',(select count(*) from weft_auth.recovery_codes),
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
    delivery: await list("select delivery_days::text as v from weft.companies"),
    open: (await client.query(LIVE)).rows[0]?.value,
    outside: (await client.query(REACHES)).rows[0]?.value,
    holders: (await list(HOLDERS())).sort(),
    suspended: await list(
      "select name as v from weft_auth.users where deactivated_at='infinity' order by 1",
    ),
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
      "select name as v from weft_auth.users u where two_factor_enabled or exists(select from weft_auth.two_factors where user_id=u.id) order by 1",
    ),
    versions: await list(
      "select name||' '||credential_version as v from weft_auth.users where name in ('carla','otto','olga') order by 1",
    ),
    mail: await list(
      `select a as v from unnest(array['mara','pia','mara.old']) a join weft.mail_oppositions on address=weft.mail_suppression_key('${company}',a||'@example.org') order by 1`,
    ),
    // Who may not be written to because of an address or a number this copy does not have.
    refused: await list(
      "select concat_ws(' ',name,cardinality(former_mail),weft.mail_opposed_before(id)) as v from weft.contacts where former_mail<>'{}' order by 1",
    ),
    unsure: await list(
      "select concat_ws(' ',name,cardinality(missing_phones),weft.sms_unsure(id)) as v from weft.contacts where missing_phones<>'{}' order by 1",
    ),
    sms: await list("select (phone_key=sha256('sms'))::text as v from weft.sms_oppositions"),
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
  delivery: ["12"],
  open: Object.fromEntries(
    "sessions codes resets installs assistants tokens shares links signing questions capabilities imports"
      .split(" ")
      .map((key) => [key, 0]),
  ),
  outside: {
    plugins: ["com.example.archive"],
    ...Object.fromEntries(
      [
        ...Object.keys(OUTSIDE),
        ..."provider accounts mailboxes queues channels reminders rules".split(" "),
      ].map((key) => [key, 0]),
    ),
  },
  holders: [
    "Late Waiting for a holder North",
    `Mara carla Location ${id("west").slice(0, 8)}`,
    "Nadia Waiting for a holder North",
    "Pia anna North",
    "Twin anna North",
    "activity call anna",
    "activity lost Waiting for a holder",
    "activity moved carla",
    "mailbox Waiting for a holder",
    "received Waiting for a holder",
    "received carla",
    "visit lost Waiting for a holder North",
    "visit moved carla South",
    "operator carla",
    "record carla South",
    "thread true carla",
  ].sort(),
  suspended: ["anna", "carla", "dario", "elena", "olga", "otto"],
  active: [],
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
  passwords: ["anna", "bruno", "carla", "dario", "elena", "olga", "otto"],
  factors: [],
  versions: ["carla 5", "olga 2", "otto 5"],
  mail: ["mara", "pia"],
  refused: ["Mara 1 t", "Nadia 1 t"],
  unsure: ["Mara 1 t", "Nadia 2 t", "Pia 1 t", "Twin 1 t"],
  sms: ["true"],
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
  [
    "open",
    "delete from weft_auth.recovery_codes",
    "update weft_auth.recovery_codes set used_at=now()",
  ],
  ...Object.keys(OUTSIDE).map((table): [Fact, string, string] => [
    "outside",
    `delete from weft.${table}`,
    "select 1",
  ]),
  ["outside", "set access_token=null", "set access_token=access_token"],
  [
    "outside",
    "update weft.mailboxes set delegated=false",
    "update weft.mailboxes set delegated=true",
  ],
  [
    "outside",
    "update weft.conversation_queues set delegated=false",
    "update weft.conversation_queues set delegated=true",
  ],
  ["outside", "set active=false", "set active=true"],
  ["outside", "set web_reminders=false", "set web_reminders=true"],
  ["outside", "set paused=true", "set paused=false"],
  ["outside", "manifest ? 'connectors'", "false"],
  ["outside", "or plugin_id='com.weft.conversations'", ""],
  ["holders", ",$4::uuid) end", ",(select id from weft_auth.users where name='olga')) end"],
  ["holders", "set claimed_by=n.holder", "set claimed_by=t.claimed_by"],
  ["holders", "set received_by=n.holder", "set received_by=t.received_by"],
  ["holders", ",site_id=n.site", ""],
  ["holders", "set operators=", "set operators=q.operators||"],
  ["suspended", "($1::jsonb->u.id::text->>1)::boolean", "true"],
  ["suspended", "($1::jsonb->u.id::text->>1)::boolean", "u.deactivated_at is null"],
  ["active", "then 'infinity'", "then null"],
  ["active", "deactivated_at=case when", "deactivated_at=case when name='olga' then null when"],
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
  ["passwords", "set password='reset required'", "set password=password"],
  ["factors", "set two_factor_enabled=false where", "set two_factor_enabled=false where false and"],
  ["versions", "greatest(u.credential_version,", "greatest(u.credential_version,0*"],
  [
    "mail",
    "address) select weft.require_company(),decode(p,'hex')",
    "address) select weft.require_company(),decode(reverse(p),'hex')",
  ],
  [
    "sms",
    "phone_key) select weft.require_company(),decode(p,'hex')",
    "phone_key) select weft.require_company(),decode(reverse(p),'hex')",
  ],
  [
    "refused",
    "set former_mail=array(select distinct unnest(c.former_mail||n.keys))",
    "set former_mail='{}'",
  ],
  ["refused", "a.kind='email' and a.contact_id", "false and a.contact_id"],
  ["unsure", "unnest(c.missing_phones||n.keys)", "unnest(c.missing_phones)"],
  [
    "unsure",
    "from weft.web_reminder_numbers a where",
    "from weft.web_reminder_numbers a where false and",
  ],
  [
    "unsure",
    "a.contact_id in (select weft.consent_merge_tree(p.contact)) and weft.wa_key",
    "a.contact_id=p.contact and weft.wa_key",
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
async function restored(change = (sql: string) => sql, carried = state, lists: unknown = refused) {
  const undo = new Error("undo");
  let seen: Awaited<ReturnType<typeof observe>> | undefined;
  let notices: string[] = [];
  await withCompany(migrator, company, async (client) => {
    const query = client.query.bind(client) as (sql: string, values?: unknown[]) => unknown;
    const changed = Object.create(client, {
      query: { value: (sql: string, values?: unknown[]) => query(change(sql), values) },
    });
    notices = [...(await applyState(changed, carried)), ...(await applyRefused(changed, lists))];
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
  await admin.query("update weft.companies set assistants_enabled=true,delivery_days=12");
  await admin.query("set session_replication_role=replica");
  await admin.query(ARCHIVE());
  await admin.query("begin");
  await admin.query(LATER());
  await admin.query("update weft.companies set delivery_days=30");
  state = await currentState(admin);
  const query = admin.query.bind(admin) as (sql: string) => unknown;
  refused = await currentRefused(admin);
  for (const [list, from, to] of READING) {
    const changed = Object.create(admin, {
      query: {
        value: (sql: string) => query(sql.replace(from, to)),
      },
    });
    const pairsOf = pairs(await currentRefused(changed), list);
    misread.push({ list, from, pairs: pairsOf });
  }
  await admin.query("rollback");
}, 120_000);
afterAll(() => db?.drop());

it("carries later decisions into an older copy without a name, a number or a note", async () => {
  expect(JSON.stringify([state, refused])).not.toMatch(
    /mara|bruno|example\.org|\+39|reason|her mind/i,
  );
  const { seen, notices } = await restored();
  expect(seen).toEqual(EXPECTED);
  const text = notices.join("\n");
  expect(text).toMatch(/6 person\(s\) need a new password and a new authenticator/);
  expect(text).toMatch(/2 row\(s\) of contacts have a holder this copy does not know/);
  for (const name of Object.values(OUTSIDE)) expect(text).toContain(name);
  // The key that was switched off is gone too, but its website already did not send.
  expect(text).toMatch(/^1 website\(s\) need a new key\..*Settings, Team, Website/m);
  expect(text).toContain("1 permission(s)");
  expect(text).toContain("1 contact(s) said STOP from a number this copy does not have");
  expect(text).toContain("2 contact(s) refused email from an address this copy does not have");
  expect(text).toContain("4 contact(s) had a phone number this copy does not have");
  expect(text).toContain("1 original(s) stay because an owner decided so");
  expect(text).not.toMatch(/mara|bruno|example\.org/i);
});

it("names whose is each address that refused, and each number a copy may not know", async () => {
  const key = async (sql: string) =>
    (await migrator.query<{ key: string }>(`select encode(${sql},'hex') as key`)).rows[0]?.key;
  const mail = (address: string) =>
    key(`weft.mail_suppression_key('${company}','${address}@example.org')`);
  const phone = (last: number) => key(`weft.wa_key('${company}','p:39000000000${last}')`);
  const [mara, pia, two, four, six] = await Promise.all([
    mail("mara"),
    mail("pia"),
    phone(2),
    phone(4),
    phone(6),
  ]);
  const EXACT: Record<keyof Refused, string[]> = {
    mail: [`mara ${mara}`, `nadia ${mara}`, `pia ${pia}`, `twin ${pia}`],
    sms: [],
  };
  const one = await phone(1);
  const five = await phone(5);
  EXACT.sms = [
    ...[`mara ${two}`, `nadia ${one}`, `nadia ${two}`],
    ...[`pia ${four}`, `pia ${six}`, `twin ${four}`, `twin ${five}`, `twin ${six}`],
  ].sort();
  for (const list of ["mail", "sms"] as const) expect(pairs(refused, list)).toEqual(EXACT[list]);
  for (const { list, from, pairs: wrong } of misread) expect(wrong, from).not.toEqual(EXACT[list]);
});

it("closes every session and link when the copy is as recent as the state", async () => {
  const same = await withCompany(migrator, company, currentState);
  const none = await withCompany(migrator, company, currentRefused);
  // Nobody refused an SMS there, so no number travels.
  expect(none).toEqual({ mail: [], sms: [] });
  const { seen, notices } = await restored(undefined, same, none);
  expect(seen?.open).toEqual(EXPECTED.open);
  // A password that nobody changed since the archive opens nothing either.
  expect(seen).toMatchObject({ passwords: EXPECTED.passwords, factors: [], mail: [] });
  expect(seen?.outside).toEqual(EXPECTED.outside);
  expect(seen?.active).toEqual([]);
  expect(notices).toEqual([
    expect.stringMatching(/^This copy forgot the credentials for: /),
    expect.stringMatching(/^1 website\(s\) need a new key\./),
    expect.stringMatching(/^6 person\(s\) need a new password and a new authenticator/),
  ]);
});

it("refuses a state with a section that is missing or malformed", async () => {
  const refuses = (changed: unknown, reason: string) =>
    expect(() => checkState(changed)).toThrow(reason);
  for (const name of Object.keys(state)) {
    const { [name]: _, ...rest } = state;
    refuses(rest, `Missing or malformed recovery section: ${name}`);
    refuses({ ...state, [name]: "none" }, `Missing or malformed recovery section: ${name}`);
  }
  refuses(null, "Missing recovery state");
  refuses({ ...state, future: [] }, "Unknown recovery section: future");
  const stranger = randomUUID();
  const ONE = Buffer.alloc(16, 1).toString("base64");
  const withHeld = (name: string, value: unknown) => ({ ...(state.held as object), [name]: value });
  for (const [name, value] of [
    ["users", { [stranger]: [1] }],
    ["users", { [stranger]: [1.5, true] }],
    ["grants", [stranger]],
    ["held", withHeld("contacts.assignee", { [`${id("anna")} ${id("north")}`]: "AAA=" })],
    [
      "held",
      withHeld("contacts.assignee", { [`${id("anna")} ${id("north")}`]: `${"A".repeat(24)}` }),
    ],
    [
      "held",
      withHeld("records.assignee", {
        [`${id("anna")} ${id("north")}`]: ONE,
        [`${id("anna")} ${id("south")}`]: ONE,
      }),
    ],
    ["held", withHeld("activities.assignee", { [`${id("anna")} ${id("north")}`]: ONE })],
    ["held", withHeld("future.owner", {})],
    ["version", 2],
    ["whatsapp", [{ key: "00", manual: true, stopped: true, changed: 1 }]],
    ["ended", [{ id: stranger, ended_at: "yesterday", ended_by: "no" }]],
    ["ended", [{ id: stranger, ended_at: "2030-01-01", ended_by: "nobody" }]],
  ] as const)
    refuses({ ...state, [name]: value }, `Missing or malformed recovery section: ${name}`);
  for (const [name, value] of [
    ["roles", [`${stranger} ${id("own")}`]],
    ["roles", [`${id("anna")} ${stranger}`]],
    ["sites", [`${id("anna")} ${stranger}`]],
    ["grants", [`${stranger} contact read all {name}`]],
    ["operators", { [stranger]: [stranger] }],
  ] as const)
    refuses({ ...state, [name]: value }, `Broken reference in recovery section: ${name}`);
  for (const [name, pair] of [
    ["contacts.assignee", `${stranger} ${id("north")}`],
    ["records.assignee", `${id("anna")} ${stranger}`],
    ["conversation_threads.claimed_by", stranger],
  ] as const)
    refuses(
      { ...state, held: withHeld(name, { [pair]: ONE }) },
      `Broken reference in recovery section: ${name}`,
    );
  await expect(restored(undefined, { ...state, users: undefined })).rejects.toThrow(
    "malformed recovery section: users",
  );
  // A journal of the release before has no lists: its archive opens with that release.
  const entry = { contact: stranger, key: "0".repeat(64) };
  for (const lists of [
    undefined,
    { mail: [entry] },
    { mail: [{ contact: stranger }], sms: [] },
    { mail: [], sms: [{ ...entry, key: "+39" }] },
  ])
    await expect(restored(undefined, state, lists ?? null)).rejects.toThrow(
      "Missing or malformed list of refusals",
    );
});

it("keeps what has no known holder where nobody can read it", async () => {
  const undo = new Error("undo");
  await withCompany(migrator, company, async (client) => {
    const reads = async () =>
      (
        await client.query(
          "select coalesce(weft.company_contact_allowed($2,c,true,false),false) as may from weft.contacts c where id=$1",
          [id("nadia"), id("olga")],
        )
      ).rows[0]?.may;
    await client.query(
      "insert into weft.user_sites(company_id,user_id,site_id) values ($1,$2,$3)",
      [company, id("olga"), id("north")],
    );
    const before = await reads();
    const sites = [...(state.sites as string[]), `${id("olga")} ${id("north")}`];
    await applyState(client, { ...state, sites });
    await client.query("update weft_auth.users set deactivated_at=null where name='olga'");
    expect([before, await reads()]).toEqual([false, false]);
    // The technical holder has no sign-in, no role and no location, and a second
    // restore finds the same one.
    const custody = `select id,isfinite(deactivated_at) as gone,
       (select count(*)::integer from weft_auth.accounts where user_id=u.id)+(select count(*)::integer from weft.user_roles where user_id=u.id)
       +(select count(*)::integer from weft.user_sites where user_id=u.id) as ways from weft_auth.users u where technical and email='${CUSTODY}'`;
    const [first] = (await client.query(custody)).rows;
    expect(first).toMatchObject({ gone: true, ways: 0 });
    await applyState(client, await currentState(client));
    expect((await client.query(custody)).rows).toEqual([first]);
    throw undo;
  }).catch((error) => {
    if (error !== undo) throw error;
  });
});

const columns = async (where: string) =>
  (
    await migrator.query<{ v: string }>(
      `select replace(n.nspname||'.','weft.','')||c.relname||'.'||a.attname as v from pg_class c join pg_namespace n on n.oid=c.relnamespace
         join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not attisdropped
         where n.nspname in ('weft','weft_auth','weft_meta') and c.relkind='r' and ${where} order by 1`,
    )
  ).rows.map((row) => row.v);
const listed = (reasons: Record<string, string>) =>
  Object.values(reasons)
    .flatMap((names) => names.trim().split(/\s+/))
    .sort();

// Every column that can hold a secret, by what a restore does with it. A new
// one fails here until somebody decides.
const SECRETS: Record<string, string> = {
  "stops, because the restore deletes, revokes or expires the row": `
    assistant_confirmation_nonces.digest assistant_tokens.token_hash consent_requests.card_hash consent_requests.token_hash
    file_capabilities.token_hash import_sessions.consent_digest import_sessions.token_hash install_codes.code_hash
    oauth_grants.challenge oauth_grants.code_hash oauth_grants.rid oauth_refresh.token_hash oauth_requests.challenge
    oauth_requests.rid personal_document_links.digest plugin_contexts.token_hash plugin_event_contexts.token_hash private_assets.link_hash
    quote_signing_requests.token_hash sms_codes.code_digest weft_auth.accounts.access_token weft_auth.accounts.id_token
    weft_auth.accounts.refresh_token weft_auth.password_resets.token_hash weft_auth.recovery_codes.code_hash weft_auth.sessions.token`,
  "opens Weft only for a person the console or an owner admits": `
    weft_auth.accounts.password weft_auth.two_factors.secret`,
  "names a folder of the company's own executor, which the worker then empties":
    "ai_accounts.key_id",
  "names a past credential, and proves nothing": `
    action_attempts.credential action_attempts.owner_check ai_provider_decisions.credential audit_facts.credential
    connector_effects.authorization_hash external_effects.claim_token oauth_clients.source plugin_documents.context_hash
    session_proofs.credential session_proofs.token_id team_effects.credential`,
  "identifies the transaction that sealed the paper review": "quote_sheet_reviews.sealed",
  "is a fingerprint of a document, a file or a request": `
    consent_receipts.digest consent_versions.digest file_byte_drops.sha256 file_uploads.sha256 files.sha256
    import_records.fingerprint interactive_receipts.digest order_shop_checks.seen personal_document_templates.digest plugin_write_receipts.input_hash
    private_assets.fingerprint quote_email_sends.print_sha256 quote_letters.approved_hash
    quote_letters.body_hash quote_letters.send_hash quote_prints.sha256 quote_share_texts.text_hash quote_shares.source_hash
    quote_sheet_reviews.scan_hash quote_sheet_reviews.source
    quote_signatures.document_digest quote_signatures.text_digest quote_signing_requests.document_digest
    quote_signing_requests.text_digest quotes.signed_sha256 web_requests.content web_requests.number`,
  "is an address or an identity": `
    calendar_accounts.erased_events contacts.former_mail contacts.missing_phones mail_oppositions.address meta_requests.lead_key quote_signing_requests.phone_key sms_codes.phone_key
    sms_deliveries.phone_key sms_oppositions.phone_key wa_numbers.identity_key wa_numbers.phone wa_oppositions.identity_key
    weft_auth.reset_request_events.email_hash`,
  "is content of the company": `
    connector_inbox.payload consent_receipts.body consent_receipts.proof import_records.team_snapshot meta_quarantine.sealed
    plugin_documents.original private_assets.original wa_events.media_bytes`,
};
it("knows every stored secret", async () => {
  const found = await columns(`a.atttypid<>all('{timestamptz,bool,int4,int8}'::regtype[])
    and (a.atttypid in ('bytea'::regtype,'bytea[]'::regtype)
      or a.attname~'(secret|token|password|credential|seal|key_id|api_?key|private_?key|proof|bearer|cookie|verifier)')`);
  expect(
    found.filter(
      (name) => !((name.split(".")[0] ?? "") in OUTSIDE) || name.endsWith("erased_events"),
    ),
  ).toEqual(listed(SECRETS));
});

// The people of a row who do not read it because of that column.
const NOT_HOLDERS: Record<string, string> = {
  "definition responsibility grants no access to enrollments or contacts":
    "conversation_sequences.responsible",
  "wrote it or made it": `
    automation_rules.author conversation_messages.author_id conversation_sequence_enrollments.author_id
    import_records.original_author notes.author order_cancellations.author personal_documents.person record_ai_policy.author`,
  "it is about their own sign-in, device, choice or notice": `
    address_calls.person ai_accounts.person assistant_connections.person assistant_key_forms.person calendar_history.person
    conversation_alerts.recipient_id conversation_choices.person duplicate_checks.person interactive_receipts.person notification_mail_sent.recipient notification_preferences.person
    notifications.recipient oauth_requests.person person_appearance.person plugin_contexts.person push_devices.person
    record_ai_choices.person record_ai_events.person session_proofs.person`,
  "the restore deletes or ends the row": `
    assistant_confirmation_steps.claimed calendar_accounts.person consent_requests.operator meta_forms.agent meta_forms.author
    meta_forms.authorized quote_signing_requests.salesperson web_keys.agent web_keys.author`,
  "a fact of a signed or finished step":
    "meta_requests.authorized quote_signatures.salesperson web_bookings.person",
  "carried as a list": "conversation_queues.operators",
};
it("knows every column that says who holds a row", async () => {
  const found =
    await columns(`n.nspname='weft' and a.atttypid in ('uuid'::regtype,'uuid[]'::regtype) and a.attname~
    '(assignee|operator|holder|claimed|received_by|salesperson|agent|custod|steward|responsible|^person$|recipient|author)'`);
  expect(found).toEqual(
    [...HELD.map((held) => `${held.table}.${held.column}`), ...listed(NOT_HOLDERS)].sort(),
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

// The last test: it leaves the copy restored.
it("carries the refusals through the real commands, which have no key of the vault", async () => {
  const recovery = (command: string, input = "") => {
    const { status, stdout, stderr } = spawnSync(process.execPath, ["recovery.mjs", command], {
      cwd: new URL("../..", import.meta.url),
      env: {
        PATH: process.env.PATH,
        WEFT_COMPANY_ID: company,
        WEFT_MIGRATOR_DATABASE_URL: db.urlFor(MIGRATOR_ROLE),
      },
      input,
      encoding: "utf8",
    });
    expect(stderr).toBe("");
    expect(status).toBe(0);
    return JSON.parse(stdout);
  };
  const snapshot = recovery("snapshot");
  expect(snapshot.refused).toEqual({ mail: [], sms: [] });
  const notices = recovery("replay", JSON.stringify({ ...snapshot, state, refused })).join("\n");
  expect(notices).toContain("2 contact(s) refused email from an address");
  const { refused: email, unsure } = await withCompany(migrator, company, observe);
  expect({ email, unsure }).toEqual({ email: EXPECTED.refused, unsure: EXPECTED.unsure });
  // The next copy starts from this one, and loses none of it.
  expect(recovery("snapshot").refused.sms).toEqual(
    expect.arrayContaining(refused.sms.filter(({ contact }) => contact !== id("gone"))),
  );
});

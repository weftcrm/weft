// SPDX-License-Identifier: AGPL-3.0-only
// The decisions a restored copy must never undo, and how an offline copy takes
// them. The state holds opaque ids and the salted fingerprints the database
// already keeps: never a name, a number, an address or a written note.
import type pg from "pg";

/**
 * Add keys, never change the meaning of one: the release of an older archive
 * reads the state a newer release wrote.
 */
export type RecoveryState = Record<string, unknown>;

// Settings nobody can switch off safely from here. The person who opens the
// copy reads which ones differ from the last state the source sent.
const CHECKS = `
  select 'plugins' as kind, id::text as item, state as value from weft.plugins
  union all select 'connector keys', id::text, encode(sha256(sealed),'hex') from weft.connector_keys
  union all select 'inbound keys', reference::text, encode(sha256(sealed),'hex') from weft.inbound_keys
  union all select 'telephone keys', revision::text, encode(sha256(sealed),'hex') from weft.direct_keys
  union all select 'WhatsApp keys', id::text, encode(sha256(sealed),'hex') from weft.wa_keys
  union all select 'lead form keys', id::text, encode(sha256(sealed),'hex') from weft.meta_apps
  union all select 'SMS keys', id::text, encode(sha256(sealed_api_key||sealed_webhook_secret),'hex') from weft.sms_settings
  union all select 'calendar accounts', id::text, revoked::text from weft.calendar_accounts
  union all select 'AI accounts', id::text, key_id from weft.ai_accounts
  union all select 'mailboxes', channel_id::text, 'present' from weft.mailboxes
  union all select 'channels', id::text, active::text from weft.conversation_channels
  union all select 'reminder lines', id::text, web_reminders::text from weft.wa_lines
  union all select 'automation rules', id::text, paused::text from weft.automation_rules`;

const GRANT = "concat_ws(' ',g.role_id,g.resource,g.operation,g.scope,g.fields)";

// A person is stopped when any of their numbers, or a number they had before,
// is opposed. The copy may not know that number, so the person travels too.
const STOPPED = `
  with recursive opposed(k) as (
    select identity_key from weft.wa_oppositions where company_id=weft.require_company() and (manual or stopped)
    union
    select case when n.identity_key=o.k then n.phone else n.identity_key end from opposed o
      join weft.wa_numbers n on n.company_id=weft.require_company() and (n.identity_key=o.k or n.phone=o.k)),
  peers(contact,peer) as (
    select contact_id,'p:'||regexp_replace(value,'[^0-9]','','g') from weft.contact_channels where kind='phone'
    union select contact_id,'p:'||phone from weft.web_reminder_numbers
    union select contact_id,wa_peer from weft.conversation_threads where contact_id is not null and wa_peer is not null
    union select contact_id,'p:'||peer_phone from weft.conversation_threads where contact_id is not null and peer_phone is not null)
  select distinct p.contact from peers p join opposed o on o.k=weft.wa_key(weft.require_company(),p.peer)
    where weft.wa_opposed(weft.require_company(),p.peer)`;

type Row = { id: string; kind: string; version: number };

export async function currentState(client: pg.ClientBase): Promise<RecoveryState> {
  const { rows } = await client.query<{ state: RecoveryState }>(`
    select jsonb_build_object(
      'users',(select coalesce(jsonb_object_agg(u.id,jsonb_build_array(u.credential_version,encode(sha256(f.secret),'hex'))),'{}')
        from weft_auth.users u left join weft_auth.two_factors f on f.user_id=u.id where u.deactivated_at is null),
      'roles',(select coalesce(jsonb_agg(user_id||' '||role_id),'[]') from weft.user_roles),
      'sites',(select coalesce(jsonb_agg(user_id||' '||site_id),'[]') from weft.user_sites),
      'shares',(select coalesce(jsonb_agg(id),'[]') from weft.record_shares),
      'grants',(select coalesce(jsonb_agg(${GRANT}),'[]') from weft.role_grants g
        join weft.roles r on r.id=g.role_id and r.ready_key is null),
      'policies',(select coalesce(jsonb_object_agg(id,jsonb_build_array(assistants_allowed,second_factor_required)),'{}') from weft.roles),
      'assistants',(select assistants_enabled from weft.companies where id=weft.require_company()),
      'mail',(select coalesce(jsonb_agg(encode(address,'hex')),'[]') from weft.mail_oppositions),
      'sms',(select coalesce(jsonb_agg(encode(phone_key,'hex')),'[]') from weft.sms_oppositions),
      'whatsapp',(select coalesce(jsonb_agg(jsonb_build_object('key',encode(identity_key,'hex'),'manual',manual,'stopped',stopped,'changed',changed)),'[]')
        from weft.wa_oppositions),
      'numbers',(select coalesce(jsonb_agg(jsonb_build_object('line',channel_id,'key',encode(identity_key,'hex'),'phone',encode(phone,'hex'))),'[]')
        from weft.wa_numbers),
      'stopped',(select coalesce(jsonb_agg(contact),'[]') from (${STOPPED}) s),
      'refusals',(select coalesce(jsonb_agg(jsonb_build_object('plugin',plugin,'purpose',purpose,'subject',subject,'decided_at',decided_at,
        'version',version,'had_proof',had_proof)),'[]') from weft.consent_refusals),
      'ended',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'ended_at',ended_at,'ended_by',ended_by)),'[]')
        from weft.consent_declarations where ended_by in ('no','revoked','merged')),
      'originals',(select coalesce(jsonb_agg(jsonb_build_object('item',i.record_id,'subject',e.subject_id,'plugin',e.plugin,'purpose',e.purpose,
        'outcome',i.outcome,'decided_by',i.decided_by,'decided_at',i.decided_at)),'[]')
        from weft.purpose_erasure_items i join weft.purpose_erasures e on e.id=i.erasure_id
        where i.kind='original' and i.decided_at is not null and i.outcome in ('kept','erased')),
      'checks',(select coalesce(jsonb_agg(concat_ws(' ',kind,item,value)),'[]') from (${CHECKS}) c)
    ) as state`);
  if (!rows[0]) throw new Error("No recovery state");
  return rows[0].state;
}

/** Requests a person must still decide. They hold data, never a recovery. */
export async function openReviews(client: pg.ClientBase): Promise<number> {
  const { rows } = await client.query<{ open: number }>(
    `select ((select count(*) from weft.contacts where weft.rights_pending(id))
       +(select count(*) from weft.purpose_erasures where status<>'done'))::integer as open`,
  );
  return rows[0]?.open ?? 0;
}

/** Nothing issued before the restore opens the copy. Runs whatever the state says. */
const CLOSE = [
  "delete from weft_auth.sessions",
  "delete from weft_auth.verifications",
  "update weft_auth.password_resets set revoked_at=clock_timestamp() where used_at is null and revoked_at is null",
  "update weft.install_codes set revoked_at=clock_timestamp() where used_at is null and revoked_at is null",
  "select weft.revoke_ineligible(null,true)",
  "delete from weft.assistant_tokens",
  "delete from weft.oauth_requests",
  "delete from weft.assistant_key_forms",
  "delete from weft.assistant_confirmation_nonces",
  "delete from weft.push_devices",
  "update weft.quote_shares set revoked_at=clock_timestamp() where revoked_at is null",
  "update weft.private_assets set link_hash=null,expires_at=null where link_hash is not null or expires_at is not null",
  "select weft.quote_sign_end(weft.require_company(),array(select id from weft.quote_signing_requests where state='open' order by id),'cancelled')",
  "delete from weft.consent_requests",
  "update weft.file_capabilities set revoked_at=clock_timestamp() where revoked_at is null",
  "delete from weft.plugin_contexts",
  "delete from weft.plugin_event_contexts",
  "update weft.import_sessions set state='revoked',closed_at=clock_timestamp() where state='open'",
  "update weft.sms_codes set status='expired' where status='active'",
];

/**
 * Inside the transaction of an offline copy, after the rights replay. Returns
 * what the person who opens the copy must read: counts and opaque ids only.
 */
export async function applyState(client: pg.ClientBase, state: RecoveryState): Promise<string[]> {
  const notices: string[] = [];
  const known = new Set<string>();
  const run = async (sql: string, ...keys: string[]) => {
    for (const key of keys) known.add(key);
    // A key an older release did not write changes nothing.
    if (keys.some((key) => state[key] === undefined)) return [];
    return (
      await client.query<Row>(
        sql,
        keys.map((key) => JSON.stringify(state[key])),
      )
    ).rows;
  };
  const note = (rows: { id: string }[], text: string) => {
    if (rows.length > 0) notices.push(`${rows.length} ${text}`);
  };
  for (const sql of CLOSE) await client.query(sql);

  await run(
    `update weft_auth.users set deactivated_at=clock_timestamp(),credential_version=credential_version+1
       where deactivated_at is null and not $1::jsonb ? id::text`,
    "users",
  );
  await run(
    "update weft_auth.users set deactivated_at=null where deactivated_at is not null and $1::jsonb ? id::text",
    "users",
  );
  for (const [table, column, key] of [
    ["user_roles", "role_id", "roles"],
    ["user_sites", "site_id", "sites"],
  ] as const) {
    await run(
      `delete from weft.${table} where user_id||' '||${column} not in (select jsonb_array_elements_text($1::jsonb))`,
      key,
    );
    await run(
      `insert into weft.${table}(company_id,user_id,${column})
         select weft.require_company(),u.id,t.id from jsonb_array_elements_text($1::jsonb) p
         join weft_auth.users u on u.id=split_part(p,' ',1)::uuid
         join weft.${key} t on t.id=split_part(p,' ',2)::uuid on conflict do nothing`,
      key,
    );
  }
  await run(
    "delete from weft.record_shares where id::text not in (select jsonb_array_elements_text($1::jsonb))",
    "shares",
  );
  // The grants of a ready role follow the release and stay. The grants of the
  // company's own roles only shrink.
  note(
    await run(
      `delete from weft.role_grants g using weft.roles r where r.id=g.role_id and r.ready_key is null
         and ${GRANT} not in (select jsonb_array_elements_text($1::jsonb)) returning g.id`,
      "grants",
    ),
    "permission(s) of the company's own roles were removed because they changed after the backup. Review those roles.",
  );
  await run(
    `update weft.roles r set assistants_allowed=r.assistants_allowed and (p.value->>0)::boolean,
       second_factor_required=r.second_factor_required or (p.value->>1)::boolean
       from jsonb_each($1::jsonb) p where p.key::uuid=r.id`,
    "policies",
  );
  await run(
    `update weft.companies set assistants_enabled=false
       where id=weft.require_company() and assistants_enabled and not $1::jsonb::boolean`,
    "assistants",
  );

  // Someone who changed a password or an authenticator may have done it because
  // the old one was known to somebody else. Only an owner may still use it.
  const changed = await run(
    `select u.id,case when exists(select from weft.user_roles m join weft.roles r on r.id=m.role_id and r.ready_key='owner'
         where m.user_id=u.id) then 'owner'
       when encode(sha256(f.secret),'hex') is distinct from p.value->>1 then 'both' else 'password' end as kind,
       (p.value->>0)::integer as version from jsonb_each($1::jsonb) p join weft_auth.users u on u.id=p.key::uuid
       left join weft_auth.two_factors f on f.user_id=u.id
       where u.credential_version<>(p.value->>0)::integer
         or encode(sha256(f.secret),'hex') is distinct from p.value->>1 order by u.id`,
    "users",
  );
  const kept = changed.filter((user) => user.kind === "owner");
  const reset = changed.filter((user) => user.kind !== "owner");
  const factor = reset.filter((user) => user.kind === "both").map((user) => user.id);
  await client.query(
    "update weft_auth.accounts set password='reset required',updated_at=clock_timestamp() where provider_id='credential' and user_id=any($1::uuid[])",
    [reset.map((user) => user.id)],
  );
  await client.query("delete from weft_auth.recovery_codes where user_id=any($1::uuid[])", [
    factor,
  ]);
  await client.query("delete from weft_auth.two_factors where user_id=any($1::uuid[])", [factor]);
  await client.query(
    "update weft_auth.users set two_factor_enabled=false where id=any($1::uuid[])",
    [factor],
  );
  // Later than both histories, so no older archive can look unchanged.
  await client.query(
    `update weft_auth.users u set credential_version=greatest(u.credential_version,p.version)+1
       from unnest($1::uuid[],$2::integer[]) p(id,version) where u.id=p.id`,
    [changed.map((user) => user.id), changed.map((user) => user.version)],
  );
  note(
    reset,
    "person(s) changed the password or authenticator after the backup and must ask for a new password by email. Configure mail before you open.",
  );
  if (kept.length > 0)
    notices.push(
      `WARNING: ${kept.length} owner(s) changed the password or authenticator after the backup, and the OLD ones work again. Change them at the first sign-in: ${kept.map((user) => user.id).join(", ")}`,
    );
  const owners = await client.query(
    `select from weft.user_roles m join weft.roles r on r.id=m.role_id and r.ready_key='owner'
       join weft_auth.users u on u.id=m.user_id and u.deactivated_at is null limit 1`,
  );
  if (owners.rowCount === 0)
    notices.push("WARNING: no active owner is left in this copy. Nobody can manage it.");

  await run(
    `insert into weft.mail_oppositions(company_id,address) select weft.require_company(),decode(p,'hex')
       from jsonb_array_elements_text($1::jsonb) p on conflict do nothing`,
    "mail",
  );
  await run(
    `insert into weft.sms_oppositions(company_id,phone_key) select weft.require_company(),decode(p,'hex')
       from jsonb_array_elements_text($1::jsonb) p on conflict do nothing`,
    "sms",
  );
  await run(
    `insert into weft.wa_oppositions(company_id,identity_key,manual,stopped,changed)
       select weft.require_company(),decode(key,'hex'),manual,stopped,changed
       from jsonb_to_recordset($1::jsonb) p(key text,manual boolean,stopped boolean,changed bigint)
       on conflict(company_id,identity_key) do update
         set manual=excluded.manual,stopped=excluded.stopped,changed=excluded.changed`,
    "whatsapp",
  );
  await run(
    `insert into weft.wa_numbers(company_id,channel_id,identity_key,phone)
       select weft.require_company(),l.channel_id,decode(key,'hex'),decode(phone,'hex')
       from jsonb_to_recordset($1::jsonb) p(line uuid,key text,phone text)
       join weft.wa_lines l on l.channel_id=p.line on conflict do nothing`,
    "numbers",
  );
  await run(
    `insert into weft.wa_oppositions(company_id,identity_key,manual,stopped,changed)
       select distinct weft.require_company(),weft.wa_key(weft.require_company(),peer),true,false,0
       from jsonb_array_elements_text($1::jsonb) p join weft.contacts c on c.id=p::uuid and c.erased_at is null,
       weft.web_reminder_ids(c.id) peer where not weft.wa_opposed(weft.require_company(),peer)
       on conflict(company_id,identity_key) do update set manual=true`,
    "stopped",
  );
  note(
    await run(
      `select c.id from jsonb_array_elements_text($1::jsonb) p join weft.contacts c on c.id=p::uuid and c.erased_at is null
         where not exists(select from weft.web_reminder_ids(c.id))`,
      "stopped",
    ),
    "contact(s) said STOP from a number this copy does not have. Do not add a number to them without asking.",
  );

  await run(
    `insert into weft.consent_refusals(company_id,plugin,purpose,subject,decided_at,version,had_proof)
       select weft.require_company(),p.plugin,p.purpose,p.subject,p.decided_at,p.version,p.had_proof
       from jsonb_to_recordset($1::jsonb) p(plugin uuid,purpose text,subject uuid,decided_at timestamptz,version text,had_proof boolean)
       join weft.contacts c on c.id=p.subject and c.erased_at is null join weft.plugins g on g.id=p.plugin
       on conflict(company_id,plugin,purpose,subject) do update set decided_at=excluded.decided_at,version=excluded.version`,
    "refusals",
  );
  await run(
    `update weft.consent_declarations d set ended_at=p.ended_at,ended_by=p.ended_by
       from jsonb_to_recordset($1::jsonb) p(id uuid,ended_at timestamptz,ended_by text),weft.contacts c
       where d.id=p.id and d.ended_at is null and c.id=d.subject and c.erased_at is null`,
    "ended",
  );
  await originals(client, run, note);

  const checks = await run(
    `select kind,item as id from (${CHECKS}) c
       where concat_ws(' ',kind,item,value) not in (select jsonb_array_elements_text($1::jsonb)) order by 1,2`,
    "checks",
  );
  for (const kind of new Set(checks.map((row) => row.kind)))
    notices.push(
      `Check before you open, changed or removed after the backup: ${kind} ${checks
        .filter((row) => row.kind === kind)
        .map((row) => row.id)
        .join(", ")}`,
    );
  const unknown = Object.keys(state).filter((key) => !known.has(key));
  if (unknown.length > 0)
    notices.push(`A newer release also sent, and this one cannot apply: ${unknown.join(", ")}`);
  return notices;
}

/** An owner decided about an original file: the replay must not ask again. */
async function originals(
  client: pg.ClientBase,
  run: (sql: string, ...keys: string[]) => Promise<Row[]>,
  note: (rows: { id: string }[], text: string) => void,
) {
  const FIELDS =
    "jsonb_to_recordset($1::jsonb) p(item uuid,subject uuid,plugin uuid,purpose text,outcome text,decided_by uuid,decided_at timestamptz)";
  const open = await run(
    `select i.id,p.outcome as kind from ${FIELDS}
       join weft.purpose_erasures e on e.subject_id=p.subject and e.plugin=p.plugin and e.purpose=p.purpose
       join weft.purpose_erasure_items i on i.erasure_id=e.id and i.kind='original' and i.record_id=p.item
       where i.outcome in ('review','pending') order by i.id`,
    "originals",
  );
  const engine = await client.query<{ started: boolean }>(
    "select weft.purpose_engine_begin() as started",
  );
  for (const item of open)
    if (item.kind === "kept") await client.query("select weft.purpose_release($1)", [item.id]);
  await run(
    `update weft.purpose_erasure_items i set outcome=p.outcome,updated_at=clock_timestamp(),decided_at=p.decided_at,
       decided_by=(select id from weft_auth.users where id=p.decided_by),
       note=case when p.outcome='kept' then 'Kept by the owner. The written reason is not in this copy.' end
       from ${FIELDS} join weft.purpose_erasures e on e.subject_id=p.subject and e.plugin=p.plugin and e.purpose=p.purpose
       where i.erasure_id=e.id and i.kind='original' and i.record_id=p.item and i.outcome in ('review','pending')`,
    "originals",
  );
  // Under review here or not, an original the owner erased goes.
  await run(
    `with gone as (select distinct item from ${FIELDS} where outcome='erased'),
       links as (delete from weft.conversation_attachments where id in (select item from gone)),
       subjects as (delete from weft.record_subjects where kind='asset' and record_id in (select item from gone))
       delete from weft.private_assets where id in (select item from gone)`,
    "originals",
  );
  await client.query(
    `select weft.purpose_redact_history(e),weft.purpose_settle(e) from (select distinct erasure_id e
       from weft.purpose_erasure_items where id=any($1::uuid[])) s`,
    [open.map((item) => item.id)],
  );
  await client.query("select weft.purpose_engine_end($1)", [engine.rows[0]?.started]);
  note(
    open.filter((item) => item.kind === "kept"),
    "original(s) stay because an owner decided so. The written reasons are only on the lost machine.",
  );
}

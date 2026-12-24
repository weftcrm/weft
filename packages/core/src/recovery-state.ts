// SPDX-License-Identifier: AGPL-3.0-only
// The decisions a restored copy must never undo, and how an offline copy takes
// them. The state holds opaque ids and the salted fingerprints the database
// already keeps: never a name, a number, an address or a written note.
import type pg from "pg";

/** The sections of this version. A later version may add one, never change one. */
export const STATE_VERSION = 1;
export type RecoveryState = Record<string, unknown>;

type Check = (value: unknown) => boolean;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const text =
  (pattern: string): Check =>
  (value) =>
    typeof value === "string" && new RegExp(`^(?:${pattern})$`, "s").test(value);
const id = text(UUID);
const pair = text(`${UUID} ${UUID}`);
const hash = text("[0-9a-f]{64}");
const flag: Check = (value) => typeof value === "boolean";
const count: Check = (value) => Number.isSafeInteger(value) && Number(value) >= 0;
const moment: Check = (value) => typeof value === "string" && !Number.isNaN(Date.parse(value));
const optional =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);
const list =
  (check: Check): Check =>
  (value) =>
    Array.isArray(value) && value.every(check);
const tuple =
  (...checks: Check[]): Check =>
  (value) =>
    Array.isArray(value) && value.length === checks.length && checks.every((c, i) => c(value[i]));
const plain = (value: unknown): value is object =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const map =
  (key: Check, check: Check): Check =>
  (value) =>
    plain(value) && Object.entries(value).every(([k, v]) => key(k) && check(v));
const row =
  (checks: Record<string, Check>): Check =>
  (value) =>
    plain(value) &&
    Object.keys(value).sort().join() === Object.keys(checks).sort().join() &&
    Object.entries(value).every(([key, item]) => checks[key]?.(item));
/** A person and a location, then the packed ids of what they hold there. */
const places = map(pair, text("(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?"));

const SECTIONS: Record<string, Check> = {
  version: (value) => count(value) && Number(value) >= STATE_VERSION,
  users: map(id, tuple(count, optional(hash), flag)),
  roles: list(pair),
  sites: list(pair),
  locations: list(id),
  shares: list(id),
  grants: list(text(`${UUID} \\S.*`)),
  policies: map(id, tuple(flag, flag)),
  contacts: places,
  records: places,
  threads: map(id, id),
  operators: map(id, list(id)),
  mail: list(text("(?:[0-9a-f]{2})+")),
  sms: list(text("(?:[0-9a-f]{2})+")),
  whatsapp: list(row({ key: hash, manual: flag, stopped: flag, changed: count })),
  numbers: list(row({ line: id, key: hash, phone: hash })),
  stopped: list(id),
  refusals: list(
    row({
      plugin: id,
      purpose: text(".+"),
      subject: id,
      decided_at: moment,
      version: text(".*"),
      had_proof: optional(flag),
    }),
  ),
  ended: list(row({ id, ended_at: moment, ended_by: text("no|revoked|merged") })),
  originals: list(
    row({
      item: id,
      subject: id,
      plugin: id,
      purpose: text(".+"),
      outcome: text("kept|erased"),
      decided_by: optional(id),
      decided_at: moment,
    }),
  ),
};

/**
 * Every section must be there, well formed and about people, roles and
 * locations the state itself lists. A journal that lost a section would
 * otherwise bring back what that section had taken away.
 */
export function checkState(state: unknown): asserts state is RecoveryState {
  if (!plain(state)) throw new Error("Missing recovery state");
  const given = state as RecoveryState;
  for (const [name, check] of Object.entries(SECTIONS))
    if (!check(given[name])) throw new Error(`Missing or malformed recovery section: ${name}`);
  const extra = Object.keys(given).filter((name) => !(name in SECTIONS));
  if (extra.length > 0 && given.version === STATE_VERSION)
    throw new Error(`Unknown recovery section: ${extra.join(", ")}`);
  const known = {
    users: new Set(Object.keys(given.users as object)),
    roles: new Set(Object.keys(given.policies as object)),
    locations: new Set(given.locations as string[]),
  };
  const holders = (name: string) => Object.keys(given[name] as object);
  const refers = (name: string, pairs: string[], first: Set<string>, second?: Set<string>) => {
    for (const value of pairs) {
      const [a = "", b = ""] = value.split(" ");
      if (!first.has(a) || (second && !second.has(b)))
        throw new Error(`Broken reference in recovery section: ${name}`);
    }
  };
  refers("roles", given.roles as string[], known.users, known.roles);
  refers("sites", given.sites as string[], known.users, known.locations);
  refers("grants", given.grants as string[], known.roles);
  refers("contacts", holders("contacts"), known.users, known.locations);
  refers("records", holders("records"), known.users, known.locations);
  refers("threads", Object.values(given.threads as object), known.users);
  refers("operators", Object.values(given.operators as object).flat(), known.users);
}

/** The restore suspends with this moment: such a person was never dismissed. */
export const SUSPENDED = "infinity";
const PRESENT = `(u.deactivated_at is null or u.deactivated_at='${SUSPENDED}')`;
const OWNER = `exists(select from weft.user_roles m join weft.roles r on r.id=m.role_id and r.ready_key='owner' where m.user_id=u.id)`;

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
type Place = { id: string; assignee: string; site_id: string };

/** The present holder and location of every contact and record, 16 bytes each. */
async function held(client: pg.ClientBase, table: "contacts" | "records") {
  const { rows } = await client.query<Place>(
    `select id,assignee,site_id from weft.${table}${table === "contacts" ? " where erased_at is null" : ""} order by id`,
  );
  const groups = new Map<string, string[]>();
  for (const row of rows) {
    const key = `${row.assignee} ${row.site_id}`;
    const group = groups.get(key);
    if (group) group.push(row.id);
    else groups.set(key, [row.id]);
  }
  return Object.fromEntries(
    [...groups].map(([key, ids]) => [
      key,
      Buffer.from(ids.join("").replaceAll("-", ""), "hex").toString("base64"),
    ]),
  );
}

function holdings(value: unknown): [ids: string[], people: string[], sites: string[]] {
  const found: [string[], string[], string[]] = [[], [], []];
  for (const [key, packed] of Object.entries(value as Record<string, string>)) {
    const [person = "", site = ""] = key.split(" ");
    for (const hex of Buffer.from(packed, "base64").toString("hex").match(/.{32}/g) ?? []) {
      found[0].push(hex);
      found[1].push(person);
      found[2].push(site);
    }
  }
  return found;
}

export async function currentState(client: pg.ClientBase): Promise<RecoveryState> {
  const { rows } = await client.query<{ state: RecoveryState }>(`
    select jsonb_build_object(
      'version',${STATE_VERSION},
      'users',(select coalesce(jsonb_object_agg(u.id,jsonb_build_array(u.credential_version,encode(sha256(f.secret),'hex'),${PRESENT})),'{}')
        from weft_auth.users u left join weft_auth.two_factors f on f.user_id=u.id),
      'roles',(select coalesce(jsonb_agg(user_id||' '||role_id),'[]') from weft.user_roles),
      'sites',(select coalesce(jsonb_agg(user_id||' '||site_id),'[]') from weft.user_sites),
      'locations',(select coalesce(jsonb_agg(id),'[]') from weft.sites),
      'threads',(select coalesce(jsonb_object_agg(id,claimed_by),'{}') from weft.conversation_threads where claimed_by is not null),
      'operators',(select coalesce(jsonb_object_agg(channel,people),'{}') from (
        select q.channel_id as channel,array(select u.id from weft_auth.users u where u.id=any(q.operators)) as people from weft.conversation_queues q
        union all select channel_id,array[operator_id] from weft.mailboxes) o),
      'shares',(select coalesce(jsonb_agg(id),'[]') from weft.record_shares),
      'grants',(select coalesce(jsonb_agg(${GRANT}),'[]') from weft.role_grants g
        join weft.roles r on r.id=g.role_id and r.ready_key is null),
      'policies',(select coalesce(jsonb_object_agg(id,jsonb_build_array(assistants_allowed,second_factor_required)),'{}') from weft.roles),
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
        where i.kind='original' and i.decided_at is not null and i.outcome in ('kept','erased'))
    ) as state`);
  if (!rows[0]) throw new Error("No recovery state");
  const state = {
    ...rows[0].state,
    contacts: await held(client, "contacts"),
    records: await held(client, "records"),
  };
  // A journal nobody could restore from is never published.
  checkState(state);
  return state;
}

/** Requests a person must still decide. They hold data, never a recovery. */
export async function openReviews(client: pg.ClientBase): Promise<number> {
  const { rows } = await client.query<{ open: number }>(
    `select ((select count(*) from weft.contacts where weft.rights_pending(id))
       +(select count(*) from weft.purpose_erasures where status<>'done'))::integer as open`,
  );
  return rows[0]?.open ?? 0;
}

/**
 * Nothing issued before the restore opens the copy, and nothing that reaches
 * outside starts by itself: the owner turns each connection on again.
 */
const CLOSE = [
  "delete from weft_auth.sessions",
  "delete from weft_auth.verifications",
  "delete from weft_auth.recovery_codes",
  "update weft_auth.password_resets set revoked_at=clock_timestamp() where used_at is null and revoked_at is null",
  "update weft.install_codes set revoked_at=clock_timestamp() where used_at is null and revoked_at is null",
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
  "update weft.companies set assistants_enabled=false where id=weft.require_company() and assistants_enabled",
  "update weft.ai_accounts set retry_at=clock_timestamp() where retry_at is null",
  `update weft.direct_keys set settings=jsonb_set(settings,'{active}','false') where settings->>'active'='true'`,
  "delete from weft.inbound_keys",
  "update weft.connector_keys set delegations='{}' where delegations<>'{}'",
  "update weft.mailboxes set delegated=false where delegated",
  "update weft.conversation_queues set delegated=false where delegated",
  "update weft.wa_lines set web_reminders=false where web_reminders",
  "update weft.conversation_channels set active=false where active",
  "update weft.automation_rules set paused=true where not paused",
  "update weft.plugins set state='disabled' where state='enabled' and (manifest ? 'connectors' or plugin_id='com.weft.conversations')",
];

/**
 * Inside the transaction of an offline copy, after the rights replay. Returns
 * what the person who opens the copy must read: counts and opaque ids only.
 */
export async function applyState(client: pg.ClientBase, state: unknown): Promise<string[]> {
  checkState(state);
  const notices: string[] = [];
  const run = async (sql: string, key: string) =>
    (await client.query<Row>(sql, [JSON.stringify(state[key])])).rows;
  const note = (rows: { id: string }[], text: string) => {
    if (rows.length > 0) notices.push(`${rows.length} ${text}`);
  };
  for (const sql of CLOSE) await client.query(sql);

  await run(
    `update weft_auth.users set deactivated_at=clock_timestamp(),credential_version=credential_version+1
       where deactivated_at is null and not coalesce(($1::jsonb->id::text->>2)::boolean,false)`,
    "users",
  );
  await run(
    "update weft_auth.users set deactivated_at=null where deactivated_at is not null and ($1::jsonb->id::text->>2)::boolean",
    "users",
  );
  // A location made after the backup holds what was moved there.
  await run(
    `insert into weft.sites(company_id,id,name) select weft.require_company(),p::uuid,'Location '||left(p,8)
       from jsonb_array_elements_text($1::jsonb) p on conflict do nothing`,
    "locations",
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
         join weft.${table === "user_roles" ? "roles" : "sites"} t on t.id=split_part(p,' ',2)::uuid on conflict do nothing`,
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
  await assign(client, state, note);

  // Someone who changed a password or an authenticator may have done it because
  // the old one was known to somebody else.
  const changed = await run(
    `select u.id,case when encode(sha256(f.secret),'hex') is distinct from p.value->>1 then 'both' else 'password' end as kind,
       (p.value->>0)::integer as version from jsonb_each($1::jsonb) p join weft_auth.users u on u.id=p.key::uuid
       left join weft_auth.two_factors f on f.user_id=u.id
       where u.deactivated_at is null and (u.credential_version<>(p.value->>0)::integer
         or encode(sha256(f.secret),'hex') is distinct from p.value->>1) order by u.id`,
    "users",
  );
  await resetFactor(
    client,
    changed.filter((user) => user.kind === "both").map((user) => user.id),
  );
  // Later than both histories, so no older archive can look unchanged.
  await client.query(
    `update weft_auth.users u set credential_version=greatest(u.credential_version,p.version)+1
       from unnest($1::uuid[],$2::integer[]) p(id,version) where u.id=p.id`,
    [changed.map((user) => user.id), changed.map((user) => user.version)],
  );
  await voidPasswords(
    client,
    changed.map((user) => user.id),
  );
  note(
    changed,
    "person(s) changed the password or authenticator after the backup. An owner needs the command `owner`. The others ask for a new password by email after the opening.",
  );
  const owners = await client.query(
    `select from weft_auth.users u where u.deactivated_at is null and ${OWNER} limit 1`,
  );
  if (owners.rowCount === 0)
    notices.push(
      "WARNING: no active owner is left in this copy. The command `owner` lets a new person become the owner.",
    );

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

  // Only the owners enter before the review is closed.
  await client.query(
    `update weft_auth.users u set deactivated_at='${SUSPENDED}' where deactivated_at is null and not ${OWNER}`,
  );
  const unknown = Object.keys(state).filter((key) => !(key in SECTIONS));
  if (unknown.length > 0)
    notices.push(`A newer release also sent, and this one cannot apply: ${unknown.join(", ")}`);
  return notices;
}

/** The old authenticator opens nothing. The person enrols a new one at sign-in. */
export async function resetFactor(client: pg.ClientBase, people: string[]) {
  await client.query("delete from weft_auth.recovery_codes where user_id=any($1::uuid[])", [
    people,
  ]);
  await client.query("delete from weft_auth.two_factors where user_id=any($1::uuid[])", [people]);
  await client.query(
    "update weft_auth.users set two_factor_enabled=false where id=any($1::uuid[])",
    [people],
  );
}

export async function voidPasswords(client: pg.ClientBase, people: string[]) {
  await client.query(
    "update weft_auth.accounts set password='reset required',updated_at=clock_timestamp() where provider_id='credential' and user_id=any($1::uuid[])",
    [people],
  );
}

/**
 * Whoever holds a contact, a record or a conversation can read it. What cannot
 * go to its present holder goes to an owner, never back to the old one: the
 * database does not allow a contact without a holder.
 */
async function assign(
  client: pg.ClientBase,
  state: RecoveryState,
  note: (rows: { id: string }[], text: string) => void,
) {
  // When no owner is active, a dismissed person: nobody can enter as one.
  const keeper = await client.query<{ id: string }>(
    `select u.id from weft_auth.users u where u.deactivated_at is not null or ${OWNER}
       order by u.deactivated_at is null desc,u.id limit 1`,
  );
  const holder = keeper.rows[0]?.id ?? null;
  for (const table of ["contacts", "records"] as const) {
    const [ids, people, sites] = holdings(state[table]);
    const moved = await client.query<Row>(
      `update weft.${table} c set assignee=coalesce(n.holder,$4),site_id=coalesce(n.site,c.site_id)
         from (select t.id,u.id as holder,p.site from weft.${table} t
           left join unnest($1::uuid[],$2::uuid[],$3::uuid[]) p(id,person,site) on p.id=t.id
           left join weft_auth.users u on u.id=p.person) n
         where n.id=c.id and (c.assignee,c.site_id) is distinct from (coalesce(n.holder,$4),coalesce(n.site,c.site_id))
           ${table === "contacts" ? "and c.erased_at is null" : ""}
         returning c.id,case when n.holder is null then 'kept' else 'moved' end as kind`,
      [ids, people, sites, holder],
    );
    note(
      moved.rows.filter((row) => row.kind === "kept"),
      `${table} belong to a person or are in a state this copy does not know. An owner holds them. Assign them again.`,
    );
  }
  await client.query(
    `update weft.conversation_threads t set claimed_by=(select id from weft_auth.users where id::text=$1::jsonb->>t.id::text)
       where claimed_by is distinct from ($1::jsonb->>t.id::text)::uuid`,
    [JSON.stringify(state.threads)],
  );
  const operators = `array(select u.id from jsonb_array_elements_text(coalesce($1::jsonb->q.channel_id::text,'[]')) p join weft_auth.users u on u.id=p::uuid)`;
  await client.query(`update weft.conversation_queues q set operators=${operators}`, [
    JSON.stringify(state.operators),
  ]);
  await client.query(`update weft.mailboxes q set operator_id=coalesce((${operators})[1],$2)`, [
    JSON.stringify(state.operators),
    holder,
  ]);
}

/** An owner decided about an original file: the replay must not ask again. */
async function originals(
  client: pg.ClientBase,
  run: (sql: string, key: string) => Promise<Row[]>,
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

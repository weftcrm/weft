// SPDX-License-Identifier: AGPL-3.0-only
// The decisions a restored copy must never undo, and how an offline copy takes
// them. The state holds opaque ids and the salted fingerprints the database
// already keeps: never a name, a number, an address or a written note.
import type pg from "pg";

/** The sections of this version. A copy refuses every other version. */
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
const calendarDate: Check = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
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

/**
 * Every column whose person may read the row, with the location that goes with
 * it. What cannot go to its present holder waits in custody, or loses its
 * holder where the database allows that. A test names the other columns.
 */
type Held = {
  table: string;
  column: string;
  key?: string;
  site?: boolean;
  /** Without a holder the row is free for others, instead of in custody. */
  free?: boolean;
  only?: string;
};
export const HELD: Held[] = [
  { table: "contacts", column: "assignee", site: true, only: "t.erased_at is null" },
  { table: "records", column: "assignee", site: true },
  { table: "after_sales", column: "assignee", site: true },
  // A call or a meeting always stays with the person who made it.
  { table: "activities", column: "assignee", only: "t.kind='task'" },
  { table: "conversation_threads", column: "received_by" },
  { table: "conversation_threads", column: "claimed_by", free: true },
  { table: "mailboxes", column: "operator_id", key: "channel_id", site: true },
];
const heldName = (held: Held) => `${held.table}.${held.column}`;
/** The address of the technical holder, which no mail server can have. */
export const CUSTODY = "custody@weft.invalid";

/** Whole ids of 16 bytes, each one once in its column. */
const holders = (site: boolean): Check => {
  const groups = map(site ? pair : id, text("[A-Za-z0-9+/]+={0,2}"));
  return (value) => {
    if (!groups(value)) return false;
    const packed = Object.values(value as Record<string, string>).map((v) =>
      Buffer.from(v, "base64").toString("hex"),
    );
    const ids = packed.flatMap((hex) => hex.match(/.{1,32}/g) ?? []);
    return packed.every((hex) => hex.length % 32 === 0) && new Set(ids).size === ids.length;
  };
};

const SECTIONS: Record<string, Check> = {
  version: (value) => value === STATE_VERSION,
  users: map(id, tuple(count, flag)),
  roles: list(pair),
  sites: list(pair),
  locations: list(id),
  shares: list(id),
  grants: list(text(`${UUID} \\S.*`)),
  policies: map(id, tuple(flag, flag)),
  held: row(Object.fromEntries(HELD.map((held) => [heldName(held), holders(held.site === true)]))),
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
  if (extra.length > 0) throw new Error(`Unknown recovery section: ${extra.join(", ")}`);
  const known = {
    users: new Set(Object.keys(given.users as object)),
    roles: new Set(Object.keys(given.policies as object)),
    locations: new Set(given.locations as string[]),
  };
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
  for (const held of HELD) {
    const pairs = Object.keys((given.held as Record<string, object>)[heldName(held)] ?? {});
    refers(heldName(held), pairs, known.users, held.site ? known.locations : undefined);
  }
  refers("operators", Object.values(given.operators as object).flat(), known.users);
}

/** The restore suspends with this moment: such a person was never dismissed. */
export const SUSPENDED = "infinity";
const PRESENT = `(u.deactivated_at is null or u.deactivated_at='${SUSPENDED}')`;
export const OWNER = `exists(select from weft.user_roles m join weft.roles r on r.id=m.role_id and r.ready_key='owner' where m.user_id=u.id)`;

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

type Row = { id: string; kind: string };

/** The present holder and location of every row, 16 bytes each. */
async function holdings(client: pg.ClientBase, held: Held) {
  const { column, key = "id", site, only = "true" } = held;
  const { rows } = await client.query<{ who: string; ids: Buffer }>(
    `select t.${column}${site ? "||' '||t.site_id" : ""} as who,string_agg(uuid_send(t.${key}),''::bytea order by t.${key}) as ids
       from weft.${held.table} t where t.${column} is not null and ${only} group by 1 order by 1`,
  );
  return Object.fromEntries(rows.map((row) => [row.who, row.ids.toString("base64")]));
}

function unpack(value: Record<string, string>) {
  const [ids, people, sites]: [string[], string[], (string | null)[]] = [[], [], []];
  for (const [key, packed] of Object.entries(value)) {
    const [person = "", site = null] = key.split(" ");
    for (const hex of Buffer.from(packed, "base64").toString("hex").match(/.{32}/g) ?? []) {
      ids.push(hex);
      people.push(person);
      sites.push(site);
    }
  }
  return [ids, people, sites];
}

export async function currentState(client: pg.ClientBase): Promise<RecoveryState> {
  const { rows } = await client.query<{ state: RecoveryState }>(`
    select jsonb_build_object(
      'version',${STATE_VERSION},
      'users',(select coalesce(jsonb_object_agg(u.id,jsonb_build_array(u.credential_version,${PRESENT})),'{}') from weft_auth.users u),
      'roles',(select coalesce(jsonb_agg(user_id||' '||role_id),'[]') from weft.user_roles),
      'sites',(select coalesce(jsonb_agg(user_id||' '||site_id),'[]') from weft.user_sites),
      'locations',(select coalesce(jsonb_agg(id),'[]') from weft.sites),
      'operators',(select coalesce(jsonb_object_agg(q.channel_id,array(select u.id from weft_auth.users u where u.id=any(q.operators))),'{}')
        from weft.conversation_queues q),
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
  const held: Record<string, unknown> = {};
  for (const one of HELD) held[heldName(one)] = await holdings(client, one);
  const state = { ...rows[0].state, held };
  // A journal nobody could restore from is never published.
  checkState(state);
  return state;
}

/**
 * An email or SMS opt-out from an address or a number that the person got after
 * the backup, one list for each channel. It travels beside the state and not in
 * it: the release before this one refuses a state with a section it does not
 * know, and nobody could go back to its archive.
 */
export type Refused = Record<"mail" | "sms", { contact: string; key: string }[]>;
const REFUSED = row({
  mail: list(row({ contact: id, key: hash })),
  sms: list(row({ contact: id, key: hash })),
});
export function checkRefused(refused: unknown): asserts refused is Refused {
  if (!REFUSED(refused)) throw new Error("Missing or malformed list of refusals");
}

// The contacts that are one person, each with the contact they were merged into.
const MERGED = `with recursive one(id,top) as (
    select id,id from weft.contacts where merged_into is null
    union all select c.id,o.top from weft.contacts c join one o on c.merged_into=o.id)`;

// Whose is each address that refused, now or before.
const MAIL_PEOPLE = `${MERGED}, had(top,key) as (
    select o.top,weft.mail_suppression_key(a.company_id,a.value) from weft.contact_channels a join one o on o.id=a.contact_id where a.kind='email'
    union select o.top,unnest(c.former_mail) from weft.contacts c join one o on o.id=c.id)
  select c.id as contact,h.key from weft.contacts c join one o on o.id=c.id join had h on h.top=o.top
    join weft.mail_oppositions m on m.company_id=c.company_id and m.address=h.key where c.erased_at is null`;

// Only the web server has the key that says which number refused SMS, and no
// recovery command ever gets it. So every number that a copy may not know
// travels with its contact, and the copy sends nothing while it misses one.
const SMS_PEOPLE = `${MERGED}, had(top,contact,key,added) as (
    select o.top,n.contact_id,weft.wa_key(n.company_id,'p:'||weft.phone_digits(n.phone)),n.added_at
      from weft.web_reminder_numbers n join one o on o.id=n.contact_id
    union all select o.top,null,unnest(c.missing_phones),null from weft.contacts c join one o on o.id=c.id)
  select distinct c.id as contact,h.key from weft.contacts c join one o on o.id=c.id join had h on h.top=o.top
    where c.erased_at is null and (h.contact is distinct from c.id or h.added>c.created_at)
      and exists(select from weft.sms_oppositions)`;

export async function currentRefused(client: pg.ClientBase): Promise<Refused> {
  const people = async (sql: string) =>
    (
      await client.query<{ contact: string; key: string }>(
        `select contact,encode(key,'hex') as key from (${sql}) p`,
      )
    ).rows;
  const refused = { mail: await people(MAIL_PEOPLE), sms: await people(SMS_PEOPLE) };
  checkRefused(refused);
  return refused;
}

/**
 * In the same transaction as {@link applyState}. A refusal stays with the
 * person, whose older address or number this copy has.
 */
export async function applyRefused(client: pg.ClientBase, refused: unknown): Promise<string[]> {
  checkRefused(refused);
  const notices: string[] = [];
  const run = async (sql: string, given: unknown) => {
    const { rowCount } = await client.query(sql, [JSON.stringify(given)]);
    return rowCount ?? 0;
  };
  const note = (count: number, text: string) => {
    if (count > 0) notices.push(`${count} ${text}`);
  };
  const missing = (column: string, known: string) =>
    `with p as (select contact,decode(key,'hex') as key from jsonb_to_recordset($1::jsonb) p(contact uuid,key text))
       update weft.contacts c set ${column}=array(select distinct unnest(c.${column}||n.keys))
       from (select contact,array_agg(key) as keys from p where not exists(select from ${known}) group by contact) n
       where c.id=n.contact`;
  note(
    await run(
      missing(
        "former_mail",
        "weft.contact_channels a where a.kind='email' and a.contact_id in (select weft.consent_merge_tree(p.contact)) and weft.mail_suppression_key(a.company_id,a.value)=p.key",
      ),
      refused.mail,
    ),
    "contact(s) refused email from an address this copy does not have. No email leaves for them until they have that address again. Ask them.",
  );
  note(
    await run(
      missing(
        "missing_phones",
        "weft.web_reminder_numbers a where a.contact_id in (select weft.consent_merge_tree(p.contact)) and weft.wa_key(a.company_id,'p:'||weft.phone_digits(a.phone))=p.key",
      ),
      refused.sms,
    ),
    "contact(s) had a phone number this copy does not have, and it may have refused SMS. No SMS notice leaves for them until they have that number again. Ask them.",
  );
  return notices;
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
 * Every table with a credential towards a service outside. A copy forgets them
 * all, whatever their switch says. A test names every other stored secret.
 */
export const OUTSIDE = {
  direct_keys: "direct AI",
  calendar_revocations: "Google Calendar",
  calendar_accounts: "Google Calendar",
  connector_keys: "connectors",
  inbound_keys: "systems that send to Weft",
  meta_apps: "Meta",
  meta_forms: "Meta",
  sms_settings: "SMS",
  wa_keys: "WhatsApp",
  web_keys: "websites",
};

/**
 * Nothing issued before the restore opens the copy, and nothing that reaches
 * outside starts by itself: the owner makes each connection again.
 */
const CLOSE = [
  "delete from weft_auth.sessions",
  "delete from weft_auth.verifications",
  "delete from weft_auth.recovery_codes",
  "update weft_auth.accounts set access_token=null,refresh_token=null,id_token=null where coalesce(access_token,refresh_token,id_token) is not null",
  "update weft_auth.password_resets set revoked_at=clock_timestamp() where used_at is null and revoked_at is null",
  "update weft.install_codes set revoked_at=clock_timestamp() where used_at is null and revoked_at is null",
  "delete from weft.assistant_tokens",
  "delete from weft.oauth_requests",
  "delete from weft.assistant_key_forms",
  "delete from weft.assistant_confirmation_nonces",
  "delete from weft.push_devices",
  "delete from weft.mail_service",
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
  // Before the plugins go off: that would ask a provider to revoke a permission.
  // Counted before the deletion: each website is refused until it has a new key.
  const websites = (
    await client.query<{ id: string }>("select site_id as id from weft.web_keys where active")
  ).rows;
  const forgotten = new Set<string>();
  for (const [table, name] of Object.entries(OUTSIDE))
    if ((await client.query(`delete from weft.${table}`)).rowCount) forgotten.add(name);
  if (forgotten.size > 0)
    notices.push(
      `This copy forgot the credentials for: ${[...forgotten].join(", ")}. No provider was told. When the source is lost, revoke the old ones on the page of each provider, then connect again.`,
    );
  note(
    websites,
    "website(s) need a new key. The old keys do not work any more, and Weft refuses what these websites send until then. An owner makes each key in Settings, Team, Website, and puts it in the server of the website. Then send again the requests that the website kept.",
  );
  for (const sql of CLOSE) await client.query(sql);
  // No recovered service inherits permission from the archive, including
  // a manually paused one. An owner must confirm the live scope again.
  if (
    (
      await client.query(
        "select to_regprocedure('weft.service_scope(weft.automation_rules)') as service",
      )
    ).rows[0]?.service
  )
    await client.query(
      "update weft.automation_rules set service_rights=null,service_scope=null,service_hold='review' where service_id is not null",
    );
  // A refused rule may still hold a retry boundary. A restored copy must
  // never turn that outstanding work into a new bell notification.
  if (
    (await client.query("select to_regclass('weft.automation_record_events') as events")).rows[0]
      ?.events
  )
    await client.query("delete from weft.automation_record_events");

  // Nobody comes back by inheritance. The console admits the owners one by one
  // and then names the others, and an archived sign-in opens nothing. The
  // version is later than both histories, so no older archive looks unchanged.
  const back = await run(
    `update weft_auth.users u set credential_version=greatest(u.credential_version,coalesce(($1::jsonb->u.id::text->>0)::integer,0))+1,
       deactivated_at=case when ($1::jsonb->u.id::text->>1)::boolean then '${SUSPENDED}'
         else coalesce(nullif(u.deactivated_at,'${SUSPENDED}'),clock_timestamp()) end
       where not technical returning id,case when deactivated_at='${SUSPENDED}' then 'back' end as kind`,
    "users",
  );
  const people = back.map((person) => person.id);
  await resetFactor(client, people);
  await voidPasswords(client, people);
  note(
    back.filter((person) => person.kind),
    "person(s) need a new password and a new authenticator before they enter. The console gives the link to an owner. The others ask for it on the sign-in page after the opening, so set up email again first.",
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

/** The one row that keeps what has no known holder. The database never lets it be a person. */
async function custodian(client: pg.ClientBase): Promise<string> {
  await client.query(
    `insert into weft_auth.users(name,email,technical,deactivated_at)
       select 'Waiting for a holder','${CUSTODY}',true,clock_timestamp() where weft.technical_holder() is null`,
  );
  const { rows } = await client.query<{ id: string }>("select weft.technical_holder() as id");
  if (!rows[0]?.id) throw new Error("No custody");
  return rows[0].id;
}

async function assign(
  client: pg.ClientBase,
  state: RecoveryState,
  note: (rows: { id: string }[], text: string) => void,
) {
  const keeper = await custodian(client);
  for (const held of HELD) {
    const { table, column, key = "id", site, free, only = "true" } = held;
    const known = "(select u.id from weft_auth.users u where u.id=p.person)";
    const holder = free
      ? known
      : `case when p.person is not null or t.${column} is not null then coalesce(${known},$4::uuid) end`;
    const { rows } = await client.query<Row>(
      `update weft.${table} t set ${column}=n.holder${site ? ",site_id=n.site" : ""}
         from (select t.${key} as id,${holder} as holder${site ? ",coalesce(p.site,t.site_id) as site" : ""} from weft.${table} t
           left join unnest($1::uuid[],$2::uuid[],$3::uuid[]) p(id,person,site) on p.id=t.${key} where ${only}) n
         where n.id=t.${key} and (t.${column}${site ? ",t.site_id" : ",1"}) is distinct from (n.holder${site ? ",n.site" : ",1"})
         returning n.id,case when n.holder=$4 then 'kept' end as kind`,
      [
        ...unpack(
          (state.held as Record<string, unknown>)[heldName(held)] as Record<string, string>,
        ),
        keeper,
      ],
    );
    note(
      rows.filter((row) => row.kind === "kept"),
      `row(s) of ${table} have a holder this copy does not know. Only the person "Waiting for a holder" has them. Assign them again.`,
    );
  }
  await client.query(
    `update weft.conversation_queues q set operators=array(select u.id
       from jsonb_array_elements_text(coalesce($1::jsonb->q.channel_id::text,'[]')) p join weft_auth.users u on u.id=p::uuid)`,
    [JSON.stringify(state.operators)],
  );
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

/**
 * Owner decisions on sales records. Travels beside the state (like Refused) so
 * an older release can still restore from a newer snapshot without failing on
 * an unknown section. Holds only opaque ids, outcome, dates and timestamps:
 * never the written reason, a contact name or a document number.
 */
export interface SalesDecision {
  item: string;
  kind: "sale" | "imported_sale";
  subject: string;
  outcome: "kept" | "erased";
  gone: boolean;
  remind_on: string | null;
  reminded_for: string | null;
  decided_by: string | null;
  decided_at: string;
  assignee: string | null;
  site: string | null;
}

export interface SalesRecovery {
  decisions: SalesDecision[];
  /** Current live merge-root UUID for each contact named by an erasure request or sales decision. */
  groups: Record<string, string>;
}

const SALES_RECOVERY = row({
  decisions: list(
    row({
      item: id,
      kind: text("sale|imported_sale"),
      subject: id,
      outcome: text("kept|erased"),
      gone: flag,
      remind_on: optional(calendarDate),
      reminded_for: optional(calendarDate),
      decided_by: optional(id),
      decided_at: moment,
      assignee: optional(id),
      site: optional(id),
    }),
  ),
  groups: map(id, id),
});

export function checkSalesDecisions(value: unknown): asserts value is SalesRecovery {
  if (!SALES_RECOVERY(value)) throw new Error("Missing or malformed list of sales decisions");
  const { decisions } = value as SalesRecovery;
  const seen = new Set<string>();
  const keptSales = new Set<string>();
  const goneSales = new Set<string>();
  for (const entry of decisions) {
    if (entry.gone && entry.outcome !== "erased")
      throw new Error("Missing or malformed list of sales decisions");
    const key = `${entry.kind}:${entry.item}:${entry.subject}`;
    if (seen.has(key)) throw new Error("Duplicate or contradictory sales decision");
    seen.add(key);
    const saleKey = `${entry.kind}:${entry.item}`;
    if (entry.outcome === "kept") keptSales.add(saleKey);
    if (entry.gone) goneSales.add(saleKey);
  }
  for (const saleKey of goneSales) {
    if (keptSales.has(saleKey)) throw new Error("Duplicate or contradictory sales decision");
  }
}

export async function currentSalesDecisions(client: pg.ClientBase): Promise<SalesRecovery> {
  const ready = await client.query<{ ok: boolean }>(
    "select to_regclass('weft.sales_erasure_decisions') is not null as ok",
  );
  if (!ready.rows[0]?.ok) return { decisions: [], groups: {} };
  const { rows } = await client.query<{ sales: SalesRecovery }>(`
    with recursive named(id) as (
      select subject_id from weft.purpose_erasures where plugin is null and purpose='*'
      union
      select unnest(people) from weft.purpose_erasures where plugin is null and purpose='*' and people is not null
      union
      select subject_id from weft.person_rights where operation in (1, 5, 11)
      union
      select subject_id from weft.sales_erasure_decisions
      union
      select case when c.merged_into=n.id then c.id else c.merged_into end
      from weft.contacts c join named n on c.merged_into=n.id or (c.id=n.id and c.merged_into is not null)
    ), roots(origin, id, p, d) as (
      select c.id, c.id, c.merged_into, 0
      from weft.contacts c join named n on n.id=c.id
      union all
      select r.origin, c.id, c.merged_into, r.d+1
      from weft.contacts c join roots r on c.id=r.p
      where r.p is not null and r.d<64
    )
    select jsonb_build_object(
      'decisions', coalesce((
        select jsonb_agg(jsonb_build_object(
          'item',d.record_id,
          'kind',d.kind,
          'subject',d.subject_id,
          'outcome',case when g.gone then 'erased' else d.outcome end,
          'gone',g.gone,
          'remind_on',case when g.gone then null else to_char(d.remind_on,'YYYY-MM-DD') end,
          'reminded_for',case when g.gone then null else to_char(d.reminded_for,'YYYY-MM-DD') end,
          'decided_by',d.decided_by,
          'decided_at',d.decided_at,
          'assignee',case when c.erased_at is not null and ((not g.gone and d.outcome='kept') or exists(
            select from weft.purpose_erasure_items i join weft.purpose_erasures e
              on e.company_id=i.company_id and e.id=i.erasure_id
            where e.company_id=d.company_id and e.plugin is null and e.purpose='*'
              and e.subject_id=d.subject_id and i.kind in ('sale','imported_sale')
              and i.outcome in ('review','kept'))) then c.assignee end,
          'site',case when c.erased_at is not null and ((not g.gone and d.outcome='kept') or exists(
            select from weft.purpose_erasure_items i join weft.purpose_erasures e
              on e.company_id=i.company_id and e.id=i.erasure_id
            where e.company_id=d.company_id and e.plugin is null and e.purpose='*'
              and e.subject_id=d.subject_id and i.kind in ('sale','imported_sale')
              and i.outcome in ('review','kept'))) then c.site_id end
        ) order by d.subject_id,d.kind,d.record_id)
        from weft.sales_erasure_decisions d
        cross join lateral (
          select (
            (d.kind='sale' and not exists(select from weft.quotes q where q.company_id=d.company_id and q.id=d.record_id))
            or (d.kind='imported_sale' and not exists(select from weft.sales_revisions r where r.company_id=d.company_id and r.id=d.record_id))
          ) as gone
        ) g
        left join weft.contacts c on c.company_id=d.company_id and c.id=d.subject_id
      ),'[]'::jsonb),
      'groups', coalesce((
        select jsonb_object_agg(origin::text, id::text)
        from roots where p is null
      ),'{}'::jsonb)
    ) as sales`);
  const recovery = rows[0]?.sales ?? { decisions: [], groups: {} };
  checkSalesDecisions(recovery);
  return recovery;
}

/**
 * In the same transaction as {@link applyState}. Omitted (undefined) means an
 * older snapshot without this section: shrinks multi-contact open erasures to
 * subject + erased and prunes stale sales review items when supported.
 * Present but malformed fails closed.
 */
export async function applySalesDecisions(
  client: pg.ClientBase,
  given: unknown,
): Promise<string[]> {
  if (given !== undefined) checkSalesDecisions(given);
  const ready = await client.query<{ ok: boolean }>(
    "select to_regprocedure('weft.apply_sales_recovery(jsonb)') is not null as ok",
  );
  if (!ready.rows[0]?.ok) return [];
  const payload = given === undefined ? null : JSON.stringify(given);
  const { rows } = await client.query<{
    kept: number;
    erased: number;
    held: number;
    unapplied: number;
    custody: number;
    custody_merged: number;
    unmerge: number;
    remerge: number;
  }>(
    "select kept, erased, held, unapplied, custody, custody_merged, unmerge, remerge from weft.apply_sales_recovery($1::jsonb)",
    [payload],
  );
  const res = rows[0];
  if (!res) return [];
  const notices: string[] = [];
  if (res.kept > 0)
    notices.push(
      `${res.kept} kept sale(s) stay locked with their review date. Rewrite the written reason in Records, Open privacy reviews.`,
    );
  if (res.held > 0)
    notices.push(
      `${res.held} sales erasure decision(s) could not be applied automatically on this copy and stay locked in Records, Open privacy reviews.`,
    );
  if (res.unapplied > 0)
    notices.push(
      `${res.unapplied} sales erasure decision(s) were not applied because the contact is active with no open request in this copy; those sales remain visible.`,
    );
  if (res.custody > 0)
    notices.push(
      `${res.custody} contact(s) with held sales have no active owner in this copy and stay in custody. Assign them first to decide.`,
    );
  if (res.custody_merged > 0)
    notices.push(
      `${res.custody_merged} merged contact(s) with held sales stay in custody and cannot be assigned while merged. Unmerge them first, then assign them to decide.`,
    );
  if (res.unmerge > 0)
    notices.push(
      `${res.unmerge} erasure request(s) wait because this copy still has a merged living contact that was not confirmed. Unmerge the contacts first, then resume the request.`,
    );
  if (res.remerge > 0)
    notices.push(
      `${res.remerge} contact(s) were merged into an open erasure request after this backup. Merge them again and confirm the request.`,
    );
  return notices;
}
